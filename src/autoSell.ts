import { connection } from "./config";
import * as spl from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { getCopiers, executeCopySell, getCopierKeypairByPubkey } from "./copyManager";
import { store } from "./store";
import { TradeSignal } from "./types";
import { getMintTokenProgram, readBondingCurve } from "./pumpIx";
import {
	entryKey,
	getEntryPrice,
	getEntryTimestamp,
	hasEntry,
	recordEntry,
	clearEntry,
	forceClearEntry,
	markPartialTaken,
	isPartialTaken,
} from "./core/entryLedger";

export interface AutoSellPolicy {
	enabled: boolean;
	sellPercent: number;
	sellAtMultiple: number;
	stopLossMultiple: number;
}

let policy: AutoSellPolicy = {
	enabled: false,
	sellPercent: 0,
	sellAtMultiple: 2,
	stopLossMultiple: 0.5,
};
let timer: any = null;
const sellingInProgress = new Set<string>();

export function getAutoSellPolicy(): AutoSellPolicy {
	return policy;
}

export function setAutoSellPolicy(p: Partial<AutoSellPolicy>): void {
	const wasEnabled = policy.enabled;
	policy = {
		enabled: p.enabled ?? policy.enabled,
		sellPercent: p.sellPercent ?? policy.sellPercent,
		sellAtMultiple: p.sellAtMultiple ?? policy.sellAtMultiple,
		stopLossMultiple: p.stopLossMultiple ?? policy.stopLossMultiple,
	};
	if (policy.enabled && !wasEnabled) startAutoSell();
	if (!policy.enabled && wasEnabled) stopAutoSell();
}

export function startAutoSell(): boolean {
	if (timer) return false;
	timer = setInterval(() => {
		void runAutoSellOnce();
	}, 15000);
	return true;
}

export function stopAutoSell(): void {
	if (timer) clearInterval(timer);
	timer = null;
}

export function recordBuyEntry(copierPubkey: string, mint: string, entryPriceLamportsPerToken: number, creatorBuyBlockTimeMs?: number) {
	recordEntry(entryKey(copierPubkey, mint), entryPriceLamportsPerToken, creatorBuyBlockTimeMs);
}

export function clearBuyEntry(copierPubkey: string, mint: string) {
	forceClearEntry(copierPubkey, mint);
}

async function getTokenBalance(copierPubkey: string, mint: string): Promise<number> {
	const keypair = getCopierKeypairByPubkey(copierPubkey);
	if (!keypair) return -2;
	const mintPk = new PublicKey(mint);
	const tokenProgram = await getMintTokenProgram(connection, mintPk);
	const ata = await spl.getAssociatedTokenAddress(mintPk, keypair.publicKey, true, tokenProgram);
	try {
		const balance = await connection.getTokenAccountBalance(ata);
		return Number(balance.value.amount);
	} catch (e: any) {
		const msg = String(e?.message ?? e);
		if (msg.includes("could not find account") || msg.includes("Invalid param")) return -1;
		return -2;
	}
}

async function getPriceLamportsPerToken(mint: string): Promise<number> {
	try {
		const curve = await readBondingCurve(connection, new PublicKey(mint));
		if (curve && curve.virtualTokenReserves > 0n) {
			return Number(curve.virtualQuoteReserves) / Number(curve.virtualTokenReserves);
		}
	} catch {}
	return 0;
}

export async function runAutoSellOnce(): Promise<number> {
	if (!policy.enabled) return 0;
	const copiers = getCopiers().filter((c) => c.active);
	const creators = store.loadCreators();
	let soldCount = 0;

	for (const creator of creators) {
		for (const mint of creator.mints) {
			const positions = copiers
				.filter((c) => c.creators.includes(creator.pubkey) && hasEntry(entryKey(c.pubkey, mint)))
				.map((c) => {
					const key = entryKey(c.pubkey, mint);
					return { copier: c, key, entryPrice: getEntryPrice(key)!, recordedAt: getEntryTimestamp(key) };
				});
			if (positions.length === 0) continue;

			const price = await getPriceLamportsPerToken(mint);
			if (price <= 0) continue;

			for (const { copier, key, entryPrice, recordedAt } of positions) {
				const lockKey = `${copier.pubkey}:${mint}`;
				if (sellingInProgress.has(lockKey)) continue;

				try {
					const balance = await getTokenBalance(copier.pubkey, mint);
					if (balance === -1 || balance === 0) {
						// Zero/empty balance: clear only after the grace window (RPC lag).
						clearEntry(copier.pubkey, mint, Date.now(), undefined);
						continue;
					}
					if (balance === -2 || balance < 0) continue;

					let amountToSell: number | null = null;
					let reason = "";
					let fullExit = false;

					if (policy.stopLossMultiple > 0 && price <= entryPrice * policy.stopLossMultiple) {
						amountToSell = Math.floor(balance);
						reason = `stopLoss<=entry*${policy.stopLossMultiple}`;
						fullExit = true;
					} else if (policy.sellAtMultiple > 0 && price >= entryPrice * policy.sellAtMultiple) {
						amountToSell = Math.floor(balance);
						reason = `price>=entry*${policy.sellAtMultiple}`;
						fullExit = true;
					} else if (policy.sellPercent > 0 && price >= entryPrice * 1.1 && !isPartialTaken(key)) {
						const amount = Math.floor(balance * policy.sellPercent);
						if (amount > 0) {
							amountToSell = amount;
							reason = `takeProfit ${policy.sellPercent * 100}%`;
						}
					}

					if (amountToSell == null) continue;

					sellingInProgress.add(lockKey);
					try {
						const signal: TradeSignal = {
							signature: `autosell-${copier.pubkey}-${mint}-${Date.now()}`,
							creatorPubkey: creator.pubkey,
							mint,
							side: "sell",
							tokenAmount: String(amountToSell),
							solAmount: "0",
							timestamp: Date.now(),
							status: "approved",
						};
						const result = await executeCopySell(signal, copier, amountToSell);
						if (result === "executed") {
							soldCount++;
							if (reason.startsWith("takeProfit")) markPartialTaken(key);
							if (fullExit) forceClearEntry(copier.pubkey, mint);
							console.log(`[autoSell] Sold ${amountToSell} of ${mint} for ${copier.pubkey} (${reason}).`);
						}
					} finally {
						sellingInProgress.delete(lockKey);
					}
				} catch (e: any) {
					console.warn("[autoSell] skip:", e?.message ?? e);
				}
			}
		}
	}

	if (soldCount > 0) {
		console.log(`[autoSell] Auto-sell executed for ${soldCount} copier(s).`);
	}
	return soldCount;
}
