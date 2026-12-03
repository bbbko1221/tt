import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveTradeFromBalances,
  deriveAllTradesFromTx,
} from "../src/trade-balances";

const WALLET = "Wallet111";
const MINT = "Mint111";
const CURVE = "Curve111";

function makeTx(opts: {
  preTok: number;
  postTok: number;
  preCurve: number;
  postCurve: number;
  preWallet?: number;
  postWallet?: number;
  includeCurve?: boolean;
  owner?: string;
  mint?: string;
  blockTime?: number;
}) {
  const owner = opts.owner ?? WALLET;
  const mint = opts.mint ?? MINT;
  const keys = opts.includeCurve === false ? [WALLET] : [WALLET, CURVE];
  const pre = [opts.preWallet ?? 5_000_000_000, opts.preCurve];
  const post = [opts.postWallet ?? 5_000_000_000, opts.postCurve];
  return {
    blockTime: opts.blockTime ?? 1_000,
    transaction: { message: { accountKeys: keys } },
    meta: {
      preTokenBalances: [{ owner, mint, uiTokenAmount: { amount: String(opts.preTok) } }],
      postTokenBalances: [{ owner, mint, uiTokenAmount: { amount: String(opts.postTok) } }],
      preBalances: pre,
      postBalances: post,
    },
  };
}

test("balances: buy derives price from the curve SOL delta", () => {
  const tx = makeTx({ preTok: 0, postTok: 1_000, preCurve: 1_000_000_000, postCurve: 1_100_000_000 });
  const d = deriveTradeFromBalances(tx, WALLET, MINT, CURVE)!;
  assert.equal(d.isBuy, true);
  assert.equal(d.tokenDelta, 1000n);
  assert.equal(d.solDelta, 100_000_000n);
  assert.equal(d.price, 100_000); // 1e8 lamports / 1000 raw tokens
  assert.equal(d.blockTime, 1_000);
});

test("balances: sell derives price from a negative curve delta", () => {
  const tx = makeTx({ preTok: 1_000, postTok: 0, preCurve: 1_100_000_000, postCurve: 1_000_000_000 });
  const d = deriveTradeFromBalances(tx, WALLET, MINT, CURVE)!;
  assert.equal(d.isBuy, false);
  assert.equal(d.tokenDelta, -1000n);
  assert.equal(d.solDelta, -100_000_000n);
  assert.equal(d.price, 100_000);
});

test("balances: falls back to the wallet SOL delta when the curve is absent", () => {
  const tx = makeTx({
    preTok: 0,
    postTok: 1_000,
    preCurve: 0,
    postCurve: 0,
    includeCurve: false,
    preWallet: 5_000_000_000,
    postWallet: 4_900_000_000,
  });
  const d = deriveTradeFromBalances(tx, WALLET, MINT, CURVE)!;
  assert.equal(d.price, 100_000);
  assert.equal(d.solDelta, -100_000_000n);
});

test("balances: no token delta for this wallet/mint => null", () => {
  const tx = makeTx({ preTok: 500, postTok: 500, preCurve: 1, postCurve: 2 });
  assert.equal(deriveTradeFromBalances(tx, WALLET, MINT, CURVE), null);
});

test("balances: different owner => null", () => {
  const tx = makeTx({ preTok: 0, postTok: 1_000, preCurve: 1, postCurve: 2, owner: "SomeoneElse" });
  assert.equal(deriveTradeFromBalances(tx, WALLET, MINT, CURVE), null);
});

test("balances: zero SOL delta => null", () => {
  const tx = makeTx({ preTok: 0, postTok: 1_000, preCurve: 1_000, postCurve: 1_000 });
  assert.equal(deriveTradeFromBalances(tx, WALLET, MINT, CURVE), null);
});

test("balances: missing meta => null", () => {
  assert.equal(deriveTradeFromBalances({ transaction: {} }, WALLET, MINT, CURVE), null);
});

test("balances: multi-mint tx yields two trades, both flagged multiMint, NaN price", () => {
  // Mirrors the audited outlier: sold token A, bought token B in the same tx.
  const tx = {
    blockTime: 1_000,
    transaction: { message: { accountKeys: [WALLET] } },
    meta: {
      preTokenBalances: [
        { owner: WALLET, mint: "A", uiTokenAmount: { amount: "1000" } },
        { owner: WALLET, mint: "B", uiTokenAmount: { amount: "0" } },
      ],
      postTokenBalances: [
        { owner: WALLET, mint: "A", uiTokenAmount: { amount: "500" } },
        { owner: WALLET, mint: "B", uiTokenAmount: { amount: "2000" } },
      ],
      preBalances: [5_000_000_000],
      postBalances: [5_000_000_000],
    },
  };
  const ds = deriveAllTradesFromTx(tx, WALLET, () => CURVE);
  assert.equal(ds.length, 2);
  for (const d of ds) {
    assert.equal(d.multiMint, true);
    assert.ok(Number.isNaN(d.price), "multi-mint price must not be attributed");
  }
  assert.equal(ds.find((d) => d.mint === "A")!.isBuy, false);
  assert.equal(ds.find((d) => d.mint === "B")!.isBuy, true);
});

test("balances: deriveAllTrades exposes preTok for pre-existing detection", () => {
  const tx = makeTx({ preTok: 500, postTok: 1_500, preCurve: 1_000_000_000, postCurve: 1_100_000_000 });
  const ds = deriveAllTradesFromTx(tx, WALLET, () => CURVE);
  assert.equal(ds.length, 1);
  assert.equal(ds[0].preTok, 500n);
  assert.equal(ds[0].multiMint, false);
  assert.equal(ds[0].isBuy, true);
});

test("balances: resolves the curve from v0 loadedAddresses (balance alignment)", () => {
  // v0: message.accountKeys holds only static keys; the curve is loaded, and
  // pre/postBalances are indexed over [static, writable, readonly].
  const tx = {
    blockTime: 1_000,
    transaction: { message: { accountKeys: [WALLET] } },
    meta: {
      loadedAddresses: { writable: [CURVE], readonly: [] },
      preTokenBalances: [{ owner: WALLET, mint: MINT, uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ owner: WALLET, mint: MINT, uiTokenAmount: { amount: "1000" } }],
      preBalances: [5_000_000_000, 1_000_000_000],
      postBalances: [5_000_000_000, 1_100_000_000],
    },
  };
  const d = deriveTradeFromBalances(tx, WALLET, MINT, CURVE)!;
  assert.equal(d.isBuy, true);
  assert.equal(d.solDelta, 100_000_000n);
  assert.equal(d.price, 100_000);
});