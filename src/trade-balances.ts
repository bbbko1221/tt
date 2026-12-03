/**
 * Derive a trade's fill price from a transaction's balance deltas instead of
 * trusting the TradeEvent's relative fields.
 *
 * Some pump.fun events (notably routed Jupiter/MultiHop trades, and newer event
 * layouts) decode with `solAmount = 0` and `virtualSolReserves = 0`, which makes
 * the event-derived price zero. The balances are authoritative:
 *
 *   tokenDelta = post(wallet's token account for mint) - pre(...)
 *   solDelta   = post(curve account) - pre(curve account)   (fallback: wallet SOL)
 *   price      = |solDelta| / |tokenDelta|   (lamports per raw token)
 *   isBuy      = tokenDelta > 0
 *
 * This is pure and works on the raw `getTransaction` JSON.
 */

export interface DerivedTrade {
  mint: string;
  isBuy: boolean;
  blockTime: number;
  price: number; // lamports per raw token
  tokenDelta: bigint; // signed raw token delta for the wallet
  solDelta: bigint; // signed lamport delta of the curve (or wallet)
}

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

/**
 * Full account list aligned with meta.preBalances/postBalances.
 * v0 transactions put dynamically-loaded accounts in meta.loadedAddresses
 * (writable then readonly), AFTER the static message keys. Reading only
 * message.accountKeys misaligns every balance index for v0 txs.
 */
function accountKeys(tx: any): string[] {
  const staticKeys = (tx?.transaction?.message?.accountKeys ?? []).map(
    (k: any) => (typeof k === "string" ? k : k.pubkey),
  );
  const loaded = tx?.meta?.loadedAddresses ?? {};
  return [
    ...staticKeys,
    ...(loaded.writable ?? []),
    ...(loaded.readonly ?? []),
  ];
}

/**
 * @param tx raw getTransaction JSON
 * @param wallet the trader whose token balance changes
 * @param mint the token mint
 * @param curvePda the bonding-curve account (to read the SOL delta)
 */
export function deriveTradeFromBalances(
  tx: any,
  wallet: string,
  mint: string,
  curvePda: string,
): DerivedTrade | null {
  const meta = tx?.meta;
  if (!meta) return null;

  const sumOwned = (arr: any[]): bigint =>
    (arr ?? [])
      .filter((b) => b?.owner === wallet && b?.mint === mint)
      .reduce((s, b) => s + BigInt(b?.uiTokenAmount?.amount ?? "0"), 0n);

  const preTok = sumOwned(meta.preTokenBalances);
  const postTok = sumOwned(meta.postTokenBalances);
  const tokenDelta = postTok - preTok;
  if (tokenDelta === 0n) return null;

  const keys = accountKeys(tx);
  const preBal: number[] = meta.preBalances ?? [];
  const postBal: number[] = meta.postBalances ?? [];
  const lamportDelta = (i: number): bigint =>
    BigInt(postBal[i] ?? 0) - BigInt(preBal[i] ?? 0);

  // Prefer the wallet's own lamport delta: it is the actual cash flow for the
  // trade. The curve account is unreliable when it is created in the same tx
  // (its delta is just rent) or when the trade is routed through a pool.
  let solDelta = 0n;
  const walletIdx = keys.indexOf(wallet);
  if (walletIdx >= 0) solDelta = lamportDelta(walletIdx);
  if (solDelta === 0n) {
    const curveIdx = keys.indexOf(curvePda);
    if (curveIdx >= 0) solDelta = lamportDelta(curveIdx);
  }
  if (solDelta === 0n) return null;

  const absTok = absBig(tokenDelta);
  const absSol = absBig(solDelta);
  const price = Number(absSol) / Number(absTok);
  if (!(price > 0) || !Number.isFinite(price)) return null;

  return {
    mint,
    isBuy: tokenDelta > 0n,
    blockTime: tx?.blockTime ?? 0,
    price,
    tokenDelta,
    solDelta,
  };
}