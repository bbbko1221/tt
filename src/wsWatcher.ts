/**
 * WebSocket trade detection with a heartbeat and reconnect backoff.
 *
 * Subscribes to `onLogs` for each tracked bonding-curve PDA. The polling loop
 * in signalEngine remains the correctness backstop (and the fallback when the
 * endpoint throttles WebSocket subscriptions). Detections from both paths are
 * deduped by signature in `signalEngine.ingestSignature`.
 */

import { Commitment, PublicKey } from "@solana/web3.js";

export interface WsLog {
  signature: string;
  err?: any;
}

export interface WsConnectionLike {
  onLogs: (
    pda: PublicKey,
    callback: (log: WsLog) => void,
    commitment?: Commitment,
  ) => number;
  removeOnLogsListener: (subscriptionId: number) => Promise<void>;
}

export interface WsMint {
  mint: string;
  creatorPubkey: string;
}

export interface WsWatcherOptions {
  connection: WsConnectionLike;
  getMints: () => WsMint[];
  bondingCurvePda: (mint: string) => PublicKey;
  onSignature: (
    mint: string,
    creatorPubkey: string,
    signature: string,
  ) => void | Promise<void>;
  onError?: (e: any) => void;
  heartbeatMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  now?: () => number;
}

/** Exponential backoff capped at `max`. Pure and testable. */
export function nextBackoffMs(
  attempt: number,
  base = 1000,
  max = 30_000,
): number {
  return Math.min(max, base * 2 ** Math.max(0, attempt));
}

export class WsWatcher {
  private subs = new Map<string, number>();
  private closed = false;
  private attempt = 0;
  private reconnectTimer: any = null;
  private heartbeatTimer: any = null;
  private lastEventAt = 0;

  constructor(private opts: WsWatcherOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.closed) return;
    this.lastEventAt = this.now();
    this.refresh();
    this.heartbeatTimer = setInterval(
      () => this.heartbeat(),
      this.opts.heartbeatMs ?? 60_000,
    );
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    void this.unsubscribeAll();
  }

  /** Reconcile subscriptions with the current tracked mint list. */
  refresh(): void {
    if (this.closed) return;
    const desired = this.opts.getMints();
    const wanted = new Set(desired.map((m) => m.mint));
    for (const [mint, id] of [...this.subs.entries()]) {
      if (wanted.has(mint)) continue;
      this.subs.delete(mint);
      void this.opts.connection.removeOnLogsListener(id).catch(() => undefined);
    }
    for (const m of desired) {
      if (!this.subs.has(m.mint)) this.subscribe(m);
    }
  }

  private subscribe(m: WsMint): void {
    try {
      const pda = this.opts.bondingCurvePda(m.mint);
      const id = this.opts.connection.onLogs(
        pda,
        (log) => {
          this.lastEventAt = this.now();
          this.attempt = 0;
          if (log.err) return;
          void Promise.resolve(
            this.opts.onSignature(m.mint, m.creatorPubkey, log.signature),
          ).catch((e) => this.opts.onError?.(e));
        },
        "confirmed",
      );
      this.subs.set(m.mint, id);
    } catch (e) {
      this.opts.onError?.(e);
      this.scheduleReconnect();
    }
  }

  private heartbeat(): void {
    if (this.closed) return;
    // Pick up added/removed mints.
    this.refresh();
    // No event for a full heartbeat: force a resubscribe. A dead socket may not
    // fire an error, and the polling fallback is the correctness backstop.
    if (this.now() - this.lastEventAt > (this.opts.heartbeatMs ?? 60_000)) {
      this.lastEventAt = this.now();
      void this.unsubscribeAll().then(() => this.refresh());
    }
  }

  /** Called after a socket error/close: resubscribe with exponential backoff. */
  scheduleReconnect(): void {
    if (this.closed) return;
    const delay = nextBackoffMs(
      this.attempt++,
      this.opts.backoffBaseMs ?? 1000,
      this.opts.backoffMaxMs ?? 30_000,
    );
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.unsubscribeAll().then(() => this.refresh());
    }, delay);
  }

  private async unsubscribeAll(): Promise<void> {
    const ids = [...this.subs.values()];
    this.subs.clear();
    for (const id of ids) {
      try {
        await this.opts.connection.removeOnLogsListener(id);
      } catch {
        // ignore
      }
    }
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }
}
