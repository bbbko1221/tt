/**
 * Backtest a real creator with latency simulated on the FILL price.
 *
 * Usage:
 *   npm run backtest:creator -- <creatorPubkey> [latencySeconds] [allocationSol] [mint...]
 *
 * The creator's mints are read from the watchlist (store) unless passed explicitly.
 * For each mint we fetch the last 50 bonding-curve signatures, decode the trade
 * events, and replay a copier mirroring the creator's buys/sells with the given
 * latency. PnL is net of pump fees, tip, and ATA rent.
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

// config.ts requires a keypair at import time; this run is read-only, so give it
// a throwaway one if the operator has not configured one.
if (!process.env.PRIVATE_KEY) {
  const tmp = Keypair.generate();
  process.env.PRIVATE_KEY = bs58.encode(tmp.secretKey);
  process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
}

// Loaded after the env setup above.
const { fetchTransactionJson } = require("./rpc");
const { decodeTradeEvents } = require("./signalEngine");
const { simulateMint } = require("./backtest-latency");
const { store } = require("./store");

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

async function fetchTxWithRetry(signature: string, attempts = 4): Promise<any> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchTransactionJson(signature);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.includes("rate limited") && i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
        continue;
      }
      throw e;
    }
  }
  return null;
}

async function fetchMintEvents(
  conn: Connection,
  mint: string,
  maxSigs = 50,
): Promise<any[]> {
  const pda = curvePda(mint);
  const sigs = await conn.getSignaturesForAddress(pda, { limit: maxSigs });
  const events: any[] = [];
  for (const s of sigs) {
    if (s.err) continue;
    try {
      const tx = await fetchTxWithRetry(s.signature);
      if (!tx) continue;
      for (const ev of decodeTradeEvents(tx)) {
        if (ev.mint === mint) events.push(ev);
      }
    } catch (e: any) {
      console.warn(`[backtest] skip ${s.signature.slice(0, 10)}: ${e?.message ?? e}`);
    }
    // Be gentle with public RPC.
    await new Promise((r) => setTimeout(r, 200));
  }
  return events;
}

function sol(l: bigint): string {
  return (Number(l) / 1e9).toFixed(4);
}

async function main() {
  const creator = process.argv[2];
  if (!creator) {
    console.error(
      "Usage: npm run backtest:creator -- <creatorPubkey> [latencySeconds] [allocationSol] [mint...]",
    );
    process.exit(1);
  }
  const latencySeconds = Number(process.argv[3] ?? 10);
  const allocationSol = Number(process.argv[4] ?? 0.02);
  const explicitMints = process.argv.slice(5);

  const creators: any[] = store.loadCreators();
  const tracked = creators.find((c) => c.pubkey === creator);
  const mints: string[] =
    explicitMints.length > 0 ? explicitMints : tracked?.mints ?? [];
  if (mints.length === 0) {
    console.error(
      `[backtest] No mints for ${creator}. Add it to the watchlist or pass mint addresses explicitly.`,
    );
    process.exit(1);
  }

  const conn = new Connection(RPC, "confirmed");
  const allocationLamports = BigInt(
    Math.floor(allocationSol * 1_000_000_000),
  );

  console.log(
    `[backtest] creator=${creator} latency=${latencySeconds}s alloc=${allocationSol} SOL mints=${mints.length}`,
  );

  let totalTrades = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let realized = 0n;
  let unrealized = 0n;
  let fees = 0n;

  for (const mint of mints) {
    const events = await fetchMintEvents(conn, mint);
    if (events.length === 0) {
      console.log(`  ${mint.slice(0, 8)}: no events`);
      continue;
    }
    const r = simulateMint({
      events,
      creator,
      latencySeconds,
      allocationLamports,
    });
    totalTrades += r.tradeCount;
    totalWins += r.wins;
    totalLosses += r.losses;
    realized += r.totalRealizedLamports;
    unrealized += r.totalUnrealizedLamports;
    fees += r.totalFeesLamports;
    console.log(
      `  ${mint.slice(0, 8)}: ${r.tradeCount} trades, ${r.wins}W/${r.losses}L, ` +
        `realized ${sol(r.totalRealizedLamports)} SOL, ` +
        `unrealized ${sol(r.totalUnrealizedLamports)} SOL, fees ${sol(r.totalFeesLamports)} SOL`,
    );
    for (const d of r.details) {
      console.log(
        `     entry ${d.entryPrice.toExponential(3)} @${d.entryTime} -> ` +
          `exit ${d.exitPrice.toExponential(3)} @${d.exitTime} = ${sol(d.pnlLamports)} SOL`,
      );
    }
  }

  const winRate = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0;
  console.log("\n=== Summary ===");
  console.log(`trades:       ${totalTrades} (${totalWins}W / ${totalLosses}L)`);
  console.log(`win rate:     ${winRate.toFixed(2)}%`);
  console.log(`realized:     ${sol(realized)} SOL`);
  console.log(`unrealized:   ${sol(unrealized)} SOL`);
  console.log(`fees:         ${sol(fees)} SOL`);
  console.log(
    `net PnL:      ${sol(realized + unrealized)} SOL (after fees)`,
  );
}

main().catch((e) => {
  console.error("[backtest] fatal:", e?.message ?? e);
  process.exit(1);
});
