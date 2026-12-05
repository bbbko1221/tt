import * as fs from "fs";
import * as path from "path";
import {
	connection,
	payer,
	JITO_TIP_LAMPORTS,
	getRandomTipAccount,
	COMPUTE_UNIT_LIMIT,
	PRIORITY_FEE_MICROLAMPORTS,
	BUY_MODE,
	ENABLE_DUAL_PATH,
	DUAL_PATH_SEND_TIMEOUT_MS,
} from "./config";
import { sendRawTransactionToPool } from "./rpc";
import { recordSend } from "./latency";
import {
	PublicKey,
	VersionedTransaction,
	TransactionMessage,
	SystemProgram,
	Keypair,
	LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import bs58 from "bs58";
import { LockSet } from "./core/locks";
import { recordPendingSell, consumePendingSell } from "./core/pendingSells";
import { recordEntry } from "./core/entryLedger";
import { lamportsPerToken } from "./core/signalGuards";
import { getRuntimeOverride, CopyRuntime } from "./core/runtime";
import { Bundle as JitoBundle } from "jito-ts/dist/sdk/block-engine/types.js";
import { searcherClient } from "./clients/jito";
import { TradeSignal, Copier } from "./types";
import { positionLedger } from "./position-ledger";
import {
	readBondingCurve,
	readPumpGlobal,
	getMintTokenProgram,
	pickFeeRecipient,
	pickBuybackFeeRecipient,
	buildBuyInstruction,
	buildBuyExactSolInInstruction,
	buildSellInstruction,
	buildAtaInstruction,
	buildComputeBudgetInstructions,
} from "./pumpIx";

const COPIER_KEYPAIR_DIR = path.join(
	process.env.KOBOLT_DATA_DIR || path.join(__dirname, "data"),
	"copierKeypairs",
);

// Accepted slippage for copied trades (basis points). 1000 = 10%.
const SLIPPAGE_BPS = BigInt(
	Math.max(0, Number(process.env.COPY_TRADE_SLIPPAGE_BPS ?? 1000)),
);
// Per-(copier, mint) execution lock to prevent double buys.
const executionLocks = new LockSet();
// Extra lamports kept on a copier to pay for the token account rent.
const ATA_RENT_LAMPORTS = 2_100_000n;

// Pump.fun swap fee, in basis points (default 100 = 1%).
const COPY_TRADE_FEE_BPS = BigInt(
	Math.max(0, Number(process.env.COPY_TRADE_FEE_BPS ?? 100)),
);

/**
 * Estimate the full entry cost in lamports: pump fee on the amount spent,
 * the Jito tip, and the ATA rent. This is added to the PnL cost basis so a
 * break-even position is not reported as profitable.
 */
function estimateEntryFees(lamportsSpent: bigint): bigint {
	const pumpFee = (lamportsSpent * COPY_TRADE_FEE_BPS) / 10_000n;
	const priorityFee = BigInt(
		Math.ceil((COMPUTE_UNIT_LIMIT * PRIORITY_FEE_MICROLAMPORTS) / 1_000_000),
	);
	return pumpFee + BigInt(JITO_TIP_LAMPORTS) + priorityFee + ATA_RENT_LAMPORTS;
}

function saveCopierKeypair(keypair: Keypair): string {
	fs.mkdirSync(COPIER_KEYPAIR_DIR, { recursive: true });
	const filePath = path.join(COPIER_KEYPAIR_DIR, `${keypair.publicKey}.json`);
	fs.writeFileSync(filePath, JSON.stringify(Array.from(keypair.secretKey)));
	return keypair.publicKey.toString();
}

export function generateCopierKeypair(): Keypair {
	const keypair = Keypair.generate();
	saveCopierKeypair(keypair);
	return keypair;
}

export function getCopierKeypairByPubkey(pubkey: string): Keypair | null {
	// Validate base58 and keep the resolved path inside the keypair directory.
	// The pubkey is externally settable, so `../` must not escape.
	let canonical: string;
	try {
		canonical = new PublicKey(pubkey).toBase58();
	} catch {
		return null;
	}
	const filePath = path.join(COPIER_KEYPAIR_DIR, `${canonical}.json`);
	const base = path.resolve(COPIER_KEYPAIR_DIR);
	const resolved = path.resolve(filePath);
	if (!resolved.startsWith(base + path.sep)) return null;
	if (!fs.existsSync(resolved)) return null;
	const secretKey = JSON.parse(fs.readFileSync(resolved, "utf-8"));
	return Keypair.fromSecretKey(new Uint8Array(secretKey));
}

// ---------------- Copier management ----------------

export function getCopiers(): Copier[] {
	try {
		const data = JSON.parse(
			fs.readFileSync(
				path.join(__dirname, "data", "copiers.json"),
				"utf-8",
			),
		);
		if (Array.isArray(data)) return data;
	} catch (e: any) {
		// Missing file is expected on first run: treat as an empty list.
		if (e?.code !== "ENOENT") {
			console.error("[copyManager] Failed to read copiers.json", e);
		}
	}
	return [];
}

export function saveCopiers(copiers: Copier[]): void {
	fs.mkdirSync(path.dirname(path.join(__dirname, "data", "copiers.json")), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(__dirname, "data", "copiers.json"),
		JSON.stringify(copiers, null, 2),
	);
}

export function addCopier(opts: {
	pubkey?: string;
	allocationSol: number;
	creators: string[];
	phone?: string;
	big?: boolean;
}): Copier {
	const copiers = getCopiers();
	if (opts.pubkey) {
		const existing = copiers.find((c) => c.pubkey === opts.pubkey);
		if (existing) {
			existing.allocationSol = opts.allocationSol;
			existing.creators = opts.creators;
			existing.phone = opts.phone ?? existing.phone;
			existing.active = true;
			existing.big = opts.big ?? existing.big;
			saveCopiers(copiers);
			return existing;
		}
	}
	const keypair = opts.pubkey
		? getCopierKeypairByPubkey(opts.pubkey)
		: generateCopierKeypair();
	if (!keypair) {
		throw new Error(`Copier keypair file missing for ${opts.pubkey}`);
	}
	const copier: Copier = {
		pubkey: opts.pubkey ?? keypair.publicKey.toBase58(),
		allocationSol: opts.allocationSol,
		active: true,
		creators: opts.creators,
		createdAt: Date.now(),
		phone: opts.phone,
		big: opts.big ?? false,
	};
	copiers.push(copier);
	saveCopiers(copiers);
	return copier;
}

export function setCopierBig(pubkey: string, big: boolean): void {
	const copiers = getCopiers();
	const copier = copiers.find((c) => c.pubkey === pubkey);
	if (copier) {
		copier.big = big;
		saveCopiers(copiers);
	}
}

export function removeCopier(pubkey: string): void {
	const copiers = getCopiers().filter((c) => c.pubkey !== pubkey);
	saveCopiers(copiers);
}

export function setCopierActive(pubkey: string, active: boolean): void {
	const copiers = getCopiers();
	const copier = copiers.find((c) => c.pubkey === pubkey);
	if (copier) {
		copier.active = active;
		saveCopiers(copiers);
	}
}

export function setCopierCreators(pubkey: string, creators: string[]): void {
	const copiers = getCopiers();
	const copier = copiers.find((c) => c.pubkey === pubkey);
	if (copier) {
		copier.creators = creators;
		saveCopiers(copiers);
	}
}

// ---------------- Copy execution ----------------

// Each copier sends its own single-transaction Jito bundle: the dev bundle is
// never reused for copy trades.
async function confirmLanding(signature: string, timeoutMs = 12000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const res = await rt().connection.getSignatureStatuses([signature]);
			const status = res?.value?.[0];
			if (status) {
				if (status.err) return false;
				if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
					return true;
				}
			}
		} catch {}
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}


