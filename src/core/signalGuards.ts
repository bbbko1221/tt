/**
 * Pure guards for signal approval, entry lifecycle and sell age.
 * No config / RPC imports so these are unit-testable in isolation.
 */

/** Max age for a fresh buy signal at detection time (ms). */
export const MAX_BUY_AGE_MS = 10_000;
/** Max age for manual approval of a buy (ms). */
export const APPROVAL_WINDOW_MS = 90_000;
/** Max tolerated price drift for approval (ratio above reference). */
export const MAX_PRICE_DRIFT_RATIO = 0.15;
/** Grace period before a zero/empty balance clears an entry (ms). */
export const ENTRY_CLEAR_GRACE_MS = 60_000;

/** Creator trade price in lamports per raw token unit. */
export function lamportsPerToken(solAmount: string | number, tokenAmount: string | number): number {
	const sol = Number(solAmount);
	const tokens = Number(tokenAmount);
	if (!(sol > 0) || !(tokens > 0)) return 0;
	return sol / tokens;
}

/** Buy too old to act on at detection? */
export function isBuyStale(now: number, blockTimeMs: number, maxAge = MAX_BUY_AGE_MS): boolean {
	if (!blockTimeMs || blockTimeMs <= 0) return true;
	return now - blockTimeMs > maxAge;
}

/** Buy too old to approve manually? */
export function isApprovalExpired(now: number, signalTimestampMs: number, window = APPROVAL_WINDOW_MS): boolean {
	if (!signalTimestampMs || signalTimestampMs <= 0) return true;
	return now - signalTimestampMs > window;
}

/** Price drifted above reference by more than ratio? (reference is post-trade spot) */
export function isPriceDriftTooHigh(current: number, reference: number, maxDrift = MAX_PRICE_DRIFT_RATIO): boolean {
	if (!(current > 0) || !(reference > 0)) return false;
	return current > reference * (1 + maxDrift);
}

/** Should a zero/empty balance clear the entry? (not before grace period) */
export function shouldClearEntry(now: number, recordedAtMs: number | undefined, grace = ENTRY_CLEAR_GRACE_MS): boolean {
	if (!recordedAtMs || recordedAtMs <= 0) return true; // legacy entry without timestamp: treat old
	return now - recordedAtMs > grace;
}

/** Creator sell happened before the copier's entry? (coincidence filter) */
export function isSellBeforeEntry(sellBlockTimeMs: number, entryBlockTimeMs: number | undefined): boolean {
	if (!entryBlockTimeMs || entryBlockTimeMs <= 0) return false;
	return sellBlockTimeMs > 0 && sellBlockTimeMs < entryBlockTimeMs;
}

/** Pure scenario: sell at T+5, creator buy at T, copier landing at T+9 → sell must NOT be filtered. */
export function isSellBeforeAnyEntryPure(sellBlockTimeMs: number, entryBlockTimesMs: number[]): boolean {
	if (!(sellBlockTimeMs > 0) || entryBlockTimesMs.length === 0) return false;
	return entryBlockTimesMs.every((entry) => isSellBeforeEntry(sellBlockTimeMs, entry));
}
