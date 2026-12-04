/**
 * Temporal out-of-sample split.
 *
 * The PnL leaderboard ranks wallets by their performance over a recent period.
 * Backtesting the same wallet on the most recent history therefore overlaps the
 * window that selected it: a leaderboard winner can look good purely by the
 * chance that put it on the board (selection bias / data dredging).
 *
 * IMPORTANT: the split must operate on FIFO *realizations* (by their sell time),
 * not on raw trades. Splitting raw trades before pairing lets a buy before the
 * boundary leave its sell as the "first trade" of the newer window; fifo.ts
 * would then treat it as a pre-existing position and drop the whole mint —
 * including complete round-trips that belong in the newer window. Splitting
 * realizations by sellTime removes that failure mode by construction.
 */

import type { FifoRealization } from "./fifo";

export interface TemporalSplit {
  older: FifoRealization[];
  newer: FifoRealization[];
  boundary: number; // unix seconds (sell time)
  mode: "median" | "days";
}

/** Split realizations into two chronological halves by median sell time. */
export function splitRealizationsByMedian(
  realizations: FifoRealization[],
): TemporalSplit {
  if (realizations.length === 0) {
    return { older: [], newer: [], boundary: 0, mode: "median" };
  }
  const times = realizations.map((r) => r.sellTime).sort((a, b) => a - b);
  const boundary = times[Math.floor(times.length / 2)];
  return {
    older: realizations.filter((r) => r.sellTime < boundary),
    newer: realizations.filter((r) => r.sellTime >= boundary),
    boundary,
    mode: "median",
  };
}

/**
 * Two adjacent, non-overlapping windows of `days` each, by sell time:
 *   older = [now - 2*days, now - days)
 *   newer = [now - days, now]
 */
export function splitRealizationsByDays(
  realizations: FifoRealization[],
  nowSec: number,
  days: number,
): TemporalSplit {
  const span = Math.max(1, Math.floor(days)) * 86_400;
  const recentStart = nowSec - span;
  const olderStart = nowSec - 2 * span;
  return {
    older: realizations.filter(
      (r) => r.sellTime >= olderStart && r.sellTime < recentStart,
    ),
    newer: realizations.filter(
      (r) => r.sellTime >= recentStart && r.sellTime <= nowSec,
    ),
    boundary: recentStart,
    mode: "days",
  };
}

export interface WindowStats {
  trades: number;
  wins: number;
  losses: number;
  netLamports: bigint;
  winRate: number;
}

export function summarizeWindow(
  realizations: Array<{ pnlLamports: bigint }>,
): WindowStats {
  const trades = realizations.length;
  const wins = realizations.filter((r) => r.pnlLamports > 0n).length;
  const losses = realizations.filter((r) => r.pnlLamports < 0n).length;
  const netLamports = realizations.reduce((s, r) => s + r.pnlLamports, 0n);
  return {
    trades,
    wins,
    losses,
    netLamports,
    winRate: trades > 0 ? (wins / trades) * 100 : 0,
  };
}

/**
 * A candidate is only kept when BOTH windows have enough trades and positive
 * net PnL. This rejects wallets whose apparent edge exists only in the window
 * that put them on the leaderboard.
 */
export function consistencyVerdict(
  older: WindowStats,
  newer: WindowStats,
  minTrades = 5,
): { consistent: boolean; reason: string } {
  if (older.trades < minTrades || newer.trades < minTrades) {
    return {
      consistent: false,
      reason:
        `too few trades in a window (older=${older.trades}, ` +
        `newer=${newer.trades}, min=${minTrades})`,
    };
  }
  if (older.netLamports <= 0n || newer.netLamports <= 0n) {
    return {
      consistent: false,
      reason:
        `not positive in both windows (older=${older.netLamports} lamports, ` +
        `newer=${newer.netLamports} lamports)`,
    };
  }
  return { consistent: true, reason: "positive in both windows" };
}