function rt(): CopyRuntime {
	const o = getRuntimeOverride() ?? {};
	const sendBundleImpl = o.sendBundle ?? sendBundle;
	return {
		connection: o.connection ?? connection,
		sendBundle: sendBundleImpl,
		sendDualPath:
			o.sendDualPath ??
			(async (tx: any) => {
				if (!ENABLE_DUAL_PATH) return sendBundleImpl([tx]);
				// Same signed tx to both paths: identical signature, so at most one
				// can land. First ACCEPT wins; each path is timeout-bounded so a
				// hung sender cannot wedge the execution lock.
				const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
					new Promise<T>((resolve, reject) => {
						const t = setTimeout(
							() => reject(new Error("send timeout")),
							ms,
						);
						p.then(
							(v) => {
								clearTimeout(t);
								resolve(v);
							},
							(e) => {
								clearTimeout(t);
								reject(e);
							},
						);
					});
				const jito = withTimeout(
					Promise.resolve(sendBundleImpl([tx])),
					DUAL_PATH_SEND_TIMEOUT_MS,
				).then((ok) => {
					if (!ok) throw new Error("jito rejected");
					return true as const;
				});
				const rpc = withTimeout(
					sendRawTransactionToPool(
						Buffer.from(tx.serialize()).toString("base64"),
					),
					DUAL_PATH_SEND_TIMEOUT_MS,
				).then((sig) => {
					if (!sig) throw new Error("rpc rejected");
					return true as const;
				});
				try {
					await Promise.any([jito, rpc]);
					return true;
				} catch {
					return false;
				}
			}),
		confirmLanding: o.confirmLanding ?? confirmLanding,
		now: o.now ?? Date.now,
		sleep: o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
	};
}
/**
 * Deferred landing check for bundles that did not confirm within the first
 * window. Keeps the lock, waits until before blockhash expiry, then verifies
 * balance; if the buy landed, records the entry and replays any pending sell.
 */
