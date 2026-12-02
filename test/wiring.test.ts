import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, Keypair } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

// Setup env BEFORE requiring modules that read config/jito at import time.
delete process.env.PAPER_TRADE;
process.env.PRIVATE_KEY =
	"5MM4nsyycuC5yLqjb2yzGux7zAYT2AhXA64XDzsMRFDsJwZpetrTWHE6LaQBYT5uEqYL8qvQHSL9dK6Bv2ov1ipq";
process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
// jito.ts throws at import without a keypair; provide a dummy one.
{
	const authPath = path.join(__dirname, "..", "blockengine.json");
	if (!fs.existsSync(authPath)) {
		fs.writeFileSync(authPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
	}
}

const { setRuntimeOverride } = require("../src/core/runtime");
const { executeCopyBuy, executeCopySell } = require("../src/copyManager");
const { decodeTradeEvents } = require("../src/signalEngine");
const { TOKEN_PROGRAM_ID } = require("@solana/spl-token");

const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const GLOBAL_PDA = PublicKey.findProgramAddressSync([Buffer.from("global")], PUMP)[0];
const MINT = new PublicKey("7Qc8aXhbXgRkoyVJb1scVhGFVJiGGtZBU69kEevMpump");
const CURVE_PDA = PublicKey.findProgramAddressSync(
	[Buffer.from("bonding-curve"), MINT.toBuffer()],
	PUMP,
)[0];
const CREATOR = Keypair.generate().publicKey;

function makeCurve() {
	const b = Buffer.alloc(220);
	b.writeBigUInt64LE(1_000_000_000n, 8); // virtual tokens
	b.writeBigUInt64LE(30_000_000_000n, 16); // virtual SOL
	b.writeBigUInt64LE(500_000_000n, 24); // real tokens
	b.writeBigUInt64LE(1_000_000_000n, 32); // real SOL
	b[48] = 0; // not complete
	CREATOR.toBuffer().copy(b, 49);
	return b;
}
function makeGlobal() {
	const b = Buffer.alloc(1100);
	for (let i = 41; i < 73; i++) b[i] = 1; // fee recipient (non-default)
	for (let i = 162; i < 386; i++) b[i] = 2; // fee recipients
	for (let i = 741; i < 997; i++) b[i] = 3; // buyback recipients
	return b;
}

function fakeConnection(initialBalance = 0) {
	const balances = new Map<string, number>([[MINT.toBase58(), initialBalance]]);
	return {
		getAccountInfo: async (pk: PublicKey) => {
			const k = pk.toBase58();
			if (k === GLOBAL_PDA.toBase58()) return { data: makeGlobal(), owner: PUMP };
			if (k === CURVE_PDA.toBase58()) return { data: makeCurve(), owner: PUMP };
			if (k === MINT.toBase58()) return { data: Buffer.alloc(82), owner: TOKEN_PROGRAM_ID };
			return null;
		},
		getTokenAccountBalance: async (ata: PublicKey) => ({
			value: { amount: String(balances.get(ata.toBase58()) ?? 0) },
		}),
		getBalance: async () => 10_000_000_000,
		getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111" }),
		getSignatureStatuses: async () => ({ value: [null] }),
		simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
		setBalance: (ata: PublicKey, v: number) => balances.set(ata.toBase58(), v),
		ataFor: (owner: PublicKey) => {
			const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
			return getAssociatedTokenAddressSync(MINT, owner, true, TOKEN_PROGRAM_ID);
		},
	};
}

function makeCopier() {
	const kp = Keypair.generate();
	const dir = path.join(__dirname, "..", "src", "data", "copierKeypairs");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${kp.publicKey.toBase58()}.json`), JSON.stringify(Array.from(kp.secretKey)));
	return {
		pubkey: kp.publicKey.toBase58(),
		allocationSol: 0.05,
		active: true,
		creators: [CREATOR.toBase58()],
		createdAt: Date.now(),
	};
}
function removeCopier(copier: any) {
	try { fs.unlinkSync(path.join(__dirname, "..", "src", "data", "copierKeypairs", `${copier.pubkey}.json`)); } catch {}
}

const buySignal = (ts: number) => ({
	signature: `buy-${ts}`,
	creatorPubkey: CREATOR.toBase58(),
	mint: MINT.toBase58(),
	side: "buy" as const,
	tokenAmount: "1000000",
	solAmount: "10000000",
	timestamp: ts,
	status: "approved" as const,
});
const sellSignal = (ts: number) => ({
	...buySignal(ts),
	signature: `sell-${ts}`,
	side: "sell" as const,
});

test("fixture: real pump.fun TradeEvent log decodes with correct fields", () => {
	const fx = require("./fixtures/trade-event.json");
	const events = decodeTradeEvents({
		meta: { logMessages: [`Program data: ${fx.base64}`] },
		blockTime: fx.blockTime,
	});
	assert.equal(events.length, 1);
	assert.equal(events[0].isBuy, fx.isBuy);
	assert.ok(BigInt(events[0].solAmount) > 0n);
	assert.ok(BigInt(events[0].tokenAmount) > 0n);
	assert.ok(events[0].mint.length > 30);
	assert.ok(events[0].user.length > 30);
});

test("wiring: buy executes through a simulated connection", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	let sendCount = 0;
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => { sendCount++; return true; },
		confirmLanding: async () => true,
	});
	try {
		const result = await executeCopyBuy(buySignal(1_000_000), copier, 1);
		assert.equal(result, "executed");
		assert.equal(sendCount, 1);
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});

test("wiring: zero-balance sell without a buy in flight is skipped, not remembered", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => true,
		confirmLanding: async () => true,
	});
	const { hasPendingSellSince } = require("../src/core/pendingSells");
	try {
		const result = await executeCopySell(sellSignal(1_000_005), copier);
		assert.equal(result, "skipped");
		assert.equal(hasPendingSellSince(copier.pubkey, MINT.toBase58(), 1_000_000, 1_000_010), false);
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});

test("wiring: early skip releases lock so a second buy call can execute", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	let sendCount = 0;
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => { sendCount++; return true; },
		confirmLanding: async () => true,
	});
	try {
		// First call: simulate a pre-send failure by making getLatestBlockhash throw.
		const original = conn.getLatestBlockhash;
		conn.getLatestBlockhash = async () => { throw new Error("RPC hiccup"); };
		await assert.rejects(() => executeCopyBuy(buySignal(1_000_000), copier, 1));
		conn.getLatestBlockhash = original;
		const second = await executeCopyBuy(buySignal(1_000_001), copier, 1);
		assert.equal(second, "executed");
		assert.equal(sendCount, 1);
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});
