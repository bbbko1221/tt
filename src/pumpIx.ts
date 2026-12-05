import {
	ComputeBudgetProgram,
	Connection,
	PublicKey,
	SystemProgram,
	TransactionInstruction,
} from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { PUMP_PROGRAM } from "./config";

// Current pump.fun program ids / interfaces (checked against the official
// @pump-fun/pump-sdk v4.3.1 IDL).
export const PUMP_FEE_PROGRAM = new PublicKey(
	"pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ",
);

export const TOKEN_PROGRAM_ID = spl.TOKEN_PROGRAM_ID;
export const TOKEN_2022_PROGRAM_ID = spl.TOKEN_2022_PROGRAM_ID;

// Anchor instruction discriminators: sha256("global:<ix>")[0..8].
export const DISC = {
	buy: Buffer.from([102, 6, 61, 18, 1, 218, 235, 234]),
	sell: Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]),
	buyV2: Buffer.from([184, 23, 238, 97, 103, 197, 211, 61]),
	sellV2: Buffer.from([93, 246, 130, 60, 231, 233, 64, 178]),
	buyV3: Buffer.from([7, 5, 29, 196, 245, 23, 101, 80]),
	sellV3: Buffer.from([28, 146, 222, 119, 38, 196, 105, 213]),
	buyExactSolIn: Buffer.from([56, 252, 116, 8, 158, 223, 205, 95]),
	buyExactQuoteInV2: Buffer.from([194, 171, 28, 70, 104, 77, 91, 47]),
	buyExactQuoteInV3: Buffer.from([225, 247, 80, 30, 213, 179, 132, 136]),
};

// Anchor event discriminator: sha256("event:TradeEvent")[0..8].
export const TRADE_EVENT_DISC = Buffer.from([
	189, 219, 127, 211, 78, 230, 97, 238,
]);

// ---------------- PDA helpers ----------------

export function pumpPda(seeds: (Buffer | Uint8Array)[]): PublicKey {
	return PublicKey.findProgramAddressSync(seeds, PUMP_PROGRAM)[0];
}

export const GLOBAL_PDA = pumpPda([Buffer.from("global")]);
export const EVENT_AUTHORITY_PDA = pumpPda([
	Buffer.from("__event_authority"),
]);
export const GLOBAL_VOLUME_ACCUMULATOR_PDA = pumpPda([
	Buffer.from("global_volume_accumulator"),
]);

export const FEE_CONFIG_PDA = PublicKey.findProgramAddressSync(
	[Buffer.from("fee_config"), PUMP_PROGRAM.toBuffer()],
	PUMP_FEE_PROGRAM,
)[0];

export function bondingCurvePda(mint: PublicKey): PublicKey {
	return pumpPda([Buffer.from("bonding-curve"), mint.toBuffer()]);
}

export function bondingCurveV2Pda(mint: PublicKey): PublicKey {
	return pumpPda([Buffer.from("bonding-curve-v2"), mint.toBuffer()]);
}

export function creatorVaultPda(creator: PublicKey): PublicKey {
	return pumpPda([Buffer.from("creator-vault"), creator.toBuffer()]);
}

export function userVolumeAccumulatorPda(user: PublicKey): PublicKey {
	return pumpPda([
		Buffer.from("user_volume_accumulator"),
		user.toBuffer(),
	]);
}

// ---------------- On-chain account readers ----------------

export interface PumpGlobalInfo {
	feeRecipient: PublicKey;
	feeRecipients: PublicKey[];
	reservedFeeRecipient: PublicKey;
	reservedFeeRecipients: PublicKey[];
	buybackFeeRecipients: PublicKey[];
}

const STATIC_BUYBACK_RECIPIENTS = [
	"5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD",
	"9M4giFFMxmFGXtc3feFzRai56WbBqehoSeRE5GK7gf7",
	"GXPFM2caqTtQYC2cJ5yJRi9VDkpsYZXzYdwYpGnLmtDL",
	"3BpXnfJaUTiwXnJNe7Ej1rcbzqTTQUvLShZaWazebsVR",
	"5cjcW9wExnJJiqgLjq7DEG75Pm6JBgE1hNv4B2vHXUW6",
	"EHAAiTxcdDwQ3U4bU6YcMsQGaekdzLS3B5SmYo46kJtL",
	"5eHhjP8JaYkz83CWwvGU2uMUXefd3AazWGx4gpcuEEYD",
	"A7hAgCzFw14fejgCp387JUJRMNyz4j89JKnhtKU8piqW",
].map((k) => new PublicKey(k));

