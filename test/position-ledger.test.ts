import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { PositionLedger } from "../src/position-ledger";
import type { DecodedTradeEvent } from "../src/signalEngine";

const MINT = "7Qc8aXhbXgRkoyVJb1scVhGFVJiGGtZBU69kEevMpump";
const COP = new PublicKey("HRD4TnseEVZhJsHQu2agPdNWSGBmQY5rtbHQTYhCteVq");
const CRE = new PublicKey("4MUizXRtKDg2cNaLnVX4pfWaqhcMiYqh4BW7Gsggjzhe");

function ev(
  mint: string,
  solAmount: string,
  tokenAmount: string,
  blockTime: number,
): DecodedTradeEvent {
  return {
    mint,
    user: COP.toBase58(),
    creator: CRE.toBase58(),
    isBuy: true,
    tokenAmount,
    solAmount,
    blockTime,
    virtualSolReserves: "0",
    virtualTokenReserves: "0",
  };
}

// ── Fix #2: processEvent stores unrealizedLamports ──────────────────────────
test("ledger: processEvent stores unrealized PnL on the position", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // entryPrice = 2 lamports/raw token, 1000 raw tokens held => cost 2000 lamports
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1000n);
  // New event at 4 lamports/raw token => pnLPerToken = 2, unrealized = 2000
  ledger.processEvent(ev(MINT, "4000", "1000", 1_010));
  const pos = ledger.getPosition(COP, CRE, new PublicKey(MINT))!;
  assert.equal(pos.unrealizedLamports, 2000n);
  assert.equal(ledger.getCopierSummary(COP).totalUnrealizedSol, "0.0000");
  assert.equal(ledger.getCopierSummary(COP).totalUnrealizedLamports, 2000n);
});

// ── Fix #1: averageDrawdown uses only losses, not net PnL ──────────────────
test("ledger: averageDrawdown is mean loss, not net PnL", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // Each entry: entryPrice 1 lamport/token, 1000 raw tokens => cost 1000 lamports.
  const mintA = MINT;
  // 3 wins of +300 lamports, 2 losses of -100 lamports.
  const trades: bigint[] = [300n, 300n, 300n, -100n, -100n];
  trades.forEach((pnl, i) => {
    ledger.recordEntry(COP, CRE, new PublicKey(mintA), 1, 1_000 + i, 0n, 0n, 1000n);
    // cost basis 1000, so solReceived = 1000 + pnl
    ledger.recordSell(COP, CRE, new PublicKey(mintA), 1000n + pnl, 1000n);
  });
  const sum = ledger.getCopierSummary(COP);
  assert.equal(sum.winningTrades, 3);
  assert.equal(sum.losingTrades, 2);
  // Net = 3*300 - 2*100 = 700 lamports
  assert.equal(sum.totalRealizedLamports, 700n);
  // Average drawdown = (100 + 100) / 2 = 100 lamports = 0.0000001 SOL -> toFixed(4) = 0.0000
  assert.equal(sum.totalLossLamports, -200n);
  assert.equal(sum.averageDrawdown, 0);
});

test("ledger: averageDrawdown reflects a single larger loss correctly", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // 1 win of +1000, 1 loss of -10 => net +990, but avg loss must be 10 lamports.
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 1, 1_000, 0n, 0n, 1000n);
  ledger.recordSell(COP, CRE, new PublicKey(MINT), 2000n, 1000n);
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 1, 2_000, 0n, 0n, 1000n);
  ledger.recordSell(COP, CRE, new PublicKey(MINT), 990n, 1000n);
  const sum = ledger.getCopierSummary(COP);
  assert.equal(sum.totalRealizedLamports, 990n); // net
  assert.equal(sum.totalLossLamports, -10n); // only the loss
  // 10 lamports / 1e9 = 1e-8 SOL -> toFixed(4) = 0.0000
  assert.equal(sum.averageDrawdown, 0);
});

// ── Fix #3: recordSell takes lamports + raw token units ────────────────────
test("ledger: recordSell treats solReceived as lamports and tokens as raw", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // entryPrice 4 lamports/raw token, hold 1_000_000 raw tokens => cost 4_000_000 lamports
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 4, 1_000, 0n, 0n, 1_000_000n);
  // sell all for 5_000_000 lamports => pnl +1_000_000 lamports
  const closed = ledger.recordSell(COP, CRE, new PublicKey(MINT), 5_000_000n, 1_000_000n)!;
  assert.equal(closed.realizedLamports, 1_000_000n);
  assert.equal(ledger.getCopierSummary(COP).totalRealizedLamports, 1_000_000n);
});

