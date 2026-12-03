/**
 * Latency-aware paper backtest.
 *
 * Replays a creator's historical TradeEvents for one mint and simulates a copier
 * that mirrors the creator's buys/sells. Unlike the live paper path, the entry
 * and exit are filled at the curve price `latencySeconds` AFTER the creator's
 * trade, which is what actually decides whether the strategy survives latency.
 *
 * PnL is net of pump fees (entry and exit), the Jito tip, and ATA rent, using the
 * same PositionLedger accounting as live paper mode.
 */

import { PublicKey } from "@solana/web3.js";
import { PositionLedger, spotPriceLamportsPerToken } from "./position-ledger";
import type { DecodedTradeEvent } from "./signalEngine";

export interface BacktestOptions {
  /** All decoded TradeEvents for a single mint (any order). */
  events: DecodedTradeEvent[];
  /** Creator whose buys/sells are mirrored. */
  creator: string;
  /** Simulated copier identity (defaults to a fixed synthetic key). */
  copier?: PublicKey;
  /** Seconds between the creator trade and the copier's fill. */
  latencySeconds: number;
  /** Lamports the copier spends per entry. */
  allocationLamports: bigint;
  /** Pump.fun swap fee in bps for entry and exit (default 100 = 1%). */
  feeBps?: number;
  /** Jito tip per entry, lamports (default 100_000). */
  tipLamports?: bigint;
  /** ATA rent per entry, lamports (default 2_100_000). */
  rentLamports?: bigint;
}

export interface BacktestTrade {
  entryPrice: number;
  exitPrice: number;
  entryTime: number;
  exitTime: number;
  tokensHeld: bigint;
  pnlLamports: bigint;
}

export interface BacktestResult {
  mint: string;
  tradeCount: number;
  wins: number;
  losses: number;
  winRate: number;
  totalRealizedLamports: bigint;
  totalUnrealizedLamports: bigint;
  totalFeesLamports: bigint;
  details: BacktestTrade[];
  summary: ReturnType<PositionLedger["getCopierSummary"]>;
}

const DEFAULT_COPIER = new PublicKey(Buffer.alloc(32, 7));

function firstEventAtOrAfter(
  events: DecodedTradeEvent[],
  time: number,
): DecodedTradeEvent | undefined {
  return events.find((e) => (e.blockTime ?? 0) >= time);
}

/**
 * Simulate one mint. Returns realized/unrealized PnL for a copier mirroring the
 * creator with the given latency.
 */
export function simulateMint(opts: BacktestOptions): BacktestResult {
  const feeBps = BigInt(Math.max(0, Math.round(opts.feeBps ?? 100)));
  const tip = opts.tipLamports ?? 100_000n;
  const rent = opts.rentLamports ?? 2_100_000n;
  const copier = opts.copier ?? DEFAULT_COPIER;
  const events = [...opts.events].sort(
    (a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0),
  );
  const mint = events[0]?.mint ?? "";
  const creatorKey = new PublicKey(opts.creator);
  const mintKey = new PublicKey(mint);
  const ledger = new PositionLedger({ exitFeeBps: Number(feeBps) });

  const details: BacktestTrade[] = [];
  let open = false;
  let totalFees = 0n;
  let tokensHeld = 0n;

  for (const ev of events) {
    const t = ev.blockTime ?? 0;

    if (ev.user === opts.creator && ev.isBuy && !open) {
      const fillTime = t + opts.latencySeconds;
      const fill = firstEventAtOrAfter(events, fillTime);
      if (!fill) continue; // no price available at the delayed fill time
      const entryPrice = spotPriceLamportsPerToken(fill);
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

      tokensHeld = BigInt(Math.floor(Number(opts.allocationLamports) / entryPrice));
      if (tokensHeld <= 0n) continue;

      const pumpFee = (opts.allocationLamports * feeBps) / 10_000n;
      const entryFees = pumpFee + tip + rent;
      totalFees += entryFees;

      ledger.recordEntry(
        copier,
        creatorKey,
        mintKey,
        entryPrice,
        fill.blockTime ?? fillTime,
        BigInt(fill.virtualSolReserves || "0"),
        BigInt(fill.virtualTokenReserves || "0"),
        tokensHeld,
        { entryFeesLamports: entryFees },
      );
      open = true;
    } else if (ev.user === opts.creator && !ev.isBuy && open) {
      const fillTime = t + opts.latencySeconds;
      const fill = firstEventAtOrAfter(events, fillTime);
      // If the mint ends before the delayed exit, value at the last event.
      const exitEvent = fill ?? events[events.length - 1];
      const exitPrice = spotPriceLamportsPerToken(exitEvent);
      if (!Number.isFinite(exitPrice) || exitPrice <= 0) continue;

      const pos = ledger.getPosition(copier, creatorKey, mintKey);
      if (!pos) continue;
      const gross = BigInt(Math.round(Number(tokensHeld) * exitPrice));
      const exitFee = (gross * feeBps) / 10_000n;
      totalFees += exitFee;
      const net = gross - exitFee;

      // The position's own fields hold the fill price/time (no side-channel).
      const entryPrice = pos.entryPrice;
      const entryTime = pos.entryTimestamp;
      const closed = ledger.recordSell(copier, creatorKey, mintKey, net, tokensHeld);
      details.push({
        entryPrice,
        exitPrice,
        entryTime,
        exitTime: exitEvent.blockTime ?? fillTime,
        tokensHeld,
        pnlLamports: closed?.realizedLamports ?? 0n,
      });
      open = false;
      tokensHeld = 0n;
    }
  }

  // Value any still-open position at the last known price.
  if (open && events.length > 0) {
    ledger.processEvent(events[events.length - 1]);
  }

  // Single source of truth for trade outcomes: the ledger summary. `details`
  // is kept for per-trade inspection only.
  const summary = ledger.getCopierSummary(copier);
  return {
    mint,
    tradeCount: details.length,
    wins: summary.winningTrades,
    losses: summary.losingTrades,
    winRate: summary.winRate,
    totalRealizedLamports: summary.totalRealizedLamports,
    totalUnrealizedLamports: summary.totalUnrealizedLamports,
    totalFeesLamports: totalFees,
    details,
    summary,
  };
}