function deferredLandingCheck(opts: {
	signature: string;
	copier: Copier;
	mint: PublicKey;
	tokenProgram: PublicKey;
	lockKey: string;
	entryPrice: number; // lamports per token
	creatorBuyBlockTimeMs: number;
	creator: PublicKey;
	virtualSolAtEntry: bigint;
	virtualTokenAtEntry: bigint;
	tokensHeldRaw: bigint;
	entryFeesLamports: bigint;
}) {
	const { copier, mint, tokenProgram, signature, creator, virtualSolAtEntry, virtualTokenAtEntry, tokensHeldRaw, entryFeesLamports } = opts;
	const conn = rt().connection;
	void (async () => {
		try {
			await rt().sleep(30_000); // +30s after the 12s window
			let landed = await rt().confirmLanding(signature, 6000);
			if (!landed) {
				const keypair = getCopierKeypairByPubkey(copier.pubkey);
				if (keypair) {
					const ata = spl.getAssociatedTokenAddressSync(mint, keypair.publicKey, true, tokenProgram);
					const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
					landed = !!bal && BigInt(bal.value.amount) > 0n;
				}
			}
			if (landed) {
				recordEntry(`${copier.pubkey}:${mint.toBase58()}`, opts.entryPrice, opts.creatorBuyBlockTimeMs);
				// Also record in PositionLedger for paper PnL
				positionLedger.recordEntry(
					new PublicKey(copier.pubkey),
					creator,
					mint,
					opts.entryPrice,
					opts.creatorBuyBlockTimeMs,
					virtualSolAtEntry,
					virtualTokenAtEntry,
					tokensHeldRaw,
					{ entryFeesLamports },
				);
				console.log(
					`[copyManager] Buy landed late; entry recorded for ${copier.pubkey.slice(0, 8)}.`,
				);
				const pending = consumePendingSell(copier.pubkey, mint.toBase58(), opts.creatorBuyBlockTimeMs);
				if (pending) {
					console.log(
						`[copyManager] Replaying pending sell for ${copier.pubkey.slice(0, 8)}.`,
					);
					const replaySignal: TradeSignal = {
						signature: pending.signature,
						creatorPubkey: pending.creatorPubkey,
						mint: pending.mint,
						side: "sell",
						tokenAmount: pending.tokenAmount,
						solAmount: pending.solAmount,
						timestamp: pending.timestamp,
						status: "approved",
					};
					await executeCopySell(replaySignal, copier);
				}
			}
		} catch (e: any) {
			console.warn("[copyManager] Deferred landing check error:", e?.message ?? e);
		} finally {
			executionLocks.release(opts.lockKey);
		}
	})();
}

