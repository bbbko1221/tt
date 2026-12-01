import { store } from "./store";
import { Creator, TrackedCreator } from "./types";
import { fetchTopCreators } from "./api";
import { discoverCreatorMints } from "./creatorDiscovery";

export function loadWatchlist(): TrackedCreator[] {
	return store.loadCreators();
}

export function saveWatchlist(c: TrackedCreator[]): void {
	store.saveCreators(c);
}

export function addCreatorToWatchlist(
	pubkey: string,
	mint?: string,
): TrackedCreator[] {
	const list = loadWatchlist();
	if (!list.some((c) => c.pubkey === pubkey)) {
		list.push({
			pubkey,
			name: undefined,
			source: "manual",
			followers: 0,
			volumeUsd: 0,
			active: true,
			mints: mint ? [mint] : [],
		});
	}
	const existing = list.find((c) => c.pubkey === pubkey);
	if (existing && mint && !existing.mints.includes(mint)) {
		existing.mints.push(mint);
	}
	saveWatchlist(list);

	// Discover ALL of this creator's coins in the background (multi-mint).
	// The watchlist is updated in place once discovery finishes.
	void (async () => {
		try {
			const mints = await discoverCreatorMints(pubkey);
			const fresh = loadWatchlist();
			const c = fresh.find((x) => x.pubkey === pubkey);
			if (c) {
				for (const m of mints) {
					if (!c.mints.includes(m)) c.mints.push(m);
				}
				saveWatchlist(fresh);
				console.log(
					`[creators] Discovered ${mints.length} mints for ${pubkey.slice(0, 8)}.`,
				);
			}
		} catch (e: any) {
			console.warn("[creators] discovery failed:", e?.message ?? e);
		}
	})();

	return list;
}

// Pull top creators from the public API and merge them into the watchlist.
export async function refreshTopCreators(
	limit = 50,
): Promise<TrackedCreator[]> {
	try {
		const top = await fetchTopCreators(limit);
		const list = loadWatchlist();
		for (const creator of top) {
			const existing = list.find((c) => c.pubkey === creator.pubkey);
			if (existing) {
				existing.followers = creator.followers;
				existing.volumeUsd = creator.volumeUsd;
				existing.name = creator.name;
				existing.source = creator.source;
				for (const mint of creator.mints) {
					if (!existing.mints.includes(mint)) existing.mints.push(mint);
				}
			} else {
				list.push({
					pubkey: creator.pubkey,
					name: creator.name,
					source: creator.source,
					followers: creator.followers,
					volumeUsd: creator.volumeUsd,
					active: true,
					mints: [...creator.mints],
				});
			}
		}
		saveWatchlist(list);
		return list;
	} catch (e) {
		console.error("[creators] Failed to refresh top creators.", e);
		return loadWatchlist();
	}
}
