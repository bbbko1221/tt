import { store } from "./store";
import { getCopiers } from "./copyManager";
import { getAutoSellPolicy, AutoSellPolicy } from "./autoSell";
import { TradeSignal, Copier } from "./types";

export interface BacktestInput {
	signals: TradeSignal[];
	copiers?: Copier[];
	policy?: AutoSellPolicy;
}

export interface BacktestStep {
	index: number;
	signature: string;
	phase: string;
	action: string;
	detail: string;
}

export interface BacktestReport {
	ok: boolean;
	steps: BacktestStep[];
	finalPositions: { copier: string; mint: string; balance: number }[];
	policy: AutoSellPolicy;
}

export function runBacktest(input: BacktestInput): BacktestReport {
	const copiers = input.copiers ?? getCopiers();
	const policy = input.policy ?? getAutoSellPolicy();

	const positions = new Map<string, Map<string, number>>();
	const steps: BacktestStep[] = [];

	for (let i = 0; i < input.signals.length; i++) {
		const signal = input.signals[i];
		let phase = "signal";
		let action = "none";
		let detail = "";

		if (signal.status === "pending_approval") {
			phase = "manual_approval";
			action = "awaiting";
			detail = "Signal pending manual approval";
			// simulate the manual accept -> move forward
			signal.status = "approved";
		}

		if (signal.side === "buy") {
			phase = "copy_buy";
			action = "executed";
			detail = `Copiers following ${signal.creatorPubkey} bought ${signal.mint}`;
			for (const copier of copiers) {
				if (!copier.active) continue;
				if (!copier.creators.includes(signal.creatorPubkey)) continue;
				const key = `${copier.pubkey}:${signal.mint}`;
				if (!positions.has(key)) positions.set(key, new Map());
				const m = positions.get(key)!;
				m.set(signal.mint, (m.get(signal.mint) ?? 0) + Number(signal.tokenAmount));
			}
		} else if (signal.side === "sell") {
			phase = "copy_sell";
			action = "executed";
			detail = `Copiers following ${signal.creatorPubkey} sold ${signal.mint}`;
			for (const copier of copiers) {
				if (!copier.active) continue;
				if (!copier.creators.includes(signal.creatorPubkey)) continue;
				const key = `${copier.pubkey}:${signal.mint}`;
				const m = positions.get(key);
				const bal = m?.get(signal.mint) ?? 0;
				const sold = Math.min(Number(signal.tokenAmount), bal);
				if (m) m.set(signal.mint, bal - sold);
			}
		}

		steps.push({ index: i, signature: signal.signature, phase, action, detail });
	}

	const finalPositions: { copier: string; mint: string; balance: number }[] = [];
	for (const [key, m] of positions) {
		for (const [mint, balance] of m) {
			finalPositions.push({ copier: key.split(":")[0], mint, balance });
		}
	}

	return { ok: true, steps, finalPositions, policy };
}
