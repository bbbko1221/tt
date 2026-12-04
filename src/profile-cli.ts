/**
 * Vet a copy-trading candidate before adding it.
 *
 * Usage:
 *   npm run profile:wallet -- <wallet | pump.fun/profile/... URL>
 *
 * Prints whether the wallet is copyable by the current engine (it must appear
 * as the signed `TradeEvent.user` on the pump.fun bonding curve).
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
const {
  parseProfileInput,
  resolveProfileUuid,
  collectWalletActivity,
  verdictOf,
} = require("./wallet-profile");

const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

async function main() {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: npm run profile:wallet -- <wallet | pump.fun profile URL>");
    process.exitCode = 1;
    return;
  }
  const limit = Number(process.argv[3] ?? 150);

  const parsed = parseProfileInput(input);
  let wallet = parsed.value;
  if (parsed.kind === "uuid") {
    console.log(`[profile] resolving UUID ${wallet} via pump.fun…`);
    const resolved = await resolveProfileUuid(wallet);
    if (!resolved) {
      console.error("[profile] could not resolve UUID to a Solana address");
      process.exitCode = 1;
      return;
    }
    wallet = resolved;
  }

  console.log(`[profile] wallet=${wallet}`);
  const conn = new Connection(RPC, "confirmed");
  const sigs = await conn.getSignaturesForAddress(new PublicKey(wallet), {
    limit,
  });
  console.log(`[profile] scanning ${sigs.length} recent signatures…`);

  const activity = await collectWalletActivity(
    wallet,
    sigs.filter((s) => !s.err).map((s) => s.signature),
    (sig: string) => fetchTransactionJson(sig),
    (tx: any) => decodeTradeEvents(tx),
    (tx: any) => {
      const keys: string[] = (tx?.transaction?.message?.accountKeys ?? []).map(
        (k: any) => (typeof k === "string" ? k : k.pubkey),
      );
      const n = tx?.transaction?.message?.header?.numRequiredSignatures ?? 1;
      const instructions = ((tx?.meta?.logMessages ?? []) as string[])
        .filter((l) => l.startsWith("Program log: Instruction:"))
        .map((l) => l.replace("Program log: Instruction:", "").trim());
      return { signers: keys.slice(0, n), instructions };
    },
  );

  const v = verdictOf(activity);
  console.log("\n=== Result ===");
  console.log(`verdict:          ${v.verdict}`);
  console.log(`reason:           ${v.reason}`);
  console.log(`signed pump txs:  ${activity.signedPumpTxs}`);
  console.log(`trade events:     ${activity.tradeEvents}`);
  console.log(`as TradeEvent.user:    ${activity.asUser}`);
  console.log(`as TradeEvent.creator: ${activity.asCreator}`);
  console.log(`distinct mints:   ${activity.mints.length}`);
  const topInstr = Object.entries(activity.instructions)
    .sort((a: any, b: any) => b[1] - a[1])
    .slice(0, 8);
  if (topInstr.length) {
    console.log("instructions:");
    for (const [name, n] of topInstr) console.log(`  ${n}  ${name}`);
  }
  process.exitCode = v.verdict === "copyable" ? 0 : 2;
}

main().catch((e) => {
  console.error("[profile] fatal:", e?.message ?? e);
  process.exitCode = 1;
});