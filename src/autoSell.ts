import { connection } from "./config";
import * as spl from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { getCopiers, executeCopySell, getCopierKeypairByPubkey } from "./copyManager";
import { store } from "./store";
import { TradeSignal } from "./types";
import { getMintTokenProgram, readBondingCurve } from "./pumpIx";
import { shouldClearEntry, isSellBeforeEntry } from "./core/signalGuards";
import * as fs from "fs";
import * as path from "path";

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
const ENTRY_FILE = path.join(__dirname, "data", "entryPrices.json");
const PARTIAL_FILE = path.join(__dirname, "data", "partialTaken.json");

function loadJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return fallback;
	}
}
function saveJson(file: string, data: any) {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(data, null, 2));
	} catch {}
}

// entry prices keyed by "copierPubkey:mint" (lamports per token)
const entryPrices: Record<string, number> = loadJson(ENTRY_FILE, {});
const entryTimestamps: Record<string, number> = loadJson(ENTRY_FILE.replace("entryPrices", "entryTimestamps"), {});
const partialTaken: Set<string> = new Set(loadJson(PARTIAL_FILE, [] as string[]));

export function getAutoSellPolicy(): AutoSellPolicy {
	return policy;
}

/** True if a creator sell happened before any known copier entry on this mint. */
export function isSellBeforeAnyEntry(mint: string, sellBlockTimeMs: number): boolean {
	if (!(sellBlockTimeMs > 0)) return false;
	const entries = Object.entries(entryTimestamps)
		.filter(([k]) => k.endsWith(`:${mint}`))
		.map(([, v]) => v);
	if (entries.length === 0) return false;
	return entries.every((entryMs) => isSellBeforeEntry(sellBlockTimeMs, entryMs));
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

function entryKey(copierPubkey: string, mint: string): string {
	return `${copierPubkey}:${mint}`;
}

// Record entry price when a buy lands. Per-copier.
export function recordBuyEntry(copierPubkey: string, mint: string, entryPriceLamportsPerToken: number) {
	const key = entryKey(copierPubkey, mint);
	if (entryPriceLamportsPerToken > 0 && !entryPrices[key]) {
		entryPrices[key] = entryPriceLamportsPerToken;
		entryTimestamps[key] = Date.now();
		saveJson(ENTRY_FILE, entryPrices);
		saveJson(ENTRY_FILE.replace("entryPrices", "entryTimestamps"), entryTimestamps);
	}
}

// Clear entry after a full exit so re-entry records a fresh price.
export function clearBuyEntry(copierPubkey: string, mint: string) {
	const key = entryKey(copierPubkey, mint);
	if (entryPrices[key]) {
		delete entryPrices[key];
		saveJson(ENTRY_FILE, entryPrices);
	}
	if (entryTimestamps[key]) {
		delete entryTimestamps[key];
		saveJson(ENTRY_FILE.replace("entryPrices", "entryTimestamps"), entryTimestamps);
	}
	partialTaken.delete(key);
	saveJson(PARTIAL_FILE, [...partialTaken]);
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
	} catch (e: any) {
		// Distinguish "account not found" (position closed) from RPC error.
		const msg = String(e?.message ?? e);
		if (msg.includes("could not find account") || msg.includes("Invalid param")) {
			return -1; // sentinel: account genuinely absent
		}
		// RPC error (429, timeout, etc.) — return -2 to signal "unknown"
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

const sellingInProgress = new Set<string>();

export async function runAutoSellOnce(): Promise<number> {
	if (!policy.enabled) return 0;
	const copiers = getCopiers().filter((c) => c.active);
	const creators = store.loadCreators();
	let soldCount = 0;

	for (const creator of creators) {
		for (const mint of creator.mints) {
			// Only consider (copier, mint) pairs that actually have an entry.
			const positions = copiers
				.filter((c) => c.creators.includes(creator.pubkey) && entryPrices[entryKey(c.pubkey, mint)] > 0)
				.map((c) => ({ copier: c, key: entryKey(c.pubkey, mint), entryPrice: entryPrices[entryKey(c.pubkey, mint)] }));
			if (positions.length === 0) continue; // no RPC call for mints without positions

			const price = await getPriceLamportsPerToken(mint);
			if (price <= 0) continue;

			for (const { copier, key, entryPrice } of positions) {

				const lockKey = `${copier.pubkey}:${mint}`;
				if (sellingInProgress.has(lockKey)) continue;

				try {
					const balance = await getTokenBalance(copier.pubkey, mint);
					if (balance === -1 || balance === 0) {
						// Account absent or zero balance — position may be closed.
						// Don't clear entry if recorded < 60s ago (RPC lag).
						if (shouldClearEntry(Date.now(), entryTimestamps[key])) {
							clearBuyEntry(copier.pubkey, mint);
						}
						continue;
					}
					if (balance === -2) {
						// RPC error — skip without touching entry
						continue;
					}
					if (balance < 0) continue;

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
					} else if (policy.sellPercent > 0 && price >= entryPrice * 1.1 && !partialTaken.has(key)) {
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
							if (reason.startsWith("takeProfit")) {
								partialTaken.add(key);
								saveJson(PARTIAL_FILE, [...partialTaken]);
							}
							if (fullExit) {
								clearBuyEntry(copier.pubkey, mint);
							}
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