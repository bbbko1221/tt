import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pickFillSig,
  selectCandidatesFromPages,
  pnlFromFills,
} from "../src/event-fill";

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

test("event-fill: pagination keeps the earliest at/after target, not the newest", () => {
  // Page 1 = newest; page 2 crosses the target. The old bug returned page 1
  // (far-future prices); the fix must return the earliest >= target (100).
  const pages = [
    [
      { signature: "t120", blockTime: 120 },
      { signature: "t110", blockTime: 110 },
    ],
    [
      { signature: "t105", blockTime: 105 },
      { signature: "t100", blockTime: 100 },
      { signature: "t095", blockTime: 95 },
    ],
  ];
  const picked = selectCandidatesFromPages(pages, 100, 3).map((s) => s.blockTime);
  assert.deepEqual(picked, [100, 105, 110]);
});

test("event-fill: pagination respects maxCandidates", () => {
  const pages = [
    [
      { signature: "t140", blockTime: 140 },
      { signature: "t130", blockTime: 130 },
    ],
    [
      { signature: "t120", blockTime: 120 },
      { signature: "t090", blockTime: 90 },
    ],
  ];
  const picked = selectCandidatesFromPages(pages, 100, 1).map((s) => s.blockTime);
  assert.deepEqual(picked, [120]);
});

test("event-fill: pagination ignores errored/null and stops at the crossing page", () => {
  const pages = [
    [
      { signature: "err", blockTime: 130, err: {} },
      { signature: "null", blockTime: null },
      { signature: "ok", blockTime: 120 },
    ],
    [
      { signature: "cross", blockTime: 90 },
      { signature: "after", blockTime: 200 },
    ],
    // Would be the earliest if we kept paginating; must be ignored after cross.
    [{ signature: "earlier", blockTime: 101 }],
  ];
  const picked = selectCandidatesFromPages(pages, 100, 3).map((s) => s.signature);
  assert.deepEqual(picked, ["ok", "after"]);
  assert.ok(!picked.includes("earlier"));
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