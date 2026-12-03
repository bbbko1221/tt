import { test } from "node:test";
import assert from "node:assert/strict";
import { realizeFifo, type FifoTrade } from "../src/fifo";

const MINT = "M1";

function t(
  sig: string,
  isBuy: boolean,
  blockTime: number,
  price: number,
  size: bigint,
  preTok = 0n,
  multiMint = false,
): FifoTrade {
  return { mint: MINT, sig, isBuy, blockTime, price, size, preTok, multiMint };
}

const base = {
  latencySeconds: 0,
  allocationLamports: 1_000_000n,
  feeBps: 0,
  tipLamports: 0n,
  rentLamports: 0n,
};

// 1. token->token swap (multi-mint) is excluded, no round-trip formed.
test("fifo: multi-mint buy is excluded", () => {
  const r = realizeFifo(
    [t("b", true, 100, 2, 686n, 0n, true), t("s", false, 200, 4, 686n)],
    base,
  );
  assert.equal(r.realizations.length, 0);
  assert.equal(r.excludedMultiMint, 1);
  assert.equal(r.openLots, 0);
});

// 2. partial sell realises prorated PnL and leaves the rest open.
test("fifo: partial sell is prorated and leaves the remainder open", () => {
  const r = realizeFifo(
    [t("b", true, 100, 2, 686n), t("s", false, 200, 4, 106n)],
    base,
  );
  assert.equal(r.realizations.length, 1);
  const x = r.realizations[0];
  assert.equal(x.buySig, "b");
  assert.equal(x.sellSig, "s");
  assert.ok(Math.abs(x.fraction - 106 / 686) < 1e-12);
  // cost = 1e6*frac; pnl at latency 0 = cost (price doubles)
  assert.equal(x.pnlLamports, BigInt(Math.round(1_000_000 * (106 / 686))));
  assert.equal(r.openLots, 1);
});

// 3. a non-zero pre-balance on the first buy => pre-existing position, excluded.
test("fifo: first buy with preTok > 0 marks the mint pre-existing", () => {
  const r = realizeFifo(
    [t("b", true, 100, 2, 686n, 500n), t("s", false, 200, 4, 686n)],
    base,
  );
  assert.deepEqual(r.preexistingMints, [MINT]);
  assert.equal(r.realizations.length, 0);
});

// 4. a sell as the first observed trade also implies a pre-existing position.
test("fifo: first trade being a sell marks the mint pre-existing", () => {
  const r = realizeFifo([t("s", false, 200, 4, 100n)], base);
  assert.deepEqual(r.preexistingMints, [MINT]);
  assert.equal(r.realizations.length, 0);
});

// 5. FIFO order across two lots.
test("fifo: consumes the oldest lot first", () => {
  const r = realizeFifo(
    [
      t("b1", true, 100, 2, 100n),
      t("b2", true, 200, 3, 100n),
      t("s", false, 300, 5, 200n),
    ],
    base,
  );
  assert.equal(r.realizations.length, 2);
  assert.equal(r.realizations[0].buySig, "b1");
  assert.equal(r.realizations[1].buySig, "b2");
  assert.equal(r.realizations[0].pnlLamports, 1_500_000n); // cost 1e6 -> 2.5e6
  assert.equal(r.realizations[1].pnlLamports, 666_667n); // 1.6667e6 - 1e6
  assert.equal(r.openLots, 0);
});

// 6. latency >= duration => portion is not copyable (skipped, lot consumed).
test("fifo: latency >= duration skips the portion but consumes the lot", () => {
  const r = realizeFifo(
    [t("b", true, 100, 2, 100n), t("s", false, 105, 4, 100n)],
    { ...base, latencySeconds: 10 },
  );
  assert.equal(r.realizations.length, 0);
  assert.equal(r.skippedStale, 1);
  assert.equal(r.openLots, 0);
});

// 7. a token->token sell is excluded and does not close the lot.
test("fifo: multi-mint sell is excluded and leaves the lot open", () => {
  const r = realizeFifo(
    [t("b", true, 100, 2, 100n), t("s", false, 200, 4, 50n, 0n, true)],
    base,
  );
  assert.equal(r.excludedMultiMint, 1);
  assert.equal(r.realizations.length, 0);
  assert.equal(r.openLots, 1);
});

// 8. unmatched sell (no lot) is ignored.
test("fifo: sell with no matching lot is ignored", () => {
  const r = realizeFifo([t("b", true, 100, 2, 10n), t("s", false, 200, 4, 100n)], base);
  assert.equal(r.realizations.length, 1);
  assert.equal(r.realizations[0].fraction, 1);
  assert.equal(r.openLots, 0);
});