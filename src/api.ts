import axios from "axios";
import { PublicKey } from "@solana/web3.js";
import { connection, PUMP_PROGRAM } from "./config";
import { TrackedCreator } from "./types";

const API_BASE = process.env.DEXSCREENER_API_URL || "https://api.dexscreener.com";

export interface TokenInfo {
	mint: string;
	name?: string;
	symbol?: string;
	priceUsd?: number;
	liquidityUsd?: number;
	volumeUsd?: number;
	fdvUsd?: number;
	marketCapUsd?: number;
}

function extractList(data: any): any[] {
	if (Array.isArray(data)) return data;
	if (Array.isArray(data?.data)) return data.data;
	if (Array.isArray(data?.creators)) return data.creators;
	if (Array.isArray(data?.data?.creators)) return data.data.creators;
	if (Array.isArray(data?.data?.data)) return data.data.data;
	return [];
}

interface TrendingToken {
	mint: string;
	boosts: number;
	volumeUsd: number;
}

// DexScreener free public API: latest boosted + profiled tokens (no key, ~60 req/min).
async function fetchTrendingTokens(limit: number): Promise<TrendingToken[]> {
	const tokens = new Map<string, TrendingToken>();

	try {
		const { data } = await axios.get(`${API_BASE}/token-boosts/top/v1`, {
			timeout: 15000,
		});
		for (const row of extractList(data)) {
			if (row?.chainId !== "solana" || !row?.tokenAddress) continue;
			tokens.set(row.tokenAddress, {
				mint: row.tokenAddress,
				boosts: Number(row.totalAmount ?? row.amount ?? 0),
				volumeUsd: 0,
			});
		}
	} catch (e: any) {
		console.error("[api] token-boosts/top failed:", e?.message);
	}

	if (tokens.size < limit) {
		try {
			const { data } = await axios.get(`${API_BASE}/token-profiles/latest/v1`, {
				timeout: 15000,
			});
			for (const row of extractList(data)) {
				if (row?.chainId !== "solana" || !row?.tokenAddress) continue;
				if (!tokens.has(row.tokenAddress)) {
					tokens.set(row.tokenAddress, {
						mint: row.tokenAddress,
						boosts: 0,
						volumeUsd: 0,
					});
				}
			}
		} catch (e: any) {
			console.error("[api] token-profiles/latest failed:", e?.message);
		}
	}

	const list = [...tokens.values()].slice(0, Math.max(limit, 10));

	// Enrich with 24h volume in a single batched call (max 30 addresses).
	const batch = list
		.slice(0, 30)
		.map((t) => t.mint)
		.join(",");
	if (batch) {
		try {
			const { data } = await axios.get(`${API_BASE}/latest/dex/tokens/${batch}`, {
				timeout: 15000,
			});
			const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
			for (const p of pairs) {
				const addr = p?.baseToken?.address;
				if (!addr) continue;
				const token = list.find((t) => t.mint === addr);
				if (token) token.volumeUsd = Number(p?.volume?.h24 ?? 0);
			}
		} catch (e: any) {
			console.error("[api] latest/dex/tokens failed:", e?.message);
		}
	}

	return list;
}

// Read the creator pubkey from the pump.fun bonding curve account.
// Layout: 8 discriminator + 5*u64 (40) + 1 bool (complete) => creator at offset 49.
export async function fetchTokenCreator(mint: string): Promise<string | null> {
	try {
		const [bondingCurve] = PublicKey.findProgramAddressSync(
			[Buffer.from("bonding-curve"), new PublicKey(mint).toBytes()],
			PUMP_PROGRAM,
		);
		const info = await connection.getAccountInfo(bondingCurve);
		if (!info || info.data.length < 81) return null;
		return new PublicKey(info.data.subarray(49, 81)).toBase58();
	} catch (e: any) {
		console.error(`[api] Failed to read bonding curve for ${mint}:`, e?.message);
		return null;
	}
}

// Free public API (DexScreener) - no API key, no paid tier required.
// "Top creators" are derived from trending pump.fun tokens: the bonding curve
// creator wallet is the trader we can follow, and its mints are what we poll.
export async function fetchTopCreators(limit = 50): Promise<TrackedCreator[]> {
	const tokens = await fetchTrendingTokens(limit);
	const byCreator = new Map<string, TrackedCreator>();

	for (const token of tokens) {
		const creatorPubkey = await fetchTokenCreator(token.mint);
		if (!creatorPubkey) continue;
		const existing = byCreator.get(creatorPubkey);
		if (existing) {
			if (!existing.mints.includes(token.mint)) existing.mints.push(token.mint);
			existing.volumeUsd += token.volumeUsd;
			existing.followers += token.boosts;
			continue;
		}
		byCreator.set(creatorPubkey, {
			pubkey: creatorPubkey,
			source: "dexscreener",
			followers: token.boosts,
			volumeUsd: token.volumeUsd,
			active: true,
			mints: [token.mint],
		});
	}

	return [...byCreator.values()]
		.sort((a, b) => b.volumeUsd - a.volumeUsd)
		.slice(0, limit);
}

export async function fetchTokenInfo(mint: string): Promise<TokenInfo | null> {
	try {
		const { data } = await axios.get(`${API_BASE}/latest/dex/tokens/${mint}`, {
			timeout: 15000,
		});
		const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
		const pair =
			pairs.find((p: any) => p?.chainId === "solana") ?? pairs[0];
		if (!pair) return null;
		return {
			mint,
			name: pair?.baseToken?.name,
			symbol: pair?.baseToken?.symbol,
			priceUsd: Number(pair?.priceUsd ?? 0) || undefined,
			liquidityUsd: Number(pair?.liquidity?.usd ?? 0),
			volumeUsd: Number(pair?.volume?.h24 ?? 0),
			fdvUsd: Number(pair?.fdv ?? 0),
			marketCapUsd: Number(pair?.marketCap ?? 0),
		};
	} catch (e) {
		console.error(`[api] Failed to fetch token ${mint}.`, e);
		return null;
	}
}