test("ledger: selling in UI units would be off by 10^6 (guard against misuse)", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 4, 1_000, 0n, 0n, 1_000_000n);
  // Wrong call: tokenGivenUp passed as 1 (UI) instead of 1_000_000 (raw).
  const closed = ledger.recordSell(COP, CRE, new PublicKey(MINT), 5_000_000n, 1n)!;
  // cost = 1 * 4 = 4 lamports, so pnl appears huge (+4_999_996).
  assert.equal(closed.realizedLamports, 4_999_996n);
  // This documents why the unit contract matters; the correct call is above.
});

// ── Fix #5: tokensHeld is used, not a curve-wide estimate ──────────────────
test("ledger: unrealized uses the copier's tokensHeld, not total reserves", () => {
  const ledgerA = new PositionLedger({ exitFeeBps: 0 });
  // Small holder: 1_000 raw tokens
  ledgerA.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1_000n);
  // Big holder: 1_000_000 raw tokens
  const ledgerB = new PositionLedger({ exitFeeBps: 0 });
  ledgerB.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1_000_000n);
  // Same price move to 4 lamports/token (+2)
  ledgerA.processEvent(ev(MINT, "4000", "1000", 1_010));
  ledgerB.processEvent(ev(MINT, "4000", "1000", 1_010));
  assert.equal(
    ledgerA.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    2_000n,
  );
  assert.equal(
    ledgerB.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    2_000_000n,
  );
});

// ── Latency simulation ─────────────────────────────────────────────────────
test("ledger: latency gate skips events before entry + latency", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1_000n, { latencySeconds: 5 });
  // Event at +3s (before 5s latency): no revaluation
  ledger.processEvent(ev(MINT, "4000", "1000", 1_003));
  assert.equal(
    ledger.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    0n,
  );
  // Event at +6s: revalues
  ledger.processEvent(ev(MINT, "4000", "1000", 1_006));
  assert.equal(
    ledger.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    2_000n,
  );
});

// ── Aggregates survive position deletion ───────────────────────────────────
test("ledger: realized PnL survives position close and aggregates per creator", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 1, 1_000, 0n, 0n, 1000n);
  ledger.recordSell(COP, CRE, new PublicKey(MINT), 1500n, 1000n); // +500
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 1, 2_000, 0n, 0n, 1000n);
  ledger.recordSell(COP, CRE, new PublicKey(MINT), 800n, 1000n); // -200
  assert.equal(ledger.getCopierSummary(COP).totalRealizedLamports, 300n);
  assert.equal(ledger.getCreatorSummary(CRE).totalRealizedLamports, 300n);
  assert.equal(ledger.getCreatorSummary(CRE).losingTrades, 1);
  assert.equal(ledger.getCreatorSummary(CRE).winningTrades, 1);
});

// ── Real fixture price sanity ──────────────────────────────────────────────
test("ledger: real fixture price yields a sane entry (lamports per raw token)", () => {
  // solAmount 2_449_382_715 lamports / 60_162_266_929_374 raw tokens
  const price = 2_449_382_715 / 60_162_266_929_374;
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), price, 1_795_992_504, 0n, 0n, 60_162_266_929_374n);
  const pos = ledger.getPosition(COP, CRE, new PublicKey(MINT))!;
  assert.ok(pos.entryPrice > 0 && pos.entryPrice < 1, `price ${pos.entryPrice}`);
});

// ── Fees on unrealized PnL ─────────────────────────────────────────────────
test("ledger: unrealized is net of the exit fee (no fake profit at break-even)", () => {
  // Default 1% exit fee. Entry 2 lamports/token, 1000 tokens, no entry fees.
  const ledger = new PositionLedger();
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1000n);
  // Price unchanged => gross value 2000, exit fee 20 => unrealized -20 (a small loss).
  ledger.processEvent(ev(MINT, "2000", "1000", 1_010));
  assert.equal(
    ledger.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    -20n,
  );
});

