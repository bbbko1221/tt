import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRoundTrips } from "../src/backtest-cli";

/** Minimal trade factory (price is irrelevant to pairing). */
function t(sig: string, mint: string, isBuy: boolean, blockTime: number) {
  return { sig, mint, isBuy, blockTime, price: 0 };
}

test("roundtrip: pairs each buy with the next sell on the same mint", () => {
  const trips = buildRoundTrips([
    t("b1", "M1", true, 100),
    t("s1", "M1", false, 110),
    t("b2", "M1", true, 120),
    t("s2", "M1", false, 130),
  ]);
  assert.deepEqual(
    trips.map((x) => [x.mint, x.buySig, x.sellSig]),
    [
      ["M1", "b1", "s1"],
      ["M1", "b2", "s2"],
    ],
  );
});

test("roundtrip: ignores sells without a preceding buy", () => {
  const trips = buildRoundTrips([
    t("s0", "M1", false, 90),
    t("b1", "M1", true, 100),
    t("s1", "M1", false, 110),
  ]);
  assert.equal(trips.length, 1);
  assert.equal(trips[0].buySig, "b1");
  assert.equal(trips[0].sellSig, "s1");
});

test("roundtrip: leaves an open buy unpaired", () => {
  const trips = buildRoundTrips([t("b1", "M1", true, 100)]);
  assert.equal(trips.length, 0);
});

test("roundtrip: separates mints and orders chronologically", () => {
  const trips = buildRoundTrips([
    t("b2", "M2", true, 300),
    t("b1", "M1", true, 100),
    t("s2", "M2", false, 310),
    t("s1", "M1", false, 110),
  ]);
  const byMint = Object.fromEntries(
    trips.map((x) => [x.mint, x.buySig + ">" + x.sellSig]),
  );
  assert.deepEqual(byMint, { M1: "b1>s1", M2: "b2>s2" });
});

test("roundtrip: ignores empty mints", () => {
  const trips = buildRoundTrips([
    t("b1", "", true, 100),
    t("s1", "", false, 110),
  ]);
  assert.equal(trips.length, 0);
});