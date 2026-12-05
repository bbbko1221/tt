import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

// config.ts requires a valid keypair at import time.
if (!process.env.PRIVATE_KEY) {
  process.env.PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey);
  process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
}
const { parseRpcEndpoints } = require("../src/rpc");

test("rpc-pool: splits, trims, and dedupes endpoints", () => {
  assert.deepEqual(parseRpcEndpoints("https://a, https://b ,https://a"), [
    "https://a",
    "https://b",
  ]);
});

test("rpc-pool: normalizes ws/wss to http/https", () => {
  assert.deepEqual(parseRpcEndpoints("ws://a,wss://b"), [
    "http://a",
    "https://b",
  ]);
});

test("rpc-pool: skips empty parts", () => {
  assert.deepEqual(parseRpcEndpoints(" , https://a , "), ["https://a"]);
});

test("rpc-pool: empty input yields no endpoints", () => {
  assert.deepEqual(parseRpcEndpoints(""), []);
});