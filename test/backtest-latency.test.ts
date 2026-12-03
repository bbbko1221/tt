import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateMint, simulateFastRoundTrip } from "../src/backtest-latency";
import type { DecodedTradeEvent } from "../src/signalEngine";

const MINT = "7Qc8aXhbXgRkoyVJb1scVhGFVJiGGtZBU69kEevMpump";
const CREATOR = "4MUizXRtKDg2cNaLnVX4pfWaqhcMiYqh4BW7Gsggjzhe";
const OTHER = "HRD4TnseEVZhJsHQu2agPdNWSGBmQY5rtbHQTYhCteVq";

function ev(
  user: string,
  isBuy: boolean,
  price: number,
  blockTime: number,
  tokenAmount = "1000",
): DecodedTradeEvent {
  // price = sol/token; keep tokenAmount fixed for simplicity
  const sol = Math.round(price * Number(tokenAmount));
  return {
    mint: MINT,
    user,
    creator: CREATOR,
    isBuy,
    tokenAmount,
    solAmount: String(sol),
    blockTime,
    virtualSolReserves: "0",
    virtualTokenReserves: "0",
  };
}

// price path: 2 (creator buy) -> 3 -> 4 -> 5 (creator sell) -> 6
const PATH: DecodedTradeEvent[] = [
  ev(CREATOR, true, 2, 100),
  ev(OTHER, true, 3, 105),
  ev(OTHER, true, 4, 110),
  ev(CREATOR, false, 5, 120),
  ev(OTHER, true, 6, 130),
];

test("backtest: latency shifts the entry fill to the delayed price", () => {
  const r = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 10,
    allocationLamports: 1000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.equal(r.tradeCount, 1);
  assert.equal(r.wins, 1);
  // Entry at t=110 (price 4), exit at t=130 (price 6)
  assert.equal(r.details[0].entryPrice, 4);
  assert.equal(r.details[0].exitPrice, 6);
  // tokens = 1000 / 4 = 250; gross = 250*6 = 1500; exit fee 15 -> net 1485
  // basis = 250*4 + entry fee 10 = 1010 -> pnl = 475
  assert.equal(r.totalRealizedLamports, 475n);
});

test("backtest: latency 0 fills at the creator price", () => {
  const r = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.equal(r.details[0].entryPrice, 2);
  assert.equal(r.details[0].exitPrice, 5);
  // tokens = 500; gross = 500*5 = 2500; exit fee 25 -> net 2475
  // basis = 500*2 + 10 = 1010 -> pnl = 1465
  assert.equal(r.totalRealizedLamports, 1465n);
});

test("backtest: higher latency produces a worse fill than a fast one", () => {
  const fast = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1_000_000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  const slow = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 10,
    allocationLamports: 1_000_000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.ok(
    slow.totalRealizedLamports < fast.totalRealizedLamports,
    `slow ${slow.totalRealizedLamports} should be < fast ${fast.totalRealizedLamports}`,
  );
});

test("backtest: fees are counted (entry + exit)", () => {
  const r = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  // entry fee 10 + exit fee 25 = 35
  assert.equal(r.totalFeesLamports, 35n);
});

test("backtest: open position with no creator sell is valued unrealized", () => {
  const events = [ev(CREATOR, true, 2, 100), ev(OTHER, true, 4, 110)];
  const r = simulateMint({
    events,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.equal(r.tradeCount, 0);
  // tokens = 500, value at 4 = 2000, exit fee 20, basis 1000+10 = 1010 -> 970
  assert.equal(r.totalUnrealizedLamports, 970n);
});

test("backtest: no fill event after latency skips the trade", () => {
  const events = [ev(CREATOR, true, 2, 100), ev(OTHER, true, 3, 101)];
  const r = simulateMint({
    events,
    creator: CREATOR,
    latencySeconds: 10, // no event at >= 110
    allocationLamports: 1000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.equal(r.tradeCount, 0);
  assert.equal(r.totalRealizedLamports, 0n);
  assert.equal(r.totalUnrealizedLamports, 0n);
});

test("backtest: ignores other users' buys/sells for position transitions", () => {
  // Only OTHER activity, no creator trade -> no position.
  const events = [ev(OTHER, true, 2, 100), ev(OTHER, false, 3, 110)];
  const r = simulateMint({
    events,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1000n,
  });
  assert.equal(r.tradeCount, 0);
});

// ── Fast (cache-only) latency model ────────────────────────────────────────
const fastBase = {
  trip: { buyPrice: 2, sellPrice: 4, buyTime: 1_000, sellTime: 1_010 },
  allocationLamports: 20_000_000n,
  feeBps: 0,
  tipLamports: 0n,
  rentLamports: 0n,
};

test("fast: latency 0 enters at the buy price", () => {
  const r = simulateFastRoundTrip({ ...fastBase, latencySeconds: 0 })!;
  assert.equal(r.entryPrice, 2);
  assert.equal(r.exitPrice, 4);
  // tokens = 10,000,000; gross = 40,000,000; cost = 20,000,000 => +20,000,000
  assert.equal(r.pnlLamports, 20_000_000n);
});

test("fast: latency 5s on a 10s round-trip interpolates the entry to 3", () => {
  const r = simulateFastRoundTrip({ ...fastBase, latencySeconds: 5 })!;
  assert.equal(r.entryPrice, 3);
  // tokens = 6,666,666.67; gross = 26,666,666.67; pnl = 6,666,666.67
  assert.equal(r.pnlLamports, 6_666_667n);
});

test("fast: latency >= duration is not copyable (null, no synthetic loss)", () => {
  for (const latency of [10, 20]) {
    assert.equal(
      simulateFastRoundTrip({ ...fastBase, latencySeconds: latency }),
      null,
      `latency=${latency} must not produce a trade`,
    );
  }
});

test("fast: latency just below duration still interpolates", () => {
  const r = simulateFastRoundTrip({ ...fastBase, latencySeconds: 9 })!;
  // entry = 2 + (4-2)*0.9 = 3.8
  assert.ok(Math.abs(r.entryPrice - 3.8) < 1e-9, `entry ${r.entryPrice}`);
});

test("fast: a losing round-trip becomes less bad with latency (enters lower)", () => {
  // buy 4 -> sell 2 (executor lost); entering later at 2.8 loses less.
  const losing = {
    ...fastBase,
    trip: { buyPrice: 4, sellPrice: 2, buyTime: 1_000, sellTime: 1_010 },
  };
  const fast0 = simulateFastRoundTrip({ ...losing, latencySeconds: 0 })!;
  const fast5 = simulateFastRoundTrip({ ...losing, latencySeconds: 5 })!;
  assert.ok(fast5.pnlLamports > fast0.pnlLamports);
});

test("fast: invalid prices return null", () => {
  assert.equal(
    simulateFastRoundTrip({
      ...fastBase,
      trip: { buyPrice: 0, sellPrice: 4, buyTime: 1, sellTime: 2 },
      latencySeconds: 0,
    }),
    null,
  );
});

test("backtest: feeBps 0 yields higher PnL than feeBps 100", () => {
  const noFee = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1_000_000n,
    feeBps: 0,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  const withFee = simulateMint({
    events: PATH,
    creator: CREATOR,
    latencySeconds: 0,
    allocationLamports: 1_000_000n,
    feeBps: 100,
    tipLamports: 0n,
    rentLamports: 0n,
  });
  assert.ok(noFee.totalRealizedLamports > withFee.totalRealizedLamports);
});