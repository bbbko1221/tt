/**
 * Backtest a creator/executor by replaying its OWN round-trips with latency.
 *
 * Usage:
 *   npm run backtest:creator -- <wallet> [latency] [allocSol] \
 *       [--wallet-sigs N] [--max-trades N] [--sigs N] [--concurrency N] [--dry-run]
 *
 * Method (cheap and exact):
 *  1. Scan the wallet's history and decode its own pump.fun trades.
 *  2. Pair each buy with the next sell on the same mint -> a round-trip.
 *  3. For each round-trip, fetch only the bonding-curve events between the buy
 *     and sell signatures, then simulate a copier that fills `latency` seconds
 *     after each creator trade.
 *
 * This targets exactly the pairs the executor actually made, instead of hoping
 * they fall inside a fixed window of the most recent activity.
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
// Pure modules (no config/env): safe to import statically for typing.
import { deriveAllTradesFromTx, deriveTradeFromBalances } from "./trade-balances";
import { realizeFifo } from "./fifo";
import { fetchFillPrice, pnlFromFills } from "./event-fill";
import {
  splitRealizationsByMedian,
  splitRealizationsByDays,
  summarizeWindow,
  consistencyVerdict,
} from "./temporal";

if (!process.env.PRIVATE_KEY) {
  const tmp = Keypair.generate();
  process.env.PRIVATE_KEY = bs58.encode(tmp.secretKey);
  process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
}

const { fetchTransactionJson } = require("./rpc");
const { decodeTradeEvents } = require("./signalEngine");
const { simulateMint, simulateFastRoundTrip } = require("./backtest-latency");
const { spotPriceLamportsPerToken } = require("./position-ledger");
const { TradeEventCache, defaultCachePath } = require("./tx-cache");

const PUMP_PROGRAM = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
);
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

function curvePda(mint: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()],
    PUMP_PROGRAM,
  )[0];
}

async function fetchTxWithRetry(signature: string, attempts = 5): Promise<any> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchTransactionJson(signature);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.includes("rate limited") && i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        continue;
      }
      throw e;
    }
  }
  return null;
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (x: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/**
 * Fetch many transactions with JSON-RPC batching (one HTTP request per batch).
 * This is dramatically faster and avoids per-request rate limits compared with
 * one getTransaction call at a time.
 */
async function fetchTxsBatched(
  signatures: string[],
  batchSize = 10,
): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  const batches: string[][] = [];
  for (let i = 0; i < signatures.length; i += batchSize) {
    batches.push(signatures.slice(i, i + batchSize));
  }
  let next = 0;
  let failed = 0;
  const workers = Array.from({ length: Math.min(1, batches.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= batches.length) return;
      const batch = batches[idx];
      await new Promise((r) => setTimeout(r, 150)); // pace to avoid 429 spikes
      let arr: any[] | null = null;
      for (let attempt = 0; attempt < 7; attempt++) {
        try {
          const res = await fetch(RPC, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              batch.map((sig, i) => ({
                jsonrpc: "2.0",
                id: i,
                method: "getTransaction",
                params: [
                  sig,
                  {
                    encoding: "json",
                    maxSupportedTransactionVersion: 1,
                    commitment: "confirmed",
                  },
                ],
              })),
            ),
          });
          const j: any = await res.json();
          if (Array.isArray(j)) {
            arr = j;
            break;
          }
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        } catch {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
      if (arr) {
        for (const item of arr) {
          if (item && item.result) out.set(batch[item.id], item.result);
        }
      } else {
        failed += batch.length;
      }
    }
  });
  await Promise.all(workers);
  if (failed > 0) {
    console.warn(`[backtest] warning: ${failed} tx fetch(es) failed after retries`);
  }
  return out;
}

interface Trade {
  sig: string;
  mint: string;
  isBuy: boolean;
  blockTime: number;
  price: number;
  size?: bigint;
  preTok?: bigint;
  multiMint?: boolean;
}

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

interface RoundTrip {
  mint: string;
  buySig: string;
  sellSig: string;
  buyTime: number;
  sellTime: number;
}

