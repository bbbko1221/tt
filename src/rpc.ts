import axios from "axios";
import { rpc } from "./config";

/**
 * Parse a comma-separated RPC list, normalize ws(s) URLs to http(s), trim, and
 * dedupe. Pure so it can be tested without network.
 */
export function parseRpcEndpoints(raw: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of raw.split(",")) {
		const endpoint = part.trim().replace(/^ws(s?):/i, "http$1:");
		if (!endpoint || seen.has(endpoint)) continue;
		seen.add(endpoint);
		out.push(endpoint);
	}
	return out;
}

// Ordered pool: SOLANA_RPC_URLS if it parses to a non-empty list, else
// SOLANA_RPC_URL. A whitespace-only list must not disable RPC entirely.
const parsedPool = parseRpcEndpoints(process.env.SOLANA_RPC_URLS || "");
export const rpcEndpoints =
	parsedPool.length > 0 ? parsedPool : parseRpcEndpoints(rpc);
let currentEndpoint = 0;

export class RpcRateLimitError extends Error {
	readonly retryAfterMs: number;

	constructor(message: string, retryAfterMs = 5000) {
		super(message);
		this.name = "RpcRateLimitError";
		this.retryAfterMs = retryAfterMs;
	}
}

async function requestOne<T>(
	endpoint: string,
	method: string,
	params: any[],
): Promise<T> {
	let data: any;
	try {
		const res = await axios.post(
			endpoint,
			{ jsonrpc: "2.0", id: 1, method, params },
			{ timeout: 20000 },
		);
		data = res.data;
	} catch (e: any) {
		if (e?.response?.status === 429) {
			const retryAfter = Number(e.response.headers?.["retry-after"] ?? 5);
			throw new RpcRateLimitError(
				`RPC ${method} rate limited`,
				Math.max(1, retryAfter) * 1000,
			);
		}
		throw e;
	}
	if (data?.error) {
		const code = data.error.code;
		const message = String(data.error.message ?? "");
		// Some providers return HTTP 200 with a JSON-RPC 429 body.
		if (code === 429 || /too many requests|rate limit/i.test(message)) {
			throw new RpcRateLimitError(`RPC ${method} rate limited`, 5000);
		}
		const err: any = new Error(
			`RPC ${method} failed: ${message || JSON.stringify(data.error)}`,
		);
		err.rpcError = data.error;
		throw err;
	}
	return data.result as T;
}

/**
 * Try the current endpoint first; on failure rotate through the pool. Only when
 * every endpoint fails does the last error propagate (a rate-limit error if the
 * final failure was 429, so callers can still back off).
 */
export async function rpcRequest<T = any>(
	method: string,
	params: any[],
): Promise<T> {
	if (rpcEndpoints.length === 0) {
		throw new Error("No RPC endpoints configured");
	}
	let lastErr: any;
	for (let i = 0; i < rpcEndpoints.length; i++) {
		const idx = (currentEndpoint + i) % rpcEndpoints.length;
		try {
			const result = await requestOne<T>(rpcEndpoints[idx], method, params);
			// A lagging node may return null for a just-landed tx; try another
			// endpoint before declaring TX_NOT_FOUND.
			if (
				method === "getTransaction" &&
				result == null &&
				rpcEndpoints.length > 1 &&
				i < rpcEndpoints.length - 1
			) {
				lastErr = new Error("getTransaction returned null");
				continue;
			}
			currentEndpoint = idx;
			return result;
		} catch (e) {
			lastErr = e;
		}
	}
	throw lastErr;
}

/** Send the same signed transaction through the RPC pool (first accept wins). */
export async function sendRawTransactionToPool(
	base64Tx: string,
): Promise<string> {
	return rpcRequest<string>("sendTransaction", [
		base64Tx,
		{ encoding: "base64", skipPreflight: true, maxRetries: 3 },
	]);
}

// Fetch a transaction as raw JSON with full v0/v1 support.
// We bypass @solana/web3.js here: version 1.87.6 cannot parse
// version-1 transactions (superstruct only accepts legacy|0), and its
// "jsonParsed" decoding also breaks on current RPC inner instructions.
export async function fetchTransactionJson(
	signature: string,
): Promise<any | null> {
	try {
		return await rpcRequest("getTransaction", [
			signature,
			{
				encoding: "json",
				maxSupportedTransactionVersion: 1,
				commitment: "confirmed",
			},
		]);
	} catch (e: any) {
		const msg = String(e?.message ?? "");
		if (
			msg.includes("maxSupportedTransactionVersion") ||
			msg.includes("Transaction version")
		) {
			// Older RPC nodes only accept version 0.
			return await rpcRequest("getTransaction", [
				signature,
				{
					encoding: "json",
					maxSupportedTransactionVersion: 0,
					commitment: "confirmed",
				},
			]);
		}
		throw e;
	}
}