/**
 * Derive trades from a transaction's balance deltas instead of trusting the
 * TradeEvent's relative fields.
 *
 * Balances are authoritative:
 *   tokenDelta = post(wallet's token account for mint) - pre(...)
 *   solDelta   = wallet lamport delta (preferred) or curve lamport delta
 *   price      = |solDelta| / |tokenDelta|   (lamports per raw token)
 *   isBuy      = tokenDelta > 0
 *
 * Two safety signals are exposed so the caller can exclude ambiguous trades:
 * - `preTok`: the wallet's token balance for this mint BEFORE the tx. A non-zero
 *   value on the first observed buy means the position pre-dates the window.
 * - `multiMint`: the tx changed more than one of the wallet's token balances.
 *   That is a token->token swap or a multi-token buy, where the wallet's SOL
 *   delta cannot be attributed to a single mint. Such trades must be excluded.
 */

export interface DerivedTrade {
  mint: string;
  isBuy: boolean;
  blockTime: number;
  price: number; // lamports per raw token (NaN when not attributable)
  tokenDelta: bigint; // signed raw token delta for the wallet
  solDelta: bigint; // signed lamport delta (wallet preferred)
  preTok: bigint; // wallet token balance before the tx
  multiMint: boolean;
}

interface MintDelta {
  pre: bigint;
  post: bigint;
  delta: bigint;
}

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

/**
 * Full account list aligned with meta.preBalances/postBalances.
 * v0 transactions put dynamically-loaded accounts in meta.loadedAddresses
 * (writable then readonly), AFTER the static message keys.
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

/** Per-mint token deltas for the wallet within a tx. */
function walletMintDeltas(tx: any, wallet: string): Map<string, MintDelta> {
  const meta = tx?.meta;
  const out = new Map<string, MintDelta>();
  const add = (arr: any[], field: "pre" | "post") => {
    for (const b of arr ?? []) {
      if (b?.owner !== wallet || !b?.mint) continue;
      const cur = out.get(b.mint) ?? { pre: 0n, post: 0n, delta: 0n };
      cur[field] += BigInt(b?.uiTokenAmount?.amount ?? "0");
      cur.delta = cur.post - cur.pre;
      out.set(b.mint, cur);
    }
  };
  add(meta?.preTokenBalances ?? [], "pre");
  add(meta?.postTokenBalances ?? [], "post");
  return out;
}

function walletSolDelta(tx: any, wallet: string): bigint {
  const keys = accountKeys(tx);
  const i = keys.indexOf(wallet);
  if (i < 0) return 0n;
  const pre: number[] = tx?.meta?.preBalances ?? [];
  const post: number[] = tx?.meta?.postBalances ?? [];
  return BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0);
}

function curveSolDelta(tx: any, curvePda: string): bigint {
  const keys = accountKeys(tx);
  const i = keys.indexOf(curvePda);
  if (i < 0) return 0n;
  const pre: number[] = tx?.meta?.preBalances ?? [];
  const post: number[] = tx?.meta?.postBalances ?? [];
  return BigInt(post[i] ?? 0) - BigInt(pre[i] ?? 0);
}

function buildTrade(
  tx: any,
  wallet: string,
  mint: string,
  md: MintDelta,
  changingMints: number,
  solDelta: bigint,
): DerivedTrade {
  const size = absBig(md.delta);
  // price is only attributable when we have a SOL delta for a single mint.
  const price =
    size > 0n && solDelta !== 0n ? Number(absBig(solDelta)) / Number(size) : NaN;
  return {
    mint,
    isBuy: md.delta > 0n,
    blockTime: tx?.blockTime ?? 0,
    price,
    tokenDelta: md.delta,
    solDelta,
    preTok: md.pre,
    multiMint: changingMints > 1,
  };
}

/**
 * One derived trade for a specific mint.
 * Price is computed from the wallet's SOL delta (preferred) or the curve's.
 */
export function deriveTradeFromBalances(
  tx: any,
  wallet: string,
  mint: string,
  curvePda: string,
): DerivedTrade | null {
  if (!tx?.meta) return null;
  const deltas = walletMintDeltas(tx, wallet);
  const md = deltas.get(mint);
  if (!md || md.delta === 0n) return null;

  const changing = [...deltas.values()].filter((d) => d.delta !== 0n).length;
  let solDelta = walletSolDelta(tx, wallet);
  if (solDelta === 0n) solDelta = curveSolDelta(tx, curvePda);
  if (solDelta === 0n) return null;

  return buildTrade(tx, wallet, mint, md, changing, solDelta);
}

/**
 * All derived trades for a tx: one per mint whose balance changed for the
 * wallet. Multi-mint txs get `multiMint=true` and `price=NaN` because the SOL
 * delta cannot be attributed to a single mint; the FIFO layer excludes them.
 */
export function deriveAllTradesFromTx(
  tx: any,
  wallet: string,
  curvePdaFor: (mint: string) => string,
): DerivedTrade[] {
  if (!tx?.meta) return [];
  const deltas = walletMintDeltas(tx, wallet);
  const changing = [...deltas.entries()].filter(([, d]) => d.delta !== 0n);
  if (changing.length === 0) return [];

  const multiMint = changing.length > 1;
  const out: DerivedTrade[] = [];
  for (const [mint, md] of changing) {
    if (multiMint) {
      out.push(buildTrade(tx, wallet, mint, md, changing.length, 0n));
      continue;
    }
    let solDelta = walletSolDelta(tx, wallet);
    if (solDelta === 0n) solDelta = curveSolDelta(tx, curvePdaFor(mint));
    out.push(buildTrade(tx, wallet, mint, md, changing.length, solDelta));
  }
  return out;
}