/** Pair each buy with the next sell on the same mint (chronological). */
export function buildRoundTrips(trades: Trade[]): RoundTrip[] {
  const byMint: Record<string, Trade[]> = {};
  for (const t of trades) {
    if (!t.mint) continue;
    (byMint[t.mint] ??= []).push(t);
  }
  const trips: RoundTrip[] = [];
  for (const [mint, list] of Object.entries(byMint)) {
    list.sort((a, b) => a.blockTime - b.blockTime);
    let open: Trade | null = null;
    for (const t of list) {
      if (t.isBuy) {
        if (!open) open = t;
      } else if (open) {
        trips.push({
          mint,
          buySig: open.sig,
          sellSig: t.sig,
          buyTime: open.blockTime,
          sellTime: t.blockTime,
        });
        open = null;
      }
    }
  }
  return trips;
}

interface Discovery {
  trades: Trade[];
  roundTrips: RoundTrip[];
  scanned: number;
  asUser: number;
}

async function discoverWallet(
  conn: Connection,
  wallet: string,
  walletSigs: number,
  concurrency: number,
  cache: any,
): Promise<Discovery> {
  const pkey = new PublicKey(wallet);
  const collected: any[] = [];
  let before: string | undefined;
  while (collected.length < walletSigs) {
    const page = await conn.getSignaturesForAddress(pkey, {
      limit: Math.min(1000, walletSigs - collected.length),
      ...(before ? { before } : {}),
    });
    if (!page.length) break;
    collected.push(...page);
    before = page[page.length - 1].signature;
    if (page.length < 1000) break;
  }
  const valid = collected.filter((s) => !s.err);
  const missing = valid
    .map((s) => s.signature)
    .filter((sig) => !cache.has(sig));
  const txMap = await fetchTxsBatched(missing, 10);
  for (const sig of missing) {
    const tx = txMap.get(sig);
    if (tx) cache.set(sig, decodeTradeEvents(tx));
  }

  if (missing.length > 0) {
    console.log(
      `[backtest] cache: ${valid.length - missing.length} hits, ${missing.length} fetched`,
    );
  }

  // Sigs where this wallet appears as the TradeEvent user.
  const tradeSigs = new Set<string>();
  for (const s of valid) {
    for (const ev of cache.get(s.signature) ?? []) {
      if (ev.user === wallet) tradeSigs.add(s.signature);
    }
  }

  // Derive trades from raw balance deltas (authoritative, one per tx/mint).
  // Falls back to the decoded event only when balances are unavailable.
  const rawMap = await fetchTxsBatched([...tradeSigs], 10);
  const trades: Trade[] = [];
  let asUser = 0;
  for (const sig of tradeSigs) {
    const tx = rawMap.get(sig);
    let added = 0;
    if (tx) {
      const derived = deriveAllTradesFromTx(tx, wallet, (m: string) =>
        curvePda(m).toBase58(),
      );
      for (const d of derived) {
        trades.push({
          sig,
          mint: d.mint,
          isBuy: d.isBuy,
          blockTime: d.blockTime,
          price: d.price,
          size: absBig(d.tokenDelta),
          preTok: d.preTok,
          multiMint: d.multiMint,
        });
        added++;
      }
    }
    if (added === 0) {
      for (const ev of cache.get(sig) ?? []) {
        if (ev.user !== wallet) continue;
        trades.push({
          sig,
          mint: ev.mint,
          isBuy: ev.isBuy,
          blockTime: ev.blockTime ?? 0,
          price: spotPriceLamportsPerToken(ev),
          size: BigInt(ev.tokenAmount || "0"),
          preTok: 0n,
          multiMint: false,
        });
        added++;
      }
    }
    asUser += added;
  }
  console.log(
    `[backtest] balance-derived trades: ${trades.length} from ${tradeSigs.size} txs ` +
      `(${trades.filter((t) => t.multiMint).length} multi-mint)`,
  );

  return {
    trades,
    roundTrips: buildRoundTrips(trades),
    scanned: collected.length,
    asUser,
  };
}

/**
 * Fetch curve events strictly between a buy and its sell (inclusive), reusing
 * already-decoded transactions when possible.
 */
