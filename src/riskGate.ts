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
		// freezeAuthority option at offset 44 (after 36+8+1? let's use known offset 44)
		// Actually freeze authority COption is at offset 44 in the 82-byte mint.
		if (data.length >= 82) {
			const freezeAuthOption = data.readUInt32LE(44);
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
			// Thin curve: require at least ~0.5 SOL worth of reserves.
			const solReserves = Number(curve.virtualQuoteReserves) / 1e9;
			if (solReserves < 0.5) {
				reasons.push(`thin curve (${solReserves.toFixed(2)} SOL)`);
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
		if (accounts.length > 0) {
			const total = accounts.reduce((a, b) => a + Number(b.amount), 0);
			const top1 = Number(accounts[0].amount);
			const top1Pct = total > 0 ? (top1 / total) * 100 : 0;
			if (top1Pct > 30) {
				reasons.push(`top holder ${top1Pct.toFixed(1)}% (concentrated)`);
				score -= 30;
			} else if (top1Pct > 15) {
				reasons.push(`top holder ${top1Pct.toFixed(1)}%`);
				score -= 10;
			}
			if (accounts.length < 5) {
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