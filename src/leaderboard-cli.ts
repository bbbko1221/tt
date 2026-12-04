/**
 * Fetch the pump.fun PnL leaderboard and print/filter the wallets.
 *
 * Usage:
 *   npm run leaderboard:traders -- [--period daily|weekly|monthly|all]
 *       [--sort realized|unrealized] [--limit 100] [--pump-only] [--json]
 *
 * The `--pump-only` filter keeps wallets whose top positions include a pump.fun
 * mint; it is a PRE-FILTER. The definitive copyability check remains
 * `profile:wallet` then `discover:executors`.
 */

import * as fs from "fs";
import * as path from "path";
import {
  fetchPnlLeaderboard,
  filterPumpTraders,
  countPumpPositions,
  type LeaderboardPeriod,
  type LeaderboardSort,
} from "./leaderboard";

function flag(argv: string[], name: string, def?: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return def;
}

async function main() {
  const argv = process.argv.slice(2);
  const period = (flag(argv, "--period", "weekly") as LeaderboardPeriod) ?? "weekly";
  const sort = (flag(argv, "--sort", "realized") as LeaderboardSort) ?? "realized";
  const limit = Number(flag(argv, "--limit", "100"));
  const pumpOnly = argv.includes("--pump-only");
  const asJson = argv.includes("--json");

  const entries = await fetchPnlLeaderboard({ period, sort, limit });
  const filtered = pumpOnly ? filterPumpTraders(entries) : entries;

  if (asJson) {
    console.log(JSON.stringify({ period, sort, entries: filtered }, null, 2));
    return;
  }

  const dataDir = path.join(process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data"), "leaderboards");
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, `pnl-${period}-${sort}${pumpOnly ? "-pump" : ""}.json`);
  fs.writeFileSync(file, JSON.stringify({ period, sort, entries: filtered }, null, 2));

  console.log(
    `pump.fun PnL leaderboard — period=${period} sort=${sort} ` +
      `(${entries.length} fetched, ${filtered.length} shown${pumpOnly ? ", pump-only" : ""})`,
  );
  console.log(`saved: ${file}\n`);

  const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
  console.log(
    pad("#", 4) +
      pad("wallet", 46) +
      pad("realized SOL", 14) +
      pad("spend SOL", 12) +
      pad("pos", 5) +
      pad("pump", 5) +
      "handle",
  );
  for (const e of filtered) {
    console.log(
      pad(String(e.rank), 4) +
        pad(e.walletAddress, 46) +
        pad(e.realizedPnlSol.toFixed(2), 14) +
        pad(e.buySpendSol.toFixed(1), 12) +
        pad(String(e.positionsCount ?? 0), 5) +
        pad(String(countPumpPositions(e)), 5) +
        (e.xUsername ?? e.username ?? ""),
    );
  }

  console.log("\nwallets (for profile:wallet / discover:executors):");
  for (const e of filtered) console.log(e.walletAddress);
}

main().catch((e) => {
  console.error("[leaderboard] fatal:", e?.message ?? e);
  process.exit(1);
});