async function sendBundle(
	bundledTxns: VersionedTransaction[],
): Promise<boolean> {
	if (!searcherClient) {
		console.warn("[copyManager] Jito client unavailable (paper/no keypair). Treating as executed.");
		return true;
	}
	try {
		const bundleId = await (searcherClient as any).sendBundle(
			new JitoBundle(bundledTxns, bundledTxns.length),
		);
		console.log(`[copyManager] Bundle ${bundleId} sent.`);
		return true;
	} catch (error) {
		const err = error as any;
		console.error("[copyManager] Error sending bundle:", err?.message);
		return false;
	}
}

export type CopyResult = "executed" | "skipped" | "failed";

export async function executeCopy(
	signal: TradeSignal,
	copier: Copier,
	sizingMultiplier = 1,
): Promise<CopyResult> {
	// Targeting (including BIG-wallet cascade exits) is decided by the engine.
	if (!copier.active) return "skipped";
	if (signal.side === "buy") {
		return executeCopyBuy(signal, copier, sizingMultiplier);
	}
	return executeCopySell(signal, copier);
}

function jitoTipInstruction() {
	return SystemProgram.transfer({
		fromPubkey: payer.publicKey,
		toPubkey: getRandomTipAccount(),
		lamports: BigInt(JITO_TIP_LAMPORTS),
	});
}

