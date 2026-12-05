/**
 * pump.fun PnL leaderboard client + filtering.
 *
 * Endpoint (verified):
 *   GET https://frontend-api-v3.pump.fun/pnl-leaderboard
 *       ?period=daily|weekly|monthly|all&sort=realized&limit=100&category=whole_wallet
 *
 * The board includes perps / other-chain traders, so `--pump-only` keeps only
 * wallets whose top positions are pump.fun (chainId 1399811149 or a `…pump` mint).
 * That is a PRE-FILTER: the definitive check is `profile:wallet` /
 * `discover:executors` on the on-chain TradeEvent stream.
 */

export type LeaderboardPeriod = "daily" | "weekly" | "monthly" | "all";
export type LeaderboardSort = "realized" | "unrealized";
export type LeaderboardCategory = "whole_wallet" | "perps";

export interface LeaderboardPosition {
  mint: string;
  symbol?: string;
  name?: string;
  chainId?: number | null;
}

export interface LeaderboardEntry {
  rank: number;
  walletAddress: string;
  username?: string | null;
  xUsername?: string | null;
  userId?: string;
  pnlSol: number;
  pnlUsd?: number;
  pnlPercent?: number;
  realizedPnlSol: number;
  unrealizedPnlSol?: number;
  buySpendSol: number;
  positionsCount: number;
  topPositions?: LeaderboardPosition[];
}

export const PUMP_CHAIN_ID = 1399811149;

export function isPumpPosition(p: LeaderboardPosition): boolean {
  if (!p) return false;
  if (p.chainId === PUMP_CHAIN_ID) return true;
  return (p.mint ?? "").toLowerCase().endsWith("pump");
}

export function countPumpPositions(e: LeaderboardEntry): number {
  return (e.topPositions ?? []).filter(isPumpPosition).length;
}

/** Keep only wallets with at least one pump.fun position in their top list. */
export function filterPumpTraders(entries: LeaderboardEntry[]): LeaderboardEntry[] {
  return entries.filter((e) => countPumpPositions(e) > 0);
}

export interface FetchLeaderboardOptions {
  period?: LeaderboardPeriod;
  sort?: LeaderboardSort;
  limit?: number;
  category?: LeaderboardCategory;
  fetchImpl?: typeof fetch;
}

export async function fetchPnlLeaderboard(
  opts: FetchLeaderboardOptions = {},
): Promise<LeaderboardEntry[]> {
  const period = opts.period ?? "weekly";
  const sort = opts.sort ?? "realized";
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 100);
  const category = opts.category ?? "whole_wallet";
  const doFetch = opts.fetchImpl ?? fetch;

  const url =
    `https://frontend-api-v3.pump.fun/pnl-leaderboard` +
    `?period=${encodeURIComponent(period)}` +
    `&sort=${encodeURIComponent(sort)}` +
    `&limit=${limit}` +
    `&category=${encodeURIComponent(category)}`;

  const res = await doFetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      origin: "https://pump.fun",
      referer: "https://pump.fun/leaderboard/traders",
    },
  });
  if (!res.ok) {
    throw new Error(`pnl-leaderboard ${res.status}: ${await res.text()}`);
  }
  const json: any = await res.json();
  return Array.isArray(json?.entries) ? json.entries : [];
}

/** Random sample of the daily board (up to 25 rows per call). */
export async function fetchFollowSuggestions(
  opts: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<LeaderboardEntry[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 100);
  const res = await doFetch(
    `https://frontend-api-v3.pump.fun/pnl-leaderboard/follow-suggestions?limit=${limit}`,
    {
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        origin: "https://pump.fun",
        referer: "https://pump.fun/leaderboard/traders",
      },
    },
  );
  if (!res.ok) {
    throw new Error(`follow-suggestions ${res.status}: ${await res.text()}`);
  }
  const json: any = await res.json();
  return Array.isArray(json?.entries) ? json.entries : [];
}