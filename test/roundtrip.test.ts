import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoundTrips } from "../src/backtest-cli";

test("roundtrip: pairs each buy with the next sell on the same mint", () => {
  const trips = buildRoundTrips([
    { sig: "b1", mint: "M1", isBuy: true, blockTime: 100 },
    { sig: "s1", mint: "M1", isBuy: false, blockTime: 110 },
    { sig: "b2", mint: "M1", isBuy: true, blockTime: 120 },
    { sig: "s2", mint: "M1", isBuy: false, blockTime: 130 },
  ]);
  assert.deepEqual(
    trips.map((t) => [t.mint, t.buySig, t.sellSig]),
    [
      ["M1", "b1", "s1"],
      ["M1", "b2", "s2"],
    ],
  );
});

test("roundtrip: ignores sells without a preceding buy", () => {
  const trips = buildRoundTrips([
    { sig: "s0", mint: "M1", isBuy: false, blockTime: 90 },
    { sig: "b1", mint: "M1", isBuy: true, blockTime: 100 },
    { sig: "s1", mint: "M1", isBuy: false, blockTime: 110 },
  ]);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].buySig, "b1");
  assert.equal(trips[0].sellSig, "s1");
});

test("roundtrip: leaves an open buy unpaired", () => {
  const trips = buildRoundTrips([
    { sig: "b1", mint: "M1", isBuy: true, blockTime: 100 },
  ]);
  assert.equal(trips.length, 0);
});

test("roundtrip: separates mints and orders chronologically", () => {
  const trips = buildRoundTrips([
    { sig: "b2", mint: "M2", isBuy: true, blockTime: 300 },
    { sig: "b1", mint: "M1", isBuy: true, blockTime: 100 },
    { sig: "s2", mint: "M2", isBuy: false, blockTime: 310 },
    { sig: "s1", mint: "M1", isBuy: false, blockTime: 110 },
  ]);
  const byMint = Object.fromEntries(trips.map((t) => [t.mint, t.buySig + ">" + t.sellSig]));
  assert.deepEqual(byMint, { M1: "b1>s1", M2: "b2>s2" });
});

test("roundtrip: ignores empty mints", () => {
  const trips = buildRoundTrips([
    { sig: "b1", mint: "", isBuy: true, blockTime: 100 },
    { sig: "s1", mint: "", isBuy: false, blockTime: 110 },
  ]);
  assert.equal(trips.length, 0);
});