function readPubkey(data: Buffer, offset: number): PublicKey {
	return new PublicKey(data.subarray(offset, offset + 32));
}

function readFixedPubkeys(
	data: Buffer,
	offset: number,
	count: number,
): PublicKey[] {
	const out: PublicKey[] = [];
	for (let i = 0; i < count; i += 1) {
		out.push(readPubkey(data, offset + i * 32));
	}
	return out;
}

let globalCache: { at: number; info: PumpGlobalInfo } | null = null;

/**
 * Decode the fee recipients we need from the pump `Global` account.
 * Layout offsets come from the official IDL (`Global` struct, 1045+ bytes).
 */
export async function readPumpGlobal(
	connection: Connection,
): Promise<PumpGlobalInfo> {
	if (globalCache && Date.now() - globalCache.at < 5 * 60_000) {
		return globalCache.info;
	}
	const account = await connection.getAccountInfo(GLOBAL_PDA, "confirmed");
	if (!account || account.data.length < 73) {
		throw new Error("Pump Global account unavailable (RPC issue?)");
	}
	const data = account.data;
	const info: PumpGlobalInfo = {
		feeRecipient: readPubkey(data, 41),
		feeRecipients:
			data.length >= 386 ? readFixedPubkeys(data, 162, 7) : [],
		reservedFeeRecipient:
			data.length >= 515 ? readPubkey(data, 483) : PublicKey.default,
		reservedFeeRecipients:
			data.length >= 740 ? readFixedPubkeys(data, 516, 7) : [],
		buybackFeeRecipients:
			data.length >= 997 ? readFixedPubkeys(data, 741, 8) : [],
	};
	globalCache = { at: Date.now(), info };
	return info;
}

export interface PumpCurveInfo {
	creator: PublicKey;
	complete: boolean;
	isMayhemMode: boolean;
	isCashbackCoin: boolean;
	quoteMint: PublicKey;
	isSolQuote: boolean;
	virtualTokenReserves: bigint;
	virtualQuoteReserves: bigint;
	realTokenReserves: bigint;
	realQuoteReserves: bigint;
}

/**
 * Read the fields we need from a bonding curve account.
 * Layout: 8 discriminator + 5*u64 + bool + pubkey(creator) + 2*bool + pubkey...
 * so `creator` is at byte offset 49 and still is with the current layout.
 */
export async function readBondingCurve(
	connection: Connection,
	mint: PublicKey,
): Promise<PumpCurveInfo | null> {
	const account = await connection.getAccountInfo(
		bondingCurvePda(mint),
		"confirmed",
	);
	if (!account || account.data.length < 81) return null;
	const data = account.data;
	const quoteMint =
		data.length >= 115 ? readPubkey(data, 83) : PublicKey.default;
	return {
		creator: readPubkey(data, 49),
		complete: data[48] !== 0,
		isMayhemMode: data.length >= 82 ? data[81] !== 0 : false,
		isCashbackCoin: data.length >= 83 ? data[82] !== 0 : false,
		quoteMint,
		isSolQuote:
			quoteMint.equals(PublicKey.default) ||
			quoteMint.equals(spl.NATIVE_MINT),
		virtualTokenReserves: data.readBigUInt64LE(8),
		virtualQuoteReserves: data.readBigUInt64LE(16),
		realTokenReserves: data.readBigUInt64LE(24),
		realQuoteReserves: data.readBigUInt64LE(32),
	};
}

/** Token program that owns a mint (legacy SPL or Token-2022). */
export async function getMintTokenProgram(
	connection: Connection,
	mint: PublicKey,
): Promise<PublicKey> {
	const info = await connection.getAccountInfo(mint, "confirmed");
	if (info?.owner.equals(TOKEN_2022_PROGRAM_ID)) {
		return TOKEN_2022_PROGRAM_ID;
	}
	return TOKEN_PROGRAM_ID;
}

/** Pick a protocol fee recipient the program will accept. */
export function pickFeeRecipient(
	info: PumpGlobalInfo,
	mayhemMode: boolean,
): PublicKey {
	const candidates = (
		mayhemMode
			? [info.reservedFeeRecipient, ...info.reservedFeeRecipients]
			: [info.feeRecipient, ...info.feeRecipients]
	).filter((key) => !key.equals(PublicKey.default));
	if (candidates.length === 0) return info.feeRecipient;
	return candidates[Math.floor(Math.random() * candidates.length)];
}

