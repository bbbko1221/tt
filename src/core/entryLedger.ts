/**
 * Pure entry ledger: per-(copier, mint) entry price, timestamp and partial-take state.
 * Persisted to JSON under the runtime data dir. No RPC / Jito / config imports.
 */
import * as fs from "fs";
import * as path from "path";
import { shouldClearEntry, isSellBeforeAnyEntryPure } from "./signalGuards";

const DATA_DIR = path.join(__dirname, "..", "data");
const ENTRY_FILE = path.join(DATA_DIR, "entryPrices.json");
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
const entryTimestamps: Record<string, number> = load(TS_FILE, {});
const partialTaken: Set<string> = new Set(load(PARTIAL_FILE, [] as string[]));

export function entryKey(copierPubkey: string, mint: string): string {
	return `${copierPubkey}:${mint}`;
}

export function getEntryPrice(key: string): number | undefined {
	return entryPrices[key];
}

export function getEntryTimestamp(key: string): number | undefined {
	return entryTimestamps[key];
}

export function hasEntry(key: string): boolean {
	return (entryPrices[key] ?? 0) > 0;
}

export function recordEntry(key: string, priceLamportsPerToken: number, entryBlockTimeMs?: number): void {
	if (priceLamportsPerToken > 0 && !entryPrices[key]) {
		entryPrices[key] = priceLamportsPerToken;
		// Prefer the creator's buy blockTime (signal.timestamp) over Date.now().
		// Otherwise a creator sell between their buy and our landing gets
		// mistaken for "before entry" and is filtered.
		entryTimestamps[key] = entryBlockTimeMs && entryBlockTimeMs > 0 ? entryBlockTimeMs : Date.now();
		save(ENTRY_FILE, entryPrices);
		save(TS_FILE, entryTimestamps);
	}
}

/** Clear entry unless recorded within the grace window (RPC lag protection). */
export function clearEntry(copierPubkey: string, mint: string, now = Date.now(), graceMs?: number): boolean {
	const key = entryKey(copierPubkey, mint);
	if (!shouldClearEntry(now, entryTimestamps[key], graceMs)) return false;
	delete entryPrices[key];
	delete entryTimestamps[key];
	partialTaken.delete(key);
	save(ENTRY_FILE, entryPrices);
	save(TS_FILE, entryTimestamps);
	save(PARTIAL_FILE, [...partialTaken]);
	return true;
}

/** Force-clear (used after a confirmed full exit). */
export function forceClearEntry(copierPubkey: string, mint: string): void {
	const key = entryKey(copierPubkey, mint);
	delete entryPrices[key];
	delete entryTimestamps[key];
	partialTaken.delete(key);
	save(ENTRY_FILE, entryPrices);
	save(TS_FILE, entryTimestamps);
	save(PARTIAL_FILE, [...partialTaken]);
}

export function markPartialTaken(key: string): void {
	partialTaken.add(key);
	save(PARTIAL_FILE, [...partialTaken]);
}

export function isPartialTaken(key: string): boolean {
	return partialTaken.has(key);
}

/** A creator sell predating every known copier entry is not an exit signal. */
export function isSellBeforeAnyEntry(mint: string, sellBlockTimeMs: number): boolean {
	const entries = Object.entries(entryTimestamps)
		.filter(([k]) => k.endsWith(`:${mint}`))
		.map(([, v]) => v);
	return isSellBeforeAnyEntryPure(sellBlockTimeMs, entries);
}
