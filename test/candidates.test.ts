import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCandidates, pumpOnly, toCsv } from "../src/candidates";
import type { LeaderboardEntry } from "../src/leaderboard";

function e(over: Partial<LeaderboardEntry>): LeaderboardEntry {
  return {
    rank: 1,
    walletAddress: "W",
    pnlSol: 0,
    realizedPnlSol: 0,
    buySpendSol: 0,
    positionsCount: 0,
    topPositions: [],
    ...over,
  };
}

test("candidates: dedupes by wallet and merges sources", () => {
  const merged = mergeCandidates([
    {
      entry: e({ walletAddress: "A", realizedPnlSol: 10, rank: 5 }),
      source: { kind: "pnl", period: "daily" },
    },
    {
      entry: e({ walletAddress: "A", realizedPnlSol: 50, rank: 2 }),
      source: { kind: "pnl", period: "weekly" },
    },
    {
      entry: e({ walletAddress: "B", realizedPnlSol: 20 }),
      source: { kind: "follow" },
    },
  ]);
  assert.equal(merged.length, 2);
  const a = merged.find((c) => c.walletAddress === "A")!;
  assert.equal(a.sources.length, 2);
  assert.equal(a.realizedPnlSol, 50); // highest kept
  assert.equal(a.rank, 2);
});

test("candidates: profileUrl prefers userId", () => {
  const merged = mergeCandidates([
    {
      entry: e({ walletAddress: "A", userId: "uuid-1" }),
      source: { kind: "follow" },
    },
  ]);
  assert.equal(merged[0].profileUrl, "https://pump.fun/profile/uuid-1");
});

test("candidates: pumpPositions counted and pumpOnly filters", () => {
  const merged = mergeCandidates([
    {
      entry: e({
        walletAddress: "A",
        topPositions: [{ mint: "x", chainId: 1399811149 }],
      }),
      source: { kind: "follow" },
    },
    {
      entry: e({
        walletAddress: "B",
        topPositions: [{ mint: "0xeth", chainId: 1 }],
      }),
      source: { kind: "follow" },
    },
  ]);
  assert.deepEqual(pumpOnly(merged).map((c) => c.walletAddress), ["A"]);
});

test("candidates: toCsv has header and escapes commas/quotes", () => {
  const merged = mergeCandidates([
    {
      entry: e({ walletAddress: "A", username: 'weird,name"x' }),
      source: { kind: "pnl", period: "weekly", category: "whole_wallet" },
    },
  ]);
  const csv = toCsv(merged);
  const lines = csv.split("\n");
  assert.ok(lines[0].startsWith("walletAddress,username"));
  assert.ok(lines[1].includes('"weird,name""x"'));
});

test("candidates: skips entries without a wallet", () => {
  const merged = mergeCandidates([
    { entry: e({ walletAddress: "" }), source: { kind: "follow" } },
  ]);
  assert.equal(merged.length, 0);
});