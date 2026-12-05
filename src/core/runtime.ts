/**
 * Injectable runtime dependencies for copy execution.
 * Production uses the real Solana connection / Jito sender; tests can inject a
 * fake connection and clock to exercise the full executeCopyBuy/Sell wiring.
 */
export interface CopyRuntime {
	connection: any;
	sendBundle: (txns: any[]) => Promise<boolean>;
	/** Send one signed tx via Jito and/or the RPC pool (first accept wins). */
	sendDualPath: (tx: any) => Promise<boolean>;
	confirmLanding: (signature: string, timeoutMs?: number) => Promise<boolean>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

let override: Partial<CopyRuntime> | null = null;

export function setRuntimeOverride(next: Partial<CopyRuntime> | null): void {
	override = next;
}

export function getRuntimeOverride(): Partial<CopyRuntime> | null {
	return override;
}
