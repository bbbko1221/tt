/**
 * Pure in-memory store for creator sells detected before a buy has landed.
 * No external imports. Keyed by (copier, mint). Entries expire after 2 minutes.
 */
export interface PendingSell {
	signature: string;
	creatorPubkey: string;
	mint: string;
	tokenAmount: string;
	solAmount: string;
	timestamp: number; // creator sell blockTime (ms)
	detectedAt: number;
}

export const MAX_PENDING_SELL_AGE_MS = 120_000;

const pending = new Map<string, PendingSell>();

function key(copierPubkey: string, mint: string): string {
	return `${copierPubkey}:${mint}`;
}

function isValid(s: PendingSell, creatorBuyBlockTimeMs: number, now: number): boolean {
	// Only replay a sell that happened after the buy we are copying, and that
	// was detected recently (no stale sells from tens of minutes ago).
	return (
		s.timestamp >= creatorBuyBlockTimeMs &&
		now - s.detectedAt <= MAX_PENDING_SELL_AGE_MS
	);
}

export function recordPendingSell(copierPubkey: string, sell: PendingSell): void {
	pending.set(key(copierPubkey, sell.mint), sell);
}

/** True if a *valid* pending sell exists for this buy. */
export function hasPendingSellSince(
	copierPubkey: string,
	mint: string,
	creatorBuyBlockTimeMs: number,
	now = Date.now(),
): boolean {
	const s = pending.get(key(copierPubkey, mint));
	return !!s && isValid(s, creatorBuyBlockTimeMs, now);
}

/** Consume only if valid for this buy; stale/invalid entries are discarded. */
export function consumePendingSell(
	copierPubkey: string,
	mint: string,
	creatorBuyBlockTimeMs: number,
	now = Date.now(),
): PendingSell | undefined {
	const k = key(copierPubkey, mint);
	const s = pending.get(k);
	pending.delete(k); // always clear — stale entries must not accumulate
	if (!s || !isValid(s, creatorBuyBlockTimeMs, now)) return undefined;
	return s;
}

export function clearPendingSell(copierPubkey: string, mint: string): void {
	pending.delete(key(copierPubkey, mint));
}
