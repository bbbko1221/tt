# TDD Evidence — audit fixes (lock, entry, guards, landing)

## Source
Journeys derived during this TDD run from audit findings #1–#9 (user-supplied review of commits `cab758f5` → `44d111c`). No `*.plan.md` was provided.

## User journeys
- As an operator, I want a failed/skipped copy attempt to release its lock immediately, so that a later retry is not blocked.
- As an operator, I want a successful copy attempt to hold its lock briefly, so that a second creator buy cannot double-enter before landing.
- As an operator, I want an old buy signal to be refused on every execution route (`/approve` and `/execute`), so that stale trades are never replayed.
- As an operator, I want a creator sell older than my entry to be ignored, and a recent sell to be copied, so that I never keep the bag on a dump.
- As an operator, I want a zero token balance to clear the entry only after a grace period, so that a lagging RPC node cannot strip my stop-loss.

## Guarantees

| # | Guarantee | Test | Type | Result |
|---|---|---|---|---|
| 1 | Lock released on skip/failure allows immediate re-acquire | `test/core.test.ts:lock: released after skip/failure...` | unit | PASS |
| 2 | Lock held during TTL, freed after | `test/core.test.ts:lock: releaseAfter keeps the lock...` | unit | PASS |
| 3 | Stale TTL timer cannot release a re-acquired lock | `test/core.test.ts:lock: stale TTL timer...` | unit | PASS |
| 4 | Zero balance before grace does not clear entry | `test/core.test.ts:entry: zero balance before grace...` | unit | PASS |
| 5 | Zero balance after grace clears entry | `test/core.test.ts:entry: zero balance after grace...` | unit | PASS |
| 6 | Sell before entry filtered, after entry passes | `test/core.test.ts:sell before entry is filtered...` | unit | PASS |
| 7 | Approval at 30s stable price passes | `test/core.test.ts:approval at 30s...` | unit | PASS |
| 8 | Approval at 91s and old /execute refused | `test/core.test.ts:approval at 91s and old /execute...` | unit | PASS |
| 9 | Price drift >15% rejected, <=15% passes | `test/core.test.ts:price drift >15%...` | unit | PASS |
| 10 | Stale/missing blockTime buy rejected; fresh passes | `test/core.test.ts:buy with missing blockTime...` | unit | PASS |

## Additional guarantees (audit #10)
| # | What is guaranteed | Test | Result |
|---|---|---|---|
| 11 | Creator sell at T+5 is not filtered when entry timestamp = creator buy at T | `test/core.test.ts:dump at T+5 with creator buy at T...` | PASS |
| 12 | Pending sell detected before landing is replayed after landing | `test/core.test.ts:pending sell detected before landing...` | PASS |
| 13 | Stale TTL timer cannot drop a re-acquired lock | `test/core.test.ts:lock: stale TTL timer...` | PASS |

## Commands actually run
- `npx tsc --noEmit` → exit 0
- `npm test` → 131 tests, 131 pass, 0 fail

## Critical fix: realized PnL cost basis (audit #16)
- Bug: `recordSell` used `tokenGivenUpRaw * BigInt(Math.round(entryPrice))`. Real prices are ~1e-5 lamports per raw token, so `Math.round` returned 0 and the cost basis collapsed to ~0. Every real realized PnL was inflated (a losing trade showed as a win).
- Fix: keep the full-position curve cost in Number lands (`Math.round(tokensHeld * entryPrice)`) and prorate it, instead of rounding the per-token price.
- Found by the latency backtest: a trade with a *lower* exit price was reported as +0.0154 SOL. After the fix it correctly reports -0.0046 SOL.
- Regression tests use realistic ~4e-5 prices and assert both a loss and a win.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 46 | Losing sell at ~1e-5 price is a loss, not a fake profit | `test/position-ledger.test.ts:losing sell at ~1e-5...` | PASS |
| 47 | Winning sell at ~1e-5 price reports the true profit | `test/position-ledger.test.ts:winning sell at ~1e-5...` | PASS |

## Executor discovery (audit #17)
- A followed profile is often not the wallet that signs trades; burners/bots execute them.
- `src/executor-discovery.ts`: `summarizeExecutors`, `bestExecutor` (pure).
- `npm run discover:executors -- <wallet | profile URL>` ranks the wallets that actually appear as `TradeEvent.user` behind a profile.
- Verified: profile `9BMz…` (UUID `33b4317c…`) trades via executor `8rtK42V6A8tPdNPTP8XkNCfp391dSHoDpuuiYbAxt3us` (19–31 events). Profile `5YRgr…` has no dominant user (27 users, max 3) — a referrer/aggregator, not a single trader.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 48 | Executors ranked by trade-user frequency | `test/executor-discovery.test.ts:ranks trade users...` | PASS |
| 49 | bestExecutor returns the top user | `test/executor-discovery.test.ts:bestExecutor...` | PASS |
| 50 | No users => no executor; empty input safe | `test/executor-discovery.test.ts:no users / empty input` | PASS |

