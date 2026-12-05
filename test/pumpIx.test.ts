import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";

// config.ts (imported by pumpIx) requires a valid keypair at import time.
if (!process.env.PRIVATE_KEY) {
  process.env.PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey);
  process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
}
const {
  buildBuyInstruction,
  buildBuyExactSolInInstruction,
  buildComputeBudgetInstructions,
  DISC,
} = require("../src/pumpIx");

const user = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const creator = Keypair.generate().publicKey;
const feeRecipient = Keypair.generate().publicKey;
const buybackFeeRecipient = Keypair.generate().publicKey;

test("pumpIx: compute budget is limit then price with correct data", () => {
  const ixs = buildComputeBudgetInstructions({
    unitLimit: 200_000,
    microLamports: 100_000,
  });
  assert.equal(ixs.length, 2);
  assert.ok(ixs[0].programId.equals(ComputeBudgetProgram.programId));
  assert.ok(ixs[1].programId.equals(ComputeBudgetProgram.programId));
  assert.equal(ixs[0].data[0], 2); // setComputeUnitLimit
  assert.equal(ixs[1].data[0], 3); // setComputeUnitPrice
  assert.equal(ixs[0].data.readUInt32LE(1), 200_000);
  assert.equal(ixs[1].data.readBigUInt64LE(1), 100_000n);
});

test("pumpIx: buy_exact_sol_in discriminator and 24-byte args", () => {
  const ix = buildBuyExactSolInInstruction({
    user,
    mint,
    spendableSolIn: 20_000_000n,
    minTokensOut: 123_456n,
    feeRecipient,
    buybackFeeRecipient,
    creator,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  assert.ok(ix.data.subarray(0, 8).equals(DISC.buyExactSolIn));
  assert.equal(ix.data.length, 24);
  assert.equal(ix.data.readBigUInt64LE(8), 20_000_000n);
  assert.equal(ix.data.readBigUInt64LE(16), 123_456n);
});

test("pumpIx: buy and buy_exact_sol_in share the exact account list", () => {
  const a = buildBuyInstruction({
    user,
    mint,
    amount: 1n,
    maxSolCost: 2n,
    feeRecipient,
    buybackFeeRecipient,
    creator,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  const b = buildBuyExactSolInInstruction({
    user,
    mint,
    spendableSolIn: 2n,
    minTokensOut: 1n,
    feeRecipient,
    buybackFeeRecipient,
    creator,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  assert.equal(a.keys.length, b.keys.length);
  for (let i = 0; i < a.keys.length; i++) {
    assert.ok(a.keys[i].pubkey.equals(b.keys[i].pubkey), `key ${i}`);
    assert.equal(a.keys[i].isSigner, b.keys[i].isSigner, `signer ${i}`);
    assert.equal(a.keys[i].isWritable, b.keys[i].isWritable, `writable ${i}`);
  }
});

test("pumpIx: token-amount buy keeps the buy discriminator", () => {
  const a = buildBuyInstruction({
    user,
    mint,
    amount: 1n,
    maxSolCost: 2n,
    feeRecipient,
    buybackFeeRecipient,
    creator,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  assert.ok(a.data.subarray(0, 8).equals(DISC.buy));
  assert.equal(a.data.length, 26); // 8 + 8 + 8 + 1 + 1
});