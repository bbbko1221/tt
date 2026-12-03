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
const { deriveTradeFromBalances } = require("./trade-balances");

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

  const trades: Trade[] = [];
  let asUser = 0;
  for (const s of valid) {
    const evs = cache.get(s.signature) ?? [];
    for (const ev of evs) {
      if (ev.user !== wallet) continue;
      asUser++;
      trades.push({
        sig: s.signature,
        mint: ev.mint,
        isBuy: ev.isBuy,
        blockTime: ev.blockTime ?? 0,
        price: spotPriceLamportsPerToken(ev),
      });
    }
  }
  if (missing.length > 0) {
    console.log(
      `[backtest] cache: ${valid.length - missing.length} hits, ${missing.length} fetched`,
    );
  }

  // Repair zero/uncomputable prices from on-chain balance deltas. This is what
  // recovers routed/newer-layout trades whose event solAmount/vSol are 0.
  const badSigs = [
    ...new Set(
      trades
        .filter((t) => !(t.price > 0) || !Number.isFinite(t.price))
        .map((t) => t.sig),
    ),
  ];
  if (badSigs.length > 0) {
    // Pump prices are ~1e-5..1e-2 lamports per raw token. Derived values far
    // outside this band indicate a routed/creation tx where the lamport delta
    // does not represent this mint's trade, so we reject them rather than
    // inject 100x-outlier "wins".
    const MIN_PRICE = 1e-6;
    const MAX_PRICE = 1e-2;
    const rawMap = await fetchTxsBatched(badSigs, 10);
    let repaired = 0;
    let implausible = 0;
    for (const t of trades) {
      if (t.price > 0 && Number.isFinite(t.price)) continue;
      const tx = rawMap.get(t.sig);
      if (!tx) continue;
      const d = deriveTradeFromBalances(
        tx,
        wallet,
        t.mint,
        curvePda(t.mint).toBase58(),
      );
      if (!d) continue;
      if (d.price < MIN_PRICE || d.price > MAX_PRICE) {
        implausible++;
        continue;
      }
      t.price = d.price;
      t.isBuy = d.isBuy;
      repaired++;
    }
    console.log(
      `[backtest] balance repair: ${repaired} price(s) recovered, ` +
        `${implausible} rejected as implausible, ${badSigs.length} txs scanned`,
    );
  }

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
  return { walletSigs, maxTrades, maxSigs, concurrency, dryRun, noCache, fast };
}

async function main() {
  const argv = process.argv.slice(2);
  const { walletSigs, maxTrades, maxSigs, concurrency, dryRun, noCache, fast } =
    parseFlags(argv);

  const creator = argv[0];
  if (!creator) {
    console.error(
      "Usage: npm run backtest:creator -- <wallet> [latency] [allocSol] [--wallet-sigs N] [--max-trades N] [--sigs N] [--concurrency N] [--dry-run] [--no-cache]",
    );
    process.exit(1);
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
    process.exit(1);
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

  // ── Fast path: use the executor's cached entry/exit prices, no interval RPC ─
  if (fast) {
    // Side-aware lookup so a tx with multiple events maps to the right side.
    const tradeBySigSide = new Map<string, Trade>();
    for (const t of discovery.trades) {
      tradeBySigSide.set(`${t.sig}:${t.isBuy ? "b" : "s"}`, t);
    }
    const allPnl: number[] = [];
    let realized = 0n;
    let feesTotal = 0n;
    let used = 0;
    let skippedMissing = 0; // buy/sell trade not found in the decoded set
    let skippedStale = 0; // latency >= round-trip duration (not copyable)
    let skippedInvalid = 0; // invalid/zero price
    for (const trip of trips) {
      const buy = tradeBySigSide.get(`${trip.buySig}:b`);
      const sell = tradeBySigSide.get(`${trip.sellSig}:s`);
      if (!buy || !sell) {
        skippedMissing++;
        continue;
      }
      const duration = Math.max(0, sell.blockTime - buy.blockTime);
      if (duration <= 0 || latencySeconds >= duration) {
        // The executor's round-trip is over before our fill could land.
        skippedStale++;
        continue;
      }
      const r = simulateFastRoundTrip({
        trip: {
          buyPrice: buy.price,
          sellPrice: sell.price,
          buyTime: buy.blockTime,
          sellTime: sell.blockTime,
        },
        latencySeconds,
        allocationLamports,
      });
      if (!r) {
        skippedInvalid++;
        continue;
      }
      used++;
      allPnl.push(Number(r.pnlLamports));
      realized += r.pnlLamports;
      feesTotal += r.feesLamports;
      console.log(
        `  ${trip.mint.slice(0, 8)} ${new Date(trip.buyTime * 1000).toISOString().slice(5, 16)}: ` +
          `entry ${r.entryPrice.toExponential(3)} -> exit ${r.exitPrice.toExponential(3)} = ${sol(r.pnlLamports)} SOL`,
      );
    }
    cache.save();
    console.log(
      `\n(fast model: entry interpolated between the executor's buy and sell; exit = executor sell)`,
    );
    console.log(
      `skipped: ${skippedStale} latency>=duration (not copyable), ` +
        `${skippedMissing} missing trade, ${skippedInvalid} invalid price`,
    );
    printResults(allPnl, realized, 0n, feesTotal, used);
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
    process.exit(1);
  });
}
