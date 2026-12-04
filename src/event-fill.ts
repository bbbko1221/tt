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
  blockTime?: number | null;
  err?: any;
}

export interface FillPrice {
  price: number;
  blockTime: number;
  sig: string;
  /** true when no post-trade activity existed and the caller's fallback was used */
  fallback?: boolean;
}

/** Cache key for a signature page of a curve, keyed by its `before` cursor. */
export function pageCacheKey(curve: string, before?: string): string {
  return `${curve}:${before ?? "latest"}`;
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

/**
 * Pure: from pages of signatures (newest page first), return up to
 * `maxCandidates` signatures with the SMALLEST blockTime >= targetTime.
 *
 * `getSignaturesForAddress` paginates from the latest backwards and caps at
 * `limit`, so a single call returns the NEWEST signatures, not the ones just
 * after the anchor. We therefore page back until a page crosses below the
 * target, then keep the earliest at/after it.
 */
export function selectCandidatesFromPages(
  pages: SigInfo[][],
  targetTime: number,
  maxCandidates: number,
): SigInfo[] {
  let candidates: SigInfo[] = [];
  for (const page of pages) {
    let crossed = false;
    for (const s of page) {
      if (s.err || s.blockTime == null) continue;
      if (s.blockTime < targetTime) {
        crossed = true;
        continue;
      }
      candidates.push(s);
    }
    candidates.sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0));
    if (candidates.length > maxCandidates) candidates = candidates.slice(0, maxCandidates);
    if (crossed) break;
  }
  return candidates.slice(0, maxCandidates);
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
  targetTime: number;
  getTx: (sig: string) => Promise<any | null>;
  priceFromTx: (tx: any, mint: string) => number | null;
  lookahead?: number;
  maxCandidates?: number;
  pageCache?: Map<string, any[]>;
}): Promise<FillPrice | null> {
  const {
    conn,
    curvePda,
    mint,
    targetTime,
    getTx,
    priceFromTx,
    lookahead = 8000,
    maxCandidates = 3,
    pageCache,
  } = params;

  // Page backwards from the latest signature until we cross the target, so we
  // get the signatures immediately AFTER the anchor, not the newest ones.
  const pages: SigInfo[][] = [];
  let before: string | undefined;
  let crossedAny = false;
  let reachedEnd = false;
  const maxPages = Math.max(1, Math.ceil(lookahead / 1000));
  for (let i = 0; i < maxPages; i++) {
    const key = pageCacheKey(curvePda.toBase58(), before);
    let page = pageCache?.get(key);
    if (!page) {
      page = await conn.getSignaturesForAddress(curvePda, {
        limit: 1000,
        ...(before ? { before } : {}),
      });
      pageCache?.set(key, page);
    }
    if (page.length === 0) {
      reachedEnd = true;
      break;
    }
    pages.push(page);
    const crossed = page.some(
      (s) => !s.err && s.blockTime != null && s.blockTime < targetTime,
    );
    if (crossed) {
      crossedAny = true;
      break;
    }
    before = page[page.length - 1].signature;
    if (page.length < 1000) {
      reachedEnd = true;
      break;
    }
  }

  // If we never reached the target range, the only candidates we have are far
  // newer than T+latency: do NOT use them (that was the pagination bug).
  if (!crossedAny && !reachedEnd) return null;

  const candidates = selectCandidatesFromPages(
    pages,
    targetTime,
    maxCandidates,
  );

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