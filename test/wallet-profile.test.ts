import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseProfileInput,
  verdictOf,
  collectWalletActivity,
  type WalletActivity,
} from "../src/wallet-profile";

const WALLET = "9BMzTpSo4URse1oN666pmexhdjpU1vA5p7LtroCFQdLU";
const OTHER = "5YRgrP3mjGzrzirYYN5HAQH19cTYREYwGxW6XRJQUzij";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

// ── parseProfileInput ──────────────────────────────────────────────────────
test("profile: parses a bare wallet address", () => {
  assert.deepEqual(parseProfileInput(WALLET), { kind: "wallet", value: WALLET });
});

test("profile: parses a wallet profile URL", () => {
  assert.deepEqual(parseProfileInput(`https://pump.fun/profile/${WALLET}`), {
    kind: "wallet",
    value: WALLET,
  });
});

test("profile: parses a UUID profile URL", () => {
  assert.deepEqual(
    parseProfileInput("https://pump.fun/profile/33b4317c-3a2f-4027-be28-34fe8db86494"),
    { kind: "uuid", value: "33b4317c-3a2f-4027-be28-34fe8db86494" },
  );
});

// ── verdictOf ──────────────────────────────────────────────────────────────
function act(over: Partial<WalletActivity>): WalletActivity {
  return {
    scanned: 0,
    signedPumpTxs: 0,
    tradeEvents: 0,
    asUser: 0,
    asCreator: 0,
    mints: [],
    instructions: {},
    ...over,
  };
}

test("profile: asUser > 0 is copyable", () => {
  assert.equal(verdictOf(act({ asUser: 3 })).verdict, "copyable");
});

test("profile: creator-only when only asCreator > 0", () => {
  assert.equal(verdictOf(act({ asCreator: 2 })).verdict, "creator-only");
});

test("profile: not-a-trader when neither user nor creator", () => {
  assert.equal(verdictOf(act({})).verdict, "not-a-trader");
});

// ── collectWalletActivity ──────────────────────────────────────────────────
test("profile: aggregates signer/user/creator/instruction stats", async () => {
  const txs: Record<string, any> = {
    s1: {
      meta: { logMessages: [PUMP, "Program log: Instruction: BuyExactQuoteInV3"] },
    },
    s2: {
      meta: { logMessages: [PUMP, "Program log: Instruction: SellV3"] },
    },
    s3: {
      meta: { logMessages: ["Program log: Instruction: Unrelated"] }, // no PUMP
    },
  };
  const decode = (tx: any) => {
    const has = tx.meta.logMessages.includes(PUMP);
    if (!has) return [];
    return [
      {
        mint: has ? "Mint111" : "Mint222",
        user: WALLET,
        creator: OTHER,
      },
    ];
  };
  const inspect = (tx: any) => ({
    signers: tx.meta.logMessages.includes(PUMP) ? [WALLET] : [],
    instructions: tx.meta.logMessages
      .filter((l: string) => l.startsWith("Program log: Instruction:"))
      .map((l: string) => l.replace("Program log: Instruction:", "").trim()),
  });

  const a = await collectWalletActivity(
    WALLET,
    ["s1", "s2", "s3"],
    async (sig) => txs[sig] ?? null,
    decode,
    inspect,
  );

  assert.equal(a.scanned, 3);
  assert.equal(a.signedPumpTxs, 2); // s1, s2 (s3 has no PUMP log)
  assert.equal(a.tradeEvents, 2);
  assert.equal(a.asUser, 2);
  assert.equal(a.asCreator, 0);
  assert.deepEqual(a.mints, ["Mint111"]);
  assert.equal(a.instructions["BuyExactQuoteInV3"], 1);
  assert.equal(a.instructions["SellV3"], 1);
  // s3 is skipped entirely because it does not touch the pump.fun program.
  assert.equal(a.instructions["Unrelated"], undefined);
  assert.equal(verdictOf(a).verdict, "copyable");
});

test("profile: a wallet that never appears as user/creator is not copyable", async () => {
  const tx = { meta: { logMessages: [PUMP, "Program log: Instruction: DistributeFeeToHolders"] } };
  const a = await collectWalletActivity(
    WALLET,
    ["x"],
    async () => tx,
    () => [{ mint: "M1", user: OTHER, creator: OTHER }],
    () => ({ signers: [OTHER], instructions: ["DistributeFeeToHolders"] }),
  );
  assert.equal(a.asUser, 0);
  assert.equal(a.asCreator, 0);
  assert.equal(verdictOf(a).verdict, "not-a-trader");
});