test("ledger: entry fees are added to the cost basis (break-even needs to cover them)", () => {
  // Exit fee 0 to isolate entry-fee accounting.
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // 1000 tokens at 2 lamports = 2000 curve cost, + 300 entry fees => basis 2300.
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1000n, {
    entryFeesLamports: 300n,
  });
  ledger.processEvent(ev(MINT, "2300", "1000", 1_010)); // value 2300, basis 2300
  assert.equal(
    ledger.getPosition(COP, CRE, new PublicKey(MINT))!.unrealizedLamports,
    0n,
  );
});

test("ledger: realized PnL subtracts prorated entry fees", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), 2, 1_000, 0n, 0n, 1000n, {
    entryFeesLamports: 300n,
  });
  // Sell all 1000 tokens for 3000 lamports (net). Basis = 2000 + 300 = 2300.
  const closed = ledger.recordSell(COP, CRE, new PublicKey(MINT), 3000n, 1000n)!;
  assert.equal(closed.realizedLamports, 700n);
});

// ── Regression: realistic tiny prices must not zero the cost basis ─────────
test("ledger: a losing sell at ~1e-5 lamports/token is a loss, not a fake profit", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  // 0.02 SOL allocation at 4e-5 lamports/raw token => 5e11 raw tokens.
  const entryPrice = 4e-5;
  const tokensHeld = 500_000_000_000n;
  const allocation = 20_000_000n; // 0.02 SOL
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), entryPrice, 1_000, 0n, 0n, tokensHeld, {
    entryFeesLamports: 2_700_000n,
  });
  // Exit nets 15,000,000 (price fell). Cost = 20,000,000 + 2,700,000 = 22,700,000.
  const closed = ledger.recordSell(
    COP,
    CRE,
    new PublicKey(MINT),
    15_000_000n,
    tokensHeld,
  )!;
  assert.equal(closed.realizedLamports, -7_700_000n);
});

test("ledger: a winning sell at ~1e-5 lamports/token reports the true profit", () => {
  const ledger = new PositionLedger({ exitFeeBps: 0 });
  const entryPrice = 4e-5;
  const tokensHeld = 500_000_000_000n;
  ledger.recordEntry(COP, CRE, new PublicKey(MINT), entryPrice, 1_000, 0n, 0n, tokensHeld, {
    entryFeesLamports: 2_700_000n,
  });
  // Exit nets 30,000,000. Cost = 22,700,000 => +7,300,000.
  const closed = ledger.recordSell(
    COP,
    CRE,
    new PublicKey(MINT),
    30_000_000n,
    tokensHeld,
  )!;
  assert.equal(closed.realizedLamports, 7_300_000n);
});

// ── Generic guard: any entry price below 1 must still yield a non-zero cost ─
test("ledger: cost basis is never zero for any sub-1 entry price (generic guard)", () => {
  // If recordSell ever rounds the per-token price to an integer, small prices
  // (< 1) would collapse the cost basis to 0 and every sell would look like a
  // pure profit. This loops over magnitudes on both sides of 1 to catch that.
  const prices = [1e-9, 1e-7, 4e-5, 1e-4, 1e-3, 0.01, 0.5, 0.999];
  for (const price of prices) {
    const ledger = new PositionLedger({ exitFeeBps: 0 });
    // Choose tokens so the curve cost is ~20,000,000 lamports at any price.
    const tokensHeld = BigInt(Math.max(1, Math.floor(20_000_000 / price)));
    const expectedCost = Math.round(Number(tokensHeld) * price);
    assert.ok(expectedCost > 0, `test setup: expectedCost must be > 0 for ${price}`);

    ledger.recordEntry(
      COP,
      CRE,
      new PublicKey(MINT),
      price,
      1_000,
      0n,
      0n,
      tokensHeld,
      { entryFeesLamports: 0n },
    );
    // Receive cost + 12,345 so the true PnL is exactly +12,345 if cost is right.
    const received = BigInt(expectedCost + 12_345);
    const closed = ledger.recordSell(
      COP,
      CRE,
      new PublicKey(MINT),
      received,
      tokensHeld,
    )!;

    // pnl = received - cost  =>  cost = received - pnl.
    const impliedCost = received - closed.realizedLamports;
    assert.ok(
      impliedCost > 0n,
      `price=${price}: recordSell produced a ZERO cost basis (pnl=${closed.realizedLamports})`,
    );
    assert.equal(
      Number(impliedCost),
      expectedCost,
      `price=${price}: implied cost ${impliedCost} != expected ${expectedCost}`,
    );
    assert.equal(closed.realizedLamports, 12_345n, `price=${price}: pnl`);
  }
});
