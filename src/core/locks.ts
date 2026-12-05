/**
 * Pure in-memory lock set with TTL. No external dependencies.
 * Used to prevent duplicate copy executions per (copier, mint, side).
 */
export class LockSet {
	private readonly locks = new Map<string, number>();
	private readonly generations = new Map<string, number>();

	/**
	 * @param maxAgeMs hard ceiling for any lock. A caller that hangs (e.g. a
	 * never-settling send) must not wedge a (copier, mint) pair forever. The
	 * default is longer than a blockhash's lifetime (~60-90s).
	 */
	constructor(private readonly maxAgeMs = 180_000) {}

	has(key: string): boolean {
		const at = this.locks.get(key);
		if (at == null) return false;
		if (Date.now() - at > this.maxAgeMs) {
			this.locks.delete(key);
			this.generations.delete(key);
			return false;
		}
		return true;
	}

	/** Acquire a lock. Returns false if already held. */
	acquire(key: string): boolean {
		if (this.has(key)) return false;
		this.locks.set(key, Date.now());
		return true;
	}

	/** Release immediately. */
	release(key: string): void {
		this.locks.delete(key);
		this.generations.delete(key);
	}

	/** Keep the lock held, then auto-release after ttlMs. */
	releaseAfter(key: string, ttlMs: number): void {
		const generation = Date.now() + Math.random();
		this.generations.set(key, generation);
		const t = setTimeout(() => {
			// Only release if this exact generation is still present.
			if (this.generations.get(key) === generation) {
				this.generations.delete(key);
				this.locks.delete(key);
			}
		}, ttlMs);
		if (typeof t.unref === "function") t.unref();
	}
}
