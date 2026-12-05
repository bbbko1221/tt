import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, Keypair } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

// Setup env BEFORE requiring modules that read config/jito at import time.
// Never commit a real/known key: generate a throwaway one per run.
import bs58 from "bs58";
delete process.env.PAPER_TRADE;
const TEST_KEYPAIR = Keypair.generate();
process.env.PRIVATE_KEY = bs58.encode(TEST_KEYPAIR.secretKey);
process.env.FEE_PAYER_PRIVATE_KEY = process.env.PRIVATE_KEY;
// Isolate all runtime state in a temp dir (no repo files written).
const TEST_DATA_DIR = fs.mkdtempSync(path.join(require("os").tmpdir(), "kobolt-test-"));
process.env.KOBOLT_DATA_DIR = TEST_DATA_DIR;
const authPath = path.join(TEST_DATA_DIR, "blockengine.json");
fs.writeFileSync(authPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
process.env.AUTH_KEYPAIR_PATH = authPath;

const { setRuntimeOverride } = require("../src/core/runtime");
const { executeCopyBuy, executeCopySell } = require("../src/copyManager");
const { decodeTradeEvents } = require("../src/signalEngine");
const { positionLedger } = require("../src/position-ledger");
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
	const dir = path.join(TEST_DATA_DIR, "copierKeypairs");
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
	try { fs.unlinkSync(path.join(TEST_DATA_DIR, "copierKeypairs", `${copier.pubkey}.json`)); } catch {}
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
	assert.equal(events[0].isBuy, true);
	assert.equal(events[0].mint, "7Qc8aXhbXgRkoyVJb1scVhGFVJiGGtZBU69kEevMpump");
	assert.equal(events[0].user, "HRD4TnseEVZhJsHQu2agPdNWSGBmQY5rtbHQTYhCteVq");
	assert.equal(events[0].creator, "4MUizXRtKDg2cNaLnVX4pfWaqhcMiYqh4BW7Gsggjzhe");
	assert.equal(events[0].solAmount, "2449382715");
	assert.equal(events[0].tokenAmount, "60162266929374");
	assert.equal(events[0].virtualSolReserves, "37446913562");
	assert.equal(events[0].virtualTokenReserves, "859616906656511");
});

const ENTRY_FILE = path.join(TEST_DATA_DIR, "entryPrices.json");
const BUY_TIME_FILE = path.join(TEST_DATA_DIR, "creatorBuyTimes.json");
async function waitFor(pred: () => boolean, timeoutMs = 1000) {
	const start = Date.now();
	while (!pred() && Date.now() - start < timeoutMs) {
		await new Promise((r) => setTimeout(r, 10));
	}
}

test("wiring: sell during in-flight buy (T+5, landing T+9) is replayed after landing", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	let releaseBuy!: () => void;
	const gate = new Promise<void>((r) => { releaseBuy = r; });
	let sendCount = 0;
	const ata = conn.ataFor(new PublicKey(copier.pubkey));
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => {
			sendCount++;
			if (sendCount === 1) {
				await gate;
				conn.setBalance(ata, 5_000_000);
			}
			return true;
		},
		confirmLanding: async () => true,
	});
	try {
		const buyPromise = executeCopyBuy(buySignal(1_000_000), copier, 1);
		await waitFor(() => sendCount === 1);
		const sellResult = await executeCopySell(sellSignal(1_000_005), copier);
		assert.equal(sellResult, "skipped"); // no balance yet, but buy is in flight
		releaseBuy();
		await buyPromise;
		assert.equal(sendCount, 2); // buy + replayed sell
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});

test("wiring: buy landing after the 12s window records entry via deferred check", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	let confirmCalls = 0;
	const ata = conn.ataFor(new PublicKey(copier.pubkey));
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => true,
		confirmLanding: async () => {
			confirmCalls++;
			if (confirmCalls === 1) return false; // initial 12s window fails
			conn.setBalance(ata, 2_000_000); // landed at +30s
			return true;
		},
		sleep: async () => {}, // skip the 30s wait
	});
	try {
		const result = await executeCopyBuy(buySignal(1_000_000), copier, 1);
		assert.equal(result, "failed");
		await new Promise((r) => setTimeout(r, 150));
		const entries = JSON.parse(fs.readFileSync(ENTRY_FILE, "utf8"));
		const times = JSON.parse(fs.readFileSync(BUY_TIME_FILE, "utf8"));
		const key = `${copier.pubkey}:${MINT.toBase58()}`;
		assert.ok(entries[key] > 0 && entries[key] < 100, `bad entry price ${entries[key]}`);
		assert.equal(times[key], 1_000_000); // creator's buy blockTime, not landing time
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});

