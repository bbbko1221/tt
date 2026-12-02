import { test } from "node:test";
import assert from "node:assert/strict";
import { LockSet } from "../src/core/locks";
import {
	isBuyStale,
	isApprovalExpired,
	isPriceDriftTooHigh,
	shouldClearEntry,
	isSellBeforeEntry,
} from "../src/core/signalGuards";

// 1. Lock: released after skip / failure / exception, and only kept on success
test("lock: released immediately allows a second acquire", () => {
	const locks = new LockSet();
	assert.equal(locks.acquire("c:m:buy"), true);
	assert.equal(locks.acquire("c:m:buy"), false); // in flight
	locks.release("c:m:buy");
	assert.equal(locks.acquire("c:m:buy"), true); // freed after skip/failure
});

test("lock: released via finally even when an exception is thrown", () => {
	const locks = new LockSet();
	try {
		locks.acquire("c:m:sell");
		throw new Error("RPC error");
	} catch {
		locks.release("c:m:sell"); // simulates finally
	}
	assert.equal(locks.has("c:m:sell"), false);
	assert.equal(locks.acquire("c:m:sell"), true);
});

// 2. Entry lifecycle: 0 balance clears only after grace period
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

// 3. Sell age vs copier entry
test("sell before entry is filtered, after entry passes", () => {
	const entry = 1_000;
	assert.equal(isSellBeforeEntry(900, entry), true);
	assert.equal(isSellBeforeEntry(1_100, entry), false);
});

// 4. Approval at 30s on a stable price passes
test("approval at 30s stable price passes", () => {
	const now = 1_000_000;
	assert.equal(isApprovalExpired(now, now - 30_000), false);
	assert.equal(isPriceDriftTooHigh(100, 100), false);
});

test("approval at 91s rejected", () => {
	const now = 1_000_000;
	assert.equal(isApprovalExpired(now, now - 91_000), true);
});

test("price drift >15% rejected", () => {
	assert.equal(isPriceDriftTooHigh(120, 100), true);
	assert.equal(isPriceDriftTooHigh(114, 100), false);
});

// 5. /execute of an old signal refused (same guard as approve)
test("execute of signal older than 90s refused", () => {
	const now = 2_000_000;
	assert.equal(isApprovalExpired(now, now - 3_600_000), true);
});

// 6. Buy stale at detection (missing blockTime or >10s)
test("buy with missing blockTime is stale", () => {
	assert.equal(isBuyStale(1_000_000, 0), true);
});
test("buy older than 10s is stale", () => {
	assert.equal(isBuyStale(1_000_000, 1_000_000 - 11_000), true);
});
test("fresh buy passes", () => {
	assert.equal(isBuyStale(1_000_000, 1_000_000 - 2_000), false);
});
