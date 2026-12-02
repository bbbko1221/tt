/**
 * Pure in-memory store for creator sells detected before a buy has landed.
 * No external imports. Keyed by (copier, mint).
 */
export interface PendingSell {
	signature: string;
	creatorPubkey: string;
	mint: string;
	tokenAmount: string;
	solAmount: string;
	timestamp: number;
	detectedAt: number;
}

const pending = new Map<string, PendingSell>();

function key(copierPubkey: string, mint: string): string {
	return `${copierPubkey}:${mint}`;
}

export function recordPendingSell(copierPubkey: string, sell: PendingSell): void {
	pending.set(key(copierPubkey, sell.mint), sell);
}

/** True if a pending sell was detected after `sinceMs`. */
export function hasPendingSellSince(copierPubkey: string, mint: string, sinceMs: number): boolean {
	const s = pending.get(key(copierPubkey, mint));
	return !!s && s.detectedAt >= sinceMs;
}

/** Consume (remove and return) the pending sell. */
export function consumePendingSell(copierPubkey: string, mint: string): PendingSell | undefined {
	const k = key(copierPubkey, mint);
	const s = pending.get(k);
	pending.delete(k);
	return s;
}

export function clearPendingSell(copierPubkey: string, mint: string): void {
	pending.delete(key(copierPubkey, mint));
}