export async function executeCopyBuy(
	signal: TradeSignal,
	copier: Copier,
	sizingMultiplier = 1,
): Promise<CopyResult> {
	const conn = rt().connection;
	const lockKey = `${copier.pubkey}:${signal.mint}:buy`;
	if (executionLocks.has(lockKey)) {
		console.log(`[copyManager] Buy already in flight for ${copier.pubkey.slice(0, 8)} on ${signal.mint.slice(0, 8)}. Skipping.`);
		return "skipped";
	}
	executionLocks.acquire(lockKey);
	let keepLock = false;
	let deferLock = false;
	try {
	const keypair = getCopierKeypairByPubkey(copier.pubkey);
	if (!keypair) {
		console.error(`[copyManager] Copier keypair not found for ${copier.pubkey}`);
		return "failed";
	}
	if (!(copier.allocationSol > 0)) {
		console.log(`[copyManager] Copier ${copier.pubkey} has no allocation.`);
		return "skipped";
	}

	const mint = new PublicKey(signal.mint);
	const creatorTokenAmount = BigInt(signal.tokenAmount || "0");
	const creatorSolAmount = BigInt(signal.solAmount || "0");
	if (creatorTokenAmount <= 0n || creatorSolAmount <= 0n) {
		console.warn(
			`[copyManager] Invalid buy signal amounts for ${signal.mint}.`,
		);
		return "skipped";
	}

	const allocation = BigInt(
		Math.floor(
			copier.allocationSol * LAMPORTS_PER_SOL * sizingMultiplier,
		),
	);
	// Mirror the creator's token/SOL ratio with the copier's SOL allocation.
	const tokenAmount = (allocation * creatorTokenAmount) / creatorSolAmount;
	if (tokenAmount <= 0n) {
		console.log(
			`[copyManager] Allocation too small for ${signal.mint}.`,
		);
		return "skipped";
	}
	const maxSolCost = allocation + (allocation * SLIPPAGE_BPS) / 10000n;

	const curve = await readBondingCurve(conn, mint);
	if (!curve) {
		console.warn(`[copyManager] Bonding curve not found for ${signal.mint}.`);
		return "skipped";
	}
	if (curve.complete) {
		console.log(
			`[copyManager] ${signal.mint} graduated; bonding-curve copy buy skipped.`,
		);
		return "skipped";
	}
	if (!curve.isSolQuote) {
		console.log(
			`[copyManager] ${signal.mint} uses a non-SOL quote; skipped.`,
		);
		return "skipped";
	}

	const tokenProgram = await getMintTokenProgram(conn, mint);
	const ata = spl.getAssociatedTokenAddressSync(
		mint,
		keypair.publicKey,
		true,
		tokenProgram,
	);
	const existingAccount = await conn
		.getTokenAccountBalance(ata)
		.catch(() => null);
	if (existingAccount && BigInt(existingAccount.value.amount) > 0n) {
		console.log(
			`[copyManager] Copier ${copier.pubkey} already holds ${mint}. Skipping buy.`,
		);
		return "skipped";
	}

	if (process.env.PAPER_TRADE !== "true") {
		const balance = BigInt(
			await conn.getBalance(keypair.publicKey, "confirmed"),
		);
		const needed = maxSolCost + (existingAccount ? 0n : ATA_RENT_LAMPORTS);
		if (balance < needed) {
			console.log(
				`[copyManager] Copier ${copier.pubkey} needs ${Number(needed) / LAMPORTS_PER_SOL} SOL but has ${Number(balance) / LAMPORTS_PER_SOL}. Skipping buy.`,
			);
			return "skipped";
		}
	}

	const global = await readPumpGlobal(conn);
	const feeRecipient = pickFeeRecipient(global, curve.isMayhemMode);
	const buybackFeeRecipient = pickBuybackFeeRecipient(global);

	let buyIx;
	if (BUY_MODE === "exact_sol_in") {
		// Deterministic SOL outlay: spend exactly the allocation and let the
		// curve set the token output, floored by minTokensOut from the FRESH
		// curve (not the stale creator ratio).
		const expectedTokens =
			curve.virtualQuoteReserves > 0n
				? (allocation * curve.virtualTokenReserves) /
					curve.virtualQuoteReserves
				: tokenAmount;
		const minTokensOut =
			expectedTokens - (expectedTokens * SLIPPAGE_BPS) / 10_000n;
		buyIx = buildBuyExactSolInInstruction({
			user: keypair.publicKey,
			mint,
			spendableSolIn: allocation,
			minTokensOut,
			feeRecipient,
			buybackFeeRecipient,
			creator: curve.creator,
			tokenProgram,
		});
	} else {
		buyIx = buildBuyInstruction({
			user: keypair.publicKey,
			mint,
			amount: tokenAmount,
			maxSolCost,
			feeRecipient,
			buybackFeeRecipient,
			creator: curve.creator,
			tokenProgram,
		});
	}
	const ataIdempotentIx = buildAtaInstruction(
		keypair.publicKey,
		mint,
		tokenProgram,
	);
	const computeBudgetIxs = buildComputeBudgetInstructions({
		unitLimit: COMPUTE_UNIT_LIMIT,
		microLamports: PRIORITY_FEE_MICROLAMPORTS,
	});

	const { blockhash } = await conn.getLatestBlockhash();
	const message = new TransactionMessage({
		payerKey: payer.publicKey,
		recentBlockhash: blockhash,
		instructions: [...computeBudgetIxs, ataIdempotentIx, buyIx, jitoTipInstruction()],
	}).compileToV0Message();
	const tx = new VersionedTransaction(message);
	tx.sign([payer, keypair]);

	if (process.env.PAPER_TRADE !== "true") {
		// Simulate before sending (real mode only).
		try {
			const sim = await conn.simulateTransaction(tx, {
				sigVerify: false,
				replaceRecentBlockhash: true,
			});
			if (sim.value.err) {
				console.warn(
					`[copyManager] Buy simulation failed for ${copier.pubkey.slice(0, 8)}:`,
					JSON.stringify(sim.value.err),
				);
				return "failed";
			}
		} catch (e: any) {
			console.warn("[copyManager] Simulation error:", e?.message ?? e);
		}
	} else {
		console.log(
			`[paper] ${copier.pubkey.slice(0, 8)} would buy ${signal.mint.slice(0, 8)} (mult=${sizingMultiplier}) — tx built, not sent.`,
		);
	}

	if (process.env.PAPER_TRADE === "true") {
		console.log(
			`[paper] ${copier.pubkey.slice(0, 8)} would buy ${signal.mint.slice(0, 8)} (mult=${sizingMultiplier}).`,
		);
		// Paper fill: assume the buy lands instantly and record the entry so the
		// ledger is revalued by later TradeEvents on this mint.
		positionLedger.recordEntry(
			new PublicKey(copier.pubkey),
			new PublicKey(signal.creatorPubkey),
			mint,
			lamportsPerToken(signal.solAmount, signal.tokenAmount),
			signal.timestamp,
			curve.virtualQuoteReserves,
			curve.virtualTokenReserves,
			tokenAmount,
			{ entryFeesLamports: estimateEntryFees(allocation) },
		);
		recordSend({
			signature: signal.signature,
			mint: signal.mint,
			side: "buy",
		});
		return "executed";
	}

	recordSend({
		signature: signal.signature,
		mint: signal.mint,
		side: "buy",
	});
	const sent = await rt().sendDualPath(tx);
	let landed = sent;
	if (sent && process.env.PAPER_TRADE !== "true" && process.env.JITO_CONFIRM_LANDING !== "false") {
		landed = await rt().confirmLanding(bs58.encode(tx.signatures[0]!));
		if (!landed) {
			// Bundle may land after the confirmation timeout. For a BUY, tokens
			// arriving proves landing.
			try {
				const ata = spl.getAssociatedTokenAddressSync(mint, keypair.publicKey, true, tokenProgram);
				const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
				if (bal && BigInt(bal.value.amount) > 0n) {
					landed = true;
					console.log(`[copyManager] Buy landed late (balance confirmed) for ${copier.pubkey.slice(0, 8)}.`);
				}
			} catch {}
		}
	}
	if (sent && !landed && process.env.PAPER_TRADE !== "true") {
		// Keep the lock and re-check just before blockhash expiry.
		deferLock = true;
		const creator = new PublicKey(signal.creatorPubkey);
		deferredLandingCheck({
			signature: bs58.encode(tx.signatures[0]!),
			copier,
			mint,
			tokenProgram,
			lockKey,
			entryPrice: lamportsPerToken(signal.solAmount, signal.tokenAmount),
			creatorBuyBlockTimeMs: signal.timestamp,
			creator,
			virtualSolAtEntry: curve.virtualQuoteReserves,
			virtualTokenAtEntry: curve.virtualTokenReserves,
			tokensHeldRaw: tokenAmount,
			entryFeesLamports: estimateEntryFees(allocation),
		});
		console.warn(`[copyManager] Buy not confirmed for ${copier.pubkey.slice(0, 8)}; deferred check scheduled.`);
	}
	if (sent && landed) {
		keepLock = true;
		// Record position entry for paper PnL tracking.
		// tokenAmount (raw units) is the copier's actual fill, scaled from the
		// creator's token/SOL ratio at the copier's allocation.
		positionLedger.recordEntry(
			new PublicKey(copier.pubkey),
			new PublicKey(signal.creatorPubkey),
			mint,
			lamportsPerToken(signal.solAmount, signal.tokenAmount),
			signal.timestamp,
			curve.virtualQuoteReserves,
			curve.virtualTokenReserves,
			tokenAmount,
			{ entryFeesLamports: estimateEntryFees(allocation) },
		);
		// Replay a creator sell that arrived before this buy landed.
		const pending = consumePendingSell(copier.pubkey, signal.mint, signal.timestamp);
		if (pending) {
			console.log(`[copyManager] Replaying pending sell for ${copier.pubkey.slice(0, 8)}.`);
			const replaySignal: TradeSignal = {
				signature: pending.signature,
				creatorPubkey: pending.creatorPubkey,
				mint: pending.mint,
				side: "sell",
				tokenAmount: pending.tokenAmount,
				solAmount: pending.solAmount,
				timestamp: pending.timestamp,
				status: "approved",
			};
			try {
				await executeCopySell(replaySignal, copier);
			} catch (e: any) {
				console.warn("[copyManager] Pending sell replay failed:", e?.message ?? e);
			}
		}
	} else if (!deferLock) {
		executionLocks.release(lockKey);
	}
	return sent && landed ? "executed" : "failed";
	} finally {
		if (deferLock) {
			// deferred task owns the lock
		} else if (keepLock) {
			executionLocks.releaseAfter(lockKey, 15_000);
		} else {
			executionLocks.release(lockKey);
		}
	}
}

