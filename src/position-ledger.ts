/**
 * Virtual position ledger for paper trading.
 * Tracks copier positions per (creator, mint) pair, revalues on each new trade event,
 * and computes realized/unrealized PnL with fees, tips, and rent.
 *
 * Unit contract (important):
 * - entryPrice / event prices are lamports per RAW token (solAmount / tokenAmount,
 *   both in raw units from the TradeEvent). Never divide by 10^decimals here.
 * - tokensHeld / tokenGivenUpRaw are RAW token amounts (bigint).
 * - All SOL amounts are lamports (bigint), never float SOL.
 *
 * Fees:
 * - entryFeesLamports (pump fee + tip + rent) is added to the cost basis at entry.
 * - exit fees are estimated for unrealized PnL using `exitFeeBps`, and realized
 *   sells receive net-of-fee proceeds from the caller.
 */

import { PublicKey } from "@solana/web3.js";
import type { DecodedTradeEvent } from "./signalEngine";

// ── Types ──────────────────────────────────────────────────────────────────

export interface PositionState {
  creator: PublicKey;
  mint: PublicKey;
  copier: PublicKey;
  entryPrice: number; // lamports per raw token at entry (curve price)
  entryTimestamp: number; // blockTime of the copier's fill
  virtualSolAtEntry: bigint;
  virtualTokenAtEntry: bigint;
  tokensHeld: bigint; // raw tokens bought
  latencySeconds: number;
  // Entry costs beyond the curve price (pump fee + tip + ATA rent), lamports
  entryFeesLamports: bigint;
  // Realized PnL tracking
  realizedLamports: bigint;
  winCount: number;
  lossCount: number;
  lossLamports: bigint; // sum of losing trades (<= 0)
  unrealizedLamports: bigint; // net of estimated exit fee
}

export interface PositionLedgerOptions {
  /** Exit fee estimate for unrealized PnL, in basis points (default 100 = 1%). */
  exitFeeBps?: number;
}

type PositionKey = string;

interface ClosedStats {
  realizedLamports: bigint;
  lossLamports: bigint;
  winCount: number;
  lossCount: number;
}

function emptyStats(): ClosedStats {
  return { realizedLamports: 0n, lossLamports: 0n, winCount: 0, lossCount: 0 };
}

/** Spot price in lamports per raw token, preferring post-trade reserves. */
export function spotPriceLamportsPerToken(ev: DecodedTradeEvent): number {
  const vSol = Number(ev.virtualSolReserves ?? "0");
  const vToken = Number(ev.virtualTokenReserves ?? "0");
  if (vSol > 0 && vToken > 0) return vSol / vToken;
  const sol = Number(ev.solAmount ?? "0");
  const tok = Number(ev.tokenAmount ?? "0");
  return tok > 0 ? sol / tok : NaN;
}

// ── Ledger ─────────────────────────────────────────────────────────────────

export class PositionLedger {
  private positions = new Map<PositionKey, PositionState>();
  private closedByCopier = new Map<string, ClosedStats>();
  private closedByCreator = new Map<string, ClosedStats>();
  private exitFeeBps: number;

  constructor(opts: PositionLedgerOptions = {}) {
    this.exitFeeBps = opts.exitFeeBps ?? 100;
  }

  /**
   * Record a new entry position.
   * @param entryPrice lamports per raw token actually paid (fill price)
   * @param entryTimestamp blockTime of the fill
   * @param tokensHeldRaw raw token amount received
   * @param opts.latencySeconds gate revaluation until fill + latency
   * @param opts.entryFeesLamports pump fee + tip + rent, added to cost basis
   */
  recordEntry(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    entryPrice: number,
    entryTimestamp: number,
    virtualSolAtEntry: bigint,
    virtualTokenAtEntry: bigint,
    tokensHeldRaw: bigint,
    opts: { latencySeconds?: number; entryFeesLamports?: bigint } = {},
  ): void {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    this.positions.set(key, {
      creator,
      mint,
      copier,
      entryPrice,
      entryTimestamp,
      virtualSolAtEntry,
      virtualTokenAtEntry,
      tokensHeld: tokensHeldRaw,
      latencySeconds: opts.latencySeconds ?? 0,
      entryFeesLamports: opts.entryFeesLamports ?? 0n,
      realizedLamports: 0n,
      winCount: 0,
      lossCount: 0,
      lossLamports: 0n,
      unrealizedLamports: 0n,
    });
  }

  /**
   * Revalue all open positions for this event's mint using the event's spot price.
   * Unrealized PnL is NET of the estimated exit fee, so a positive value means the
   * position is profitable after closing costs.
   */
  processEvent(event: DecodedTradeEvent): void {
    const eventTime = event.blockTime ?? 0;
    const eventPrice = spotPriceLamportsPerToken(event);
    if (!Number.isFinite(eventPrice)) return;

    for (const pos of this.positions.values()) {
      if (pos.mint.toBase58() !== event.mint) continue;

      if (pos.latencySeconds > 0) {
        const timeSinceEntry = eventTime - pos.entryTimestamp;
        if (timeSinceEntry < pos.latencySeconds) continue;
      }

      const held = Number(pos.tokensHeld);
      const currentValue = held * eventPrice;
      const exitFee = (currentValue * this.exitFeeBps) / 10_000;
      const costBasis = held * pos.entryPrice + Number(pos.entryFeesLamports);
      pos.unrealizedLamports = BigInt(Math.round(currentValue - exitFee - costBasis));
    }
  }

