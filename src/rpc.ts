import axios from "axios";
import { rpc } from "./config";

// RPC endpoints are usually https, but accept a ws(s) URL and convert it.
const httpRpc = rpc.replace(/^ws(s?):/i, "http$1:");

export class RpcRateLimitError extends Error {
	readonly retryAfterMs: number;

	constructor(message: string, retryAfterMs = 5000) {
		super(message);
		this.name = "RpcRateLimitError";
		this.retryAfterMs = retryAfterMs;
	}
}

export async function rpcRequest<T = any>(
	method: string,
	params: any[],
): Promise<T> {
	let data: any;
	try {
		const res = await axios.post(
			httpRpc,
			{ jsonrpc: "2.0", id: 1, method, params },
			{ timeout: 20000 },
		);
		data = res.data;
	} catch (e: any) {
		if (e?.response?.status === 429) {
			const retryAfter = Number(
				e.response.headers?.["retry-after"] ?? 5,
			);
			throw new RpcRateLimitError(
				`RPC ${method} rate limited`,
				Math.max(1, retryAfter) * 1000,
			);
		}
		throw e;
	}
	if (data?.error) {
		const err: any = new Error(
			`RPC ${method} failed: ${data.error.message ?? JSON.stringify(data.error)}`,
		);
		err.rpcError = data.error;
		throw err;
	}
	return data.result as T;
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
