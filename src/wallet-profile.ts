/**
 * Wallet vetting for copy-trading candidates.
 *
 * The engine copies a wallet only when it appears as `TradeEvent.user` on the
 * pump.fun bonding curve (i.e. it signed a buy/sell). Many profitable-looking
 * profiles are actually token creators, referrers, fee recipients, or fund a
 * separate burner/executor wallet and never trade from the profiled address.
 * This module classifies a candidate so you know whether it is copyable BEFORE
 * you add it to the watchlist.
 */

import { Connection, PublicKey } from "@solana/web3.js";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

export interface WalletActivity {
  scanned: number;
  signedPumpTxs: number;
  tradeEvents: number;
  asUser: number;
  asCreator: number;
  mints: string[];
  instructions: Record<string, number>;
}

export type Verdict = "copyable" | "creator-only" | "not-a-trader";

export interface WalletVerdict {
  verdict: Verdict;
  reason: string;
}

/** Classify a wallet from its observed pump.fun activity. */
export function verdictOf(activity: WalletActivity): WalletVerdict {
  if (activity.asUser > 0) {
    return {
      verdict: "copyable",
      reason: `${activity.asUser} bonding-curve trade event(s) with this wallet as the trader`,
    };
  }
  if (activity.asCreator > 0) {
    return {
      verdict: "creator-only",
      reason:
        "appears only as a token creator; copy its launches, not its trades (different strategy)",
    };
  }
  return {
    verdict: "not-a-trader",
    reason:
      "never appears as TradeEvent user or creator; likely a fee/referral wallet, a funder, or trades from burner wallets",
  };
}

/** Parse a pump.fun profile URL or a bare wallet address. */
export function parseProfileInput(input: string): {
  kind: "wallet" | "uuid";
  value: string;
} {
  const trimmed = input.trim();
  const m = trimmed.match(/pump\.fun\/profile\/([^/?#]+)/i);
  const value = m ? m[1] : trimmed;
  const isWallet = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
  return { kind: isWallet ? "wallet" : "uuid", value };
}

/**
 * Resolve a pump.fun profile UUID to its Solana address by reading the profile
 * page's embedded server data. Returns null if it cannot be found.
 */
export async function resolveProfileUuid(uuid: string): Promise<string | null> {
  const res = await fetch(`https://pump.fun/profile/${uuid}`, {
    headers: {
      accept: "text/html",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    },
  });
  if (!res.ok) return null;
  const html = await res.text();
  const patterns = [
    /"address"\s*:\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/,
    /\\"address\\"\s*:\s*\\"([1-9A-HJ-NP-Za-km-z]{32,44})\\"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  // Fallback: most frequent base58 address on the page.
  const counts: Record<string, number> = {};
  for (const a of html.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) ?? []) {
    counts[a] = (counts[a] ?? 0) + 1;
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : null;
}

/**
 * Scan a wallet's recent transactions and collect its pump.fun trade activity.
 * `fetchTx` is injected so this stays testable without network access.
 */
export async function collectWalletActivity(
  wallet: string,
  signatures: string[],
  fetchTx: (sig: string) => Promise<any>,
  decode: (tx: any) => Array<{ mint: string; user: string; creator: string }>,
  inspect?: (tx: any) => {
    signers: string[];
    instructions: string[];
  },
): Promise<WalletActivity> {
  let signedPumpTxs = 0;
  let tradeEvents = 0;
  let asUser = 0;
  let asCreator = 0;
  const mints = new Set<string>();
  const instructions: Record<string, number> = {};

  for (const sig of signatures) {
    const tx = await fetchTx(sig).catch(() => null);
    if (!tx) continue;
    const logs: string[] = tx?.meta?.logMessages ?? [];
    if (!logs.some((l) => l.includes(PUMP_PROGRAM_ID))) continue;

    const meta = inspect?.(tx);
    if (meta) {
      if (meta.signers.includes(wallet)) signedPumpTxs++;
      for (const name of meta.instructions) {
        instructions[name] = (instructions[name] ?? 0) + 1;
      }
    }

    for (const ev of decode(tx)) {
      tradeEvents++;
      if (ev.user === wallet) {
        asUser++;
        if (ev.mint) mints.add(ev.mint);
      }
      if (ev.creator === wallet) {
        asCreator++;
        if (ev.mint) mints.add(ev.mint);
      }
    }
  }

  return {
    scanned: signatures.length,
    signedPumpTxs,
    tradeEvents,
    asUser,
    asCreator,
    mints: [...mints],
    instructions,
  };
}