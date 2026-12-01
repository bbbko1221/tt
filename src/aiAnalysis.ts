import axios from "axios";
import * as fs from "fs";
import * as path from "path";
import { PublicKey } from "@solana/web3.js";
import { connection } from "./config";
import { readBondingCurve, readPumpGlobal } from "./pumpIx";
import { store } from "./store";
import { TradeSignal, TrackedCreator } from "./types";

const CACHE_FILE = path.join(__dirname, "data", "ai_cache.json");
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export interface AiDecision {
	follow: boolean;
	confidence: number; // 0-100
	risk: "low" | "medium" | "high" | "extreme";
	sizingMultiplier: number; // 0..2
	reasoning: string;
}

const DEFAULT_DECISION: AiDecision = {
	follow: true,
	confidence: 50,
	risk: "unknown" as any,
	sizingMultiplier: 1,
	reasoning: "AI analysis disabled or unavailable — defaulting to follow.",
};

function readCache(): Record<string, AiDecision & { at: number }> {
	try {
		return JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
	} catch {
		return {};
	}
}

function writeCache(cache: Record<string, any>) {
	try {
		fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
		fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
	} catch {}
}

function isEnabled(): boolean {
	return process.env.AI_ANALYSIS_ENABLED === "true" && !!process.env.OPENROUTER_API_KEY;
}

const SYSTEM_PROMPT = `You are an elite, risk-averse quantitative crypto trader and on-chain analyst specializing in Solana Pump.fun memecoins. Your job is to decide whether a copy-trade signal should be EXECUTED or SKIPPED, and to size it.

You must weigh EVERY angle a professional trader considers. Be skeptical: most Pump.fun tokens are rugs or dead. Default to SKIP unless evidence is strong.

Consider ALL of these dimensions:

1. CREATOR REPUTATION
   - Track record: how many coins has this creator launched? Do they have a history of rugs/pulls?
   - Win rate / realized PnL if known.
   - Is the creator a known KOL or anonymous? Anonymous + single launch = high risk.
   - Does the creator hold vs. sell quickly (paper hands)?

2. TOKEN FUNDAMENTALS (on-chain)
   - Bonding curve progress: how close to graduation (100%)? Too early = unproven; too late = low upside.
   - Liquidity / reserves: are SOL reserves deep enough to absorb sells without huge slippage?
   - Holder distribution: concentrated top holders = rug risk. Need broad base.
   - Market cap vs. realistic upside.

3. VOLUME & MOMENTUM
   - 24h/1h volume trend: rising volume with rising price = momentum; falling volume = dying.
   - Buy/sell ratio: more buys than sells = bullish; heavy sells = exit.
   - Number of unique traders.

4. RISK FACTORS (red flags)
   - Creator selling into the buy (insider exit) — SKIP.
   - Single holder > 20% of supply — SKIP.
   - Coin age < 5 min with no organic traction — SKIP.
   - Dev holding 0 tokens but still "creating" — suspicious.
   - Honeypot / freeze authority / mutable metadata — SKIP.
   - Extreme slippage / thin curve — SKIP or tiny size.

5. TIMING & EXECUTION
   - Is the signal fresh (seconds old) or stale (minutes)? Stale = worse entry.
   - Expected slippage for our size vs. curve depth.
   - Gas/tip cost vs. expected profit.

6. SIZING
   - High confidence + low risk: multiplier up to 1.5-2.0.
   - Medium: 0.5-1.0.
   - Low confidence / high risk: 0.1-0.25 or skip.
   - Extreme risk: 0 (skip).

OUTPUT: respond with ONLY a valid JSON object, no markdown, no prose:
{
  "follow": boolean,
  "confidence": number (0-100),
  "risk": "low" | "medium" | "high" | "extreme",
  "sizingMultiplier": number (0.0-2.0),
  "reasoning": "short explanation (1-3 sentences)"
}`;