  /**
   * Close a position with realized proceeds.
   * @param solReceivedLamports NET lamports received (after exit fee), bigint
   * @param tokenGivenUpRaw RAW tokens sold, bigint
   */
  recordSell(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    solReceivedLamports: bigint,
    tokenGivenUpRaw: bigint,
  ): PositionState | undefined {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    const pos = this.positions.get(key);
    if (!pos) return undefined;

    // Cost basis for the sold portion: curve cost + prorated entry fees.
    // IMPORTANT: do NOT round entryPrice to an integer — real prices are ~1e-5
    // lamports per raw token, so Math.round(entryPrice) would be 0 and the cost
    // basis would collapse, making every trade look like pure profit.
    const soldFraction =
      pos.tokensHeld > 0n ? Number(tokenGivenUpRaw) / Number(pos.tokensHeld) : 1;
    const proratedFee = BigInt(Math.round(Number(pos.entryFeesLamports) * soldFraction));
    // Full-position curve cost stays in a safe Number range (~allocation lamports).
    const fullCurveCost = Math.round(Number(pos.tokensHeld) * pos.entryPrice);
    const lamportsCost = BigInt(Math.round(fullCurveCost * soldFraction)) + proratedFee;

    const pnL = solReceivedLamports - lamportsCost;
    pos.realizedLamports += pnL;

    if (pnL > 0n) {
      pos.winCount++;
    } else if (pnL < 0n) {
      pos.lossCount++;
      pos.lossLamports += pnL;
    }

    const accumulate = (store: Map<string, ClosedStats>, k: string) => {
      const s = store.get(k) ?? emptyStats();
      s.realizedLamports += pnL;
      if (pnL < 0n) s.lossLamports += pnL;
      if (pnL > 0n) s.winCount++;
      else if (pnL < 0n) s.lossCount++;
      store.set(k, s);
    };
    accumulate(this.closedByCopier, copier.toBase58());
    accumulate(this.closedByCreator, creator.toBase58());

    const closed = this.positions.delete(key);
    return closed ? pos : undefined;
  }

  getPosition(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
  ): PositionState | undefined {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    return this.positions.get(key);
  }

  getAllPositions(): Map<PositionKey, PositionState> {
    return new Map(this.positions);
  }

  getCopierSummary(copier: PublicKey) {
    return this.buildSummary(
      Array.from(this.positions.values()).filter(
        (p) => p.copier.toBase58() === copier.toBase58(),
      ),
      this.closedByCopier.get(copier.toBase58()) ?? emptyStats(),
    );
  }

  getCreatorSummary(creator: PublicKey) {
    return this.buildSummary(
      Array.from(this.positions.values()).filter(
        (p) => p.creator.toBase58() === creator.toBase58(),
      ),
      this.closedByCreator.get(creator.toBase58()) ?? emptyStats(),
    );
  }

  private buildSummary(open: PositionState[], closed: ClosedStats) {
    let totalRealizedLamports = closed.realizedLamports;
    let totalUnrealizedLamports = 0n;
    let totalLossLamports = closed.lossLamports;
    let totalWins = closed.winCount;
    let totalLosses = closed.lossCount;

    for (const pos of open) {
      totalRealizedLamports += pos.realizedLamports;
      totalUnrealizedLamports += pos.unrealizedLamports;
      totalLossLamports += pos.lossLamports;
      totalWins += pos.winCount;
      totalLosses += pos.lossCount;
    }

    const totalTrades = totalWins + totalLosses;
    const winRate = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0;
    const totalRealizedSol = Number(totalRealizedLamports) / 1_000_000_000;
    const totalUnrealizedSol = Number(totalUnrealizedLamports) / 1_000_000_000;
    const averageDrawdown =
      totalLosses > 0
        ? Math.abs(Number(totalLossLamports)) / totalLosses / 1_000_000_000
        : 0;

    return {
      totalRealizedSol: totalRealizedSol.toFixed(4),
      totalUnrealizedSol: totalUnrealizedSol.toFixed(4),
      totalTrades,
      winRate: Number(winRate.toFixed(2)),
      averageDrawdown: Number(averageDrawdown.toFixed(4)),
      losingTrades: totalLosses,
      winningTrades: totalWins,
      totalRealizedLamports,
      totalUnrealizedLamports,
      totalLossLamports,
    };
  }
}

/** Shared singleton so copyManager (entries/exits) and signalEngine (revaluation)
 *  write to and read from the same ledger. */
export const positionLedger = new PositionLedger();

export default PositionLedger;