async function fetchIntervalEvents(
  conn: Connection,
  trip: RoundTrip,
  cache: any,
  maxSigs: number,
  concurrency: number,
): Promise<any[]> {
  const pda = curvePda(trip.mint);
  const sigs: string[] = [trip.sellSig];
  let before = trip.sellSig;
  while (sigs.length < maxSigs) {
    const page = await conn.getSignaturesForAddress(pda, {
      limit: Math.min(1000, maxSigs - sigs.length),
      before,
    });
    if (!page.length) break;
    for (const s of page) sigs.push(s.signature);
    if (page.some((s) => s.signature === trip.buySig)) break;
    before = page[page.length - 1].signature;
    if (page.length < 1000) break;
  }

  const missing = sigs.filter((s) => !cache.has(s));
  if (missing.length > 0) {
    const txMap = await fetchTxsBatched(missing, 10);
    for (const sig of missing) {
      const tx = txMap.get(sig);
      if (tx) cache.set(sig, decodeTradeEvents(tx));
    }
  }

  const events: any[] = [];
  for (const s of sigs) {
    for (const ev of cache.get(s) ?? []) {
      if (ev.mint === trip.mint) events.push(ev);
    }
  }
  return events;
}

function sol(l: bigint): string {
  return (Number(l) / 1e9).toFixed(4);
}

function printResults(
  allPnl: number[],
  realized: bigint,
  unrealized: bigint,
  fees: bigint,
  used: number,
) {
  const wins = allPnl.filter((p) => p > 0).length;
  const losses = allPnl.filter((p) => p < 0).length;
  const n = allPnl.length;
  const winRate = n > 0 ? (wins / n) * 100 : 0;
  allPnl.sort((a, b) => a - b);
  const median = n ? allPnl[Math.floor(n / 2)] : 0;
  const avg = n ? allPnl.reduce((a, b) => a + b, 0) / n : 0;

  console.log("\n=== Summary ===");
  console.log(`round-trips simulated: ${used}`);
  console.log(`trades:       ${n} (${wins}W / ${losses}L)`);
  console.log(`win rate:     ${winRate.toFixed(2)}%`);
  console.log(`realized:     ${sol(realized)} SOL`);
  console.log(`unrealized:   ${sol(unrealized)} SOL`);
  console.log(`fees:         ${sol(fees)} SOL`);
  console.log(`net PnL:      ${sol(realized + unrealized)} SOL (after fees)`);
  console.log("\n=== Trade distribution (lamports) ===");
  console.log(`avg:          ${Math.round(avg)}`);
  console.log(`median:       ${median}`);
  console.log(`best:         ${n ? allPnl[n - 1] : 0}`);
  console.log(`worst:        ${n ? allPnl[0] : 0}`);
  if (n > 1) {
    console.log(
      `p25 / p75:    ${allPnl[Math.floor(n * 0.25)]} / ${allPnl[Math.floor(n * 0.75)]}`,
    );
  }
  console.log("\n=== Histogram ===");
  const buckets = [
    { label: "<= -0.01 SOL", min: -Infinity, max: -10_000_000 },
    { label: "-0.01..-0.002", min: -10_000_000, max: -2_000_000 },
    { label: "-0.002..0", min: -2_000_000, max: 0 },
    { label: "0..+0.002", min: 0, max: 2_000_000 },
    { label: "+0.002..+0.01", min: 2_000_000, max: 10_000_000 },
    { label: ">= +0.01 SOL", min: 10_000_000, max: Infinity },
  ];
  for (const b of buckets) {
    const c = allPnl.filter((p) => p >= b.min && p < b.max).length;
    console.log(`  ${b.label.padEnd(16)} ${c}`);
  }
}

