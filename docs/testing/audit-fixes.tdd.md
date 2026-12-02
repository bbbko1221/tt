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
- `npm test` → 19 tests, 19 pass, 0 fail

## Wiring & fixtures (audit #11)
| # | Guarantee | Test | Result |
|---|---|---|---|
| 16 | Real pump.fun TradeEvent log decodes correctly | 	est/wiring.test.ts:fixture: real pump.fun TradeEvent... | PASS |
| 17 | Buy executes through a simulated connection | 	est/wiring.test.ts:wiring: buy executes... | PASS |
| 18 | Zero-balance sell without a buy in flight is skipped | 	est/wiring.test.ts:wiring: zero-balance sell... | PASS |
| 19 | Early skip releases lock (second buy executes) | 	est/wiring.test.ts:wiring: early skip releases lock... | PASS |

## Known gaps
- No integration tests for `/approve` and `/execute` route status codes (helpers are tested, call sites verified by code review, not by supertest).
- No live on-chain test (budget: 0.6 SOL, user has no funded copiers yet).
- **Paper mode validates instruction construction only**: `PAPER_TRADE=true` builds the tx but does not call `simulateTransaction` and has no virtual position ledger. It does NOT validate PnL, stop-loss, or exits. A virtual ledger valued against the bonding curve with simulated fees is still TODO (Phase 0).
- Deferred landing check (+30s) is fire-and-forget; no persistence across process restarts.
- WebSocket detection removed (polling only); no reconnect watchdog.
