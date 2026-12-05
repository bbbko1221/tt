import bs58 from "bs58";
import { Connection, PublicKey } from "@solana/web3.js";
import {
	connection,
	rpc,
	PUMP_PROGRAM,
	pollIntervalMs,
	ENABLE_WS,
	SOLANA_WS_URL,
	COPY_TRADE_FALLBACK_POLL_MS,
	WS_HEARTBEAT_MS,
} from "./config";
import { WsWatcher } from "./wsWatcher";
import { markDetected, type DetectMode } from "./latency";
import { fetchTransactionJson, RpcRateLimitError } from "./rpc";
import { store, pushSignal } from "./store";
import { TrackedCreator, TradeSignal } from "./types";
import { TRADE_EVENT_DISC, DISC } from "./pumpIx";
import { isBuyStale } from "./core/signalGuards";
import { isSellBeforeAnyEntry } from "./core/entryLedger";
import { positionLedger } from "./position-ledger";
import * as fs from "fs";
import * as path from "path";

export interface CopyTradeSignalHandler {
	(signal: TradeSignal): void;
}

export interface TrackedMint {
	mint: string;
	creatorPubkey: string;
}

let running = false;
let timer: any = null;
let wsWatcher: WsWatcher | null = null;
const handlers: CopyTradeSignalHandler[] = [];
const processedSignatures = new Set<string>();
const MAX_PROCESSED_SIGNATURES = 20000;
const inFlight = new Set<string>(); // signatures currently being processed

// Re-entrance guard for polling
let polling = false;

// Persisted cursors per mint address (newest signature seen)
const CURSOR_FILE = path.join(__dirname, "data", "signalCursors.json");
function loadCursors(): Record<string, string> {
	try {
		return JSON.parse(fs.readFileSync(CURSOR_FILE, "utf-8"));
	} catch {
		return {};
	}
}
function saveCursors(cursors: Record<string, string>) {
	try {
		fs.mkdirSync(path.dirname(CURSOR_FILE), { recursive: true });
		fs.writeFileSync(CURSOR_FILE, JSON.stringify(cursors, null, 2));
	} catch {}
}

// Max age for a buy signal to be considered actionable (ms)
const MAX_SIGNAL_AGE_MS = 10_000;
// Engine start time for filtering old sells on first poll
let engineStartTime = 0;

// Dedupe key: a signature can carry trades for several tracked creators, so a
// per-mint or per-signature key would drop the second creator's signal.
function sigKey(creatorPubkey: string, signature: string): string {
	return `${creatorPubkey}:${signature}`;
}
// Cursor key: tracking is per (mint, creator); a per-mint cursor would let one
// creator's poll skip the other creator's trades on the same mint.
function cursorKey(mint: string, creatorPubkey: string): string {
	return `${creatorPubkey}:${mint}`;
}

