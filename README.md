# Pump.fun CopyTrade

Professional **copy trading** tool for **Pump.fun**.

- 🚨 **Copy trades** from tracked creators / traders on Pump.fun
- 👥 **Multiple copiers** can follow the same creator / signal
- 📈 Real-time signal detection (buy / sell) from creator wallets
- ⚡ Per-copier copy execution through Jito bundles (priority landing)
- 🖥️ Web **UI** dashboard (créateurs / signaux / copieurs / auto-vente / backtest / WhatsApp)
- 💬 **WhatsApp bridge** (Twilio) for remote operation
- 🐋 **BIG wallets** cascade exits + cap-based auto-sell

> Jito bundles are used **per copier** (each copy is its own bundle with its own tip).
> There is **no "bundle 0" / dev bundle** here: copy trading never reuses the token
> deployer's bundle.

## Features

1. **Creator discovery** — free public DexScreener endpoints (`token-boosts/top/v1`,
   `token-profiles/latest/v1`) surface trending Pump.fun tokens; the creator wallet is
   read **on-chain** from the bonding curve account (`creator` field at offset 49), and the
   token is attached to that creator as a tracked mint. Manual add is also supported.
2. **Signal engine** — polls Pump.fun bonding curves (`getSignaturesForAddress`) and detects
   buys / sells executed by tracked creator wallets (anchor discriminator decoded).
3. **Copy execution** — when a signal triggers, all **active copiers following the creator**
   copy the trade (buy → buy, sell → sell) through the Pump.fun program + a Jito bundle.
4. **Copier management** — add / remove / activate / sort / set allocation per copier.
   Copiers without an explicit pubkey get a **freshly generated wallet keypair**.
5. **BIG wallets** — copiers flagged `big` (plus the operator wallet) form the big-wallet set:
   when one of them sells, every BIG copier exits too (cascade).
6. **Auto-sell (sizing)** — sell a % of the position and/or sell when price reaches a multiple
   of the entry price (`sellAtMultiple`, cap breach exit).
7. **Web dashboard** — manage creators, signals, copiers, auto-sell, backtest, WhatsApp.
8. **WhatsApp bridge** — Twilio webhook (inbound commands) + outbound signal alerts.

## Setup

```bash
npm install
cp .env.example .env   # then fill in your keys
npm start
```

Server: http://localhost:3000

### Jito auth keypair

The Jito client reads a keypair file at boot (`AUTH_KEYPAIR_PATH`, default `./blockengine.json`).
Create it from a Jito block-engine account keypair as a JSON array of 64 bytes:

```bash
node -e "const {Keypair}=require('@solana/web3.js'); console.log(JSON.stringify(Array.from(Keypair.generate().secretKey)))" > blockengine.json
```

A missing/invalid file now fails with an explicit error message.

### Dependency pins (important)

`jito-ts@3.0.1` + `@solana/web3.js` are sensitive to `rpc-websockets` versions. The working
combination is pinned in `package.json`:

- `@solana/web3.js` **1.87.6**
- `@solana/spl-token` **0.3.7**
- `rpc-websockets` **7.5.1**

Do not bump these without re-running the smoke checks (`npx tsc --noEmit` + a runtime import
of `src/server.ts`), otherwise `rpc-websockets/dist/lib/client` fails to resolve.

## Environment variables

```
# A dedicated RPC is strongly recommended: the public endpoint is rate-limited
# (~10 getTransaction/s) and will throttle the polling engine.
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
PRIVATE_KEY=...                 # operator wallet (the one with the big portfolio)
FEE_PAYER_PRIVATE_KEY=...       # platform fee payer
BLOCK_ENGINE_URLS=frankfurt.mainnet.block-engine.jito.wtf
AUTH_KEYPAIR_PATH=./blockengine.json
JITO_TIP_LAMPORTS=100000
DEXSCREENER_API_URL=https://api.dexscreener.com
COPY_TRADE_POLL_INTERVAL_MS=3000
COPY_TRADE_REQUIRE_MANUAL_APPROVAL=true
PORT=3000

# WhatsApp (Twilio sandbox is free) - optional
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
```

## API

- `GET /api/health`
- `GET /api/creators` — tracked creators (fast, from local store)
- `POST /api/creators` — add a creator manually: `{ pubkey, mint? }`
- `POST /api/creators/refresh` — discover creators from DexScreener + on-chain creator field
- `GET /api/signals`
- `POST /api/signals/:signature/approve` — approve a `pending_approval` signal and copy it
- `POST /api/signals/:signature/execute`
- `GET /api/copiers?sort=created|allocation|creators|active`
- `POST /api/copiers` — `{ pubkey?, allocationSol, creators, phone?, big? }` (pubkey omitted → new wallet)
- `POST /api/copiers/:pubkey/toggle`
- `POST /api/copiers/:pubkey/big` — `{ big: true|false }`
- `POST /api/copiers/:pubkey/unfollow`
- `POST /api/engine/start` / `POST /api/engine/stop`
- `GET /api/autosell` / `POST /api/autosell` — `{ enabled, sellPercent, sellAtMultiple }`
- `POST /api/autosell/run`
- `POST /api/backtest` — `{ signals: [...] }` → steps + final positions (no on-chain execution)
- `POST /api/whatsapp` — simulate a bot command (used by the web UI chat)
- `POST /api/whatsapp/webhook` — Twilio WhatsApp inbound webhook (TwiML reply)

## Safety notes

- Max sell size per copy: **25% of supply** (anti front-running protection).
- Copier copies are skipped if the copier already holds the mint (buy).
- Only **active** copiers with the creator in their `creators` list copy.
- **Manual approval**: set `COPY_TRADE_REQUIRE_MANUAL_APPROVAL=true` (default) — every signal
  must be approved (`POST /api/signals/:signature/approve`) before copies are executed.
- Big-wallet cascade only triggers on **sells** from a BIG wallet / the operator wallet.

## Auto-Sell (Sizing)

- `GET /api/autosell` → current policy (`enabled`, `sellPercent`, `sellAtMultiple`).
- `POST /api/autosell` → set policy (`{ enabled, sellPercent, sellAtMultiple }`).
- `POST /api/autosell/run` → run once: sells `sellPercent` of each holding, or 100% when
  `priceUsd >= entryPrice * sellAtMultiple` (when `sellAtMultiple > 0`).

## Backtest

- `POST /api/backtest` → simulates a signal sequence through the copy logic (buy/sell
  application, positions, policy) and returns `steps` + `finalPositions`.
- The web UI has a **Backtest** panel: paste a JSON array of signals and run it.

## WhatsApp bridge (Twilio)

1. Create a free Twilio account + WhatsApp Sandbox.
2. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM`.
3. In Twilio Sandbox settings, set **"When a message comes in"** to
   `https://<your-host>/api/whatsapp/webhook` (method `POST`).
4. Commands: `/start`, `/stop`, `/signals`, `/copiers`, `follow <creatorPubkey> [alloc]`,
   `unfollow <creatorPubkey>`, `/help`.
5. When a copy executes, the copier's `phone` (if set) receives a signal alert.

## Verification

```bash
npx tsc --noEmit                          # type-check
node --check <extracted UI script>        # inline UI JS syntax
```

The backtest can be exercised without any on-chain funds (pure simulation).
