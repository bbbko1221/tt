# 🔍 Analyse des sources communautaires — Copy Trading Pump.fun

Date: 2026-11-30
Contexte: Outil de copy trading Pump.fun (copieurs qui suivent les créateurs les plus suivis).

## 1. Où se trouvent les traders / créateurs meme coins

### Reddit
- **r/pumpfun** (4.6K membres, créé mars 2024) — communauté principale.
  - Sujets clés: copy trading on Pump.fun (« makes way more sense when you treat it as a discovery tool »), top picks 2026, « Does anybody really make money with trading memecoin? » (3 profils de traders: farming de followers via copy trading, early entry de runners, p&d), rug-check en 10s, trenching, analyse de 100 tokens perdus.
  - Indicateurs utiles: stats traders sur Pump.fun (nombre d'appels, fréquence 1.5x/2x, perf mediane, durée des moves) → différencier callers répétables vs runners.
- **r/solana** — copy trading wallet bot pour pump.fun, outils/bots, comment percevoir les gains.
- **r/MemecoinSeason** — meilleurs groupes Telegram pour le trading Solana memecoins.
- **r/CryptoBanter** — pump.fun guide 2026.

### Discord
- **PumpFun Whales** (~whales, wallet tracker, twitter tracker, trending scanner).
- **Pump.fun Alpha Calls 🪖** — daily free 100x calls, tools gratuits.
- **Pump Fun Black Community** — traders à haute conviction.
- **MEME Coin Trenches** — new launches / alpha.
- **Liquidity Church** — apprendre à trader, free.
- **Zero Hour** — wallet bundles haute volatilité pour launches pump.fun.

### Telegram
- **Bullish's Bangers** (BullishTBH) — calls ultra-qualifiés, 1193% de profit sur un call, 130x sur « The Cult of 286 », 50 SOL profit.
- **Manifesting Riches** (Rachel Wolchin) — early gems / micro caps.
- **Batman's Gems** — high volume action.
- **SuperX Memecoin Copy Trading (~5.6K)** — copy trading via bot Telegram (suivre wallets).
- **MemeCoin Whale Pumps (~151K)** — suivre whales + crowd sur Solana.
- **Crypto Pumps Island (~78K)** — signals rapides.
- **DexTools Pumps / VIP Solana Pumps / FOMO PUMPS** — signals d'entrée.

### Plateformes / Apps
- **Pump.fun lui-même**: Callouts (récompenses: 33M$ vers ~55K callers depuis août, 7.95M en callout earnings), Squads, Movers / Most Holders, futures (Hyperliquid).
- **X/Twitter**: wallets suivis (ex: Jack Duval), callers.

## 2. Insights clés tirés de la communaute

1. **Copy trading = 3 profils de reussite** (r/pumpfun): farming de followers (short hold, low liq), early entry de runner (single position), p&d. Le 2e est le seul « plausible ».
2. **Copy trading = outil de discovery** avant d'être outil de copy: mieux vaut traiter la copie comme un moyen de découvrir des traders.
3. **Volume = infrastructure de lancement**: 87% des tokens perdus avaient 0 volume dans la 1h; 92% des survivants avaient une plan de volume (jump street / volume velocity).
4. **Fees**: 0.45% platform + pool fees (1.25% bonding curve pour tokens neufs) — impact sur les petits trades.
5. **La reine des callers**: Jack Duval — wallet qui a acheté 4.32% d'une coin 18s avant, suivi par TOUS.

## 3. Implications pour l'outil

- Suivre les **callers** (via Callouts / leaderboards / Telegram / DexTools) comme « créateurs ».
- Ajouter les **whales** comme sources de copy (modèle PumpFun Whales).
- Agréger les **signaux communautaires** (Telegram/Discord/RSS) pour la discovery de nouvelles metas.
- Suivre le volume velocity pour éviter les launches morts.

## 4. Etat actuel du projet (kobolt/pumpfun-copytrade)
- Signal engine: top creators → signaux buys/sells → copiers actifs → copies.
- Copieurs: add/sort/toggle/unfollow.
- Acceptation manuelle des signaux.
- UI + API + WhatsApp bridge.