/** Pick a buyback fee recipient (remaining account required by the program). */
export function pickBuybackFeeRecipient(info: PumpGlobalInfo): PublicKey {
	const candidates = info.buybackFeeRecipients.filter(
		(key) => !key.equals(PublicKey.default),
	);
	const pool = candidates.length > 0 ? candidates : STATIC_BUYBACK_RECIPIENTS;
	return pool[Math.floor(Math.random() * pool.length)];
}

// ---------------- Instruction builders ----------------

function u64(value: bigint): Buffer {
	const out = Buffer.alloc(8);
	out.writeBigUInt64LE(value);
	return out;
}

export interface BuyInstructionParams {
	user: PublicKey;
	mint: PublicKey;
	/** Token amount in base units. */
	amount: bigint;
	/** Maximum SOL (lamports) the user accepts to spend. */
	maxSolCost: bigint;
	feeRecipient: PublicKey;
	buybackFeeRecipient: PublicKey;
	creator: PublicKey;
	tokenProgram: PublicKey;
}

/**
 * `buy(amount, max_sol_cost, track_volume, partial_fill)` with the current
 * account list (global, fee recipient, creator vault, fee program, volume
 * accumulators, bonding-curve-v2 and buyback recipient as remaining accounts).
 */
export function buildBuyInstruction(
	p: BuyInstructionParams,
): TransactionInstruction {
	const data = Buffer.concat([
		DISC.buy,
		u64(p.amount),
		u64(p.maxSolCost),
		Buffer.from([1]), // track_volume
		Buffer.from([0]), // partial_fill
	]);

	return new TransactionInstruction({
		programId: PUMP_PROGRAM,
		keys: buyKeys(p),
		data,
	});
}

export interface BuyExactSolInParams {
	user: PublicKey;
	mint: PublicKey;
	/** Exact lamports to spend on the curve. */
	spendableSolIn: bigint;
	/** Minimum tokens to receive (slippage floor). */
	minTokensOut: bigint;
	feeRecipient: PublicKey;
	buybackFeeRecipient: PublicKey;
	creator: PublicKey;
	tokenProgram: PublicKey;
}

/**
 * `buy_exact_sol_in(spendable_sol_in, min_tokens_out)`.
 * Deterministic SOL outlay with variable token output; same account list as
 * `buy`. Keeps sizing consistent with the ledger's token estimate.
 */
export function buildBuyExactSolInInstruction(
	p: BuyExactSolInParams,
): TransactionInstruction {
	const data = Buffer.concat([
		DISC.buyExactSolIn,
		u64(p.spendableSolIn),
		u64(p.minTokensOut),
	]);

	return new TransactionInstruction({
		programId: PUMP_PROGRAM,
		keys: buyKeys(p),
		data,
	});
}

