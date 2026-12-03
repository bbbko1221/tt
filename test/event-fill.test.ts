import { test } from "node:test";
import assert from "node:assert/strict";
import { pickFillSig, pnlFromFills } from "../src/event-fill";

test("event-fill: picks the earliest signature at/after target", () => {
  const sigs = [
    { signature: "late", blockTime: 120 },
    { signature: "early", blockTime: 105 },
    { signature: "before", blockTime: 90 },
    { signature: "error", blockTime: 100, err: {} },
    { signature: "no-time", blockTime: null },
  ];
  assert.equal(pickFillSig(sigs, 100), "early");
});

test("event-fill: no candidate at/after target => null", () => {
  assert.equal(pickFillSig([{ signature: "a", blockTime: 90 }], 100), null);
  assert.equal(pickFillSig([], 100), null);
});

test("event-fill: ignores errored/null signatures", () => {
  const sigs = [
    { signature: "err", blockTime: 101, err: { x: 1 } },
    { signature: "ok", blockTime: 110 },
  ];
  assert.equal(pickFillSig(sigs, 100), "ok");
});

test("event-fill: pnlFromFills full close at doubled price", () => {
  const r = pnlFromFills({
    entryPrice: 2,
    exitPrice: 4,
    fraction: 1,
    allocationLamports: 1_000_000n,
    feeBps: 0,
    tipLamports: 0n,
    rentLamports: 0n,
  })!;
  // cost 1e6 -> 5e5 tokens -> gross 2e6 -> pnl 1e6
  assert.equal(r.pnlLamports, 1_000_000n);
  assert.equal(r.feesLamports, 0n);
});

test("event-fill: pnlFromFills prorates the allocation by fraction", () => {
  const r = pnlFromFills({
    entryPrice: 2,
    exitPrice: 4,
    fraction: 0.5,
    allocationLamports: 1_000_000n,
    feeBps: 0,
    tipLamports: 0n,
    rentLamports: 0n,
  })!;
  // cost 5e5 -> 2.5e5 tokens -> gross 1e6 -> pnl 5e5
  assert.equal(r.pnlLamports, 500_000n);
});

test("event-fill: pnlFromFills rejects invalid prices/fraction", () => {
  const base = {
    entryPrice: 2,
    exitPrice: 4,
    fraction: 1,
    allocationLamports: 1_000_000n,
  };
  assert.equal(pnlFromFills({ ...base, entryPrice: 0 }), null);
  assert.equal(pnlFromFills({ ...base, exitPrice: 0 }), null);
  assert.equal(pnlFromFills({ ...base, fraction: 0 }), null);
});

test("event-fill: fees reduce PnL relative to the fee-free case", () => {
  const free = pnlFromFills({
    entryPrice: 2,
    exitPrice: 4,
    fraction: 1,
    allocationLamports: 1_000_000n,
    feeBps: 0,
    tipLamports: 0n,
    rentLamports: 0n,
  })!;
  const withFees = pnlFromFills({
    entryPrice: 2,
    exitPrice: 4,
    fraction: 1,
    allocationLamports: 1_000_000n,
    feeBps: 100,
    tipLamports: 100_000n,
    rentLamports: 2_100_000n,
  })!;
  assert.ok(withFees.pnlLamports < free.pnlLamports);
});