## Round-trip backtest (audit #18)
- The window-based backtest missed buy→sell pairs that fell outside the last page of activity.
- `src/backtest-cli.ts` now scans the wallet's own history, pairs each buy with the next sell per mint (`buildRoundTrips`), and fetches only the curve events between those two signatures.
- JSON-RPC batching (`fetchTxsBatched`, batch size 10) replaces per-request `getTransaction` to cut HTTP requests and 429s.
- RPC reality: the provided Helius key rate-limits aggressively; batches >~20 and high concurrency return HTTP 429, and dropped batches shrink the sample. A full 20–40-trade run needs a higher-tier/dedicated RPC or a local event cache (Phase 1: SQL).

| # | Guarantee | Test | Result |
|---|---|---|---|
| 51 | Round-trip pairs buy→next sell per mint | `test/roundtrip.test.ts:pairs each buy...` | PASS |
| 52 | Sells without a prior buy are ignored | `test/roundtrip.test.ts:ignores sells without...` | PASS |
| 53 | Open buys remain unpaired | `test/roundtrip.test.ts:leaves an open buy...` | PASS |
| 54 | Mints separated and ordered chronologically | `test/roundtrip.test.ts:separates mints...` | PASS |
| 55 | Empty mints ignored | `test/roundtrip.test.ts:ignores empty mints` | PASS |

## Cost-basis generic guard (audit #19)
- The specific ~4e-5 regression test could pass while other sub-1 prices still zero out the cost basis. Added a generic guard that loops over prices on both sides of 1 (`1e-9 … 0.999`) and asserts the cost implied by `recordSell` is non-zero and equals `round(tokensHeld * price)`. With the old `BigInt(Math.round(entryPrice))` it fails for every sub-1 price.

## Local event cache + fast latency model (audit #19)
- `src/tx-cache.ts`: `TradeEventCache`, a persistent JSON cache keyed by signature (empty arrays are valid). Atomic save (tmp + rename); corrupt/missing file starts empty. Honors `KOBOLT_DATA_DIR`.
- `backtest-cli` uses the cache for discovery and interval fetches, saving after discovery and periodically. Repeat runs fetch only new signatures.
- `--fast` uses `simulateFastRoundTrip` (cache-only): entry interpolated between the executor's buy and sell over the latency fraction, exit at the executor's sell. No per-interval RPC; documented as a linear-price approximation with no market impact.
- Reality: the provided Helius key still rate-limits (batch >~20 => 429), and a first full interval pass is slow. The cache makes subsequent runs cheap.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 56 | Cost basis is never zero for any sub-1 entry price | `test/position-ledger.test.ts:cost basis is never zero...` | PASS |
| 57 | Cache set/get/has incl. empty event arrays | `test/tx-cache.test.ts:set/get/has...` | PASS |
| 58 | Cache save+reload round-trips | `test/tx-cache.test.ts:save + reload...` | PASS |
| 59 | Missing cache file starts empty | `test/tx-cache.test.ts:missing file...` | PASS |
| 60 | Corrupt cache starts empty | `test/tx-cache.test.ts:corrupt file...` | PASS |
| 61 | Cache path honors KOBOLT_DATA_DIR | `test/tx-cache.test.ts:default path...` | PASS |
| 62 | Fast model latency 0/5/≥duration | `test/backtest-latency.test.ts:fast: ...` | PASS |

