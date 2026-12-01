import { connection } from "./config";
import * as spl from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { getCopiers, executeCopySell, getCopierKeypairByPubkey } from "./copyManager";
import { store } from "./store";
import { fetchTokenInfo } from "./api";
import { TradeSignal } from "./types";
import { getMintTokenProgram, readBondingCurve } from "./pumpIx";
import * as fs from "fs";
import * as path from "path";

export interface AutoSellPolicy {
	enabled: boolean;
	sellPercent: number; // 0 = disabled; >0 = sell this % on take-profit
	sellAtMultiple: number; // 0 = disabled; >0 = sell all when price >= entry * this
	stopLossMultiple: number; // 0 = disabled; >0 = sell all when price <= entry * this
}

let policy: AutoSellPolicy = {
	enabled: false,
	sellPercent: 0,
	sellAtMultiple: 2,
	stopLossMultiple: 0.5,
};
let timer: any = null;
const ENTRY_FILE = path.join(__dirname, "data", "entryPrices.json");

function loadEntries(): Record<string, number> {
	try {
		return JSON.parse(fs.readFileSync(ENTRY_FILE, "utf-8"));
	} catch {
		return {};
	}
}
function saveEntries(entries: Record<string, number>) {
	try {
		fs.mkdirSync(path.dirname(ENTRY_FILE), { recursive: true });
		fs.writeFileSync(ENTRY_FILE, JSON.stringify(entries, null, 2));
	} catch {}
}

// entry price per mint (persisted)
const entryPrices = loadEntries();
// guard against stacked sells
const sellingInProgress = new Set<string>();

export function getAutoSellPolicy(): AutoSellPolicy {
	return policy;
}

export function setAutoSellPolicy(p: Partial<AutoSellPolicy>): void {
	policy = {
		enabled: p.enabled ?? policy.enabled,
		sellPercent: p.sellPercent ?? policy.sellPercent,
		sellAtMultiple: p.sellAtMultiple ?? policy.sellAtMultiple,
		stopLossMultiple: p.stopLossMultiple ?? policy.stopLossMultiple,
	};
	if (p.enabled) startAutoSell();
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

// Record real entry price at buy time (called by engine on successful buy)
export function recordBuyEntry(mint: string, entryPriceUsd: number) {
	if (entryPriceUsd > 0 && !entryPrices[mint]) {
		entryPrices[mint] = entryPriceUsd;
		saveEntries(entryPrices);
	}
}

async function getTokenBalance(copierPubkey: string, mint: string): Promise<number> {
	const keypair = getCopierKeypairByPubkey(copierPubkey);
	if (!keypair) return 0;
	const mintPk = new PublicKey(mint);
	const tokenProgram = await getMintTokenProgram(connection, mintPk);
	const ata = await spl.getAssociatedTokenAddress(mintPk, keypair.publicKey, true, tokenProgram);
	try {
		const balance = await connection.getTokenAccountBalance(ata);
		return Number(balance.value.amount);
	} catch {
		return 0;
	}
}

async function getPriceUsd(mint: string): Promise<number> {
	const info = await fetchTokenInfo(mint);
	if (info?.priceUsd && info.priceUsd > 0) return info.priceUsd;
	// Fallback: compute from bonding curve reserves
	try {
		const curve = await readBondingCurve(connection, new PublicKey(mint));
		if (curve && curve.virtualTokenReserves > 0n) {
			return Number(curve.virtualQuoteReserves) / Number(curve.virtualTokenReserves);
		}
	} catch {}
	return 0;
}

export async function runAutoSellOnce(): Promise<number> {
	const copiers = getCopiers().filter((c) => c.active);
	const creators = store.loadCreators();
	let soldCount = 0;

	for (const creator of creators) {
		for (const mint of creator.mints) {
			const entryPrice = entryPrices[mint];
			if (!entryPrice || entryPrice <= 0) continue; // no entry recorded → skip

			const priceUsd = await getPriceUsd(mint);
			if (priceUsd <= 0) continue;

			for (const copier of copiers) {
				if (!copier.creators.includes(creator.pubkey)) continue;
				const lockKey = `${copier.pubkey}:${mint}`;
				if (sellingInProgress.has(lockKey)) continue;

				try {
					const balance = await getTokenBalance(copier.pubkey, mint);
					if (balance <= 0) continue;

					let amountToSell: number | null = null;
					let reason = "";

					// Stop-loss
					if (policy.stopLossMultiple > 0 && priceUsd <= entryPrice * policy.stopLossMultiple) {
						amountToSell = Math.floor(balance);
						reason = `stopLoss<=entry*${policy.stopLossMultiple}`;
					}
					// Take-profit (full exit)
					else if (policy.sellAtMultiple > 0 && priceUsd >= entryPrice * policy.sellAtMultiple) {
						amountToSell = Math.floor(balance);
						reason = `price>=entry*${policy.sellAtMultiple}`;
					}
					// Partial take-profit
					else if (policy.enabled && policy.sellPercent > 0 && priceUsd >= entryPrice * 1.1) {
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