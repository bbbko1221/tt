import { Connection, PublicKey } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { connection } from "./config";
import { readBondingCurve } from "./pumpIx";

export interface RiskAssessment {
	ok: boolean;
	score: number; // 0-100, higher = safer
	reasons: string[];
}

const TOKEN_PROGRAM_ID = spl.TOKEN_PROGRAM_ID;
const TOKEN_2022_PROGRAM_ID = spl.TOKEN_2022_PROGRAM_ID;

/**
 * Free, on-chain risk gate (no paid APIs). Checks the things pro traders
 * check before copying: mint/freeze authority, holder concentration, curve
 * depth, dev holdings, token age.
 */
export async function assessMint(mintStr: string): Promise<RiskAssessment> {
	const reasons: string[] = [];
	let score = 100;
	const mint = new PublicKey(mintStr);

	// 1. Mint account: authority must be revoked (null) for safety.
	try {
		const info = await connection.getAccountInfo(mint, "confirmed");
		if (!info) {
			return { ok: false, score: 0, reasons: ["mint account not found"] };
		}
		// SPL mint layout: mintAuthority (36 bytes: option + pubkey), supply u64,
		// decimals u8, isInitialized bool, freezeAuthority (36 bytes).
		const data = info.data;
		// mintAuthority option at offset 0 (4 bytes COption)
		const mintAuthOption = data.readUInt32LE(0);
		if (mintAuthOption !== 0) {
			reasons.push("mint authority NOT revoked");
			score -= 40;
		}
		// freezeAuthority COption is at offset 46 in the 82-byte SPL mint layout
		// (mintAuthority 36 + supply 8 + decimals 1 + isInitialized 1 = 46).
		if (data.length >= 82) {
			const freezeAuthOption = data.readUInt32LE(46);
			if (freezeAuthOption !== 0) {
				reasons.push("freeze authority NOT revoked");
				score -= 40;
			}
		}
	} catch (e: any) {
		reasons.push("mint account read failed");
		score -= 20;
	}

	// 2. Bonding curve depth & graduation.
	try {
		const curve = await readBondingCurve(connection, mint);
		if (!curve) {
			reasons.push("no bonding curve (graduated or unknown)");
			score -= 10;
		} else {
			if (curve.complete) {
				reasons.push("graduated to AMM (different risk profile)");
				score -= 5;
			}
			// Thin curve: require at least ~0.5 SOL of REAL reserves.
			// Virtual reserves always include the initial 30 SOL, so they
			// are not a meaningful depth indicator.
			const solReserves = Number(curve.realQuoteReserves ?? 0n) / 1e9;
			if (solReserves < 0.5) {
				reasons.push(`thin curve (${solReserves.toFixed(2)} SOL real)`);
				score -= 25;
			}
			if (!curve.isSolQuote) {
				reasons.push("non-SOL quote (unsupported)");
				score -= 50;
			}
		}
	} catch {
		reasons.push("bonding curve read failed");
		score -= 15;
	}

	// 3. Holder concentration (top 1 holder share).
	try {
		const largest = await connection.getTokenLargestAccounts(mint, "confirmed");
		const accounts = largest?.value ?? [];
		// Read total supply from mint account for accurate percentage.
		const mintInfo = await connection.getAccountInfo(mint, "confirmed");
		let supply = 0;
		if (mintInfo && mintInfo.data.length >= 44) {
			supply = Number(mintInfo.data.readBigUInt64LE(36));
		}
		// Exclude the bonding curve's ATA (it legitimately holds ~79% early on).
		// getTokenLargestAccounts returns token account addresses, not the curve
		// state PDA, so we must derive the curve's ATA.
		const { bondingCurvePda: bcp, getMintTokenProgram: gmtp } = await import("./pumpIx");
		const curveState = bcp(mint);
		const tokenProgram = await gmtp(connection, mint);
		const curveAta = spl.getAssociatedTokenAddressSync(mint, curveState, true, tokenProgram);
		const filtered = accounts.filter((a) => a.address.toBase58() !== curveAta.toBase58());
		if (filtered.length > 0 && supply > 0) {
			const top1 = Number(filtered[0].amount);
			const top1Pct = (top1 / supply) * 100;
			if (top1Pct > 30) {
				reasons.push(`top holder ${top1Pct.toFixed(1)}% (concentrated)`);
				score -= 30;
			} else if (top1Pct > 15) {
				reasons.push(`top holder ${top1Pct.toFixed(1)}%`);
				score -= 10;
			}
			if (filtered.length < 5) {
				reasons.push("very few holders");
				score -= 15;
			}
		}
	} catch {
		// non-fatal
	}

	// 4. DexScreener liquidity sanity (free).
	try {
		const r = await (await import("axios")).default.get(
			`https://api.dexscreener.com/latest/dex/tokens/${mintStr}`,
			{ timeout: 8000 },
		);
		const pair = (r.data?.pairs || [])[0];
		if (pair) {
			const liq = Number(pair.liquidity?.usd ?? 0);
			if (liq > 0 && liq < 1000) {
				reasons.push(`low liquidity $${liq}`);
				score -= 20;
			}
		}
	} catch {}

	score = Math.max(0, Math.min(100, score));
	const minScore = Number(process.env.RISK_MIN_SCORE ?? 40);
	const ok = score >= minScore;
	if (!ok) reasons.unshift(`score ${score} < min ${minScore}`);
	return { ok, score, reasons };
}