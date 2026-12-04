import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitTradesByMedian,
  splitTradesByDays,
  summarizeWindow,
  consistencyVerdict,
} from "../src/temporal";
import type { FifoTrade } from "../src/fifo";

function t(blockTime: number): FifoTrade {
  return {
    mint: "M",
    sig: `s${blockTime}`,
    isBuy: true,
    blockTime,
    price: 1,
    size: 1n,
    preTok: 0n,
    multiMint: false,
  };
}

test("temporal: median split partitions all trades without overlap", () => {
  const trades = [t(100), t(200), t(300), t(400)];
  const s = splitTradesByMedian(trades);
  assert.deepEqual(s.older.map((x) => x.blockTime), [100, 200]);
  assert.deepEqual(s.newer.map((x) => x.blockTime), [300, 400]);
  assert.equal(s.older.length + s.newer.length, trades.length);
  assert.equal(s.boundary, 300);
  for (const o of s.older) assert.ok(o.blockTime < s.boundary);
  for (const n of s.newer) assert.ok(n.blockTime >= s.boundary);
});

test("temporal: median split of empty input is safe", () => {
  const s = splitTradesByMedian([]);
  assert.equal(s.older.length, 0);
  assert.equal(s.newer.length, 0);
});

test("temporal: days split uses two adjacent non-overlapping windows", () => {
  const now = 1_800_000_000;
  const DAY = 86_400;
  const trades = [
    t(now - 15 * DAY), // too old -> excluded
    t(now - 10 * DAY), // older window
    t(now - 5 * DAY), // newer window
    t(now - 1 * DAY), // newer window
  ];
  const s = splitTradesByDays(trades, now, 7);
  assert.deepEqual(s.older.map((x) => x.blockTime), [now - 10 * DAY]);
  assert.deepEqual(s.newer.map((x) => x.blockTime), [now - 5 * DAY, now - 1 * DAY]);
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