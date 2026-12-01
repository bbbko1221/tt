import { connection } from "./config";
import * as spl from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { getCopiers, executeCopySell, getCopierKeypairByPubkey } from "./copyManager";
import { store } from "./store";
import { TradeSignal } from "./types";
import { getMintTokenProgram, readBondingCurve } from "./pumpIx";
import * as fs from "fs";
import * as path from "path";

export interface AutoSellPolicy {
	enabled: boolean;
	sellPercent: number; // 0 = disabled
	sellAtMultiple: number; // 0 = disabled
	stopLossMultiple: number; // 0 = disabled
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

// entry price per mint in lamports-per-token (same unit as curve price)
const entryPrices = loadEntries();
const sellingInProgress = new Set<string>();
const PARTIAL_FILE = path.join(__dirname, "data", "partialTaken.json");
function loadPartial(): Set<string> {
	try {
		return new Set(JSON.parse(fs.readFileSync(PARTIAL_FILE, "utf-8")));
	} catch {
		return new Set();
	}
}
function savePartial(s: Set<string>) {
	try {
		fs.mkdirSync(path.dirname(PARTIAL_FILE), { recursive: true });
		fs.writeFileSync(PARTIAL_FILE, JSON.stringify([...s]));
	} catch {}
}
const partialTaken = loadPartial();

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

export function recordBuyEntry(mint: string, entryPriceLamportsPerToken: number) {
	if (entryPriceLamportsPerToken > 0 && !entryPrices[mint]) {
		entryPrices[mint] = entryPriceLamportsPerToken;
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

// Price in lamports per token (same unit as entry price)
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
	if (!policy.enabled) return 0; // disabled → do nothing
	const copiers = getCopiers().filter((c) => c.active);
	const creators = store.loadCreators();
	let soldCount = 0;

	for (const creator of creators) {
		for (const mint of creator.mints) {
			const entryPrice = entryPrices[mint];
			if (!entryPrice || entryPrice <= 0) continue;

			const price = await getPriceLamportsPerToken(mint);
			if (price <= 0) continue;

			for (const copier of copiers) {
				if (!copier.creators.includes(creator.pubkey)) continue;
				const lockKey = `${copier.pubkey}:${mint}`;
				if (sellingInProgress.has(lockKey)) continue;

				try {
					const balance = await getTokenBalance(copier.pubkey, mint);
					if (balance <= 0) continue;

					let amountToSell: number | null = null;
					let reason = "";

					if (policy.stopLossMultiple > 0 && price <= entryPrice * policy.stopLossMultiple) {
						amountToSell = Math.floor(balance);
						reason = `stopLoss<=entry*${policy.stopLossMultiple}`;
					} else if (policy.sellAtMultiple > 0 && price >= entryPrice * policy.sellAtMultiple) {
						amountToSell = Math.floor(balance);
						reason = `price>=entry*${policy.sellAtMultiple}`;
					} else if (policy.sellPercent > 0 && price >= entryPrice * 1.1 && !partialTaken.has(`${copier.pubkey}:${mint}`)) {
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
								partialTaken.add(`${copier.pubkey}:${mint}`);
								savePartial(partialTaken);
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