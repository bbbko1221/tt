/**
 * Event-based fill confirmation.
 *
 * The fast backtest interpolates the copier's entry between the executor's buy
 * and sell. To confirm without that model, we fetch the REAL curve activity at
 * or after `tradeTime + latency` and use its price as the fill.
 *
 * `getSignaturesForAddress(..., { until: anchorSig })` returns signatures NEWER
 * than the anchor, and includes `blockTime`, so we can pick the earliest
 * signature at/after the target time without fetching the whole interval.
 *
 * The price of that transaction is supplied by `priceFromTx` (the caller tries
 * the decoded event first, then balance deltas) because some pump.fun events
 * decode with solAmount = 0 and virtualSolReserves = 0.
 */

import { Connection, PublicKey } from "@solana/web3.js";

export interface SigInfo {
  signature: string;
  blockTime: number | null;
  err?: any;
}

export interface FillPrice {
  price: number;
  blockTime: number;
  sig: string;
  /** true when no post-trade activity existed and the caller's fallback was used */
  fallback?: boolean;
}

/** Pure: earliest signature with blockTime >= targetTime (null if none). */
export function pickFillSig(sigs: SigInfo[], targetTime: number): string | null {
  let bestSig: string | null = null;
  let bestTime = Infinity;
  for (const s of sigs) {
    if (s.err) continue;
    if (s.blockTime == null) continue;
    if (s.blockTime < targetTime) continue;
    if (s.blockTime < bestTime) {
      bestTime = s.blockTime;
      bestSig = s.signature;
    }
  }
  return bestSig;
}

/** Pure: copier PnL from a confirmed entry/exit price. */
export function pnlFromFills(params: {
  entryPrice: number;
  exitPrice: number;
  fraction: number;
  allocationLamports: bigint;
  feeBps?: number;
  tipLamports?: bigint;
  rentLamports?: bigint;
}): { pnlLamports: bigint; feesLamports: bigint } | null {
  const { entryPrice, exitPrice, fraction } = params;
  if (!(entryPrice > 0) || !(exitPrice > 0) || !(fraction > 0)) return null;
  const feeBps = Number(params.feeBps ?? 100);
  const tip = Number(params.tipLamports ?? 100_000n);
  const rent = Number(params.rentLamports ?? 2_100_000n);
  const alloc = Number(params.allocationLamports);

  const copierCost = alloc * fraction;
  const tokens = copierCost / entryPrice;
  const gross = tokens * exitPrice;
  const entryFees = ((alloc * feeBps) / 10_000 + tip + rent) * fraction;
  const exitFee = (gross * feeBps) / 10_000;
  const pnl = gross - exitFee - copierCost - entryFees;
  return {
    pnlLamports: BigInt(Math.round(pnl)),
    feesLamports: BigInt(Math.round(exitFee + entryFees)),
  };
}

/**
 * Fetch the real fill price at/after `targetTime`, anchored to `anchorSig`.
 * @param getTx fetches the raw transaction JSON (cache-aware, caller-provided)
 * @param priceFromTx derives a price for `mint` from a raw tx (event or balances)
 */
export async function fetchFillPrice(params: {
  conn: Connection;
  curvePda: PublicKey;
  mint: string;
  anchorSig: string;
  targetTime: number;
  getTx: (sig: string) => Promise<any | null>;
  priceFromTx: (tx: any, mint: string) => number | null;
  lookahead?: number;
  maxCandidates?: number;
}): Promise<FillPrice | null> {
  const {
    conn,
    curvePda,
    mint,
    anchorSig,
    targetTime,
    getTx,
    priceFromTx,
    lookahead = 250,
    maxCandidates = 6,
  } = params;

  const newer = await conn.getSignaturesForAddress(curvePda, {
    until: anchorSig,
    limit: lookahead,
  });
  const candidates = newer
    .filter((s) => !s.err && s.blockTime != null && (s.blockTime ?? 0) >= targetTime)
    .sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0))
    .slice(0, maxCandidates);

  for (const c of candidates) {
    const tx = await getTx(c.signature);
    if (!tx) continue;
    const price = priceFromTx(tx, mint);
    if (price != null && price > 0 && Number.isFinite(price)) {
      return { price, blockTime: c.blockTime ?? 0, sig: c.signature };
    }
  }
  return null;
}