export interface FastRoundTrip {
  buyPrice: number; // lamports per raw token at the executor's buy
  sellPrice: number; // lamports per raw token at the executor's sell
  buyTime: number;
  sellTime: number;
}

export interface FastTradeResult {
  entryPrice: number;
  exitPrice: number;
  pnlLamports: bigint;
  feesLamports: bigint;
}

/**
 * Cache-only latency model. Uses the executor's already-known buy/sell prices
 * and models the copier's delayed fill by linearly interpolating the price
 * between entry and exit:
 *
 *   entryFill = buyPrice + (sellPrice - buyPrice) * (latency / duration)
 *   exitFill  = sellPrice
 *
 * If latency >= duration, the copier would not have landed a buy before the
 * executor already sold: there is no meaningful entry to simulate, so the
 * round-trip is skipped (returns null) rather than priced at sellPrice. Pricing
 * it at sellPrice would silently turn "signal too stale to copy" into "trade
 * that loses by construction" for every executor round-trip shorter than the
 * configured latency, which biases the whole sample toward losses.
 *
 * This captures the core latency cost (a late entry gives up part of the move)
 * without any per-interval RPC calls. It assumes linear price movement and no
 * market impact.
 */
export function simulateFastRoundTrip(params: {
  trip: FastRoundTrip;
  latencySeconds: number;
  allocationLamports: bigint;
  feeBps?: number;
  tipLamports?: bigint;
  rentLamports?: bigint;
}): FastTradeResult | null {
  const { trip, latencySeconds, allocationLamports } = params;
  if (!(trip.buyPrice > 0) || !(trip.sellPrice > 0)) return null;

  const duration = Math.max(0, trip.sellTime - trip.buyTime);
  // If the round-trip is already over (or exactly over) by the time our
  // latency has elapsed, there is nothing left to copy: the creator sold
  // before we could have landed a buy. Treat this as "not copyable at this
  // latency", not as a trade that executes at the exit price and loses by
  // construction. Only interpolate when latency strictly fits inside the
  // round-trip.
  if (duration <= 0 || latencySeconds >= duration) return null;
  const frac = latencySeconds / duration;
  const entryPrice = trip.buyPrice + (trip.sellPrice - trip.buyPrice) * frac;
  const exitPrice = trip.sellPrice;
  if (!(entryPrice > 0) || !Number.isFinite(entryPrice)) return null;

  const feeBps = Number(params.feeBps ?? 100);
  const tip = Number(params.tipLamports ?? 100_000n);
  const rent = Number(params.rentLamports ?? 2_100_000n);
  const allocation = Number(allocationLamports);

  const tokensHeld = allocation / entryPrice;
  const gross = tokensHeld * exitPrice;
  const exitFee = (gross * feeBps) / 10_000;
  const entryFees = (allocation * feeBps) / 10_000 + tip + rent;
  const pnl = gross - exitFee - allocation - entryFees;

  return {
    entryPrice,
    exitPrice,
    pnlLamports: BigInt(Math.round(pnl)),
    feesLamports: BigInt(Math.round(exitFee + entryFees)),
  };
}

/** Aggregate over several mints (each with its own event list). */
export function simulateMints(
  perMint: Array<Omit<BacktestOptions, "events"> & { events: DecodedTradeEvent[] }>,
): {
  tradeCount: number;
  wins: number;
  losses: number;
  winRate: number;
  totalRealizedLamports: bigint;
  totalUnrealizedLamports: bigint;
  totalFeesLamports: bigint;
  results: BacktestResult[];
} {
  const results = perMint.map((p) => simulateMint(p));
  const tradeCount = results.reduce((n, r) => n + r.tradeCount, 0);
  const wins = results.reduce((n, r) => n + r.wins, 0);
  const losses = results.reduce((n, r) => n + r.losses, 0);
  return {
    tradeCount,
    wins,
    losses,
    winRate: tradeCount > 0 ? Number(((wins / tradeCount) * 100).toFixed(2)) : 0,
    totalRealizedLamports: results.reduce((s, r) => s + r.totalRealizedLamports, 0n),
    totalUnrealizedLamports: results.reduce(
      (s, r) => s + r.totalUnrealizedLamports,
      0n,
    ),
    totalFeesLamports: results.reduce((s, r) => s + r.totalFeesLamports, 0n),
    results,
  };
}