// Bounded dedupe set
function markProcessed(key: string): void {
	processedSignatures.add(key);
	if (processedSignatures.size > MAX_PROCESSED_SIGNATURES) {
		const oldest = processedSignatures.values().next().value;
		if (oldest) processedSignatures.delete(oldest);
	}
	inFlight.delete(key);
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

export function startCopyTradeEngine(): boolean {
	if (running) return false; // already running, don't reset
	engineStartTime = Math.floor(Date.now() / 1000);
	const mints = getTrackedMints();
	if (mints.length === 0) {
		console.log("[engine] No tracked mints. Add a creator + mint first.");
		return false;
	}
	running = true;
	const interval = ENABLE_WS ? COPY_TRADE_FALLBACK_POLL_MS : pollIntervalMs;
	timer = setInterval(() => {
		void pollMints();
	}, interval);
	if (ENABLE_WS) {
		wsWatcher = new WsWatcher({
			connection: new Connection(rpc, {
				wsEndpoint: SOLANA_WS_URL,
				commitment: "confirmed",
			}),
			getMints: getTrackedMints,
			bondingCurvePda: (mint) => getBondingCurvePda(mint),
			onSignature: (mint, creator, sig) =>
				ingestSignature(mint, creator, sig, "ws"),
			onError: (e) =>
				console.warn("[engine] WS error:", e?.message ?? e),
			heartbeatMs: WS_HEARTBEAT_MS,
		});
		wsWatcher.start();
		console.log(
			`[engine] WebSocket detection enabled (fallback poll ${interval}ms).`,
		);
	}
	// immediate first poll
	void pollMints();
	return true;
}

export function stopCopyTradeEngine(): void {
	if (timer) clearInterval(timer);
	timer = null;
	if (wsWatcher) {
		wsWatcher.stop();
		wsWatcher = null;
	}
	running = false;
	polling = false;
}

// ---------------- PDA helper ----------------
function getBondingCurvePda(mint: string): PublicKey {
	const [bondingCurve] = PublicKey.findProgramAddressSync(
		[Buffer.from("bonding-curve"), new PublicKey(mint).toBytes()],
		PUMP_PROGRAM,
	);
	return bondingCurve;
}

// ---------------- Discriminator table ----------------
const INSTRUCTION_LAYOUT: {
	[hex: string]: { side: "buy" | "sell"; tokenOffset: number; solOffset: number };
} = {
	[DISC.buy.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	[DISC.buyV2.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	[DISC.buyV3.toString("hex")]: { side: "buy", tokenOffset: 8, solOffset: 16 },
	// buy_exact_sol_in / buy_exact_quote_in carry min_tokens_out, not the actual
	// token amount, and no SOL amount is attributable in the quote-in variants.
	// They are intentionally absent: without a TradeEvent the signal is unsizable
	// and must not be emitted with a floor as if it were the fill.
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

export interface DecodedInstruction {
	programId: string;
	accounts: string[];
	data: string;
}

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

// ---------------- TradeEvent log decoding ----------------
export interface DecodedTradeEvent {
	mint: string;
	user: string;
	creator: string;
	isBuy: boolean;
	tokenAmount: string;
	solAmount: string;
	blockTime: number;
	virtualSolReserves: string;
	virtualTokenReserves: string;
}

export function decodeTradeEvents(tx: any): DecodedTradeEvent[] {
	const out: DecodedTradeEvent[] = [];
	const logs: string[] = tx?.meta?.logMessages ?? [];
	for (const log of logs) {
		if (typeof log !== "string" || !log.startsWith("Program data: ")) continue;
		let buf: Buffer;
		try {
			buf = Buffer.from(log.slice("Program data: ".length).trim(), "base64");
		} catch {
			continue;
		}
		if (buf.length < 89) continue;
		if (!buf.subarray(0, 8).equals(TRADE_EVENT_DISC)) continue;
		try {
			// virtual_sol_reserves at offset 97-105, virtual_token_reserves at 105-113
			const vSol = buf.length >= 113 ? buf.readBigUInt64LE(97).toString() : "0";
			const vToken = buf.length >= 113 ? buf.readBigUInt64LE(105).toString() : "0";
			out.push({
				mint: new PublicKey(buf.subarray(8, 40)).toBase58(),
				solAmount: buf.readBigUInt64LE(40).toString(),
				tokenAmount: buf.readBigUInt64LE(48).toString(),
				isBuy: buf[56] !== 0,
				user: new PublicKey(buf.subarray(57, 89)).toBase58(),
				creator: buf.length >= 209
					? new PublicKey(buf.subarray(177, 209)).toBase58()
					: "",
				blockTime: tx.blockTime ?? 0,
				virtualSolReserves: vSol,
				virtualTokenReserves: vToken,
			});
		} catch {
			continue;
		}
	}
	return out;
}

// ---------------- processSignature ----------------
async function processSignature(
	mint: string,
	creatorPubkey: string,
	signature: string,
): Promise<TradeSignal[]> {
	// Dedup: if already in flight or processed, skip
	const key = sigKey(creatorPubkey, signature);
	if (inFlight.has(key) || processedSignatures.has(key)) {
		return [];
	}
	inFlight.add(key);

	try {
		const tx = await fetchTransactionJson(signature);
		if (!tx) {
			inFlight.delete(key);
			throw new Error("TX_NOT_FOUND");
		}

		// Check for failed transaction
		if (tx.meta?.err) {
			markProcessed(key);
			return [];
		}

		const out: TradeSignal[] = [];
		const seen = new Set<string>();
		const push = (side: "buy" | "sell", tokenAmount: string, solAmount: string, blockTime: number) => {
			// Reject stale BUY signals (replay protection).
			if (side === "buy" && isBuyStale(Date.now(), blockTime * 1000)) {
				console.log(`[signalEngine] Skipping stale buy ${signature.slice(0, 10)}.`);
				return;
			}
			// Coincidence filter: a creator sell predating our entry is not an exit signal.
			if (side === "sell" && isSellBeforeAnyEntry(mint, blockTime * 1000)) {
				console.log(`[signalEngine] Skipping sell ${signature.slice(0, 10)} (before copier entry).`);
				return;
			}
			// For sells on first poll (no cursor): skip if older than engine start.
			// This prevents replaying old creator sells on startup.
			// With a cursor, all sells are processed (dedup handles repeats).
			if (side === "sell" && blockTime > 0 && engineStartTime > 0) {
				const cursors = loadCursors();
				const hasCursor = !!cursors[cursorKey(mint, creatorPubkey)];
				if (!hasCursor && blockTime < engineStartTime) {
					console.log(`[signalEngine] Skipping old sell ${signature.slice(0, 10)} (before engine start, first poll).`);
					return;
				}
			}
			const key = `${side}:${tokenAmount}:${solAmount}`;
			if (seen.has(key)) return;
			seen.add(key);
			// Compute post-trade spot price from TradeEvent reserves
			const ev = decodeTradeEvents(tx).find((e) => e.mint === mint && e.user === creatorPubkey);
			const vSol = ev?.virtualSolReserves ?? "0";
			const vToken = ev?.virtualTokenReserves ?? "0";
			const spotPrice = Number(vToken) > 0 ? (Number(vSol) / Number(vToken)).toString() : undefined;

			out.push({
				signature,
				creatorPubkey,
				mint,
				side,
				tokenAmount,
				solAmount,
				timestamp: blockTime > 0 ? blockTime * 1000 : Date.now(),
				status: "pending_approval",
				spotPrice,
			});
		};

		// Primary: TradeEvent logs
		for (const ev of decodeTradeEvents(tx)) {
			if (ev.mint !== mint) continue;
			// Revalue any open virtual positions for this mint with the post-trade
			// curve price, then emit a signal only for the tracked creator's trades.
			positionLedger.processEvent(ev);
			if (ev.user !== creatorPubkey) continue;
			push(ev.isBuy ? "buy" : "sell", ev.tokenAmount, ev.solAmount, ev.blockTime);
		}
		if (out.length > 0) {
			markProcessed(key);
			return out;
		}

		// Fallback: instruction data
		for (const ix of collectInstructions(tx)) {
			if (ix.programId !== PUMP_PROGRAM.toBase58()) continue;
			if (!ix.accounts.includes(creatorPubkey)) continue;
			const decoded = decodePumpInstruction(ix.data);
			if (!decoded) continue;
			push(decoded.side, decoded.tokenAmount, decoded.solAmount, tx.blockTime ?? 0);
		}

		markProcessed(key);
		return out;
	} catch (e: any) {
		inFlight.delete(key);
		// Propagate failures so the poll cursor is NOT advanced past a signature
		// that was never processed (it will be retried on the next poll).
		console.warn(`[signalEngine] Error processing ${signature.slice(0, 10)}:`, e?.message ?? e);
		throw e;
	}
}

// ---------------- pollMints ----------------
/**
 * Shared ingestion path for polling and WebSocket detections. Both funnel
 * through the same dedupe + guard logic, so an overlapping notification and
 * poll cannot double-emit.
 */
export async function ingestSignature(
	mint: string,
	creatorPubkey: string,
	signature: string,
	mode: DetectMode = "poll",
): Promise<void> {
	const key = sigKey(creatorPubkey, signature);
	if (processedSignatures.has(key) || inFlight.has(key)) return;
	markDetected(signature, mode);
	const signals = await processSignature(mint, creatorPubkey, signature);
	for (const signal of signals) {
		pushSignal(signal);
		for (const handler of handlers) handler(signal);
	}
}

async function pollMints(): Promise<void> {
	if (polling) return; // re-entrance guard
	polling = true;

	try {
		// Dynamic reload of mints each cycle
		const mints = getTrackedMints();
		if (mints.length === 0) {
			polling = false;
			return;
		}

		const cursors = loadCursors();

		for (const { mint, creatorPubkey } of mints) {
			let signatures: string[];
			try {
				const pda = getBondingCurvePda(mint);
				const sigs = (await connection.getSignaturesForAddress(pda, { limit: 50 })) ?? [];
				signatures = sigs.map((s: any) => s.signature).filter((s: string) => !!s);
			} catch (e: any) {
				if (e instanceof RpcRateLimitError) {
					console.warn("[engine] RPC rate limit; backing off.");
					await new Promise((r) => setTimeout(r, e.retryAfterMs || 2000));
					continue;
				}
				console.error("[engine] Failed to list signatures for", mint.slice(0, 10), e?.message ?? e);
				continue;
			}

			let rateLimited = false;
			let allOk = true;
			const cursor = cursors[cursorKey(mint, creatorPubkey)];
			for (const sig of signatures) {
				if (sig === cursor) break;
				const key = sigKey(creatorPubkey, sig);
				if (processedSignatures.has(key)) continue;
				// Still being processed (e.g. by the WS path): do not advance the
				// cursor past it yet. If it fails, the next poll retries it.
				if (inFlight.has(key)) {
					allOk = false;
					continue;
				}
				try {
					await ingestSignature(mint, creatorPubkey, sig, "poll");
				} catch (e: any) {
					if (e?.message === "TX_NOT_FOUND") {
						allOk = false;
						continue;
					}
					if (e instanceof RpcRateLimitError) {
						console.warn("[engine] RPC rate limit; backing off.");
						await new Promise((r) => setTimeout(r, e.retryAfterMs || 2000));
						rateLimited = true;
						allOk = false;
						break;
					}
					console.warn(`[engine] Failed to inspect ${sig.slice(0, 10)}...:`, e?.message ?? e);
					allOk = false;
				}
			}
			// Only advance cursor if all signatures were processed without failure
			if (allOk && signatures.length > 0) {
				cursors[cursorKey(mint, creatorPubkey)] = signatures[0];
				saveCursors(cursors);
			}
			if (rateLimited) break;
		}
	} finally {
		polling = false;
	}
}