/**
 * Merge candidate wallets scraped from several leaderboard sources.
 *
 * The same wallet can appear in many boards (daily/weekly/monthly/all ×
 * realized/unrealized × whole_wallet/perps) and in the random follow
 * suggestions. We dedupe by wallet, keep the entry with the highest realized
 * PnL as the canonical metadata, and record every source it appeared in.
 */

import {
  type LeaderboardEntry,
  countPumpPositions,
} from "./leaderboard";

export interface CandidateSource {
  kind: "pnl" | "follow";
  period?: string;
  sort?: string;
  category?: string;
}

export interface CandidateEntry extends LeaderboardEntry {
  sources: CandidateSource[];
  pumpPositions: number;
  profileUrl: string;
}

function profileUrlFor(e: LeaderboardEntry): string {
  return `https://pump.fun/profile/${e.userId || e.walletAddress}`;
}

/** Merge raw (entry, source) rows into one candidate per wallet. */
export function mergeCandidates(
  rows: Array<{ entry: LeaderboardEntry; source: CandidateSource }>,
): CandidateEntry[] {
  const byWallet = new Map<string, CandidateEntry>();
  for (const { entry, source } of rows) {
    if (!entry?.walletAddress) continue;
    const key = entry.walletAddress;
    const existing = byWallet.get(key);
    if (!existing) {
      byWallet.set(key, {
        ...entry,
        sources: [source],
        pumpPositions: countPumpPositions(entry),
        profileUrl: profileUrlFor(entry),
      });
      continue;
    }
    existing.sources.push(source);
    // Keep the highest realized PnL row as canonical metadata.
    if ((entry.realizedPnlSol ?? 0) > (existing.realizedPnlSol ?? 0)) {
      const sources = existing.sources;
      Object.assign(existing, entry);
      existing.sources = sources;
      existing.profileUrl = profileUrlFor(entry);
    }
    existing.pumpPositions = Math.max(
      existing.pumpPositions,
      countPumpPositions(entry),
    );
  }
  return [...byWallet.values()];
}

/** Keep candidates whose top positions include a pump.fun mint. */
export function pumpOnly(candidates: CandidateEntry[]): CandidateEntry[] {
  return candidates.filter((c) => c.pumpPositions > 0);
}

const CSV_COLUMNS = [
  "walletAddress",
  "username",
  "xUsername",
  "userId",
  "profileUrl",
  "realizedPnlSol",
  "buySpendSol",
  "positionsCount",
  "pumpPositions",
  "rank",
  "sources",
] as const;

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(candidates: CandidateEntry[]): string {
  const header = CSV_COLUMNS.join(",");
  const lines = candidates.map((c) =>
    CSV_COLUMNS.map((col) => {
      if (col === "sources") {
        return csvCell(c.sources.map((s) => `${s.kind}:${s.period ?? ""}:${s.category ?? ""}`).join(" | "));
      }
      return csvCell((c as any)[col]);
    }).join(","),
  );
  return [header, ...lines].join("\n");
}