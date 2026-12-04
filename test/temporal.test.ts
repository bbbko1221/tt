import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitRealizationsByMedian,
  splitRealizationsByDays,
  summarizeWindow,
  consistencyVerdict,
} from "../src/temporal";
import { realizeFifo, type FifoRealization, type FifoTrade } from "../src/fifo";

function real(sellTime: number, pnlLamports = 0n): FifoRealization {
  return {
    mint: "M",
    buySig: `b${sellTime}`,
    sellSig: `s${sellTime}`,
    buyTime: sellTime - 10,
    sellTime,
    qty: 1n,
    fraction: 1,
    entryPrice: 1,
    exitPrice: 1,
    pnlLamports,
    feesLamports: 0n,
  };
}

function trade(
  sig: string,
  isBuy: boolean,
  blockTime: number,
  price: number,
  preTok = 0n,
): FifoTrade {
  return {
    mint: "M",
    sig,
    isBuy,
    blockTime,
    price,
    size: 100n,
    preTok,
    multiMint: false,
  };
}

const fifoOpts = {
  latencySeconds: 0,
  allocationLamports: 1_000_000n,
  feeBps: 0,
  tipLamports: 0n,
  rentLamports: 0n,
};

test("temporal: median split partitions realizations by sellTime", () => {
  const rs = [real(100), real(200), real(300), real(400)];
  const s = splitRealizationsByMedian(rs);
  assert.deepEqual(s.older.map((r) => r.sellTime), [100, 200]);
  assert.deepEqual(s.newer.map((r) => r.sellTime), [300, 400]);
  assert.equal(s.older.length + s.newer.length, rs.length);
  assert.equal(s.boundary, 300);
});

test("temporal: median split of empty input is safe", () => {
  const s = splitRealizationsByMedian([]);
  assert.equal(s.older.length, 0);
  assert.equal(s.newer.length, 0);
});

test("temporal: days split uses two adjacent non-overlapping windows", () => {
  const now = 1_800_000_000;
  const DAY = 86_400;
  const rs = [
    real(now - 15 * DAY), // too old
    real(now - 10 * DAY), // older
    real(now - 5 * DAY), // newer
    real(now - 1 * DAY), // newer
  ];
  const s = splitRealizationsByDays(rs, now, 7);
  assert.deepEqual(s.older.map((r) => r.sellTime), [now - 10 * DAY]);
  assert.deepEqual(s.newer.map((r) => r.sellTime), [now - 5 * DAY, now - 1 * DAY]);
  assert.equal(s.boundary, now - 7 * DAY);
});

test("temporal: summarizeWindow computes wins/losses/net/winRate", () => {
  const s = summarizeWindow([
    { pnlLamports: 100n },
    { pnlLamports: -50n },
    { pnlLamports: 0n },
  ]);
  assert.equal(s.trades, 3);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 1);
  assert.equal(s.netLamports, 50n);
  assert.ok(Math.abs(s.winRate - 33.3333) < 1e-2);
});

test("temporal: verdict rejects too few trades", () => {
  const v = consistencyVerdict(
    { trades: 2, wins: 1, losses: 1, netLamports: 10n, winRate: 50 },
    { trades: 10, wins: 6, losses: 4, netLamports: 10n, winRate: 60 },
    5,
  );
  assert.equal(v.consistent, false);
  assert.ok(v.reason.includes("too few"));
});

test("temporal: verdict rejects a negative window", () => {
  const v = consistencyVerdict(
    { trades: 10, wins: 5, losses: 5, netLamports: -1n, winRate: 50 },
    { trades: 10, wins: 6, losses: 4, netLamports: 10n, winRate: 60 },
    5,
  );
  assert.equal(v.consistent, false);
  assert.ok(v.reason.includes("not positive"));
});

test("temporal: verdict accepts positive in both windows", () => {
  const v = consistencyVerdict(
    { trades: 10, wins: 6, losses: 4, netLamports: 5n, winRate: 60 },
    { trades: 10, wins: 6, losses: 4, netLamports: 7n, winRate: 60 },
    5,
  );
  assert.equal(v.consistent, true);
});

// ── Regression: a buy before the boundary must not drop the mint in `newer` ─
test("temporal: boundary-crossing buy does not drop later round-trips of the same mint", () => {
  // b1 @100 -> s1 @1400 crosses the median boundary (1400 by sell time).
  // b2 @1100 -> s2 @1200 and b3 @1300 -> s3 @1500 are complete round-trips.
  // Splitting RAW trades would put s1 first in `newer` => fifo marks the mint
  // pre-existing => s3 silently disappears. Splitting REALIZATIONS keeps all.
  const trades = [
    trade("b1", true, 100, 2),
    trade("s1", false, 1400, 4),
    trade("b2", true, 1100, 2),
    trade("s2", false, 1200, 4),
    trade("b3", true, 1300, 2),
    trade("s3", false, 1500, 4),
  ];
  const fifo = realizeFifo(trades, fifoOpts);
  assert.equal(fifo.realizations.length, 3);

  const split = splitRealizationsByMedian(fifo.realizations);
  // sell times: 1200, 1400, 1500 -> boundary 1400
  assert.equal(split.boundary, 1400);
  assert.deepEqual(split.older.map((r) => r.sellSig), ["s2"]);
  // s1 (boundary-crossing) and s3 (later round-trip) are both present.
  assert.deepEqual(split.newer.map((r) => r.sellSig).sort(), ["s1", "s3"]);
});

test("temporal: a mint whose first full-history trade is a sell is still pre-existing", () => {
  const trades = [
    trade("s0", false, 100, 2),
    trade("b1", true, 200, 2),
    trade("s1", false, 300, 4),
  ];
  const fifo = realizeFifo(trades, fifoOpts);
  assert.equal(fifo.realizations.length, 0);
  assert.deepEqual(fifo.preexistingMints, ["M"]);
});