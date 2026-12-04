/**
 * Find the executor wallet(s) behind a pump.fun profile.
 *
 * Usage:
 *   npm run discover:executors -- <wallet | pump.fun profile URL> [limit]
 *
 * Prints the wallets that actually appear as TradeEvent.user in the profile's
 * pump.fun transactions, ranked. Use the top one with `profile:wallet` then
 * `backtest:creator`.
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

if (!process.env.PRIVATE_KEY) {
  const t = Keypair.generate();
  process.env.PRIVATE_KEY = bs58.encode(t.secretKey);
  process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
}
const { fetchTransactionJson } = require("./rpc");
const { decodeTradeEvents } = require("./signalEngine");
const { parseProfileInput, resolveProfileUuid } = require("./wallet-profile");
const { summarizeExecutors, bestExecutor } = require("./executor-discovery");

const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

async function main() {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: npm run discover:executors -- <wallet | profile URL> [limit]");
    process.exitCode = 1;
    return;
  }
  const limit = Number(process.argv[3] ?? 300);

  let wallet = input;
  const parsed = parseProfileInput(input);
  wallet = parsed.value;
  if (parsed.kind === "uuid") {
    console.log(`[executors] resolving UUID ${wallet} …`);
    const resolved = await resolveProfileUuid(wallet);
    if (!resolved) {
      console.error("[executors] could not resolve UUID");
      process.exitCode = 1;
      return;
    }
    wallet = resolved;
  }
  console.log(`[executors] profile wallet=${wallet}`);

  const conn = new Connection(RPC, "confirmed");
  const sigs = await conn.getSignaturesForAddress(new PublicKey(wallet), { limit });
  console.log(`[executors] scanning ${sigs.length} signatures …`);

  const records: { signers: string[]; users: string[] }[] = [];
  let pumpTxs = 0;
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await fetchTransactionJson(s.signature).catch(() => null);
    if (!tx) continue;
    const logs: string[] = tx?.meta?.logMessages ?? [];
    if (!logs.some((l) => l.includes(PUMP))) continue;
    pumpTxs++;
    const evs = decodeTradeEvents(tx);
    if (evs.length === 0) continue;
    const keys: string[] = (tx?.transaction?.message?.accountKeys ?? []).map((k: any) =>
      typeof k === "string" ? k : k.pubkey,
    );
    const n = tx?.transaction?.message?.header?.numRequiredSignatures ?? 1;
    records.push({
      signers: keys.slice(0, n),
      users: evs.map((e: any) => e.user).filter(Boolean),
    });
    await new Promise((r) => setTimeout(r, 50));
  }

  const summary = summarizeExecutors(records);
  console.log(`\npump txs: ${pumpTxs} | txs with trade events: ${records.length}`);
  console.log("\nExecutors (TradeEvent.user), ranked:");
  for (const r of summary.users.slice(0, 10)) {
    console.log(`  ${r.count.toString().padStart(4)}  ${r.wallet}`);
  }
  console.log("\nSigners, ranked:");
  for (const r of summary.signers.slice(0, 10)) {
    console.log(`  ${r.count.toString().padStart(4)}  ${r.wallet}`);
  }

  const best = bestExecutor(summary);
  if (best) {
    console.log("\n=== Next steps ===");
    console.log(`Vet:      npm run profile:wallet -- ${best.wallet}`);
    console.log(`Backtest: npm run backtest:creator -- ${best.wallet} 10 0.02`);
  } else {
    console.log("\nNo trade user found; this profile is not an executor-copyable trader.");
  }
}

main().catch((e) => {
  console.error("[executors] fatal:", e?.message ?? e);
  process.exitCode = 1;
});