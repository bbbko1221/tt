import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { connection, PUMP_PROGRAM, pollIntervalMs } from "./config";
import { fetchTransactionJson, RpcRateLimitError } from "./rpc";
import { store, pushSignal } from "./store";
import { TrackedCreator, TradeSignal } from "./types";
import { TRADE_EVENT_DISC, DISC } from "./pumpIx";

export interface CopyTradeSignalHandler {
	(signal: TradeSignal): void;
}

export interface TrackedMint {
	mint: string;
	creatorPubkey: string;
}

let running = false;
let timer: any = null;
const handlers: CopyTradeSignalHandler[] = [];
const processedSignatures = new Set<string>();
const MAX_PROCESSED_SIGNATURES = 20000;

// Bounded dedupe set: drop the oldest entry once the cap is reached.
function markProcessed(signature: string): void {
	processedSignatures.add(signature);
	if (processedSignatures.size > MAX_PROCESSED_SIGNATURES) {
		const oldest = processedSignatures.values().next().value;
		if (oldest) processedSignatures.delete(oldest);
	}
}

export function onCopyTradeSignal(handler: CopyTradeSignalHandler): () => void {
	handlers.push(handler);
	return () => {
		const idx = handlers.indexOf(handler);
		if (idx >= 0) handlers.splice(idx, 1);
	};
}

export function getEngineState(): { running: boolean; mints: TrackedMint[] } {
	return { running, mints: getTrackedMints() };
}

export function getTrackedMints(): TrackedMint[] {
	const creators: TrackedCreator[] = store.loadCreators();
	const mints: TrackedMint[] = [];
	for (const creator of creators) {
		for (const mint of creator.mints) {
			if (
				!mints.some(
					(m) => m.mint === mint && m.creatorPubkey === creator.pubkey,
				)
			) {
				mints.push({ mint, creatorPubkey: creator.pubkey });
			}
		}
	}
	return mints;
}

const wsSubs: number[] = [];

export function startCopyTradeEngine(): boolean {
	if (running) return false;
	const mints = getTrackedMints();
	if (mints.length === 0) {
		console.log("[engine] No tracked mints. Add a creator + mint first.");
		return false;
	}
	running = true;
	timer = setInterval(() => {
		void pollMints(mints);
	}, pollIntervalMs);
	// immediate first poll
	void pollMints(mints);

	// Optional real-time WebSocket monitoring (sub-second detection).
	if (process.env.REALTIME_WS_ENABLED === "true") {
		startRealtimeMonitor(mints);
	}
	return true;
}

export function stopCopyTradeEngine(): void {
	if (timer) clearInterval(timer);
	timer = null;
	for (const id of wsSubs) {
		try {
			connection.removeOnLogsListener(id);
		} catch {}
	}
	wsSubs.length = 0;
	running = false;
}

function startRealtimeMonitor(mints: TrackedMint[]) {
	for (const { mint, creatorPubkey } of mints) {
		try {
			const { PublicKey } = require("@solana/web3.js");
			const bondingCurve = PublicKey.findProgramAddressSync(
				[Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()],
				PUMP_PROGRAM,
			)[0];
			const id = connection.onLogs(
				bondingCurve,
				(logs) => {
					if (logs.err) return;
					void (async () => {
						try {
							const tx = await fetchTransactionJson(logs.signature);
							if (!tx) return;
							if (processedSignatures.has(logs.signature)) return;
							const signals = await processSignature(mint, creatorPubkey, logs.signature);
							markProcessed(logs.signature);
							for (const signal of signals) {
								pushSignal(signal);
								for (const handler of handlers) handler(signal);
							}
						} catch {}
					})();
				},
				"confirmed",
			);
			wsSubs.push(id);
		} catch (e: any) {
			console.warn("[realtime] subscribe failed:", e?.message);
		}
	}
	console.log(`[realtime] Subscribed to ${wsSubs.length} bonding curves.`);
}

function getBondingCurvePda(mint: string): PublicKey {
	const [bondingCurve] = PublicKey.findProgramAddressSync(
		[Buffer.from("bonding-curve"), new PublicKey(mint).toBytes()],
		PUMP_PROGRAM,
	);
	return bondingCurve;
}

