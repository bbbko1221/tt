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
import { recordBuyEntry, clearBuyEntry } from "./autoSell";
import { isApprovalExpired, isPriceDriftTooHigh, lamportsPerToken } from "./core/signalGuards";
import { readBondingCurve } from "./pumpIx";
import { PublicKey } from "@solana/web3.js";
import { connection } from "./config";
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
		if (this.running) {
			console.log("[engine] Copy trade engine already running.");
			return true;
		}
		const started = startCopyTradeEngine();
		this.running = started;
		console.log(`[engine] Copy trade engine ${started ? "started" : "failed to start"}.`);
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
		// Replay / drift guards for buys — applied to ALL execution routes.
		if (signal.side === "buy") {
			if (isApprovalExpired(Date.now(), signal.timestamp)) {
				console.log(`[engine] Signal ${signal.signature.slice(0, 10)} too old — refusing.`);
				updateSignalStatus(signal.signature, "failed");
				return;
			}
			try {
				const curve = await readBondingCurve(connection, new PublicKey(signal.mint));
				if (curve && curve.virtualTokenReserves > 0n) {
					const curvePrice = Number(curve.virtualQuoteReserves) / Number(curve.virtualTokenReserves);
					const refPrice = signal.spotPrice ? Number(signal.spotPrice) : Number(signal.solAmount) / Number(signal.tokenAmount);
					if (isPriceDriftTooHigh(curvePrice, refPrice)) {
						console.log(`[engine] Signal ${signal.signature.slice(0, 10)} price drifted >15% — refusing.`);
						updateSignalStatus(signal.signature, "failed");
						return;
					}
				}
			} catch {}
		}

		const copiers: Copier[] = store.loadCopiers();
		const bigWalletSet = new Set<string>([wallet.publicKey.toBase58()]);
		for (const c of copiers) {
			if (c.big) bigWalletSet.add(c.pubkey);
		}

		const isBigWalletSell =
			signal.side === "sell" && bigWalletSet.has(signal.creatorPubkey);

		// Risk gate (on-chain checks) — only on buys, never block sells.
		if (process.env.RISK_GATE_ENABLED === "true" && signal.side === "buy") {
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

		const creator = store
			.loadCreators()
			.find((c) => c.pubkey === signal.creatorPubkey);
		let sizingMultiplier = 1;

		// AI gate only on buys. On sells, always follow (exit must not be blocked).
		if (process.env.AI_ANALYSIS_ENABLED === "true" && signal.side === "buy") {
			try {
				const decision = await analyzeSignal(signal, creator);
				if (!decision.follow) {
					console.log(`[engine] AI skipped buy ${signal.signature.slice(0, 10)}: ${decision.reasoning}`);
					updateSignalStatus(signal.signature, "failed");
					return;
				}
				sizingMultiplier = decision.sizingMultiplier;
				console.log(
					`[engine] AI decision: follow=${decision.follow} conf=${decision.confidence} risk=${decision.risk} mult=${decision.sizingMultiplier}`,
				);
			} catch (e: any) {
				// Fail-closed on buys when AI is enabled but errors
				console.warn("[engine] AI analysis error (fail-closed):", e?.message ?? e);
				updateSignalStatus(signal.signature, "failed");
				return;
			}
		}

		const targets = copiers.filter((c) => {
			if (!c.active) return false;
			if (c.creators.includes(signal.creatorPubkey)) return true;
			if (isBigWalletSell && c.big) return true;
			return false;
		});

		let executed = false;
		const results = await Promise.allSettled(
			targets.map(async (copier) => {
				const result = await executeCopy(signal, copier, sizingMultiplier);
				if (result === "executed") {
					executed = true;
					if (signal.side === "buy") {
						const entryPrice = lamportsPerToken(signal.solAmount, signal.tokenAmount);
						recordBuyEntry(copier.pubkey, signal.mint, entryPrice, signal.timestamp);
					} else if (signal.side === "sell") {
						clearBuyEntry(copier.pubkey, signal.mint);
					}
					console.log(
						`[engine] Copier ${copier.pubkey} copied ${signal.side} of ${signal.mint} (sig: ${signal.signature}).`,
					);
					for (const handler of this.executedHandlers) {
						handler(signal, copier);
					}
				}
				return result;
			}),
		);
		for (const r of results) {
			if (r.status === "rejected") {
				console.warn("[engine] Copier execution rejected:", r.reason?.message ?? r.reason);
			}
		}
		updateSignalStatus(
			signal.signature,
			executed ? "executed" : "failed",
		);
	}

	setAutoSellPolicy(p: {
		enabled: boolean;
		sellPercent: number;
		sellAtMultiple?: number;
		stopLossMultiple?: number;
	}): void {
		setAutoSellPolicy({
			enabled: p.enabled,
			sellPercent: p.sellPercent,
			sellAtMultiple: p.sellAtMultiple ?? 0,
			stopLossMultiple: p.stopLossMultiple ?? 0.5,
		});
	}

	async runAutoSell(): Promise<number> {
		return runAutoSellOnce();
	}
}

export const engine = new CopyTradeEngine();
