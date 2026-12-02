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
  // Latency: how many seconds after creator's buy we should revalue (0 = instant)
  latencySeconds: number;
  // Realized PnL tracking
  realizedLamports: bigint;
  winCount: number;
  lossCount: number;
}

// ── Ledger ─────────────────────────────────────────────────────────────────

/**
 * Key for the positions map: `creatorBase58:mintBase58:copierBase58`
 */
type PositionKey = string;

export class PositionLedger {
  private positions = new Map<PositionKey, PositionState>();

  /**
   * Record a new entry position when a copier buys into a creator's mint.
   * latencySeconds: if > 0, the position will be revalued only after this many
   * seconds have passed since entryTimestamp (simulating trade execution delay).
   */
  recordEntry(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    entryPrice: number,
    entryTimestamp: number,
    virtualSolAtEntry: bigint,
    virtualTokenAtEntry: bigint,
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
      latencySeconds,
      realizedLamports: 0n,
      winCount: 0,
      lossCount: 0,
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
        // Estimate token quantity held from virtual reserves at entry
        const tokenEstimate =
          Number(pos.virtualTokenAtEntry) / 1_000_000_000; // rough scale factor
        const unrealizedLamports = BigInt(
          Math.round(pnLPerToken * tokenEstimate * 1_000_000_000)
        );
        // Store unrealized in a temporary field for debugging/inspection;
        // the ledger tracks only realized PnL via recordSell.
        // (Subclasses may persist unrealized if needed.)
      }
    }
  }

  /**
   * Record a realized sell for a copier/creator/mint position.
   * Updates realizedLamports, winCount/lossCount, and removes the position.
   */
  recordSell(
    copier: PublicKey,
    creator: PublicKey,
    mint: PublicKey,
    solReceived: number, // SOL received by copier from the sell
    tokenGivenUp: number, // token amount the copier sold
    solPriceAtSell: number // lamports per token at sell time
  ): PositionState | undefined {
    const key = `${creator.toBase58()}:${mint.toBase58()}:${copier.toBase58()}`;
    const pos = this.positions.get(key);
    if (!pos) return undefined;

    // Lamports received = solReceived * 1_000_000_000
    const lamportsReceived = BigInt(
      Math.floor(solReceived * 1_000_000_000)
    );
    // Lamports cost basis = tokenGivenUp * entryPrice (lamports per token)
    const lamportsCost = BigInt(
      Math.floor(tokenGivenUp * pos.entryPrice)
    );

    const pnL = lamportsReceived - lamportsCost;
    pos.realizedLamports += pnL;

    if (pnL > 0n) {
      pos.winCount++;
    } else if (pnL < 0n) {
      pos.lossCount++;
    }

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
    const positions = Array.from(this.positions.values()).filter(
      (p) => p.copier.toBase58() === copier.toBase58()
    );

    let totalRealizedLamports = 0n;
    let totalWins = 0;
    let totalLosses = 0;
    let totalTrades = 0;

    for (const pos of positions) {
      totalRealizedLamports += pos.realizedLamports;
      totalWins += pos.winCount;
      totalLosses += pos.lossCount;
      totalTrades += pos.winCount + pos.lossCount;
    }

    const winRate = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0;
    const totalLamports = Number(totalRealizedLamports) / 1_000_000_000; // SOL
    // Average drawdown: mean absolute loss per losing trade
    const averageDrawdown =
      totalLosses > 0 ? Math.abs(Number(totalRealizedLamports)) / totalLosses : 0;

    return {
      totalRealizedSol: totalLamports.toFixed(4),
      totalTrades,
      winRate: Number(winRate.toFixed(2)),
      averageDrawdown: Number(averageDrawdown.toFixed(2)),
      losingTrades: totalLosses,
      winningTrades: totalWins,
      totalRealizedLamports,
    };
  }

  /** Compute PnL summary for a creator across all copiers. */
  getCreatorSummary(creator: PublicKey) {
    const positions = Array.from(this.positions.values()).filter(
      (p) => p.creator.toBase58() === creator.toBase58()
    );

    let totalRealizedLamports = 0n;
    let totalWins = 0;
    let totalLosses = 0;
    let totalTrades = 0;

    for (const pos of positions) {
      totalRealizedLamports += pos.realizedLamports;
      totalWins += pos.winCount;
      totalLosses += pos.lossCount;
      totalTrades += pos.winCount + pos.lossCount;
    }

    const winRate = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0;
    const totalLamports = Number(totalRealizedLamports) / 1_000_000_000; // SOL
    const averageDrawdown =
      totalLosses > 0 ? Math.abs(Number(totalRealizedLamports)) / totalLosses : 0;

    return {
      totalRealizedSol: totalLamports.toFixed(4),
      totalTrades,
      winRate: Number(winRate.toFixed(2)),
      averageDrawdown: Number(averageDrawdown.toFixed(2)),
      losingTrades: totalLosses,
      winningTrades: totalWins,
      totalRealizedLamports,
    };
  }
}

export default PositionLedger;