test("wiring: paper buy → revalue → sell accumulates realized PnL in the ledger", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	const copierPk = new PublicKey(copier.pubkey);
	const creatorPk = new PublicKey(CREATOR.toBase58());
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => true,
		confirmLanding: async () => true,
	});
	process.env.PAPER_TRADE = "true";
	try {
		await executeCopyBuy(buySignal(1_000_000), copier, 1);
		const pos = positionLedger.getPosition(copierPk, creatorPk, MINT);
		assert.ok(pos, "paper buy must record a ledger position");
		// allocation 0.05 SOL, entry price 10 lamports/token => 5,000,000 raw tokens
		assert.equal(pos!.tokensHeld, 5_000_000n);

		// Curve price doubles (10 -> 20 lamports/token).
		// Unrealized = value 100,000,000 - exit fee 1,000,000 - basis 52,720,000
		//             = +46,280,000 (basis includes 2,720,000 entry fees: pump
		//             500k + tip 100k + priority 20k + ATA rent 2.1M).
		positionLedger.processEvent({
			mint: MINT.toBase58(),
			user: CREATOR.toBase58(),
			creator: CREATOR.toBase58(),
			isBuy: true,
			tokenAmount: "1000000",
			solAmount: "20000000",
			blockTime: 1_000_010,
			virtualSolReserves: "0",
			virtualTokenReserves: "0",
		});
		assert.equal(
			positionLedger.getPosition(copierPk, creatorPk, MINT)!.unrealizedLamports,
			46_280_000n,
		);

		// Paper sell: 5,000,000 raw tokens at 15 lamports/token = 75,000,000 gross.
		// Exit fee 1% => 74,250,000 net. Cost basis = 50,000,000 + 2,720,000 fees.
		const sell = { ...sellSignal(1_000_010), solAmount: "15000000" };
		const r = await executeCopySell(sell, copier);
		assert.equal(r, "executed");
		const sum = positionLedger.getCopierSummary(copierPk);
		assert.equal(sum.totalTrades, 1);
		assert.equal(sum.winningTrades, 1);
		// Net profit: 74,250,000 - 52,720,000 = +21,530,000 lamports
		assert.equal(sum.totalRealizedLamports, 21_530_000n);
		// Position closed
		assert.equal(positionLedger.getPosition(copierPk, creatorPk, MINT), undefined);
	} finally {
		delete process.env.PAPER_TRADE;
		setRuntimeOverride(null);
		removeCopier(copier);
	}
});

test("wiring: executeCopyBuy sends through sendDualPath", async () => {
	const conn = fakeConnection(0);
	const copier = makeCopier();
	let dual = 0;
	setRuntimeOverride({
		connection: conn,
		sendDualPath: async () => {
			dual++;
			return true;
		},
		confirmLanding: async () => true,
	});
	try {
		const r = await executeCopyBuy(buySignal(1_000_000), copier, 1);
		assert.equal(r, "executed");
		assert.equal(dual, 1);
	} finally {
		setRuntimeOverride(null);
		removeCopier(copier);
	}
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

test("wiring: early skip (already holds token) releases lock", async () => {
	const conn = fakeConnection(5_000_000); // already holds tokens
	const copier = makeCopier();
	let sendCount = 0;
	const ata = conn.ataFor(new PublicKey(copier.pubkey));
	setRuntimeOverride({
		connection: conn,
		sendBundle: async () => { sendCount++; return true; },
		confirmLanding: async () => true,
	});
	try {
		conn.setBalance(ata, 5_000_000);
		const first = await executeCopyBuy(buySignal(1_000_000), copier, 1);
		assert.equal(first, "skipped");
		assert.equal(sendCount, 0);
		conn.setBalance(ata, 0);
		const second = await executeCopyBuy(buySignal(1_000_001), copier, 1);
		assert.equal(second, "executed");
		assert.equal(sendCount, 1);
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
