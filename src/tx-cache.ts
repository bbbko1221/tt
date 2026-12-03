/**
 * Persistent cache of decoded pump.fun trade events, keyed by transaction
 * signature. Backtests are read-only, so caching lets repeated runs avoid
 * re-fetching (and re-hitting RPC rate limits). Only successfully fetched
 * transactions are cached; failures are retried on the next run.
 *
 * Stored as a single JSON object: { [signature]: DecodedTradeEvent[] }.
 * An empty array is a valid cached value (tx fetched, no trade event).
 */

import * as fs from "fs";
import * as path from "path";
import type { DecodedTradeEvent } from "./signalEngine";

export class TradeEventCache {
  private map = new Map<string, DecodedTradeEvent[]>();
  private file?: string;
  private dirty = false;

  constructor(file?: string) {
    this.file = file;
    if (file) this.load();
  }

  private load(): void {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<
        string,
        DecodedTradeEvent[]
      >;
      for (const [sig, events] of Object.entries(raw)) {
        this.map.set(sig, Array.isArray(events) ? events : []);
      }
    } catch {
      // Missing/corrupt cache: start empty.
    }
  }

  has(signature: string): boolean {
    return this.map.has(signature);
  }

  get(signature: string): DecodedTradeEvent[] | undefined {
    return this.map.get(signature);
  }

  set(signature: string, events: DecodedTradeEvent[]): void {
    this.map.set(signature, events);
    this.dirty = true;
  }

  get size(): number {
    return this.map.size;
  }

  /** Persist atomically (tmp + rename) so a crash cannot corrupt the cache. */
  save(): void {
    if (!this.file || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const obj: Record<string, DecodedTradeEvent[]> = {};
      for (const [sig, events] of this.map) obj[sig] = events;
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch (e: any) {
      console.warn(`[tx-cache] save failed: ${e?.message ?? e}`);
    }
  }
}

/** Default cache path, honoring KOBOLT_DATA_DIR for isolation. */
export function defaultCachePath(): string {
  return path.join(
    process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data"),
    "backtest-cache.json",
  );
}