function parseFlags(argv: string[]) {
  const take = (name: string, def: number) => {
    const i = argv.indexOf(name);
    if (i >= 0 && argv[i + 1]) {
      const v = Number(argv[i + 1]);
      argv.splice(i, 2);
      return Number.isFinite(v) ? v : def;
    }
    return def;
  };
  const walletSigs = take("--wallet-sigs", 1000);
  const maxTrades = take("--max-trades", 100);
  const maxSigs = take("--sigs", 400);
  const concurrency = take("--concurrency", 4);
  const dryRunIdx = argv.indexOf("--dry-run");
  const dryRun = dryRunIdx >= 0;
  if (dryRun) argv.splice(dryRunIdx, 1);
  const noCacheIdx = argv.indexOf("--no-cache");
  const noCache = noCacheIdx >= 0;
  if (noCache) argv.splice(noCacheIdx, 1);
  const fastIdx = argv.indexOf("--fast");
  const fast = fastIdx >= 0;
  if (fast) argv.splice(fastIdx, 1);
  const confirm = take("--confirm", 0);
  const splitIdx = argv.indexOf("--split");
  const splitFlag = splitIdx >= 0;
  if (splitFlag) argv.splice(splitIdx, 1);
  const splitDays = take("--split-days", 0);
  const minWindowTrades = take("--min-window-trades", 5);
  return {
    walletSigs,
    maxTrades,
    maxSigs,
    concurrency,
    dryRun,
    noCache,
    fast,
    confirm,
    split: splitFlag || splitDays > 0,
    splitDays,
    minWindowTrades,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const {
    walletSigs,
    maxTrades,
    maxSigs,
    concurrency,
    dryRun,
    noCache,
    fast,
    confirm,
    split: splitEnabled,
    splitDays,
    minWindowTrades,
  } = parseFlags(argv);

  const creator = argv[0];
  if (!creator) {
    console.error(
      "Usage: npm run backtest:creator -- <wallet> [latency] [allocSol] [--wallet-sigs N] [--max-trades N] [--sigs N] [--concurrency N] [--dry-run] [--no-cache]",
    );
    process.exitCode = 1;
    return;
  }
  const cache = new TradeEventCache(noCache ? undefined : defaultCachePath());
  if (!noCache) {
    console.log(`[backtest] cache: ${defaultCachePath()} (${cache.size} entries)`);
  }
  const latencySeconds = Number(argv[1] ?? 10);
  const allocationSol = Number(argv[2] ?? 0.02);
  const allocationLamports = BigInt(Math.floor(allocationSol * 1_000_000_000));

  const conn = new Connection(RPC, "confirmed");
  console.log(
    `[backtest] wallet=${creator} latency=${latencySeconds}s alloc=${allocationSol} SOL ` +
      `wallet-sigs=${walletSigs} max-trades=${maxTrades}`,
  );

  const discovery = await discoverWallet(
    conn,
    creator,
    walletSigs,
    concurrency,
    cache,
  );
  cache.save();
  if (discovery.asUser === 0) {
    console.error(
      `[backtest] ${creator} has no pump.fun TradeEvent.user in ${discovery.scanned} txs.\n` +
        `  Run: npm run discover:executors -- ${creator}`,
    );
    process.exitCode = 1;
    return;
  }
  const trips = discovery.roundTrips.slice(0, maxTrades);
  console.log(
    `[backtest] ${discovery.asUser} own trades -> ${discovery.roundTrips.length} round-trips ` +
      `(using ${trips.length}, distinct mints=${new Set(trips.map((t) => t.mint)).size})`,
  );

  if (dryRun) {
    console.log("\n=== Dry run ===");
    console.log(`discovery getTransaction: ${discovery.scanned}`);
    console.log(`round-trips available: ${discovery.roundTrips.length}`);
    console.log(
      `estimated interval getTransaction: <= ${trips.length * maxSigs} (usually far less)`,
    );
    cache.save();
    return;
  }

  let realized = 0n;
  let unrealized = 0n;
  let fees = 0n;
  let used = 0;
  const allPnl: number[] = [];

  // ── Fast path: FIFO realization from balance-derived trades, no interval RPC ─
  if (fast) {
    const fifoTrades = discovery.trades.map((t) => ({
      mint: t.mint,
      sig: t.sig,
      isBuy: t.isBuy,
      blockTime: t.blockTime,
      price: t.price,
      size: t.size ?? 0n,
      preTok: t.preTok ?? 0n,
      multiMint: t.multiMint ?? false,
    }));
    const fifo = realizeFifo(fifoTrades, {
      latencySeconds,
      allocationLamports,
    });
    cache.save();

    console.log(
      `\n[backtest] FIFO: ${fifo.realizations.length} realizations | ` +
        `${fifo.excludedMultiMint} multi-mint excluded | ` +
        `${fifo.preexistingMints.length} pre-existing mints excluded | ` +
        `${fifo.skippedStale} stale portions | ${fifo.openLots} open lots`,
    );
    if (fifo.preexistingMints.length > 0) {
      console.log(
        `  pre-existing (excluded): ${fifo.preexistingMints
          .map((m) => m.slice(0, 8))
          .join(", ")}`,
      );
    }

    // ── Out-of-sample temporal split (leaderboard-selection-bias guard) ──────
    // Split the FIFO REALIZATIONS by sell time, not raw trades: a buy before
    // the boundary whose sell is after it must not turn that sell into the
    // "first trade" of the newer window (which would drop the whole mint).
    if (splitEnabled) {
      const split =
        splitDays > 0
          ? splitRealizationsByDays(
              fifo.realizations,
              Math.floor(Date.now() / 1000),
              splitDays,
            )
          : splitRealizationsByMedian(fifo.realizations);
      const o = summarizeWindow(split.older);
      const n = summarizeWindow(split.newer);
      const day = (t: number) =>
        new Date(t * 1000).toISOString().slice(0, 10);
      console.log(
        `\n=== Temporal split (${split.mode}, boundary ${day(split.boundary)}) ===`,
      );
      console.log(
        `  older: ${o.trades} trades, ${o.wins}W/${o.losses}L, ` +
          `win ${o.winRate.toFixed(1)}%, net ${sol(o.netLamports)} SOL`,
      );
      console.log(
        `  newer: ${n.trades} trades, ${n.wins}W/${n.losses}L, ` +
          `win ${n.winRate.toFixed(1)}%, net ${sol(n.netLamports)} SOL`,
      );
      const verdict = consistencyVerdict(o, n, minWindowTrades);
      console.log(
        `  verdict: ${verdict.consistent ? "CONSISTENT" : "NOT CONFIRMED"} — ${verdict.reason}`,
      );
    }

    const allPnl = fifo.realizations.map((r) => Number(r.pnlLamports));
    const realized = fifo.realizations.reduce((s, r) => s + r.pnlLamports, 0n);
    const feesTotal = fifo.realizations.reduce((s, r) => s + r.feesLamports, 0n);

    // Extreme realizations with signatures, for manual validation.
    const sorted = [...fifo.realizations].sort((a, b) =>
      a.pnlLamports < b.pnlLamports ? -1 : a.pnlLamports > b.pnlLamports ? 1 : 0,
    );
    if (sorted.length > 0) {
      console.log("\n=== Extreme realizations (full signatures) ===");
      const picks = [
        ...sorted.slice(0, 2),
        ...sorted.slice(Math.max(0, sorted.length - 2)),
      ];
      for (const x of picks) {
        console.log(
          `  ${sol(x.pnlLamports)} SOL  ${x.mint}  fraction=${x.fraction.toFixed(3)}`,
        );
        console.log(`    buy  ${x.buySig}`);
        console.log(`    sell ${x.sellSig}`);
      }
      const best = sorted[sorted.length - 1];
      const netExBest = realized - best.pnlLamports;
      const nExBest = fifo.realizations.length - 1;
      const winsExBest =
        allPnl.filter((p) => p > 0).length - (best.pnlLamports > 0n ? 1 : 0);
      console.log(
        `\nnet excluding best realization: ${sol(netExBest)} SOL over ${nExBest} ` +
          `(win rate ${nExBest > 0 ? ((winsExBest / nExBest) * 100).toFixed(2) : "0.00"}%)`,
      );
    }

    // ── Event-based confirmation on a subset (real curve price at T+latency) ─
    if (confirm > 0 && fifo.realizations.length > 0) {
      const sample = fifo.realizations.slice(0, confirm);
      const sigPageCache = new Map<string, any[]>();
      const getTx = (sig: string) =>
        fetchTransactionJson(sig).catch(() => null) as Promise<any | null>;
      const priceFromTx = (tx: any, mint: string): number | null => {
        for (const ev of decodeTradeEvents(tx)) {
          if (ev.mint !== mint) continue;
          const p = spotPriceLamportsPerToken(ev);
          if (p > 0 && Number.isFinite(p)) return p;
          // Zero-sol event: derive the trader's price from balance deltas.
          if (ev.user) {
            const d = deriveTradeFromBalances(
              tx,
              ev.user,
              mint,
              curvePda(mint).toBase58(),
            );
            if (d && !d.multiMint && d.price > 0 && Number.isFinite(d.price)) {
              return d.price;
            }
          }
        }
        return null;
      };
      let fastSum = 0n;
      let eventSum = 0n;
      let fastWins = 0;
      let eventWins = 0;
      let noFill = 0;
      let exitFallbacks = 0;
      const rows: Array<{ r: any; entry: any; exit: any; eventPnl: bigint }> = [];
      for (const r of sample) {
        const entry = await fetchFillPrice({
          conn,
          curvePda: curvePda(r.mint),
          mint: r.mint,
          targetTime: r.buyTime + latencySeconds,
          getTx,
          priceFromTx,
          lookahead: 8000,
          maxCandidates: 3,
          pageCache: sigPageCache,
        });
        let exit = await fetchFillPrice({
          conn,
          curvePda: curvePda(r.mint),
          mint: r.mint,
          targetTime: r.sellTime + latencySeconds,
          getTx,
          priceFromTx,
          lookahead: 8000,
          maxCandidates: 3,
          pageCache: sigPageCache,
        });
        if (!entry) {
          noFill++;
          continue;
        }
        if (!exit) {
          // No activity after the executor's sell: a copier exiting into a quiet
          // book would get roughly the executor's price. Mark it explicitly.
          exit = {
            price: r.exitPrice,
            blockTime: r.sellTime,
            sig: r.sellSig,
            fallback: true,
          };
          exitFallbacks++;
        }
        const p = pnlFromFills({
          entryPrice: entry.price,
          exitPrice: exit.price,
          fraction: r.fraction,
          allocationLamports,
        });
        if (!p) {
          noFill++;
          continue;
        }
        fastSum += r.pnlLamports;
        eventSum += p.pnlLamports;
        if (r.pnlLamports > 0n) fastWins++;
        if (p.pnlLamports > 0n) eventWins++;
        rows.push({ r, entry, exit, eventPnl: p.pnlLamports });
      }
      cache.save();
      const usable = sample.length - noFill;
      console.log(
        `\n=== Event-based confirmation (${sample.length} sampled, ${noFill} no-fill, ` +
          `${exitFallbacks} exit fallback) ===`,
      );
      console.log(
        `fast model:  ${sol(fastSum)} SOL  (${fastWins}/${usable} wins)`,
      );
      console.log(
        `event model: ${sol(eventSum)} SOL  (${eventWins}/${usable} wins)`,
      );
      console.log("per-realization (fast / event):");
      for (const row of rows.slice(0, 12)) {
        console.log(
          `  ${row.r.mint.slice(0, 8)}: ` +
            `entry ${row.r.entryPrice.toExponential(3)}/${row.entry.price.toExponential(3)}  ` +
            `exit ${row.r.exitPrice.toExponential(3)}/${row.exit.price.toExponential(3)}  ` +
            `pnl ${sol(row.r.pnlLamports)}/${sol(row.eventPnl)}`,
        );
      }
    }

    printResults(allPnl, realized, 0n, feesTotal, fifo.realizations.length);
    return;
  }

  let processed = 0;
  for (const trip of trips) {
    const events = await fetchIntervalEvents(
      conn,
      trip,
      cache,
      maxSigs,
      concurrency,
    );
    const r = simulateMint({
      events,
      creator,
      latencySeconds,
      allocationLamports,
    });
    processed++;
    if (processed % 10 === 0) cache.save();
    if (r.tradeCount === 0) continue;
    used++;
    for (const d of r.details) allPnl.push(Number(d.pnlLamports));
    realized += r.totalRealizedLamports;
    unrealized += r.totalUnrealizedLamports;
    fees += r.totalFeesLamports;
    console.log(
      `  ${trip.mint.slice(0, 8)} ${new Date(trip.buyTime * 1000).toISOString().slice(5, 16)}: ` +
        `${r.tradeCount} trade(s) ${r.wins}W/${r.losses}L ${sol(r.totalRealizedLamports)} SOL`,
    );
  }
  cache.save();
  printResults(allPnl, realized, unrealized, fees, used);
}

if (require.main === module) {
  main().catch((e) => {
    console.error("[backtest] fatal:", e?.message ?? e);
    process.exitCode = 1;
  });
}