// Current pump.fun instruction discriminators (sha256("global:<ix>")[0..8]).
// Covers every buy/sell variant the program now accepts (legacy, v2, v3,
// exact-in, exact-quote-in) so routed / Token-2022 trades are still caught.
const INSTRUCTION_LAYOUT: {
	[hex: string]: { side: "buy" | "sell"; tokenOffset: number; solOffset: number };
} = {
	[DISC.buy.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	[DISC.buyV2.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	[DISC.buyV3.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	[DISC.buyExactSolIn.toString("hex")]: { side: "buy", tokenOffset: 16, solOffset: 8 },
	[DISC.buyExactQuoteInV2.toString("hex")]: {
		side: "buy",
		tokenOffset: 16,
		solOffset: 8,
	},
	[DISC.buyExactQuoteInV3.toString("hex")]: {
		side: "buy",
		tokenOffset: 16,
		solOffset: 8,
	},
	[DISC.sell.toString("hex")]: { side: "sell", tokenOffset: 8, solOffset: 16 },
	[DISC.sellV2.toString("hex")]: { side: "sell", tokenOffset: 8, solOffset: 16 },
	[DISC.sellV3.toString("hex")]: { side: "sell", tokenOffset: 8, solOffset: 16 },
};

function decodePumpInstructionBuffer(
	buf: Buffer,
): { side: "buy" | "sell"; tokenAmount: string; solAmount: string } | null {
	if (buf.length < 8) return null;
	const layout = INSTRUCTION_LAYOUT[buf.subarray(0, 8).toString("hex")];
	if (!layout) return null;
	if (layout.side === "sell") {
		if (buf.length < 16) return null;
		return {
			side: "sell",
			tokenAmount: buf.readBigUInt64LE(8).toString(),
			solAmount: "0",
		};
	}
	if (buf.length < 24) return null;
	return {
		side: "buy",
		tokenAmount: buf.readBigUInt64LE(layout.tokenOffset).toString(),
		solAmount: buf.readBigUInt64LE(layout.solOffset).toString(),
	};
}

// Instruction data can be base58 ("json" encoding) or base64 ("jsonParsed").
export function decodePumpInstruction(
	data: string,
): { side: "buy" | "sell"; tokenAmount: string; solAmount: string } | null {
	if (!data) return null;
	let buf: Buffer;
	try {
		buf = Buffer.from(bs58.decode(data));
	} catch {
		buf = Buffer.from(data, "base64");
	}
	return decodePumpInstructionBuffer(buf);
}

// ---------------- TradeEvent log decoding (primary, covers all variants) ----------------
//
// Anchor emits a `Program data: <base64>` log per CPI event. The pump program
// emits `TradeEvent` for every buy/sell, including V3 and exact-in paths.
// Layout (after 8-byte discriminator): mint(32), sol_amount(u64), token_amount(u64),
// is_buy(bool), user(32) -> at least 89 bytes total.
interface DecodedTradeEvent {
	mint: string;
	user: string;
	creator: string;
	isBuy: boolean;
	tokenAmount: string;
	solAmount: string;
}

export function decodeTradeEvents(tx: any): DecodedTradeEvent[] {
	const out: DecodedTradeEvent[] = [];
	const logs: string[] = tx?.meta?.logMessages ?? [];
	for (const log of logs) {
		if (typeof log !== "string" || !log.startsWith("Program data: ")) continue;
		let buf: Buffer;
		try {
			buf = Buffer.from(
				log.slice("Program data: ".length).trim(),
				"base64",
			);
		} catch {
			continue;
		}
		if (buf.length < 89) continue;
		if (!buf.subarray(0, 8).equals(TRADE_EVENT_DISC)) continue;
		try {
			out.push({
				mint: new PublicKey(buf.subarray(8, 40)).toBase58(),
				solAmount: buf.readBigUInt64LE(40).toString(),
				tokenAmount: buf.readBigUInt64LE(48).toString(),
				isBuy: buf[56] !== 0,
				user: new PublicKey(buf.subarray(57, 89)).toBase58(),
				creator: buf.length >= 209
					? new PublicKey(buf.subarray(177, 209)).toBase58()
					: "",
			});
		} catch {
			continue;
		}
	}
	return out;
}

export interface DecodedInstruction {
	programId: string;
	accounts: string[];
	data: string;
}

// Normalize top-level + inner instructions to { programId, accounts[], data }.
// Works with the "json" encoding: web3.js returns accountKeys as PublicKey
// objects and instructions carry numeric indexes (programIdIndex / accounts).
export function collectInstructions(tx: any): DecodedInstruction[] {
	const message = tx?.transaction?.message;
	const keys: string[] = (message?.accountKeys ?? []).map((k: any) => {
		if (typeof k === "string") return k;
		if (typeof k?.toBase58 === "function") return k.toBase58();
		return k?.pubkey;
	});
	const out: DecodedInstruction[] = [];

	const programIdOf = (ix: any): string | undefined => {
		if (typeof ix?.programId === "string") return ix.programId;
		if (typeof ix?.programId?.toBase58 === "function") {
			return ix.programId.toBase58();
		}
		const fromMap = message?.indexToProgramIds?.get?.(ix?.programIdIndex);
		if (fromMap) {
			return typeof fromMap === "string" ? fromMap : fromMap.toBase58();
		}
		return keys[ix?.programIdIndex];
	};

	const push = (ix: any) => {
		const programId = programIdOf(ix);
		if (!programId) return;
		const accounts = (ix?.accounts ?? [])
			.map((a: any) => (typeof a === "string" ? a : keys[a]))
			.filter((a: any) => typeof a === "string");
		const data = typeof ix?.data === "string" ? ix.data : "";
		out.push({ programId, accounts, data });
	};

	for (const ix of message?.instructions ?? []) push(ix);
	for (const inner of tx?.meta?.innerInstructions ?? []) {
		for (const ix of inner?.instructions ?? []) push(ix);
	}
	return out;
}

async function processSignature(
	mint: string,
	creatorPubkey: string,
	signature: string,
): Promise<TradeSignal[]> {
	const tx = await fetchTransactionJson(signature);
	if (!tx) return [];
	const out: TradeSignal[] = [];
	const seen = new Set<string>();
	const push = (side: "buy" | "sell", tokenAmount: string, solAmount: string) => {
		const key = `${side}:${tokenAmount}:${solAmount}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({
			signature,
			creatorPubkey,
			mint,
			side,
			tokenAmount,
			solAmount,
			timestamp: Date.now(),
			status: "pending_approval",
		});
	};

	// Primary: TradeEvent logs (covers buy/sell v3, exact-in and routed trades).
	for (const ev of decodeTradeEvents(tx)) {
		if (ev.mint !== mint) continue;
		if (ev.user !== creatorPubkey) continue;
		push(ev.isBuy ? "buy" : "sell", ev.tokenAmount, ev.solAmount);
	}
	if (out.length > 0) return out;

	// Fallback: instruction data (older txs without event logs).
	for (const ix of collectInstructions(tx)) {
		if (ix.programId !== PUMP_PROGRAM.toBase58()) continue;
		if (!ix.accounts.includes(creatorPubkey)) continue;
		const decoded = decodePumpInstruction(ix.data);
		if (!decoded) continue;
		push(decoded.side, decoded.tokenAmount, decoded.solAmount);
	}
	return out;
}

async function pollMints(mints: TrackedMint[]): Promise<void> {
	for (const { mint, creatorPubkey } of mints) {
		let signatures: string[];
		try {
			const pda = getBondingCurvePda(mint);
			// Always re-scan the latest signatures and dedupe locally: failed
			// inspections are retried on the next poll instead of being lost.
			const sigs =
				(await connection.getSignaturesForAddress(pda, { limit: 50 })) ?? [];
			signatures = sigs
				.map((s: any) => s.signature)
				.filter((s: string) => !!s);
		} catch (e: any) {
			console.error(
				"[engine] Failed to list signatures for",
				mint.slice(0, 10),
				e?.message ?? e,
			);
			continue;
		}

		let rateLimited = false;
		for (const sig of signatures) {
			if (processedSignatures.has(sig)) continue;
			try {
				const signals = await processSignature(mint, creatorPubkey, sig);
				markProcessed(sig);
				for (const signal of signals) {
					pushSignal(signal);
					for (const handler of handlers) handler(signal);
				}
			} catch (e: any) {
				if (e instanceof RpcRateLimitError) {
					console.warn(
						"[engine] RPC rate limit reached; retrying on next poll.",
					);
					rateLimited = true;
					break;
				}
				// Transient failure: leave it unprocessed so it is retried.
				console.warn(
					`[engine] Failed to inspect ${sig.slice(0, 10)}...:`,
					e?.message ?? e,
				);
			}
		}
		if (rateLimited) break;
	}
}
