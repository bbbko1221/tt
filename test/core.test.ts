import { test } from "node:test";
import assert from "node:assert/strict";
import { LockSet } from "../src/core/locks";
import {
	isBuyStale,
	isApprovalExpired,
	isPriceDriftTooHigh,
	shouldClearEntry,
	isSellBeforeEntry,
	isSellBeforeAnyEntryPure,
	lamportsPerToken,
} from "../src/core/signalGuards";
import { recordPendingSell, hasPendingSellSince, consumePendingSell } from "../src/core/pendingSells";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. Lock lifecycle
test("lock: released after skip/failure allows a second acquire", () => {
	const locks = new LockSet();
	assert.equal(locks.acquire("c:m:buy"), true);
	assert.equal(locks.acquire("c:m:buy"), false); // in flight
	locks.release("c:m:buy");
	assert.equal(locks.acquire("c:m:buy"), true); // freed
});

test("lock: releaseAfter keeps the lock during TTL then frees it", async () => {
	const locks = new LockSet();
	locks.acquire("c:m:sell");
	locks.releaseAfter("c:m:sell", 80);
	assert.equal(locks.acquire("c:m:sell"), false); // still held
	await sleep(130);
	assert.equal(locks.acquire("c:m:sell"), true); // freed after TTL
});

test("lock: stale TTL timer cannot release a newly re-acquired lock", async () => {
	const locks = new LockSet();
	locks.acquire("k");
	locks.releaseAfter("k", 60);
	locks.release("k"); // failure path: immediate release
	locks.acquire("k"); // new generation
	await sleep(100);
	assert.equal(locks.has("k"), true); // stale timer must not drop new lock
});

// 2. Entry lifecycle
test("entry: zero balance before grace does NOT clear", () => {
	const now = 1_000_000;
	assert.equal(shouldClearEntry(now, now - 10_000), false);
});
test("entry: zero balance after grace clears", () => {
	const now = 1_000_000;
	assert.equal(shouldClearEntry(now, now - 61_000), true);
});
test("entry: legacy entry without timestamp treated as old", () => {
	assert.equal(shouldClearEntry(1_000_000, undefined), true);
});

// 3. Sell age vs entry
test("sell before entry is filtered, after entry passes", () => {
	const entry = 1_000;
	assert.equal(isSellBeforeEntry(900, entry), true);
	assert.equal(isSellBeforeEntry(1_100, entry), false);
});

// Scenario: creator buys at T, sells at T+5s, our buy lands at T+9s.
test("dump at T+5 with creator buy at T must NOT be filtered (entry timestamp = creator buy)", () => {
	const creatorBuyT = 1_000_000;
	const creatorSellT = creatorBuyT + 5_000;
	const landingT = creatorBuyT + 9_000;
	// entry timestamp is the creator's buy blockTime, not our landing time
	assert.equal(isSellBeforeAnyEntryPure(creatorSellT, [creatorBuyT]), false);
	assert.equal(isSellBeforeAnyEntryPure(creatorSellT, [landingT]), true); // old bug behaviour
});

test("pending sell detected before landing is replayed after landing", () => {
	const sell = {
		signature: "sell-before-landing",
		creatorPubkey: "creator",
		mint: "mint",
		tokenAmount: "100",
		solAmount: "0",
		timestamp: 1_000_005,
		detectedAt: 1_000_009,
	};
	recordPendingSell("copier", sell);
	assert.equal(hasPendingSellSince("copier", "mint", 1_000_000, 1_000_010), true);
	const consumed = consumePendingSell("copier", "mint", 1_000_000, 1_000_010);
	assert.equal(consumed?.signature, "sell-before-landing");
	assert.equal(consumePendingSell("copier", "mint", 1_000_000, 1_000_010), undefined);
});

test("old creator sell (10:00) is NOT replayed on a later buy (10:30)", () => {
	const sell = {
		signature: "old-sell",
		creatorPubkey: "creator",
		mint: "mint2",
		tokenAmount: "100",
		solAmount: "0",
		timestamp: 10_000,
		detectedAt: 10_000,
	};
	recordPendingSell("copier", sell);
	const laterBuy = 1_900_000; // 30 min later
	assert.equal(hasPendingSellSince("copier", "mint2", laterBuy, laterBuy), false);
	assert.equal(consumePendingSell("copier", "mint2", laterBuy, laterBuy), undefined);
});

test("entry price is lamports per raw token, not a token quantity", () => {
	// 0.01 SOL = 10_000_000 lamports for 1_000_000 raw token units.
	// A token quantity would be ~1e6-1e13; the price must be small.
	const price = lamportsPerToken("10000000", "1000000");
	assert.ok(price > 0 && price < 100, `expected ~10 lamports/raw-token, got ${price}`);
});

// 4. Approval
test("approval at 30s on a stable price passes", () => {
	const now = 1_000_000;
	assert.equal(isApprovalExpired(now, now - 30_000), false);
	assert.equal(isPriceDriftTooHigh(100, 100), false);
});
test("approval at 91s and old /execute signals are rejected", () => {
	const now = 1_000_000;
	assert.equal(isApprovalExpired(now, now - 91_000), true);
	assert.equal(isApprovalExpired(2_000_000, 2_000_000 - 3_600_000), true);
});
test("price drift >15% rejected, <=15% passes", () => {
	assert.equal(isPriceDriftTooHigh(120, 100), true);
	assert.equal(isPriceDriftTooHigh(114, 100), false);
});

// 5. Buy freshness
test("buy with missing blockTime or older than 10s is stale; fresh passes", () => {
	const now = 1_000_000;
	assert.equal(isBuyStale(now, 0), true);
	assert.equal(isBuyStale(now, now - 11_000), true);
	assert.equal(isBuyStale(now, now - 2_000), false);
});

// 6. Lock hard age ceiling (a hung caller must not wedge the pair forever)
test("lock: stale lock older than maxAgeMs is treated as free", async () => {
	const locks = new LockSet(10);
	assert.equal(locks.acquire("k"), true);
	assert.equal(locks.has("k"), true);
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(locks.has("k"), false);
	assert.equal(locks.acquire("k"), true);
});
