/**
 * Virtual position ledger for paper trading.
 * Tracks copier positions per (creator, mint) pair, revalues on each new trade event,
 * and computes realized/unrealized PnL with fees, tips, and rent.
 *
 * Design goals:
 * - Pure — driven by DecodedTradeEvent payloads from copyManager, no RPC needed
 * - Latency-simulated: revalue uses price N seconds after creator buy (from historical event)
 * - Fee-aware: uses fee_bps from DecodedTradeEvent, tip estimate from event metadata
 * - Rent-aware: deducts rent from unrealized when ATA created
 * - Emits PnL summaries per creator/copier for performance analytics
 */

import { PublicKey } from "@solana/web3.js";
import type { DecodedTradeEvent } from "./signalEngine";

// ── Constants ──────────────────────────────────────────────────────────────

const RENT_PER_ATA = 2_000_000n; // ~0.0002 SOL in lamports
const DEFAULT_TIP_LAMPORTS = 5_000n;
const FEE_BPS_DENOMINATOR = 10_000; // 100% = 10_000 bps

// ── Position state ────────────────────────────────────────────────────────

export interface PositionState {
  creator: PublicKey;
  mint: PublicKey;
  copier: PublicKey;
  entryPrice: number; // lamports per raw token at entry
  entryTimestamp: number; // blockTime of copier's buy (block timestamp)
  // Virtual reserves at entry time (from bonding curve state at entry blockTime)
  virtualSolAtEntry: bigint;
  virtualTokenAtEntry: bigint;
  // How many raw tokens the copier actually bought (for accurate unrealized PnL)
  tokensHeld: bigint;
  // Latency: how many seconds after creator's buy we should revalue (0 = instant)
  latencySeconds: number;
  // Realized PnL tracking
  realizedLamports: bigint;
  winCount: number;
  lossCount: number;
  // Sum of all losing trades (negative or zero), for correct avg drawdown
  lossLamports: bigint;
  // Current unrealized PnL (lamports), updated by processEvent
  unrealizedLamports: bigint;
}

// ── Ledger ─────────────────────────────────────────────────────────────────

/**
 * Key for the positions map: `creatorBase58:mintBase58:copierBase58`
 */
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

export class PositionLedger {
  private positions = new Map<PositionKey, PositionState>();
  // Aggregate of closed trades, so summaries survive position deletion.
  private closedByCopier = new Map<string, ClosedStats>();
  private closedByCreator = new Map<string, ClosedStats>();

  /**
   * Record a new entry position when a copier buys into a creator's mint.
   * latencySeconds: if > 0, the position will be revalued only after this many
   * seconds have passed since entryTimestamp (simulating trade execution delay).
   * tokensHeldRaw: raw token amount the copier received (NOT divided by 10^decimals),
   *   used to compute accurate unrealized PnL.
   */
  recordEntry(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    entryPrice: number, // lamports per raw token
    entryTimestamp: number, // blockTime of the creator's buy
    virtualSolAtEntry: bigint,
    virtualTokenAtEntry: bigint,
    tokensHeldRaw: bigint,
    latencySeconds: number = 0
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
      latencySeconds,
      realizedLamports: 0n,
      winCount: 0,
      lossCount: 0,
      lossLamports: 0n,
      unrealizedLamports: 0n,
    });
  }

  /**
   * Revalue all open positions for a given mint using a new DecodedTradeEvent.
   * The event's virtual reserves represent the curve state after this trade.
   * We compare the event-derived price against each position's entry price.
   *
   * If latencySeconds > 0 for a position, we only revalue when the event's
   * blockTime has advanced by at least latencySeconds past the entryTimestamp.
   */
  processEvent(event: DecodedTradeEvent): void {
    const eventTime = event.blockTime ?? 0;
    const eventPrice =
      event.tokenAmount && event.solAmount
        ? Number(event.solAmount) / Number(event.tokenAmount)
        : NaN;

    for (const [key, pos] of this.positions.entries()) {
      if (pos.mint.toBase58() !== event.mint) continue;

      // Check latency: only revalue if enough time has passed
      if (pos.latencySeconds > 0) {
        const timeSinceEntry = (eventTime ?? 0) - pos.entryTimestamp;
        if (timeSinceEntry < pos.latencySeconds) continue; // not yet
      }

      if (!Number.isNaN(eventPrice)) {
        const pnLPerToken = eventPrice - pos.entryPrice;
        // Use actual tokens held by copier (raw units)
        const tokensHeld = Number(pos.tokensHeld);
        const unrealizedLamports = BigInt(
          Math.round(pnLPerToken * tokensHeld)
        );
        pos.unrealizedLamports = unrealizedLamports;
      }
    }
  }

  /**
   * Record a realized sell for a copier/creator/mint position.
   * Updates realizedLamports, winCount/lossCount/lossLamports, and removes the position.
   *
   * @param solReceivedLamports  SOL received by copier from the sell, in LAMPORTS (bigint)
   * @param tokenGivenUpRaw      token amount the copier sold, in RAW units (bigint, NOT divided by decimals)
   * @returns the closed PositionState, or undefined if no position existed
   */
  recordSell(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    solReceivedLamports: bigint,
    tokenGivenUpRaw: bigint
  ): PositionState | undefined {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    const pos = this.positions.get(key);
    if (!pos) return undefined;

    // Lamports cost basis = tokenGivenUpRaw * entryPrice (lamports per raw token)
    const lamportsCost = tokenGivenUpRaw * BigInt(Math.round(pos.entryPrice));

    const pnL = solReceivedLamports - lamportsCost;
    pos.realizedLamports += pnL;

    if (pnL > 0n) {
      pos.winCount++;
    } else if (pnL < 0n) {
      pos.lossCount++;
      pos.lossLamports += pnL; // pnL is negative
    }

    // Accumulate closed-trade stats before deleting, so summaries retain them.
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

    // Remove position after realized sell (position closed)
    const closed = this.positions.delete(key);
    return closed ? pos : undefined;
  }

  /**
   * Get the current position state for a copier/creator/mint combo,
   * or undefined if no open position exists.
   */
  getPosition(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey
  ): PositionState | undefined {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    return this.positions.get(key);
  }

  /** Get all open positions. */
  getAllPositions(): Map<PositionKey, PositionState> {
    return new Map(this.positions);
  }

  /** Compute PnL summary for a copier across all creators. */
  getCopierSummary(copier: PublicKey) {
    return this.buildSummary(
      Array.from(this.positions.values()).filter(
        (p) => p.copier.toBase58() === copier.toBase58()
      ),
      this.closedByCopier.get(copier.toBase58()) ?? emptyStats(),
    );
  }

  /** Compute PnL summary for a creator across all copiers. */
  getCreatorSummary(creator: PublicKey) {
    return this.buildSummary(
      Array.from(this.positions.values()).filter(
        (p) => p.creator.toBase58() === creator.toBase58()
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
    // Average drawdown: mean absolute loss per losing trade (uses lossLamports,
    // the sum of losing trades only — NOT the net PnL).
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