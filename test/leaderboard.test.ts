import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isPumpPosition,
  countPumpPositions,
  filterPumpTraders,
  fetchPnlLeaderboard,
  type LeaderboardEntry,
} from "../src/leaderboard";

function entry(over: Partial<LeaderboardEntry>): LeaderboardEntry {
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

test("leaderboard: pump position by chainId or mint suffix", () => {
  assert.equal(isPumpPosition({ mint: "abc", chainId: 1399811149 }), true);
  assert.equal(isPumpPosition({ mint: "XYZpump", chainId: null }), true);
  assert.equal(isPumpPosition({ mint: "0xdead", chainId: 1 }), false);
  assert.equal(isPumpPosition({ mint: "abc", chainId: 99901 }), false);
});

test("leaderboard: countPumpPositions and filterPumpTraders", () => {
  const a = entry({
    walletAddress: "A",
    topPositions: [
      { mint: "m1pump", chainId: 1399811149 },
      { mint: "0xeth", chainId: 1 },
    ],
  });
  const b = entry({
    walletAddress: "B",
    topPositions: [{ mint: "0xeth", chainId: 1 }],
  });
  assert.equal(countPumpPositions(a), 1);
  assert.equal(countPumpPositions(b), 0);
  assert.deepEqual(filterPumpTraders([a, b]).map((e) => e.walletAddress), ["A"]);
});

test("leaderboard: fetch builds the correct URL and parses entries", async () => {
  let seen = "";
  const fakeFetch = (async (url: string) => {
    seen = url;
    return {
      ok: true,
      json: async () => ({ entries: [entry({ walletAddress: "Z" })] }),
    } as any;
  }) as any;

  const entries = await fetchPnlLeaderboard({
    period: "monthly",
    sort: "realized",
    limit: 50,
    fetchImpl: fakeFetch,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].walletAddress, "Z");
  assert.ok(seen.includes("period=monthly"));
  assert.ok(seen.includes("sort=realized"));
  assert.ok(seen.includes("limit=50"));
  assert.ok(seen.includes("category=whole_wallet"));
});

test("leaderboard: fetch clamps limit to 100 and defaults", async () => {
  let seen = "";
  const fakeFetch = (async (url: string) => {
    seen = url;
    return { ok: true, json: async () => ({ entries: [] }) } as any;
  }) as any;
  await fetchPnlLeaderboard({ limit: 500, fetchImpl: fakeFetch });
  assert.ok(seen.includes("limit=100"));
  assert.ok(seen.includes("period=weekly"));
});

test("leaderboard: fetch throws on non-ok", async () => {
  const fakeFetch = (async () => ({ ok: false, status: 403, text: async () => "nope" })) as any;
  await assert.rejects(() => fetchPnlLeaderboard({ fetchImpl: fakeFetch }));
});