## Balance-delta price repair (audit #20)
- Some pump.fun events (routed Jupiter/MultiHop, newer layouts, creation txs) decode with `solAmount=0` and `virtualSolReserves=0`, so the event price is 0 and the round-trip is skipped.
- `src/trade-balances.ts`: `deriveTradeFromBalances` computes `tokenDelta` from `pre/postTokenBalances` and `solDelta` from the wallet's (preferred) or curve's `pre/postBalances`. v0 account alignment uses `meta.loadedAddresses` (static + writable + readonly), which is required for correct balance indices.
- The CLI repairs zero prices from raw txs and rejects derived prices outside `[1e-6, 1e-2]` lamports/raw token (routed/creation txs where the lamport delta is not this mint's trade).
- Caveat: derived prices are a best-effort approximation. On 54 round-trips the clean event-decoded sample was 15 trades (2W/13L, -0.17 SOL); the repaired sample was 36 trades (13W/23L, +1.70 SOL net) but with a **negative median (-0.0104 SOL)** and a few large winners. The sign of net PnL depends on outliers, so the strategy verdict remains inconclusive.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 63 | Buy price from curve SOL delta | `test/trade-balances.test.ts:buy derives...` | PASS |
| 64 | Sell price from negative curve delta | `test/trade-balances.test.ts:sell derives...` | PASS |
| 65 | Wallet SOL fallback | `test/trade-balances.test.ts:falls back...` | PASS |
| 66 | No token delta / wrong owner / zero SOL / missing meta => null | `test/trade-balances.test.ts...` | PASS |
| 67 | v0 loadedAddresses balance alignment | `test/trade-balances.test.ts:v0 loadedAddresses...` | PASS |

## FIFO lot matching + swap/preexisting filters (audit #21)
- Found by manual audit: the naive buy→next-sell pairing produced a +1.49 SOL "win" that was (a) a token→token swap (sold `Mkj…`, bought `FZoyk…` in one tx) and (b) a 1.06M sell against a 6.86M buy (partial exit of a larger pre-existing position).
- `src/fifo.ts`: `realizeFifo` keeps FIFO buy lots per mint; a partial sell consumes part of the oldest lot and prorates the copier cost. Remainder stays open.
- Exclusions: `multiMint` trades (token→token or multi-token, SOL delta not attributable) are dropped; a mint whose first observed trade is a sell, or a buy with `preTok > 0`, is marked pre-existing and excluded entirely.
- `deriveAllTradesFromTx` derives one trade per (tx, mint) from balance deltas, exposing `preTok` and `multiMint`; the CLI uses it as the primary trade source (event decode only as fallback).
- First structurally sound sample on `8rtK42V6…` (latency 10s, 0.02 SOL): **139 realizations, 20W/119L, 14.4% win, −1.10 SOL net**, median −0.0116; excluding the best realization: −1.16 SOL over 138. 80 multi-mint trades excluded, 18 pre-existing mints excluded, 29 open lots. Robustly negative, not driven by an outlier.
- Caveat: the fast latency model interpolates the entry between the executor's buy and sell, which heavily penalizes short round-trips; the event-based path is the confirmation but is RPC-bound.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 68 | Multi-mint (token→token) buy excluded | `test/fifo.test.ts:multi-mint buy is excluded` | PASS |
| 69 | Partial sell prorated, remainder open | `test/fifo.test.ts:partial sell is prorated...` | PASS |
| 70 | preTok > 0 marks pre-existing / excluded | `test/fifo.test.ts:first buy with preTok > 0...` | PASS |
| 71 | First trade is a sell => pre-existing | `test/fifo.test.ts:first trade being a sell...` | PASS |
| 72 | FIFO consumes oldest lot first | `test/fifo.test.ts:consumes the oldest lot first` | PASS |
| 73 | latency >= duration skips the portion | `test/fifo.test.ts:latency >= duration...` | PASS |
| 74 | Multi-mint sell excluded, lot stays open | `test/fifo.test.ts:multi-mint sell is excluded...` | PASS |
| 75 | Unmatched sell ignored | `test/fifo.test.ts:sell with no matching lot...` | PASS |
| 76 | Multi-mint tx => 2 trades, NaN price | `test/trade-balances.test.ts:multi-mint tx yields...` | PASS |
| 77 | deriveAllTrades exposes preTok | `test/trade-balances.test.ts:exposes preTok...` | PASS |

## Event-based confirmation (audit #22)
- The fast model interpolates the entry between the executor's buy and sell. To confirm without it, `src/event-fill.ts` fetches the REAL curve activity at/after `tradeTime + latency`:
  - `getSignaturesForAddress(curve, { until: anchorSig })` returns newer signatures WITH `blockTime`, so the earliest signature at/after the target is selected without fetching the whole interval.
  - The candidate tx price is derived from the decoded event, and if the event has `solAmount=0`/`vSol=0`, from balance deltas for that tx's trader (`deriveTradeFromBalances`); multi-mint candidates are rejected.
  - If there is no activity after the executor's sell, the exit falls back to the executor's sell price and is counted explicitly (`exit fallback`).
- Confirmation run on `8rtK42V6…` (latency 10s, 0.02 SOL), 50 sampled → 27 appariable, 23 no-fill, 10 exit fallback:
  - fast model: **−0.0151 SOL (5/27 wins)**
  - event model: **−0.1413 SOL (3/27 wins)**
- Both models are negative on the same paired trades, and the event-based model is more pessimistic, so the negative result is NOT an interpolation artefact. Full FIFO sample: 140 realizations, 20W/120L, −1.11 SOL.
- Caveat: the confirmation subset is the first 50 FIFO realizations (not random); ~46% have no post-trade activity and are unverifiable.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 78 | pickFillSig returns earliest sig at/after target | `test/event-fill.test.ts:picks the earliest...` | PASS |
| 79 | pickFillSig null when none / ignores err/null | `test/event-fill.test.ts:no candidate / ignores errored...` | PASS |
| 80 | pnlFromFills full close and proration | `test/event-fill.test.ts:pnlFromFills...` | PASS |
| 81 | pnlFromFills rejects invalid inputs | `test/event-fill.test.ts:rejects invalid...` | PASS |
| 82 | fees reduce PnL | `test/event-fill.test.ts:fees reduce PnL...` | PASS |

## fetchFillPrice pagination fix (audit #23)
- Bug: `getSignaturesForAddress(..., { until: anchor, limit: N })` returns the N NEWEST signatures, not the ones just after the anchor. On an active curve the "fill at T+latency" was actually priced far in the future, silently invalidating the confirmation.
- Fix: page backwards from the latest (1000 per page) until a page crosses below the target time; keep the earliest signatures at/after the target (`selectCandidatesFromPages`). If the target range is never reached within the page cap, return `null` (no-fill) instead of a far-future price. `anchorSig` is no longer needed.
- Confirmation rerun with the fix, 50 sampled: 36 usable, 14 no-fill, 18 exit fallback.
  - fast model: **−0.2134 SOL (2/36 wins)**
  - event model: **−0.1659 SOL (2/36 wins)**
- Both models are negative on the same paired trades: the negative result survives the corrected pagination.
- Residual: the FIFO sample size varies between runs (e.g. 123–140) because some batched `getTransaction` calls still fail under 429s; a dedicated RPC is needed for reproducible counts.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 83 | Pagination keeps the earliest at/after target, not the newest | `test/event-fill.test.ts:pagination keeps the earliest...` | PASS |
| 84 | Pagination respects maxCandidates | `test/event-fill.test.ts:pagination respects maxCandidates` | PASS |
| 85 | Pagination stops at the crossing page | `test/event-fill.test.ts:pagination ... stops at the crossing page` | PASS |

## pump.fun PnL leaderboard (audit #24)
- Endpoint (verified): `GET https://frontend-api-v3.pump.fun/pnl-leaderboard?period=daily|weekly|monthly|all&sort=realized&limit=100&category=whole_wallet` (requires `Origin: https://pump.fun` + `Referer`).
- Returns `{ entries: [{ rank, walletAddress, realizedPnlSol, buySpendSol, positionsCount, topPositions, username, xUsername, userId }] }`.
- `src/leaderboard.ts`: `fetchPnlLeaderboard`, `isPumpPosition` (chainId 1399811149 or `…pump` mint), `filterPumpTraders`.
- `src/leaderboard-cli.ts` + `npm run leaderboard:traders -- [--period …] [--pump-only]`: prints the board, saves it under `data/leaderboards/`, and lists the wallets for `profile:wallet` / `discover:executors`.
- `--pump-only` is a PRE-FILTER: the board mixes perps/other-chain traders. Definitive copyability still requires the on-chain `TradeEvent.user` check.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 86 | pump position by chainId/mint suffix | `test/leaderboard.test.ts:pump position by chainId...` | PASS |
| 87 | pump-only filtering | `test/leaderboard.test.ts:countPumpPositions and filter...` | PASS |
| 88 | fetch URL/params + parsing | `test/leaderboard.test.ts:fetch builds the correct URL...` | PASS |
| 89 | limit clamp + defaults | `test/leaderboard.test.ts:fetch clamps limit...` | PASS |
| 90 | non-ok throws | `test/leaderboard.test.ts:fetch throws on non-ok` | PASS |

## First leaderboard → vet → backtest cycle (audit #25)
- Fetched the weekly PnL board (100 entries), `--pump-only` kept 78. Saved to `data/leaderboards/pnl-weekly-realized-pump.json`.
- Vetted the top 3 pump-only wallets with `profile:wallet` (100 sigs): **all three are copyable** (as `TradeEvent.user`).
  - `GNK5…` (Jeff___86): 9 trades as user, 6 mints.
  - `8GHk…` (duckingnator): 1 trade as user (too sparse).
  - `AV7Pj…` (AV7_): 30 trades as user, 43 signed, 13 mints — strongest.
- Backtested `AV7Pj…` (300 wallet sigs, FIFO + filters):
  - latency 10s: **3 realizations, 0W/3L, −0.0028 SOL**; 35 stale portions (round-trips shorter than the latency).
  - latency 3s: **23 realizations, 13W/10L (56.5%), net +0.0003 SOL after 0.0188 SOL fees**, 15 stale portions.
- Reading: AV7_'s edge is fast and small; at 3s the gross edge is entirely consumed by fees, at 10s most round-trips are too short to copy. This is exactly the filtering outcome the leaderboard is for: copyable ≠ profitable. Next candidates should be filtered on realized PnL, buy spend, and round-trip duration vs latency.

## Temporal split + signature page cache (audit #26)
- Selection-bias guard: the PnL leaderboard ranks on a recent period, so backtesting the same wallet on recent history is in-sample. `src/temporal.ts` splits the trades into two non-overlapping windows (`splitTradesByMedian` or `splitTradesByDays`) and `consistencyVerdict` keeps a candidate only if BOTH windows have >= min trades and positive net PnL.
- `backtest-cli --split` (median halves) / `--split-days N` (two adjacent N-day windows) / `--min-window-trades N` (default 5).
- Signature page cache: `fetchFillPrice(..., pageCache)` memoizes `getSignaturesForAddress` pages per curve+cursor, cutting the up-to-8 calls per fill and reducing run-to-run variance.
- AV7_ at 3s with `--split`: **older 17 trades 58.8% net −0.0007 SOL; newer 6 trades 50% net +0.0031 SOL → NOT CONFIRMED** (not positive in both windows). The earlier 56.5% was window-dependent, exactly the bias this guard targets.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 91 | Median split partitions without overlap | `test/temporal.test.ts:median split partitions...` | PASS |
| 92 | Empty input safe | `test/temporal.test.ts:median split of empty...` | PASS |
| 93 | Two adjacent non-overlapping day windows | `test/temporal.test.ts:days split uses two adjacent...` | PASS |
| 94 | Window stats (wins/losses/net/winRate) | `test/temporal.test.ts:summarizeWindow...` | PASS |
| 95 | Verdict rejects too few / negative / accepts both positive | `test/temporal.test.ts:verdict ...` | PASS |
| 96 | Page cache key + duplicate-call avoidance | `test/event-fill.test.ts:pageCacheKey / page cache...` | PASS |

## Temporal split on realizations, not raw trades (audit #27)
- Bug: splitting raw trades before FIFO let a buy before the boundary leave its sell as the "first trade" of the newer window; `fifo.ts` treats that as a pre-existing position and drops the whole mint, including complete round-trips that belong in the newer window.
- Fix: run `realizeFifo` ONCE on the full history, then split the resulting realizations by `sellTime` (`splitRealizationsByMedian` / `splitRealizationsByDays`). This removes the failure mode by construction.
- Regression test: buy @100→sell @1400 (crosses the boundary) plus complete round-trips @1200 and @1500. All 3 realizations exist; after splitting, older=[s2], newer=[s1,s3] — the later round-trip is NOT dropped.
- Corrected AV7_ result at 3s: older 13 trades 69.2% net +0.0015 SOL; newer 13 trades 30.8% net -0.0015 SOL → **NOT CONFIRMED**. The corrected split is balanced (13/13) and shows the recent (leaderboard) window is the negative one — the opposite of the misleading 17/6 raw split.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 97 | Median split partitions realizations by sellTime | `test/temporal.test.ts:median split partitions realizations...` | PASS |
| 98 | Boundary-crossing buy does not drop later round-trips | `test/temporal.test.ts:boundary-crossing buy...` | PASS |
| 99 | First full-history trade is a sell => pre-existing | `test/temporal.test.ts:first full-history trade is a sell...` | PASS |

## Leaderboard batch 4-20 + process.exit fix (audit #28)
- Windows `process.exit()` while fetch/DNS handles were closing triggered `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`, crashing 4 wallets in the batch. Replaced with `process.exitCode = N; return;` in `backtest-cli`, `profile-cli`, `executors-cli`. The 4 wallets then exited cleanly.
- Batch: 4th-20th pump-only leaderboard wallets (17), latency 3s, `--wallet-sigs 200 --fast --split`.
  - **0 CONSISTENT.**
  - 4 wallets are **not copyable** at all: no pump.fun `TradeEvent.user` in 200 signatures (`4vw54…`, `7r7ehz…`, `3VUNt…`, `ApGfd…`).
  - 13 had a verdict, all `NOT CONFIRMED` (not positive in both temporal windows). Examples:
    - `BHTp…`: older +0.0024 SOL, newer −0.0277 SOL.
    - `3Vwm…`: older −0.0691 SOL, newer +0.0520 SOL.
    - `9QAEG…`: older −0.0016 SOL, newer −0.0827 SOL.
    - `649ot…`: 2/2 trades only (too few).
- Reading: the weekly PnL leaderboard is a candidate source, not a profitability signal. After out-of-sample splitting, none of ranks 4-20 survived at 3s. A deeper `--wallet-sigs`, a different latency, or ranks beyond 20 remain to be tested.

## Callout-page profiles: visible != copyable != measurable (audit #29)
- `/callouts/leaderboard` renders the same PnL-board seed (rank/walletAddress/realizedPnlSol); the real callout API (`api.pump.fun/v1/callout-leaderboard`) requires an API key (401).
- Two profiles spotted on that page:
  - `runitbackghost` (`ApRnQN2H…`): `not-a-trader` (0 `TradeEvent.user`), only `DistributeFeeToHolders`; `discover:executors` finds 0 trade events in 300 sigs.
  - `Ataberkkkk` (`6hcX7fVM…`): same — fee recipient, no executor found.
- `GNK5…` (Jeff___86), earlier `copyable`: 28 balance-derived trades are **all multi-mint** (router/token→token) → 0 measurable FIFO realizations.
- `AV7_` (measurable, single-mint): older +0.0015, newer −0.0015 → NOT CONFIRMED.
- Reading: visibility/PnL/creator-fee status does not imply a measurable copy edge. The measurable single-mint subset (AIesh, gilldurn, Squidlikesluffy, clukz, Bankerzz, InsaneCutEcha) was all NOT CONFIRMED. The bottleneck is candidate selection, not the pipeline.

## Candidate scraper (audit #30)
- `src/scrape-cli.ts` + `npm run scrape:candidates`: aggregates `/pnl-leaderboard` for period ∈ {daily,weekly,monthly,all} × sort ∈ {realized,unrealized} × category ∈ {whole_wallet,perps} (100 each) plus 6 rounds of `/pnl-leaderboard/follow-suggestions` (random daily sample).
- `src/candidates.ts`: dedupe by wallet, merge sources, keep the highest-realized row, count pump positions, build a profile URL (userId preferred), emit JSON + CSV.
- Result: **1,750 raw rows → 808 unique wallets, 473 pump-only**, 1.49 MB JSON + 809-line CSV under `data/candidates/`.
- Caveat: `pumpPositions` is computed from `topPositions` (only 3 shown), so it is a WEAK pre-filter. The definitive check remains `profile:wallet` → `discover:executors` → `backtest:creator --split`.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 100 | Dedupe by wallet + merge sources | `test/candidates.test.ts:dedupes by wallet...` | PASS |
| 101 | profileUrl prefers userId | `test/candidates.test.ts:profileUrl prefers userId` | PASS |
| 102 | pumpPositions + pumpOnly | `test/candidates.test.ts:pumpPositions counted...` | PASS |
| 103 | CSV header + escaping | `test/candidates.test.ts:toCsv has header...` | PASS |
| 104 | Entries without wallet skipped | `test/candidates.test.ts:skips entries...` | PASS |

## Follower-enriched candidates (audit #32)
- `src/followers.ts` parses `serverUser.followers/following` from the profile HTML (the `/users/` API is 403 for non-partner clients). `src/followers-cli.ts` enriches the scraped candidates and writes `data/candidates/followers-<date>.{json,csv}` sorted by followers.
- 473 pump-only candidates enriched. Top followers: Cupseyy 485,370; gr3gor14n 444,855; collectible 425,392; Schoen_xyz 411,466; jackduval 383,142; cap100x 382,200; MemeRetire 354,216; Limfork 344,409; notdecu 340,639; FerreWeb3 316,254.
- Vetted the top 5 active accounts: Cupseyy, Schoen_xyz, Limfork = `not-a-trader` (fee recipients); cap100x = copyable but 1 trade; **MemeRetire = copyable (22 events, 8 mints) but 284/284 balance-derived trades are multi-mint → 0 measurable FIFO realizations**.
- Reading: a high follower count often marks a creator/fee recipient; the active traders route through multi-mint swaps. The engine only executes/measures SOL↔token on a single pump curve, so these wallets are OUT OF SCOPE for the current pipeline — not merely under-sampled. Extending to multi-mint routing is an engine change, not a candidate-selection fix.

| # | Guarantee | Test | Result |
|---|---|---|---|
| 105 | Parse escaped serverUser followers | `test/followers.test.ts:escaped serverUser` | PASS |
| 106 | Parse plain payload | `test/followers.test.ts:plain payload` | PASS |
| 107 | No follower field => null | `test/followers.test.ts:null when no follower` | PASS |
| 108 | Null following => 0 | `test/followers.test.ts:null following` | PASS |

## User-supplied profile links (audit #31)
- Input by hand (wallet or `pump.fun/profile/...` URL), one at a time — the CLIs already accept both.
- `slingoor` (`5YRgr…`): `not-a-trader` — referrer/fee wallet.
- `BSzpGGB3…`: `copyable` (70 trades, 15 mints). Backtest split at 3s: **9 realizations, 2W/7L, −0.0234 SOL**; older −0.0177, newer −0.0057 → NOT CONFIRMED. **250/265 balance-derived trades are multi-mint**, so only a small slice is measurable.
- UUID `8267c7fe-…` → `J23qr98…`: copyable but only 1 trade as user; 0 measurable realizations (pre-existing mint).
- Reading: the recurring structural blocker is multi-mint routing. A single-mint FIFO cannot measure router-based wallets, and the measurable slice has been negative in every case so far. Measuring them would require route-aware/multi-mint simulation (a larger change), not more candidates.
- Workflow: a UI/Telegram bot can shell out to `profile:wallet <url>` then `backtest:creator <executor> 3 0.02 --wallet-sigs 300 --fast --split`; no bulk vetting.

## Wiring & fixtures (audit #11)
| # | Guarantee | Test | Result |
|---|---|---|---|
| 16 | Real pump.fun TradeEvent log decodes with exact fields (mint, user, sol, token, reserves, creator, fee_bps) | `test/wiring.test.ts:fixture: real pump.fun TradeEvent...` | PASS |
| 17 | Buy executes through a simulated connection (sendBundle counted) | `test/wiring.test.ts:wiring: buy executes...` | PASS |
| 18 | Zero-balance sell without a buy in flight is skipped & not remembered | `test/wiring.test.ts:wiring: zero-balance sell...` | PASS |
| 19 | Early skip (exception) releases lock (second buy executes) | `test/wiring.test.ts:wiring: early skip releases lock...` | PASS |
| 20 | Sell during in-flight buy (T+5, landing T+9) is replayed after landing | `test/wiring.test.ts:wiring: sell during in-flight buy...` | PASS |
| 21 | Buy landing after 12s window records entry via deferred check with correct price | `test/wiring.test.ts:wiring: buy landing after the 12s...` | PASS |
| 22 | Early skip (already holds token) releases lock | `test/wiring.test.ts:wiring: early skip (already holds token)...` | PASS |

## Virtual Position Ledger (audit #12/#13)
- `src/position-ledger.ts`: PositionLedger class with `recordEntry`, `processEvent`, `recordSell`, `getCopierSummary`, `getCreatorSummary`
- Latency simulation: `latencySeconds` param on entry; `processEvent` only revalues after `blockTime + latencySeconds`
- **Unrealized PnL is stored** on the position (`unrealizedLamports`) and surfaced as `totalUnrealizedSol`
- **`averageDrawdown` uses the sum of losing trades** (`lossLamports`), not net PnL
- **`recordSell` takes `solReceivedLamports` and `tokenGivenUpRaw`** (both bigint, raw units — no float SOL, no UI-decimals)
- **`tokensHeld` (raw)** is recorded per position and used for revaluation (not the curve-wide reserve estimate)
- **Closed-trade aggregates** survive position deletion, so `getCopierSummary`/`getCreatorSummary` retain realized PnL, win/loss counts, and drawdown
- **Wired into the engine**: `executeCopyBuy` records entries (paper + real + deferred landing), `executeCopySell` records realized sells (paper + real), `signalEngine.processSignature` revalues open positions on every decoded `TradeEvent`
- Exposed via `GET /api/pnl?copier=&creator=` (or aggregate if no filter)

| # | Guarantee | Test | Result |
|---|---|---|---|
| 23 | processEvent stores unrealized PnL | `test/position-ledger.test.ts:processEvent stores...` | PASS |
| 24 | averageDrawdown is mean loss, not net PnL | `test/position-ledger.test.ts:averageDrawdown is mean loss...` | PASS |
| 25 | recordSell uses lamports + raw tokens | `test/position-ledger.test.ts:recordSell treats solReceived...` | PASS |
| 26 | UI-unit misuse is off by 10^6 (documented) | `test/position-ledger.test.ts:selling in UI units...` | PASS |
| 27 | Unrealized uses copier tokensHeld, not total reserves | `test/position-ledger.test.ts:unrealized uses the copier's...` | PASS |
| 28 | Latency gate skips premature events | `test/position-ledger.test.ts:latency gate skips...` | PASS |
| 29 | Realized PnL survives close, aggregates per creator | `test/position-ledger.test.ts:realized PnL survives...` | PASS |
| 30 | Paper buy→revalue→sell accumulates realized PnL end-to-end | `test/wiring.test.ts:paper buy → revalue → sell...` | PASS |
| 31 | Unrealized PnL is net of the exit fee | `test/position-ledger.test.ts:unrealized is net of the exit fee` | PASS |
| 32 | Entry fees are added to the cost basis | `test/position-ledger.test.ts:entry fees are added to the cost basis` | PASS |
| 33 | Realized PnL subtracts prorated entry fees | `test/position-ledger.test.ts:realized PnL subtracts prorated entry fees` | PASS |
| 34 | Latency shifts the entry fill to the delayed price | `test/backtest-latency.test.ts:latency shifts the entry fill` | PASS |
| 35 | Latency 0 fills at the creator price | `test/backtest-latency.test.ts:latency 0 fills at the creator price` | PASS |
| 36 | Higher latency produces a worse fill | `test/backtest-latency.test.ts:higher latency produces a worse fill` | PASS |
| 37 | Backtest counts entry + exit fees | `test/backtest-latency.test.ts:fees are counted` | PASS |
| 38 | Open position (no creator sell) is valued unrealized | `test/backtest-latency.test.ts:open position with no creator sell` | PASS |
| 39 | No fill after latency skips the trade | `test/backtest-latency.test.ts:no fill event after latency` | PASS |
| 40 | Backtest ignores other users' position transitions | `test/backtest-latency.test.ts:ignores other users` | PASS |
| 41 | Zero fee yields higher PnL than 100 bps | `test/backtest-latency.test.ts:feeBps 0 yields higher PnL` | PASS |

## Latency-aware backtest (audit #14)
- `src/backtest-latency.ts`: `simulateMint` / `simulateMints` replay a creator's historical TradeEvents and fill the copier at the curve price `latencySeconds` AFTER each creator trade (the entry price itself is shifted, not just revaluation).
- Fees are charged on both sides (entry pump fee + tip + rent, exit pump fee) via the same `PositionLedger` accounting as live paper.
- `npm run backtest:creator -- <creatorPubkey> [latencySeconds] [allocationSol] [mint...]` fetches the last 50 bonding-curve signatures per mint, decodes events, and prints per-trade and aggregate net PnL.
- Note: the tracked "creator" is the wallet that trades (`TradeEvent.user`), not the mint's creator field; use a wallet from the watchlist.

## Wallet vetting (audit #15)
- `src/wallet-profile.ts`: `parseProfileInput` (wallet / pump.fun profile URL / UUID), `resolveProfileUuid` (reads the profile page's embedded address), `collectWalletActivity`, `verdictOf`.
- Verdicts: `copyable` (appears as `TradeEvent.user`), `creator-only` (only as `TradeEvent.creator`), `not-a-trader` (neither).
- `npm run profile:wallet -- <wallet | pump.fun profile URL>` prints the verdict + evidence before a candidate is added.
- Motivated by two provided profiles that both resolve to wallets which never sign pump.fun trades and never appear as `user`/`creator` (they trade via V2/V3/Jupiter routers or receive fee distributions).

| # | Guarantee | Test | Result |
|---|---|---|---|
| 42 | parseProfileInput handles wallet, wallet URL, UUID URL | `test/wallet-profile.test.ts:parses...` | PASS |
| 43 | verdict copyable / creator-only / not-a-trader | `test/wallet-profile.test.ts:asUser > 0...` etc. | PASS |
| 44 | collectWalletActivity aggregates signer/user/creator/instructions and skips non-pump txs | `test/wallet-profile.test.ts:aggregates signer/...` | PASS |
| 45 | a wallet never appearing as user/creator is not copyable | `test/wallet-profile.test.ts:never appears...` | PASS |

## Live execution hardening (audit #33)
- ComputeBudget instructions (`setComputeUnitLimit` + `setComputeUnitPrice`) are now the FIRST instructions of every buy and sell tx. Env: `COMPUTE_UNIT_LIMIT` (default 200000), `PRIORITY_FEE_MICROLAMPORTS` (default 100000); leader fee = limit*price/1e6 lamports.
- `estimateEntryFees` includes the priority fee in the PnL cost basis (20,000 lamports at defaults).
- Added `buildBuyExactSolInInstruction` (discriminator `[56,252,116,8,158,223,205,95]`, args `spendable_sol_in`/`min_tokens_out`) sharing the exact account list with `buy`. Gated by `BUY_MODE=token_amount|exact_sol_in` (default token_amount); exact mode sizes `minTokensOut` from the fresh curve.
- `buildBuyInstruction` refactored to share `buyKeys`.
- Tests: CU order/values, exact-sol-in discriminator/layout, identical account list, token-amount discriminator (131 total).

## WebSocket detection + watchdog (audit #34)
- `src/wsWatcher.ts`: `onLogs` per tracked bonding-curve PDA, `refresh()` reconciles added/removed mints, heartbeat forces a resubscribe after `WS_HEARTBEAT_MS` of silence, and `scheduleReconnect()` uses `nextBackoffMs` (1s→2s→…→30s, capped).
- `signalEngine.ingestSignature` is the single ingestion path for both polling and WS, so overlapping notifications dedupe on `processedSignatures`/`inFlight` and cannot double-emit.
- `ENABLE_WS=true` starts the watcher and demotes polling to `COPY_TRADE_FALLBACK_POLL_MS` (default 15s). Default is `false` (polling unchanged).
- Tests: backoff cap, subscribe/fire/unsubscribe, errored logs ignored, reconnect resubscribes (135 total).
- Note: requires a WS-capable RPC (`SOLANA_WS_URL`); public endpoints often throttle subscriptions, and the fallback poll is the correctness backstop.

## RPC pool + dual-path send + signal fixes (audit #35)
- `src/rpc.ts`: `SOLANA_RPC_URLS` pool (comma-separated, ws→http, dedupe, whitespace-safe), rotation on failure, JSON-RPC 429 detection (HTTP 200 bodies), and `getTransaction` nulls retry the next endpoint before `TX_NOT_FOUND`.
- `src/copyManager.ts`: `sendDualPath` sends the SAME signed tx to Jito and the RPC pool; **first accept wins** via `Promise.any`, each path bounded by `DUAL_PATH_SEND_TIMEOUT_MS` (default 8s) so a hung sender cannot wedge the lock. `ENABLE_DUAL_PATH=false` keeps the legacy `sendBundle` path.
- `src/signalEngine.ts` (review fixes):
  - dedupe key is `${creator}:${signature}` and cursor key is `${creator}:${mint}`, so two tracked creators on one mint no longer drop each other's signals.
  - processing failures propagate; the cursor is advanced only when every signature in the batch was processed, so a transient RPC error no longer drops a trade permanently.
  - an `inFlight` signature blocks cursor advancement until it resolves.
- Tests: RPC endpoint parsing, `sendDualPath` wiring, plus the existing 140 pass.

## Known gaps (updated)
- No live on-chain test (budget: 0.6 SOL, no funded copiers).
- `buy_exact_sol_in` has unit tests but no 1-lamport mainnet canary yet; its ledger `tokensHeldRaw`/entry price still use the creator ratio when the mode is enabled (fix before turning it on).
- WS watcher has unit tests only; no live WS endpoint test; keep `ENABLE_WS=false` until a WS-capable RPC is configured.
- `getTransaction` fallback decoding of `buy_exact_sol_in` uses `min_tokens_out` as the token amount (pre-existing; exact mode prefers the TradeEvent).
- Priority fee/tip are payer-borne but included in the copier's cost basis (conservative accounting, documented).

## Safety fixes from review (audit #36)
- `getCopierKeypairByPubkey` validates the pubkey as base58 and asserts the resolved path stays under `COPIER_KEYPAIR_DIR` (blocks `../` traversal from an externally settable pubkey).
- `LockSet` now has a hard max age (default 180s): a hung caller cannot wedge a `(copier, mint)` pair forever.
- `decodePumpInstruction` no longer decodes `buy_exact_sol_in` / `buy_exact_quote_in` fallbacks as if `min_tokens_out` were the token amount; without a TradeEvent they are unsizable and emit no signal.
- Tests: lock max age (141 total).

## Paper-trade target and runbook (mechanics, not profitability)
- Target: **`AV7PjXHL5JXZ1YoYRoN9Dsstg1x2UciBupMCXcJP8gUz`** (AV7_). Copyable, single-mint, measurable; backtest is NOT CONFIRMED (older +0.0015, newer -0.0015). It is chosen only to exercise locks/entry/exit/auto-sell end-to-end — **not** as a validated edge.
- Run: `PAPER_TRADE=true`, `COPY_TRADE_REQUIRE_MANUAL_APPROVAL=true`, `ENABLE_WS=false` (no dedicated WS RPC yet), allocation 0.02 SOL. Watch: detection→send latency, landing rate, double-buy/orphan checks, lock behavior under load.
- Before any real money: a wallet that passes the temporal split in both windows (none yet), a 1-lamport `buy_exact_sol_in` canary, and a multi-day paper run with no double-buy/orphan incident.

## Per-trade latency log (audit #37)
- `src/latency.ts`: `markDetected(signature, mode)` is called once a signature is first seen (poll or WS), and `recordSend({signature, mint, side})` is called just before the paper fill / sender in `executeCopyBuy`/`executeCopySell`.
- Each record is appended to `data/latency.jsonl`: `{ ts, signature, mint, side, mode, detectedAt, sentAt, latencyMs }`.
- `npm run latency:summary -- [--file …]` prints n / p50 / p95 / min / max per (mode, side).
- Use it after the paper run to (a) decide whether `ENABLE_WS` is worth a dedicated endpoint and (b) re-test "stale at 10s" candidates at the latency actually achieved, not an assumed one.
- Tests: poll/ws records, negative-latency clamp, unknown signature writes nothing (144 total).
- Single RPC endpoint; no pool/fallback on the web3 `Connection` path.
- No dual-path send (Jito only); no RPC fallback.
- Deferred landing check (+30s) is fire-and-forget; no persistence across process restarts.