async function fetchTokenContext(mint: string): Promise<any> {
	const ctx: any = { mint };
	// DexScreener free
	try {
		const r = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { timeout: 10000 });
		const pair = (r.data?.pairs || [])[0];
		if (pair) {
			ctx.priceUsd = pair.priceUsd;
			ctx.liquidityUsd = pair.liquidity?.usd;
			ctx.volume24h = pair.volume?.h24;
			ctx.volume1h = pair.volume?.h1;
			ctx.priceChange24h = pair.priceChange?.h24;
			ctx.priceChange1h = pair.priceChange?.h1;
			ctx.txns24h = pair.txns?.h24;
			ctx.fdv = pair.fdv;
			ctx.marketCap = pair.marketCap;
		}
	} catch {}
	// Bonding curve
	try {
		const curve = await readBondingCurve(connection, new PublicKey(mint));
		if (curve) {
			ctx.bondingCurve = {
				complete: curve.complete,
				isSolQuote: curve.isSolQuote,
				virtualTokenReserves: curve.virtualTokenReserves.toString(),
				virtualQuoteReserves: curve.virtualQuoteReserves.toString(),
				creator: curve.creator.toBase58(),
			};
		}
	} catch {}
	return ctx;
}

export async function analyzeSignal(
	signal: TradeSignal,
	creator: TrackedCreator | undefined,
): Promise<AiDecision> {
	if (!isEnabled()) return { ...DEFAULT_DECISION };

	const cache = readCache();
	const cached = cache[signal.signature];
	if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
		const { at, ...dec } = cached;
		return dec as AiDecision;
	}

	const model = process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free";

	// Gather context
	const tokenCtx = await fetchTokenContext(signal.mint);
	const creatorSignals = store
		.loadSignals()
		.filter((s) => s.creatorPubkey === signal.creatorPubkey);
	const creatorHistory = {
		totalSignals: creatorSignals.length,
		buys: creatorSignals.filter((s) => s.side === "buy").length,
		sells: creatorSignals.filter((s) => s.side === "sell").length,
		executed: creatorSignals.filter((s) => s.status === "executed").length,
		failed: creatorSignals.filter((s) => s.status === "failed").length,
	};

	const userPrompt = `Analyze this copy-trade signal and return JSON only.

SIGNAL:
- side: ${signal.side}
- mint: ${signal.mint}
- creator wallet: ${signal.creatorPubkey}
- creator name: ${creator?.name ?? "unknown"}
- creator source: ${creator?.source ?? "unknown"}
- followers (tracked): ${creator?.followers ?? 0}
- token amount (creator's trade): ${signal.tokenAmount}
- sol amount (creator's trade, lamports): ${signal.solAmount}
- signal age: ${Math.round((Date.now() - signal.timestamp) / 1000)}s

TOKEN CONTEXT (DexScreener + bonding curve):
${JSON.stringify(tokenCtx, null, 2)}

CREATOR HISTORY (our local tracking):
${JSON.stringify(creatorHistory, null, 2)}

DECIDE: follow or skip, with confidence, risk, sizing multiplier, and reasoning.`;

	try {
		const r = await axios.post(
			OPENROUTER_URL,
			{
				model,
				messages: [
					{ role: "system", content: SYSTEM_PROMPT },
					{ role: "user", content: userPrompt },
				],
				temperature: 0.2,
				max_tokens: 400,
				response_format: { type: "json_object" },
			},
			{
				headers: {
					Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
					"Content-Type": "application/json",
					"HTTP-Referer": "https://kobolt-copytrade.local",
					"X-Title": "Kobolt Pump.fun CopyTrade",
				},
				timeout: 30000,
			},
		);
		const content = r.data?.choices?.[0]?.message?.content ?? "";
		let parsed: any;
		try {
			parsed = JSON.parse(content);
		} catch {
			const m = content.match(/\{[\s\S]*\}/);
			if (m) parsed = JSON.parse(m[0]);
		}
		if (!parsed) throw new Error("no JSON in response");

		const decision: AiDecision = {
			follow: Boolean(parsed.follow),
			confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || 50)),
			risk: ["low", "medium", "high", "extreme"].includes(parsed.risk)
				? parsed.risk
				: "medium",
			sizingMultiplier: Math.max(0, Math.min(2, Number(parsed.sizingMultiplier) || 1)),
			reasoning: String(parsed.reasoning ?? "").slice(0, 500),
		};

		cache[signal.signature] = { ...decision, at: Date.now() };
		writeCache(cache);
		return decision;
	} catch (e: any) {
		console.warn("[aiAnalysis] OpenRouter call failed:", e?.message ?? e);
		// Fail-open: don't block trading on AI outage.
		return { ...DEFAULT_DECISION, reasoning: "AI call failed — defaulting to follow." };
	}
}