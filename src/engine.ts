import {
	startCopyTradeEngine,
	stopCopyTradeEngine,
	onCopyTradeSignal,
	getEngineState,
} from "./signalEngine";
import { executeCopy } from "./copyManager";
import { TradeSignal, Copier } from "./types";
import { store, updateSignalStatus } from "./store";
import { analyzeSignal } from "./aiAnalysis";
import { assessMint } from "./riskGate";
import { wallet } from "./config";
import {
	startAutoSell,
	stopAutoSell,
	getAutoSellPolicy,
	setAutoSellPolicy,
	runAutoSellOnce,
} from "./autoSell";

class CopyTradeEngine {
	running = false;
	requireManualApproval: boolean;
	private unsubscribe: (() => void) | null = null;
	private executedHandlers: ((signal: TradeSignal, copier: Copier) => void)[] = [];

	constructor() {
		this.requireManualApproval =
			process.env.COPY_TRADE_REQUIRE_MANUAL_APPROVAL !== "false";
	}

	onExecuted(
		handler: (signal: TradeSignal, copier: Copier) => void,
	): () => void {
		this.executedHandlers.push(handler);
		return () => {
			const idx = this.executedHandlers.indexOf(handler);
			if (idx >= 0) this.executedHandlers.splice(idx, 1);
		};
	}

	start(): boolean {
		this.running = startCopyTradeEngine();
		console.log(`[engine] Copy trade engine ${this.running ? "started" : "failed to start"}.`);
		if (this.running) {
			this.unsubscribe = onCopyTradeSignal(async (signal) => {
				if (this.requireManualApproval && signal.status !== "approved") {
					console.log(
						`[engine] Signal ${signal.signature} awaiting manual approval (status: ${signal.status}).`,
					);
					return;
				}
				await this.processSignal(signal);
			});
		}
		const autoSellPolicy = getAutoSellPolicy();
		if (autoSellPolicy.enabled) {
			startAutoSell();
		}
		return this.running;
	}

	stop(): void {
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = null;
		}
		stopAutoSell();
		stopCopyTradeEngine();
		this.running = false;
		console.log("[engine] Copy trade engine stopped.");
	}

	getState() {
		return {
			...getEngineState(),
			running: this.running,
			requireManualApproval: this.requireManualApproval,
			autoSell: getAutoSellPolicy(),
		};
	}

	async processSignal(signal: TradeSignal): Promise<void> {
		const copiers: Copier[] = store.loadCopiers();
		const bigWalletSet = new Set<string>([wallet.publicKey.toBase58()]);
		for (const c of copiers) {
			if (c.big) bigWalletSet.add(c.pubkey);
		}

		const isBigWalletSell =
			signal.side === "sell" && bigWalletSet.has(signal.creatorPubkey);

		// Risk gate (on-chain checks: mint/freeze authority, holders, curve depth).
		if (process.env.RISK_GATE_ENABLED === "true") {
			try {
				const risk = await assessMint(signal.mint);
				console.log(
					`[engine] Risk for ${signal.mint.slice(0, 8)}: score=${risk.score} ok=${risk.ok} reasons=${risk.reasons.join("; ")}`,
				);
				if (!risk.ok) {
					updateSignalStatus(signal.signature, "failed");
					return;
				}
			} catch (e: any) {
				console.warn("[engine] Risk gate error:", e?.message ?? e);
			}
		}

		// AI analysis gate (optional, env AI_ANALYSIS_ENABLED).
		const creator = store
			.loadCreators()
			.find((c) => c.pubkey === signal.creatorPubkey);
		let sizingMultiplier = 1;
		let aiFollow = true;
		try {
			const decision = await analyzeSignal(signal, creator);
			aiFollow = decision.follow;
			sizingMultiplier = decision.sizingMultiplier;
			console.log(
				`[engine] AI decision for ${signal.signature.slice(0, 10)}: follow=${decision.follow} conf=${decision.confidence} risk=${decision.risk} mult=${decision.sizingMultiplier} — ${decision.reasoning}`,
			);
		} catch (e: any) {
			console.warn("[engine] AI analysis error:", e?.message ?? e);
		}

		if (!aiFollow) {
			console.log(
				`[engine] AI skipped signal ${signal.signature.slice(0, 10)}.`,
			);
			updateSignalStatus(signal.signature, "failed");
			return;
		}

		const targets = copiers.filter((c) => {
			if (!c.active) return false;
			if (c.creators.includes(signal.creatorPubkey)) return true;
			if (isBigWalletSell && c.big) return true;
			return false;
		});

		let executed = false;
		for (const copier of targets) {
			const result = await executeCopy(signal, copier, sizingMultiplier);
			if (result === "executed") {
				executed = true;
				console.log(
					`[engine] Copier ${copier.pubkey} copied ${signal.side} of ${signal.mint} (sig: ${signal.signature}).`,
				);
				for (const handler of this.executedHandlers) {
					handler(signal, copier);
				}
			}
		}
		updateSignalStatus(
			signal.signature,
			executed ? "executed" : "failed",
		);
	}

	setAutoSellPolicy(p: { enabled: boolean; sellPercent: number; sellAtMultiple?: number }): void {
		setAutoSellPolicy({
			enabled: p.enabled,
			sellPercent: p.sellPercent,
			sellAtMultiple: p.sellAtMultiple ?? 0,
		});
	}

	async runAutoSell(): Promise<number> {
		return runAutoSellOnce();
	}
}

export const engine = new CopyTradeEngine();
