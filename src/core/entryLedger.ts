/**
 * Pure entry ledger: per-(copier, mint) entry price, creator buy time,
 * record time and partial-take state. No RPC / Jito / config imports.
 */
import * as fs from "fs";
import * as path from "path";
import { shouldClearEntry, isSellBeforeAnyEntryPure } from "./signalGuards";

const DATA_DIR = process.env.KOBOLT_DATA_DIR || path.join(__dirname, "..", "data");
const ENTRY_FILE = path.join(DATA_DIR, "entryPrices.json");
const BUY_TIME_FILE = path.join(DATA_DIR, "creatorBuyTimes.json");
const TS_FILE = path.join(DATA_DIR, "entryTimestamps.json");
const PARTIAL_FILE = path.join(DATA_DIR, "partialTaken.json");

function load<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return fallback;
	}
}
function save(file: string, data: any) {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(data, null, 2));
	} catch {}
}

const entryPrices: Record<string, number> = load(ENTRY_FILE, {});
/** blockTime of the creator's buy we copied (sell coincidence filter). */
const creatorBuyTimes: Record<string, number> = load(BUY_TIME_FILE, {});
/** Date.now() when WE recorded the entry (RPC-lag grace window). */
const recordedAt: Record<string, number> = load(TS_FILE, {});
const partialTaken: Set<string> = new Set(load(PARTIAL_FILE, [] as string[]));

export function entryKey(copierPubkey: string, mint: string): string {
	return `${copierPubkey}:${mint}`;
}

export function getEntryPrice(key: string): number | undefined {
	return entryPrices[key];
}

export function getRecordedAt(key: string): number | undefined {
	return recordedAt[key];
}

export function hasEntry(key: string): boolean {
	return (entryPrices[key] ?? 0) > 0;
}

export function recordEntry(key: string, priceLamportsPerToken: number, creatorBuyTimeMs?: number): void {
	if (priceLamportsPerToken > 0 && !entryPrices[key]) {
		entryPrices[key] = priceLamportsPerToken;
		creatorBuyTimes[key] = creatorBuyTimeMs && creatorBuyTimeMs > 0 ? creatorBuyTimeMs : Date.now();
		recordedAt[key] = Date.now();
		save(ENTRY_FILE, entryPrices);
		save(BUY_TIME_FILE, creatorBuyTimes);
		save(TS_FILE, recordedAt);
	}
}

/** Clear entry unless recorded within the grace window (RPC lag protection). */
export function clearEntry(copierPubkey: string, mint: string, now = Date.now(), graceMs?: number): boolean {
	const key = entryKey(copierPubkey, mint);
	if (!shouldClearEntry(now, recordedAt[key], graceMs)) return false;
	return forceClearEntryBool(copierPubkey, mint);
}

/** Force-clear (used after a confirmed full exit). */
export function forceClearEntry(copierPubkey: string, mint: string): void {
	forceClearEntryBool(copierPubkey, mint);
}
function forceClearEntryBool(copierPubkey: string, mint: string): boolean {
	const key = entryKey(copierPubkey, mint);
	delete entryPrices[key];
	delete creatorBuyTimes[key];
	delete recordedAt[key];
	partialTaken.delete(key);
	save(ENTRY_FILE, entryPrices);
	save(BUY_TIME_FILE, creatorBuyTimes);
	save(TS_FILE, recordedAt);
	save(PARTIAL_FILE, [...partialTaken]);
	return true;
}

export function markPartialTaken(key: string): void {
	partialTaken.add(key);
	save(PARTIAL_FILE, [...partialTaken]);
}

export function isPartialTaken(key: string): boolean {
	return partialTaken.has(key);
}

/** A creator sell predating any known copier entry is not an exit signal. */
export function isSellBeforeAnyEntry(mint: string, sellBlockTimeMs: number): boolean {
	const entries = Object.entries(creatorBuyTimes)
		.filter(([k]) => k.endsWith(`:${mint}`))
		.map(([, v]) => v);
	return isSellBeforeAnyEntryPure(sellBlockTimeMs, entries);
}