function buyKeys(p: {
	user: PublicKey;
	mint: PublicKey;
	feeRecipient: PublicKey;
	buybackFeeRecipient: PublicKey;
	creator: PublicKey;
	tokenProgram: PublicKey;
}): { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] {
	const bondingCurve = bondingCurvePda(p.mint);
	const associatedBondingCurve = spl.getAssociatedTokenAddressSync(
		p.mint,
		bondingCurve,
		true,
		p.tokenProgram,
	);
	const associatedUser = spl.getAssociatedTokenAddressSync(
		p.mint,
		p.user,
		true,
		p.tokenProgram,
	);

	return [
		{ pubkey: GLOBAL_PDA, isSigner: false, isWritable: false },
		{ pubkey: p.feeRecipient, isSigner: false, isWritable: true },
		{ pubkey: p.mint, isSigner: false, isWritable: false },
		{ pubkey: bondingCurve, isSigner: false, isWritable: true },
		{ pubkey: associatedBondingCurve, isSigner: false, isWritable: true },
		{ pubkey: associatedUser, isSigner: false, isWritable: true },
		{ pubkey: p.user, isSigner: true, isWritable: true },
		{ pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
		{ pubkey: p.tokenProgram, isSigner: false, isWritable: false },
		{ pubkey: creatorVaultPda(p.creator), isSigner: false, isWritable: true },
		{ pubkey: EVENT_AUTHORITY_PDA, isSigner: false, isWritable: false },
		{ pubkey: PUMP_PROGRAM, isSigner: false, isWritable: false },
		{
			pubkey: GLOBAL_VOLUME_ACCUMULATOR_PDA,
			isSigner: false,
			isWritable: false,
		},
		{
			pubkey: userVolumeAccumulatorPda(p.user),
			isSigner: false,
			isWritable: true,
		},
		{ pubkey: FEE_CONFIG_PDA, isSigner: false, isWritable: false },
		{ pubkey: PUMP_FEE_PROGRAM, isSigner: false, isWritable: false },
		// Remaining accounts (must stay last, in this order).
		{ pubkey: bondingCurveV2Pda(p.mint), isSigner: false, isWritable: false },
		{ pubkey: p.buybackFeeRecipient, isSigner: false, isWritable: true },
	];
}

/** ComputeBudget instructions; must be the first instructions in the message. */
export function buildComputeBudgetInstructions(opts: {
	unitLimit: number;
	microLamports: number;
}): TransactionInstruction[] {
	return [
		ComputeBudgetProgram.setComputeUnitLimit({ units: opts.unitLimit }),
		ComputeBudgetProgram.setComputeUnitPrice({
			microLamports: opts.microLamports,
		}),
	];
}

export interface SellInstructionParams {
	user: PublicKey;
	mint: PublicKey;
	/** Token amount in base units. */
	amount: bigint;
	/** Minimum SOL (lamports) to receive. */
	minSolOutput: bigint;
	feeRecipient: PublicKey;
	buybackFeeRecipient: PublicKey;
	creator: PublicKey;
	tokenProgram: PublicKey;
}

/** `sell(amount, min_sol_output)` with the current account list. */
export function buildSellInstruction(
	p: SellInstructionParams,
): TransactionInstruction {
	const bondingCurve = bondingCurvePda(p.mint);
	const associatedBondingCurve = spl.getAssociatedTokenAddressSync(
		p.mint,
		bondingCurve,
		true,
		p.tokenProgram,
	);
	const associatedUser = spl.getAssociatedTokenAddressSync(
		p.mint,
		p.user,
		true,
		p.tokenProgram,
	);

	const data = Buffer.concat([
		DISC.sell,
		u64(p.amount),
		u64(p.minSolOutput),
	]);

	return new TransactionInstruction({
		programId: PUMP_PROGRAM,
		keys: [
			{ pubkey: GLOBAL_PDA, isSigner: false, isWritable: false },
			{ pubkey: p.feeRecipient, isSigner: false, isWritable: true },
			{ pubkey: p.mint, isSigner: false, isWritable: false },
			{ pubkey: bondingCurve, isSigner: false, isWritable: true },
			{
				pubkey: associatedBondingCurve,
				isSigner: false,
				isWritable: true,
			},
			{ pubkey: associatedUser, isSigner: false, isWritable: true },
			{ pubkey: p.user, isSigner: true, isWritable: true },
			{
				pubkey: SystemProgram.programId,
				isSigner: false,
				isWritable: false,
			},
			{
				pubkey: creatorVaultPda(p.creator),
				isSigner: false,
				isWritable: true,
			},
			{ pubkey: p.tokenProgram, isSigner: false, isWritable: false },
			{
				pubkey: EVENT_AUTHORITY_PDA,
				isSigner: false,
				isWritable: false,
			},
			{ pubkey: PUMP_PROGRAM, isSigner: false, isWritable: false },
			{ pubkey: FEE_CONFIG_PDA, isSigner: false, isWritable: false },
			{ pubkey: PUMP_FEE_PROGRAM, isSigner: false, isWritable: false },
			// Remaining accounts (must stay last, in this order).
			{
				pubkey: bondingCurveV2Pda(p.mint),
				isSigner: false,
				isWritable: false,
			},
			{
				pubkey: p.buybackFeeRecipient,
				isSigner: false,
				isWritable: true,
			},
		],
		data,
	});
}

/**
 * Idempotent ATA creation: safe even when the account already exists.
 * The ATA owner is the copier; the rent payer is also the copier.
 */
export function buildAtaInstruction(
	user: PublicKey,
	mint: PublicKey,
	tokenProgram: PublicKey,
): TransactionInstruction {
	const ata = spl.getAssociatedTokenAddressSync(
		mint,
		user,
		true,
		tokenProgram,
	);
	return spl.createAssociatedTokenAccountIdempotentInstruction(
		user,
		ata,
		user,
		mint,
		tokenProgram,
	);
}
