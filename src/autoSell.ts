import { connection } from "./config";
import * as spl from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { getCopiers, executeCopySell, getCopierKeypairByPubkey } from "./copyManager";
import { store } from "./store";
import { fetchTokenInfo } from "./api";
import { TradeSignal } from "./types";

export interface AutoSellPolicy {
	enabled: boolean;
	sellPercent: number;
	// sell when price >= entryPrice * sellAtMultiple (0 = disabled)
	sellAtMultiple: number;
}

let policy: AutoSellPolicy = {
	enabled: false,
	sellPercent: 0.5,
	sellAtMultiple: 0,
};
let timer: any = null;
const entryPrices = new Map<string, number>();

export function getAutoSellPolicy(): AutoSellPolicy {
	return policy;
}

export function setAutoSellPolicy(p: AutoSellPolicy): void {
	policy = { enabled: p.enabled, sellPercent: p.sellPercent, sellAtMultiple: p.sellAtMultiple };
	if (p.enabled) {
		startAutoSell();
	}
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

async function getTokenBalance(copierPubkey: string, mint: string): Promise<number> {
	const keypair = getCopierKeypairByPubkey(copierPubkey);
	if (!keypair) return 0;
	const mintPk = new PublicKey(mint);
	const ata = await spl.getAssociatedTokenAddress(mintPk, keypair.publicKey);
	try {
		const balance = await connection.getTokenAccountBalance(ata);
		return Number(balance.value.amount);
	} catch {
		return 0;
	}
}

export async function runAutoSellOnce(): Promise<number> {
	const copiers = getCopiers().filter((c) => c.active);
	const creators = store.loadCreators();
	let soldCount = 0;

	for (const creator of creators) {
		for (const mint of creator.mints) {
			for (const copier of copiers) {
				if (!copier.creators.includes(creator.pubkey)) continue;
				try {
					const balance = await getTokenBalance(copier.pubkey, mint);
					if (balance <= 0) continue;

					const tokenInfo = await fetchTokenInfo(mint);
					const priceUsd = tokenInfo?.priceUsd ?? 0;
					const entryPrice = entryPrices.get(mint) ?? priceUsd;
					if (priceUsd > 0) entryPrices.set(mint, priceUsd);

					let amountToSell: number | null = null;
					let reason = "";

					if (policy.sellAtMultiple > 0 && priceUsd > 0) {
						if (priceUsd >= entryPrice * policy.sellAtMultiple) {
							amountToSell = Math.floor(balance);
							reason = `price>=entry*${policy.sellAtMultiple}`;
						}
					} else if (policy.enabled) {
						const amount = Math.floor(balance * policy.sellPercent);
						if (amount > 0) {
							amountToSell = amount;
							reason = `sellPercent=${policy.sellPercent}`;
						}
					}

					if (amountToSell == null) continue;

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
						console.log(
							`[autoSell] Sold ${amountToSell} of ${mint} for ${copier.pubkey} (${reason}).`,
						);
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