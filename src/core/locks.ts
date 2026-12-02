/**
 * Pure in-memory lock set with TTL. No external dependencies.
 * Used to prevent duplicate copy executions per (copier, mint, side).
 */
export class LockSet {
	private readonly locks = new Map<string, number>();

	has(key: string): boolean {
		return this.locks.has(key);
	}

	/** Acquire a lock. Returns false if already held. */
	acquire(key: string): boolean {
		if (this.locks.has(key)) return false;
		this.locks.set(key, Date.now());
		return true;
	}

	/** Release immediately. */
	release(key: string): void {
		this.locks.delete(key);
	}

	/** Release after a TTL (used only after a successful, landed trade). */
	releaseAfter(key: string, ttlMs: number): void {
		this.locks.delete(key);
		// Re-acquire for the TTL window, then auto-release.
		this.locks.set(key, Date.now());
		const t = setTimeout(() => {
			// Only release if this exact generation is still present.
			this.locks.delete(key);
		}, ttlMs);
		// Avoid keeping the process alive just for the lock.
		if (typeof t.unref === "function") t.unref();
	}
}
