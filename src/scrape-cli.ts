/**
 * Scrape as many pump.fun candidate wallets as the public boards expose.
 *
 * Sources:
 *  - /pnl-leaderboard for period ∈ {daily,weekly,monthly,all}
 *      × sort ∈ {realized,unrealized} × category ∈ {whole_wallet,perps}
 *  - /pnl-leaderboard/follow-suggestions, repeated (random daily sample)
 *
 * Output: data/candidates/candidates-<date>.{json,csv}, deduped by wallet,
 * with username, profile URL, realized PnL, buy spend, positions, pump count.
 *
 * This is a CANDIDATE list, not a validated list. Copyability is checked by
 * `profile:wallet` / `discover:executors`; profitability by `backtest:creator`.
 */

import * as fs from "fs";
import * as path from "path";
import {
  fetchPnlLeaderboard,
  fetchFollowSuggestions,
  type LeaderboardEntry,
  type LeaderboardPeriod,
  type LeaderboardSort,
  type LeaderboardCategory,
} from "./leaderboard";
import {
  mergeCandidates,
  pumpOnly,
  toCsv,
  type CandidateSource,
} from "./candidates";

const PERIODS: LeaderboardPeriod[] = ["daily", "weekly", "monthly", "all"];
const SORTS: LeaderboardSort[] = ["realized", "unrealized"];
const CATEGORIES: LeaderboardCategory[] = ["whole_wallet", "perps"];
const FOLLOW_ROUNDS = 6;

async function main() {
  const rows: Array<{ entry: LeaderboardEntry; source: CandidateSource }> = [];
  let requests = 0;

  for (const period of PERIODS) {
    for (const sort of SORTS) {
      for (const category of CATEGORIES) {
        try {
          const entries = await fetchPnlLeaderboard({
            period,
            sort,
            limit: 100,
            category,
          });
          requests++;
          for (const e of entries) {
            rows.push({
              entry: e,
              source: { kind: "pnl", period, sort, category },
            });
          }
          console.log(
            `  pnl ${period}/${sort}/${category}: ${entries.length}`,
          );
        } catch (e: any) {
          console.warn(`  pnl ${period}/${sort}/${category}: ${e?.message ?? e}`);
        }
      }
    }
  }

  for (let i = 0; i < FOLLOW_ROUNDS; i++) {
    try {
      const entries = await fetchFollowSuggestions({ limit: 100 });
      requests++;
      for (const e of entries) {
        rows.push({ entry: e, source: { kind: "follow" } });
      }
      console.log(`  follow #${i + 1}: ${entries.length}`);
    } catch (e: any) {
      console.warn(`  follow #${i + 1}: ${e?.message ?? e}`);
    }
  }

  const merged = mergeCandidates(rows).sort(
    (a, b) => (b.realizedPnlSol ?? 0) - (a.realizedPnlSol ?? 0),
  );
  const pump = pumpOnly(merged);

  const dir = path.join(
    process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data"),
    "candidates",
  );
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const jsonFile = path.join(dir, `candidates-${stamp}.json`);
  const csvFile = path.join(dir, `candidates-${stamp}.csv`);
  fs.writeFileSync(
    jsonFile,
    JSON.stringify({ generatedAt: new Date().toISOString(), candidates: merged }, null, 2),
  );
  fs.writeFileSync(csvFile, toCsv(merged));

  console.log("\n=== Scrape summary ===");
  console.log(`requests: ${requests}`);
  console.log(`raw rows: ${rows.length}`);
  console.log(`unique wallets: ${merged.length}`);
  console.log(`pump-only wallets: ${pump.length}`);
  console.log(`with username: ${merged.filter((c) => c.username || c.xUsername).length}`);
  console.log(`saved JSON: ${jsonFile}`);
  console.log(`saved CSV:  ${csvFile}`);

  console.log("\nTop 25 pump-only by realized PnL:");
  console.log("rank  wallet                                       realized  spend  pos  pump  profile");
  for (const c of pump.slice(0, 25)) {
    console.log(
      String(c.rank).padEnd(6) +
        c.walletAddress.padEnd(45) +
        String(Math.round(c.realizedPnlSol)).padEnd(10) +
        String(Math.round(c.buySpendSol)).padEnd(7) +
        String(c.positionsCount ?? "?").padEnd(5) +
        String(c.pumpPositions).padEnd(6) +
        c.profileUrl,
    );
  }
}

main().catch((e) => {
  console.error("[scrape] fatal:", e?.message ?? e);
  process.exitCode = 1;
});