import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import dotenv from "dotenv";

dotenv.config();

// PRIV KEY OF THE OPERATOR (main wallet - the one with the big portfolio)
export const wallet = Keypair.fromSecretKey(
  bs58.decode(process.env.PRIVATE_KEY || ""),
);

// PRIV KEY OF THE FEE PAYER (platform wallet paying for gas/tips)
export const payer = Keypair.fromSecretKey(
  bs58.decode(
    process.env.FEE_PAYER_PRIVATE_KEY || process.env.PRIVATE_KEY || "",
  ),
);

// ENTER YOUR RPC
export const rpc =
  process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

export const connection = new Connection(rpc, "confirmed");

export const PUMP_PROGRAM = new PublicKey(
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
);

export const RayLiqPoolv4 = new PublicKey(
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
);

export const global = new PublicKey(
  "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf",
);

export const mintAuthority = new PublicKey(
  "TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM",
);

export const MPL_TOKEN_METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
);

export const eventAuthority = new PublicKey(
  "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1",
);

export const feeRecipient = new PublicKey(
  "CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM",
);

export const JITO_BLOCK_ENGINE_URLS: string[] = (
  process.env.BLOCK_ENGINE_URLS || "frankfurt.mainnet.block-engine.jito.wtf"
)
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

export const JITO_AUTH_KEYPAIR_PATH = process.env.AUTH_KEYPAIR_PATH || "./blockengine.json";

export const JITO_TIP_LAMPORTS = Number(process.env.JITO_TIP_LAMPORTS || 100000);

// Compute budget / priority fee. The fee paid to the leader is
// ceil(COMPUTE_UNIT_LIMIT * PRIORITY_FEE_MICROLAMPORTS / 1e6) lamports.
export const COMPUTE_UNIT_LIMIT = Number(
  process.env.COMPUTE_UNIT_LIMIT || 200000,
);
export const PRIORITY_FEE_MICROLAMPORTS = Number(
  process.env.PRIORITY_FEE_MICROLAMPORTS || 100000,
);

// Buy instruction mode: token-amount `buy` (default) or `buy_exact_sol_in`.
export type BuyMode = "token_amount" | "exact_sol_in";
export const BUY_MODE: BuyMode =
  process.env.BUY_MODE === "exact_sol_in" ? "exact_sol_in" : "token_amount";

export const pollIntervalMs = Number(
  process.env.COPY_TRADE_POLL_INTERVAL_MS || 3000,
);

// WebSocket detection (falls back to polling when disabled or unavailable).
export const ENABLE_WS = process.env.ENABLE_WS === "true";
// Dual-path send: the SAME signed tx goes to Jito and the RPC pool (first wins).
export const ENABLE_DUAL_PATH = process.env.ENABLE_DUAL_PATH === "true";
export const DUAL_PATH_SEND_TIMEOUT_MS = Number(
  process.env.DUAL_PATH_SEND_TIMEOUT_MS || 8000,
);
export const SOLANA_WS_URL =
  process.env.SOLANA_WS_URL || rpc.replace(/^http/i, "ws");
export const COPY_TRADE_FALLBACK_POLL_MS = Number(
  process.env.COPY_TRADE_FALLBACK_POLL_MS || 15000,
);
export const WS_HEARTBEAT_MS = Number(
  process.env.WS_HEARTBEAT_MS || 60000,
);

export const PORT = Number(process.env.PORT || 3000);

// Jito tip accounts used for priority landing
export const TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
].map((pubkey) => new PublicKey(pubkey));

export function getRandomTipAccount(): PublicKey {
  return TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)];
}
