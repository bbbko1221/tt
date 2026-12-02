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
      // stash the entry price/time for the detail row on exit
      (ledger.getPosition(copier, creatorKey, mintKey) as any).__entryPrice =
        entryPrice;
      (ledger.getPosition(copier, creatorKey, mintKey) as any).__entryTime =
        fill.blockTime ?? fillTime;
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

      const entryPrice = (pos as any).__entryPrice ?? pos.entryPrice;
      const entryTime = (pos as any).__entryTime ?? pos.entryTimestamp;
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

  const summary = ledger.getCopierSummary(copier);
  return {
    mint,
    tradeCount: details.length,
    wins: details.filter((d) => d.pnlLamports > 0n).length,
    losses: details.filter((d) => d.pnlLamports < 0n).length,
    winRate:
      details.length > 0
        ? Number(
            (
              (details.filter((d) => d.pnlLamports > 0n).length / details.length) *
              100
            ).toFixed(2),
          )
        : 0,
    totalRealizedLamports: summary.totalRealizedLamports,
    totalUnrealizedLamports: summary.totalUnrealizedLamports,
    totalFeesLamports: totalFees,
    details,
    summary,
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