import axios from "axios";
import * as fs from "fs";
import * as path from "path";
import { PublicKey } from "@solana/web3.js";
import { connection, PUMP_PROGRAM, pollIntervalMs } from "./config";
import { fetchTransactionJson } from "./rpc";
import { collectInstructions } from "./signalEngine";
import { decodeTradeEvents } from "./signalEngine";

// DISC for create / create_v2 (sha256("global:create")[0..8] etc.)
const CREATE_DISCS = new Set([
	"181ec828051c0777",
	"d6904cec5f8b31b4",
]);

const CACHE_FILE = path.join(__dirname, "data", "creatorMints.json");
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h

interface CacheEntry {
	mints: string[];
	at: number;
}

function readCache(): Record<string, CacheEntry> {
	try {
		return JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
	} catch {
		return {};
	}
}

function writeCache(cache: Record<string, CacheEntry>) {
	try {
		fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
		fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
	} catch {}
}

/**
 * Discover every pump.fun mint a creator has created or traded.
 *
 * Strategy (best-effort, free, no paid APIs):
 *  1. pump.fun frontend API (returns all coins by creator) — fastest.
 *  2. On-chain scan of the creator's recent transactions (create + TradeEvent
 *     logs) — covers coins the API misses and "dev-sent" tokens.
 *
 * Results are cached for 1h to respect RPC rate limits.
 */
export async function discoverCreatorMints(
	creatorPubkey: string,
	force = false,
): Promise<string[]> {
	const cache = readCache();
	const cached = cache[creatorPubkey];
	if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
		return cached.mints;
	}

	const mints = new Set<string>();

	// 1. pump.fun frontend API (unofficial, may be unavailable).
	for (const base of [
		"https://frontend-api.pump.fun",
		"https://api.pump.fun",
	]) {
		try {
			const r = await axios.get(`${base}/coins`, {
				params: { creator: creatorPubkey, limit: 200, offset: 0, sort: "created_timestamp", order: "DESC" },
				timeout: 15000,
			});
			const coins = Array.isArray(r.data) ? r.data : r.data?.coins ?? r.data?.data ?? [];
			for (const c of coins) {
				if (c?.mint) mints.add(String(c.mint));
			}
			if (mints.size > 0) break;
		} catch {
			/* try next */
		}
	}

	// 2. On-chain scan of the creator's own transactions (covers traded + created).
	try {
		const creatorPk = new PublicKey(creatorPubkey);
		const sigs = await connection.getSignaturesForAddress(creatorPk, { limit: 60 });
		for (const s of sigs) {
			if (s.err) continue;
			let tx: any;
			try {
				tx = await fetchTransactionJson(s.signature);
			} catch {
				continue;
			}
			if (!tx) continue;

			// TradeEvent logs: mints this wallet created (creator field) or
			// traded (user field). Covers "coins he has" + "dev-sent" tokens.
			for (const ev of decodeTradeEvents(tx)) {
				if (ev.user === creatorPubkey || ev.creator === creatorPubkey) {
					mints.add(ev.mint);
				}
			}

			// Create / create_v2 instructions: mint is account[0].
			for (const ix of collectInstructions(tx)) {
				if (ix.programId !== PUMP_PROGRAM.toBase58()) continue;
				if (ix.accounts.length === 0) continue;
				let buf: Buffer;
				try {
					const bs58 = require("bs58");
					buf = Buffer.from(bs58.decode(ix.data));
				} catch {
					try {
						buf = Buffer.from(ix.data, "base64");
					} catch {
						continue;
					}
				}
				if (buf.length < 8) continue;
				const disc = buf.subarray(0, 8).toString("hex");
				if (CREATE_DISCS.has(disc)) {
					mints.add(ix.accounts[0]);
				}
			}
		}
	} catch (e: any) {
		console.warn("[creatorDiscovery] on-chain scan failed:", e?.message ?? e);
	}

	const result = [...mints];
	cache[creatorPubkey] = { mints: result, at: Date.now() };
	writeCache(cache);
	return result;
}

/**
 * Refresh mints for a list of creators and persist into the store.
 */
export async function refreshCreatorMints(creators: any[]): Promise<void> {
	for (const c of creators) {
		try {
			const mints = await discoverCreatorMints(c.pubkey, true);
			if (mints.length > 0) {
				c.mints = mints;
			}
		} catch (e: any) {
			console.warn("[creatorDiscovery] failed for", c.pubkey, e?.message);
		}
	}
}
