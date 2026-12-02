import * as fs from "fs";
import * as path from "path";
import { TrackedCreator, TradeSignal, Copier } from "./types";

const DATA_DIR = process.env.KOBOLT_DATA_DIR || path.join(__dirname, "data");
const CREATORS_FILE = path.join(DATA_DIR, "creators.json");
const COPIERS_FILE = path.join(DATA_DIR, "copiers.json");
const SIGNALS_FILE = path.join(DATA_DIR, "signals.json");

function readJson<T>(filePath: string, fallback: T): T {
	try {
		if (!fs.existsSync(filePath)) {
			return fallback;
		}
		return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
	} catch (e) {
		console.error(`[store] Failed to read ${filePath}, using fallback.`, e);
		return fallback;
	}
}

function writeJson(filePath: string, data: any): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

export const store = {
	loadCreators: (): TrackedCreator[] =>
		readJson<TrackedCreator[]>(CREATORS_FILE, []),
	saveCreators: (c: TrackedCreator[]) => writeJson(CREATORS_FILE, c),

	loadCopiers: (): Copier[] => readJson<Copier[]>(COPIERS_FILE, []),
	saveCopiers: (c: Copier[]) => writeJson(COPIERS_FILE, c),

	loadSignals: (): TradeSignal[] => readJson<TradeSignal[]>(SIGNALS_FILE, []),
	saveSignals: (s: TradeSignal[]) => writeJson(SIGNALS_FILE, s),
};

export function pushSignal(signal: TradeSignal): TradeSignal[] {
	const signals = [signal, ...store.loadSignals()].slice(0, 1000);
	store.saveSignals(signals);
	return signals;
}

export function updateSignalStatus(signature: string, status: TradeSignal["status"]): void {
	const signals = store.loadSignals().map((s) =>
		s.signature === signature ? { ...s, status } : s,
	);
	store.saveSignals(signals);
}
