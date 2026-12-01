# Pump.fun Copy Trading Tool (Kobolt)

Professional Pump.fun copy-trading bot in TypeScript/Node.js. Copies trades from followed creators to multiple copiers, each with its own Jito bundle. Web UI + WhatsApp/Telegram bots. No paid APIs.

## Features

- **Creator discovery** : DexScreener trending + on-chain bonding curve reader → creator wallet. Multi-coin discovery scans all coins a creator has created or traded.
- **Trade detection** : polling (3s) + optional WebSocket. Decodes `TradeEvent` logs (covers buy/sell V2/V3/exact-in/routed). Instruction fallback for older txs.
- **Copy execution** : per-copier Jito bundle (never the dev bundle). Sizing by allocation SOL × creator ratio. Slippage protection. Token-2022 support.
- **Risk gate** (optional) : mint/freeze authority, holder concentration, curve depth, DexScreener liquidity.
- **AI gate** (optional) : OpenRouter free-tier model analyzes each signal (6 dimensions: reputation, fundamentals, volume, risks, timing, sizing).
- **Auto-sell** : stop-loss + take-profit (multiple) + partial take-profit. Entry price persisted per mint.
- **Paper trading** : simulate without on-chain txs.
- **Bots** : WhatsApp (Twilio) + Telegram (long-polling), FR.

## Setup

```bash
npm install
cp .env.example .env
# Fill .env with your keys
# Create blockengine.json (64-byte keypair JSON array) if not in paper mode
npm run typecheck
npm start
```

## Environment variables

See `.env.example`. Key ones:

- `SOLANA_RPC_URL` — dedicated RPC strongly recommended (public throttles at ~10 req/s)
- `PRIVATE_KEY` — operator wallet (bs58)
- `FEE_PAYER_PRIVATE_KEY` — fee payer (bs58)
- `AUTH_KEYPAIR_PATH` — Jito auth keypair (64 bytes JSON)
- `PAPER_TRADE=true` — simulate first
- `API_AUTH_TOKEN` — Bearer token for API (recommended in production)
- `BIND_HOST=127.0.0.1` — bind address

## API

| Route | Method | Description |
|---|---|---|
| `/api/health` | GET | Engine state |
| `/api/creators` | GET/POST | List / add creator |
| `/api/creators/refresh` | POST | Pull DexScreener top creators |
| `/api/creators/:pubkey/discover` | POST | Discover all coins of a creator |
| `/api/signals` | GET | List signals |
| `/api/signals/:sig/approve` | POST | Approve + execute |
| `/api/copiers` | GET/POST | List / add copier |
| `/api/copiers/:pk/big` | POST | Toggle big wallet |
| `/api/copiers/:pk/toggle` | POST | Toggle active |
| `/api/copiers/:pk/unfollow` | POST | Remove creator from copier |
| `/api/autosell` | GET/POST | Auto-sell policy |
| `/api/autosell/run` | POST | Manual run |
| `/api/backtest` | POST | Simulation |
| `/api/whatsapp/webhook` | POST | Twilio webhook |
| `/api/engine/start` `/stop` | POST | Engine control |

## Security notes

- API binds to 127.0.0.1 by default. Set `BIND_HOST=0.0.0.0` only if needed.
- Set `API_AUTH_TOKEN` to require Bearer auth on all `/api/*` routes.
- Twilio webhook verifies `X-Twilio-Signature` if `TWILIO_AUTH_TOKEN` is set.
- Telegram bot only responds to chat IDs in `TELEGRAM_ALLOWED_CHAT_IDS` (if set).
- `.env`, `blockengine.json`, `src/data/` are gitignored.

## License

ISC