export async function executeCopySell(
	signal: TradeSignal,
	copier: Copier,
	sellTokenAmount?: number,
): Promise<CopyResult> {
	const conn = rt().connection;
	const lockKey = `${copier.pubkey}:${signal.mint}:sell`;
	if (executionLocks.has(lockKey)) {
		console.log(`[copyManager] Sell already in flight for ${copier.pubkey.slice(0, 8)} on ${signal.mint.slice(0, 8)}. Skipping.`);
		return "skipped";
	}
	executionLocks.acquire(lockKey);
	let keepLock = false;
	try {
	const keypair = getCopierKeypairByPubkey(copier.pubkey);
	if (!keypair) {
		console.error(`[copyManager] Copier keypair not found for ${copier.pubkey}`);
		return "failed";
	}
	const mint = new PublicKey(signal.mint);
	const tokenProgram = await getMintTokenProgram(conn, mint);
	const ata = spl.getAssociatedTokenAddressSync(
		mint,
		keypair.publicKey,
		true,
		tokenProgram,
	);
	let held = 0n;
	if (process.env.PAPER_TRADE !== "true") {
		const balance = await conn
			.getTokenAccountBalance(ata)
			.catch(() => null);
		if (!balance || BigInt(balance.value.amount) <= 0n) {
			// Only remember a sell if a buy is genuinely in flight for this pair.
			// Otherwise an old creator sell would be replayed on a later buy.
			const buyLock = `${copier.pubkey}:${signal.mint}:buy`;
			if (!executionLocks.has(buyLock)) {
				return "skipped";
			}
			// Sell arrived before the buy landed. Remember it so it can be
			// replayed immediately once the buy confirms.
			recordPendingSell(copier.pubkey, {
				signature: signal.signature,
				creatorPubkey: signal.creatorPubkey,
				mint: signal.mint,
				tokenAmount: signal.tokenAmount,
				solAmount: signal.solAmount,
				timestamp: signal.timestamp,
				detectedAt: rt().now(),
			});
			console.log(
				`[copyManager] Sell pending (no balance yet) for ${copier.pubkey.slice(0, 8)} on ${signal.mint.slice(0, 8)}.`,
			);
			// Re-read once: the buy may have landed between the two reads.
			const retry = await conn
				.getTokenAccountBalance(ata)
				.catch(() => null);
			if (!retry || BigInt(retry.value.amount) <= 0n) {
				return "skipped";
			}
			held = BigInt(retry.value.amount);
		} else {
			held = BigInt(balance.value.amount);
		}
	} else {
		// Paper mode: sell the amount the virtual ledger says this copier holds,
		// not an arbitrary default. Falls back to the event amount if unknown.
		let paperHeld = 0n;
		try {
			const pos = positionLedger.getPosition(
				new PublicKey(copier.pubkey),
				new PublicKey(signal.creatorPubkey),
				mint,
			);
			if (pos) paperHeld = pos.tokensHeld;
		} catch {}
		held =
			sellTokenAmount && sellTokenAmount > 0
				? BigInt(Math.floor(sellTokenAmount))
				: paperHeld > 0n
					? paperHeld
					: BigInt(signal.tokenAmount || "0");
	}
	let amountToSell =
		sellTokenAmount && sellTokenAmount > 0
			? BigInt(Math.floor(sellTokenAmount))
			: held;
	if (amountToSell > held) amountToSell = held;
	if (amountToSell <= 0n) {
		return "skipped";
	}

	const curve = await readBondingCurve(conn, mint);
	if (!curve) {
		console.warn(`[copyManager] Bonding curve not found for ${signal.mint}.`);
		return "skipped";
	}
	if (curve.complete) {
		console.log(
			`[copyManager] ${signal.mint} graduated; bonding-curve copy sell skipped.`,
		);
		return "skipped";
	}
	if (!curve.isSolQuote) {
		console.log(
			`[copyManager] ${signal.mint} uses a non-SOL quote; skipped.`,
		);
		return "skipped";
	}

	// Slippage-protected minimum SOL output.
	let minSolOutput = 0n;
	let expectedSolOut = 0n; // gross estimate, used for ledger PnL
	const creatorSolAmount = BigInt(signal.solAmount || "0");
	const creatorTokenAmount = BigInt(signal.tokenAmount || "0");
	if (creatorSolAmount > 0n && creatorTokenAmount > 0n) {
		expectedSolOut = (amountToSell * creatorSolAmount) / creatorTokenAmount;
		minSolOutput = expectedSolOut - (expectedSolOut * SLIPPAGE_BPS) / 10000n;
	} else if (curve.virtualTokenReserves > 0n) {
		expectedSolOut =
			(amountToSell * curve.virtualQuoteReserves) /
			(curve.virtualTokenReserves + amountToSell);
		minSolOutput = expectedSolOut - (expectedSolOut * SLIPPAGE_BPS) / 10000n;
	}

	// Net proceeds after the pump.fun exit fee (ledger realized PnL is net).
	const exitFee = (expectedSolOut * COPY_TRADE_FEE_BPS) / 10_000n;
	const netSolOut = expectedSolOut - exitFee;

	const global = await readPumpGlobal(conn);
	const sellIx = buildSellInstruction({
		user: keypair.publicKey,
		mint,
		amount: amountToSell,
		minSolOutput,
		feeRecipient: pickFeeRecipient(global, curve.isMayhemMode),
		buybackFeeRecipient: pickBuybackFeeRecipient(global),
		creator: curve.creator,
		tokenProgram,
	});
	const computeBudgetIxs = buildComputeBudgetInstructions({
		unitLimit: COMPUTE_UNIT_LIMIT,
		microLamports: PRIORITY_FEE_MICROLAMPORTS,
	});

	const { blockhash } = await conn.getLatestBlockhash();
	const message = new TransactionMessage({
		payerKey: payer.publicKey,
		recentBlockhash: blockhash,
		instructions: [...computeBudgetIxs, sellIx, jitoTipInstruction()],
	}).compileToV0Message();
	const tx = new VersionedTransaction(message);
	tx.sign([payer, keypair]);

	if (process.env.PAPER_TRADE !== "true") {
		try {
			const sim = await conn.simulateTransaction(tx, {
				sigVerify: false,
				replaceRecentBlockhash: true,
			});
			if (sim.value.err) {
				console.warn(
					`[copyManager] Sell simulation failed for ${copier.pubkey.slice(0, 8)}:`,
					JSON.stringify(sim.value.err),
				);
				return "failed";
			}
		} catch (e: any) {
			console.warn("[copyManager] Simulation error:", e?.message ?? e);
		}
	} else {
		console.log(
			`[paper] ${copier.pubkey.slice(0, 8)} would sell ${signal.mint.slice(0, 8)}.`,
		);
	}

	if (process.env.PAPER_TRADE === "true") {
		// Paper fill: record the realized sell against the virtual ledger so the
		// paper run accumulates real PnL instead of only building instructions.
		positionLedger.recordSell(
			new PublicKey(copier.pubkey),
			new PublicKey(signal.creatorPubkey),
			mint,
			netSolOut,
			amountToSell,
		);
		recordSend({
			signature: signal.signature,
			mint: signal.mint,
			side: "sell",
		});
		return "executed";
	}

	recordSend({
		signature: signal.signature,
		mint: signal.mint,
		side: "sell",
	});
	const sent = await rt().sendDualPath(tx);
	let landed = sent;
	if (sent && process.env.PAPER_TRADE !== "true" && process.env.JITO_CONFIRM_LANDING !== "false") {
		landed = await rt().confirmLanding(bs58.encode(tx.signatures[0]!));
		if (!landed) {
			// Bundle may land after the confirmation timeout. For a SELL, verify
			// that the copier's token balance actually DECREASED (partial or full).
			try {
				const ata = spl.getAssociatedTokenAddressSync(mint, keypair.publicKey, true, tokenProgram);
				const bal = await conn.getTokenAccountBalance(ata).catch((e: any) => {
					const msg = String(e?.message ?? e);
					// A full exit may close the ATA; account-not-found with a pre-send
					// positive balance means the sell landed.
					if (msg.includes("could not find account") || msg.includes("Invalid param")) {
						return { value: { amount: "0" } };
					}
					return null;
				});
				if (bal && BigInt(bal.value.amount) < held) {
					landed = true;
					console.log(`[copyManager] Sell landed late (balance decreased) for ${copier.pubkey.slice(0, 8)}.`);
				}
			} catch {}
			if (!landed) {
				console.warn(`[copyManager] Sell not confirmed for ${copier.pubkey.slice(0, 8)}.`);
			}
		}
	}
	if (sent && landed) {
		keepLock = true;
		// Real fill: record realized PnL against the virtual ledger.
		positionLedger.recordSell(
			new PublicKey(copier.pubkey),
			new PublicKey(signal.creatorPubkey),
			mint,
			netSolOut,
			amountToSell,
		);
	} else executionLocks.release(lockKey);
	return sent && landed ? "executed" : "failed";
	} finally {
		if (keepLock) {
			executionLocks.releaseAfter(lockKey, 15_000);
		} else {
			executionLocks.release(lockKey);
		}
	}
}




