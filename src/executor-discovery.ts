/**
 * Executor discovery for pump.fun profiles.
 *
 * A "followed" profile is often not the wallet that signs trades. The trades are
 * executed by one or more separate wallets (burners / bots). This module finds
 * the wallets that actually appear as `TradeEvent.user` in the profile's pump.fun
 * transactions, which are the copyable targets.
 */

export interface ExecutorRecord {
  signers: string[];
  users: string[];
}

export interface RankedWallet {
  wallet: string;
  count: number;
}

export interface ExecutorSummary {
  users: RankedWallet[];
  signers: RankedWallet[];
}

function rank(counts: Record<string, number>): RankedWallet[] {
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([wallet, count]) => ({ wallet, count }));
}

/** Aggregate which wallets act as the trader (`user`) and which sign. */
export function summarizeExecutors(records: ExecutorRecord[]): ExecutorSummary {
  const userCounts: Record<string, number> = {};
  const signerCounts: Record<string, number> = {};
  for (const r of records) {
    for (const u of r.users) userCounts[u] = (userCounts[u] ?? 0) + 1;
    for (const s of r.signers) signerCounts[s] = (signerCounts[s] ?? 0) + 1;
  }
  return { users: rank(userCounts), signers: rank(signerCounts) };
}

/**
 * Pick the best copyable executor: the wallet that appears most often as the
 * trade user. Returns null when no user was observed.
 */
export function bestExecutor(summary: ExecutorSummary): RankedWallet | null {
  return summary.users.length > 0 ? summary.users[0] : null;
}