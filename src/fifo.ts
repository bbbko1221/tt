/**
 * FIFO lot matching for copy-trading PnL.
 *
 * The naive "buy then next sell" pairing is wrong for wallets that scale in/out:
 * it pairs a sell of 1 token with a buy of 100, producing a fake round-trip. This
 * module keeps a FIFO queue of buy lots per mint and consumes them on each sell:
 *
 * - A partial sell consumes part of the oldest lot; the copier's cost is prorated
 *   by the sold fraction (same idea as position-ledger's prorated cost basis).
 * - The remainder stays open (not counted as realized PnL).
 * - A buy lot corresponds to one copier allocation; a partial close prorates it.
 *
 * Two exclusion rules (both required for correctness):
 * - `multiMint`: the tx changed more than one of the wallet's token balances
 *   (token->token swap or multi-token buy), so the SOL delta is not attributable.
 *   Such trades are excluded entirely.
 * - `positionPreexisting`: the first observed trade on a mint is a sell, or a buy
 *   whose pre-balance is non-zero. The position pre-dates the window, so its real
 *   entry price is unknown. All trades for that mint are excluded.
 *
 * Latency: for each matched portion, the copier's entry is interpolated between
 * the buy and sell prices over `latency / duration`. If latency >= duration, the
 * portion is not copyable and is skipped (but the lot is still consumed so FIFO
 * bookkeeping stays consistent).
 */

export interface FifoTrade {
  mint: string;
  sig: string;
  isBuy: boolean;
  blockTime: number;
  price: number; // lamports per raw token
  size: bigint; // raw token quantity (positive)
  preTok: bigint; // wallet token balance before the tx
  multiMint: boolean;
}

export interface FifoRealization {
  mint: string;
  buySig: string;
  sellSig: string;
  buyTime: number;
  sellTime: number;
  qty: bigint; // executor quantity matched
  fraction: number; // fraction of the buy lot closed
  entryPrice: number; // copier fill (latency-adjusted)
  exitPrice: number;
  pnlLamports: bigint;
  feesLamports: bigint;
}

export interface FifoOptions {
  latencySeconds: number;
  allocationLamports: bigint;
  feeBps?: number;
  tipLamports?: bigint;
  rentLamports?: bigint;
}

export interface FifoResult {
  realizations: FifoRealization[];
  preexistingMints: string[];
  excludedMultiMint: number;
  skippedStale: number;
  openLots: number;
}

interface Lot {
  sig: string;
  qty: bigint;
  remaining: bigint;
  price: number;
  time: number;
}

export function realizeFifo(
  trades: FifoTrade[],
  opts: FifoOptions,
): FifoResult {
  const feeBps = Number(opts.feeBps ?? 100);
  const tip = Number(opts.tipLamports ?? 100_000n);
  const rent = Number(opts.rentLamports ?? 2_100_000n);
  const alloc = Number(opts.allocationLamports);

  const byMint = new Map<string, FifoTrade[]>();
  for (const t of trades) {
    if (!t.mint) continue;
    const list = byMint.get(t.mint) ?? [];
    list.push(t);
    byMint.set(t.mint, list);
  }

  const realizations: FifoRealization[] = [];
  const preexistingMints: string[] = [];
  let excludedMultiMint = 0;
  let skippedStale = 0;
  let openLots = 0;

  for (const [mint, list] of byMint) {
    list.sort((a, b) => a.blockTime - b.blockTime);

    const first = list[0];
    if (!first) continue;
    // A sell as the first trade, or a buy into an existing balance, means the
    // position was opened before the observed window: exclude the whole mint.
    if (!first.isBuy || first.preTok > 0n) {
      preexistingMints.push(mint);
      continue;
    }

    const queue: Lot[] = [];
    for (const t of list) {
      if (t.multiMint) {
        excludedMultiMint++;
        continue;
      }
      if (t.isBuy) {
        if (!(t.price > 0) || t.size <= 0n) continue;
        queue.push({
          sig: t.sig,
          qty: t.size,
          remaining: t.size,
          price: t.price,
          time: t.blockTime,
        });
        continue;
      }

      // Sell: consume FIFO lots.
      if (!(t.price > 0) || t.size <= 0n) continue;
      let toSell = t.size;
      while (toSell > 0n && queue.length > 0) {
        const lot = queue[0];
        const take = lot.remaining < toSell ? lot.remaining : toSell;
        const fraction = Number(take) / Number(lot.qty);
        const duration = t.blockTime - lot.time;

        if (duration <= 0 || opts.latencySeconds >= duration) {
          skippedStale++;
        } else {
          const fracLat = opts.latencySeconds / duration;
          const entryPrice = lot.price + (t.price - lot.price) * fracLat;
          if (entryPrice > 0 && Number.isFinite(entryPrice)) {
            const copierCost = alloc * fraction;
            const tokens = copierCost / entryPrice;
            const gross = tokens * t.price;
            const entryFees = ((alloc * feeBps) / 10_000 + tip + rent) * fraction;
            const exitFee = (gross * feeBps) / 10_000;
            const pnl = gross - exitFee - copierCost - entryFees;
            realizations.push({
              mint,
              buySig: lot.sig,
              sellSig: t.sig,
              buyTime: lot.time,
              sellTime: t.blockTime,
              qty: take,
              fraction,
              entryPrice,
              exitPrice: t.price,
              pnlLamports: BigInt(Math.round(pnl)),
              feesLamports: BigInt(Math.round(exitFee + entryFees)),
            });
          } else {
            skippedStale++;
          }
        }

        lot.remaining -= take;
        toSell -= take;
        if (lot.remaining === 0n) queue.shift();
      }
      // Any unmatched remainder is a sell of a pre-existing/untracked position,
      // which is already excluded by the preexisting check; ignore it.
    }

    openLots += queue.length;
  }

  return {
    realizations,
    preexistingMints,
    excludedMultiMint,
    skippedStale,
    openLots,
  };
}