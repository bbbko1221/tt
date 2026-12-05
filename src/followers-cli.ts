/**
 * Enrich scraped candidates with pump.fun follower counts.
 *
 * Usage:
 *   npm run followers:candidates -- [--file path] [--limit N] [--all] [--top 30]
 *
 * Reads the candidate JSON produced by `scrape:candidates`, fetches each
 * profile page (`/profile/<userId|wallet>`), parses `serverUser.followers`,
 * and writes followers-<date>.{json,csv} sorted by followers.
 */

import * as fs from "fs";
import * as path from "path";
import { parseProfileStats, type ProfileStats } from "./followers";

interface Candidate {
  walletAddress: string;
  username?: string | null;
  xUsername?: string | null;
  userId?: string;
  profileUrl: string;
  realizedPnlSol?: number;
  buySpendSol?: number;
  positionsCount?: number;
  pumpPositions?: number;
  rank?: number;
}

function flag(argv: string[], name: string, def?: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return def;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (x: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function fetchProfile(url: string, attempts = 3): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, {
        headers: {
          accept: "text/html",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        },
      });
      if (r.status === 429 || r.status >= 500) {
        await sleep(1000 * (i + 1));
        continue;
      }
      if (!r.ok) return null;
      return await r.text();
    } catch {
      await sleep(1000 * (i + 1));
    }
  }
  return null;
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const argv = process.argv.slice(2);
  const file = flag(argv, "--file", "data/candidates/candidates-2026-12-05.json")!;
  const limit = Number(flag(argv, "--limit", "500"));
  const top = Number(flag(argv, "--top", "30"));
  const includeAll = argv.includes("--all");
  const concurrency = Number(flag(argv, "--concurrency", "6"));

  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const candidates: Candidate[] = parsed.candidates ?? parsed;
  const pool = includeAll
    ? candidates
    : candidates.filter((c) => (c.pumpPositions ?? 0) > 0);
  const selected = pool.slice(0, limit);
  console.log(
    `followers: ${selected.length} profiles (${includeAll ? "all" : "pump-only"}, limit ${limit})`,
  );

  const enriched = await mapPool(selected, concurrency, async (c) => {
    const url = c.profileUrl || `https://pump.fun/profile/${c.userId || c.walletAddress}`;
    const html = await fetchProfile(url);
    const stats: ProfileStats | null = html ? parseProfileStats(html) : null;
    return { ...c, followers: stats?.followers ?? -1, following: stats?.following ?? -1 };
  });

  enriched.sort((a, b) => b.followers - a.followers);
  const dir = path.join(
    process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data"),
    "candidates",
  );
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const jsonFile = path.join(dir, `followers-${stamp}.json`);
  const csvFile = path.join(dir, `followers-${stamp}.csv`);
  fs.writeFileSync(
    jsonFile,
    JSON.stringify({ generatedAt: new Date().toISOString(), candidates: enriched }, null, 2),
  );

  const cols = [
    "walletAddress",
    "username",
    "xUsername",
    "userId",
    "profileUrl",
    "followers",
    "following",
    "realizedPnlSol",
    "buySpendSol",
    "positionsCount",
    "pumpPositions",
  ];
  const lines = [cols.join(",")];
  for (const c of enriched) {
    lines.push(cols.map((k) => csvCell((c as any)[k])).join(","));
  }
  fs.writeFileSync(csvFile, lines.join("\n"));

  console.log(`saved: ${jsonFile}`);
  console.log(`saved: ${csvFile}`);
  console.log(`\nTop ${top} by followers:`);
  console.log("followers  wallet                                       realized  spend  pos  pump  handle");
  for (const c of enriched.slice(0, top)) {
    console.log(
      String(c.followers).padEnd(11) +
        c.walletAddress.padEnd(45) +
        String(Math.round(c.realizedPnlSol ?? 0)).padEnd(10) +
        String(Math.round(c.buySpendSol ?? 0)).padEnd(7) +
        String(c.positionsCount ?? "?").padEnd(5) +
        String(c.pumpPositions ?? 0).padEnd(6) +
        (c.xUsername || c.username || ""),
    );
  }
}

main().catch((e) => {
  console.error("[followers] fatal:", e?.message ?? e);
  process.exitCode = 1;
});