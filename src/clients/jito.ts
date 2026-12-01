import { Keypair } from "@solana/web3.js";
import { JITO_BLOCK_ENGINE_URLS, JITO_AUTH_KEYPAIR_PATH } from "../config";
import { geyserClient as jitoGeyserClient } from "jito-ts";
import {
	SearcherClient,
	searcherClient as jitoSearcherClient,
} from "jito-ts/dist/sdk/block-engine/searcher.js";
import * as fs from "fs";

const BLOCK_ENGINE_URLS = JITO_BLOCK_ENGINE_URLS;
const AUTH_KEYPAIR_PATH = JITO_AUTH_KEYPAIR_PATH;

const GEYSER_URL = "mainnet.rpc.jito.wtf";
const GEYSER_ACCESS_TOKEN = "00000000-0000-0000-0000-000000000000";

let decodedKey: Uint8Array;
try {
	decodedKey = new Uint8Array(
		JSON.parse(fs.readFileSync(AUTH_KEYPAIR_PATH).toString()) as number[],
	);
} catch (e) {
	throw new Error(
		`[jito] Auth keypair file not found or invalid at ${AUTH_KEYPAIR_PATH}. Create it with a JSON array of 64 bytes (Keypair.secretKey) from a Jito block engine account.`,
	);
}
const keypair = Keypair.fromSecretKey(decodedKey);

export const privateKey = keypair;

const searcherClients: SearcherClient[] = [];

for (const url of BLOCK_ENGINE_URLS) {
	const client = jitoSearcherClient(url, keypair, {
		"grpc.keepalive_timeout_ms": 4000,
	});
	searcherClients.push(client);
}

const geyserClient = jitoGeyserClient(GEYSER_URL, GEYSER_ACCESS_TOKEN, {
	"grpc.keepalive_timeout_ms": 4000,
});

// all bundles sent get automatically forwarded to the other regions.
// assuming the first block engine in the array is the closest one
const searcherClient = searcherClients[0];

export { searcherClient, searcherClients, geyserClient };
