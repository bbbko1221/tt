/**
 * Per-trade detection -> send latency log.
 *
 * A signal is "detected" when the poll or WS path first sees its signature;
 * it is "sent" when copyManager hands the transaction to the sender (or, in
 * paper mode, when the paper fill is recorded). Each record is appended as one
 * JSON line to `data/latency.jsonl` so WS vs polling and the real latency of a
 * run can be measured precisely instead of assumed.
 */

import * as fs from "fs";
import * as path from "path";

export type DetectMode = "poll" | "ws";

export interface LatencyRecord {
  ts: string; // ISO send time
  signature: string;
  mint: string;
  side: "buy" | "sell";
  mode: DetectMode;
  detectedAt: number; // epoch ms
  sentAt: number; // epoch ms
  latencyMs: number;
}

const detected = new Map<string, { at: number; mode: DetectMode }>();
const MAX_TRACKED = 20_000;

function dataDir(): string {
  return process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data");
}

export function latencyFile(): string {
  return path.join(dataDir(), "latency.jsonl");
}

/** Record the first observation of a signature (poll or WS). */
export function markDetected(
  signature: string,
  mode: DetectMode,
  at: number = Date.now(),
): void {
  if (!signature) return;
  detected.set(signature, { at, mode });
  if (detected.size > MAX_TRACKED) {
    const oldest = detected.keys().next().value;
    if (oldest) detected.delete(oldest);
  }
}

/**
 * Append one latency record when a signal is sent. Returns null when the
 * signature was never marked detected (e.g. a replayed/manual execution).
 */
export function recordSend(params: {
  signature: string;
  mint: string;
  side: "buy" | "sell";
  sentAt?: number;
}): LatencyRecord | null {
  const d = detected.get(params.signature);
  if (!d) return null;
  const sentAt = params.sentAt ?? Date.now();
  const rec: LatencyRecord = {
    ts: new Date(sentAt).toISOString(),
    signature: params.signature,
    mint: params.mint,
    side: params.side,
    mode: d.mode,
    detectedAt: d.at,
    sentAt,
    latencyMs: Math.max(0, sentAt - d.at),
  };
  try {
    const file = latencyFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(rec) + "\n");
  } catch {
    // logging must never break execution
  }
  return rec;
}
