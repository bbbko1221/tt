/**
 * Summarize the per-trade latency log written by src/latency.ts.
 *
 * Usage: npm run latency:summary -- [--file data/latency.jsonl]
 *
 * Prints count, p50, p95, min, max (ms) per (mode, side).
 */

import * as fs from "fs";
import * as path from "path";

interface Rec {
  mode: "poll" | "ws";
  side: "buy" | "sell";
  latencyMs: number;
}

function flag(argv: string[], name: string, def?: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return def;
}

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

function main() {
  const argv = process.argv.slice(2);
  const file = flag(
    argv,
    "--file",
    path.join(
      process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data"),
      "latency.jsonl",
    ),
  )!;
  if (!fs.existsSync(file)) {
    console.log(`no latency log at ${file}`);
    return;
  }
  const recs: Rec[] = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (typeof r.latencyMs === "number") {
        recs.push({ mode: r.mode, side: r.side, latencyMs: r.latencyMs });
      }
    } catch {}
  }
  if (recs.length === 0) {
    console.log("no latency records");
    return;
  }

  const groups = new Map<string, number[]>();
  for (const r of recs) {
    const key = `${r.mode}/${r.side}`;
    const arr = groups.get(key) ?? [];
    arr.push(r.latencyMs);
    groups.set(key, arr);
  }
  console.log(`file: ${file} (${recs.length} records)`);
  console.log("group        n     p50     p95     min     max");
  for (const [key, arr] of [...groups.entries()].sort()) {
    const s = [...arr].sort((a, b) => a - b);
    console.log(
      key.padEnd(12) +
        String(s.length).padEnd(6) +
        String(pct(s, 0.5)).padEnd(8) +
        String(pct(s, 0.95)).padEnd(8) +
        String(s[0]).padEnd(8) +
        String(s[s.length - 1]),
    );
  }
}

main();
