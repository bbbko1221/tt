import axios from "axios";
import { store } from "./store";
import { engine } from "./engine";
import { addCreatorToWatchlist } from "./creators";
import { getCopiers } from "./copyManager";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const API = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : "";

export function isTelegramConfigured(): boolean {
	return !!TOKEN;
}

let offset = 0;
let running = false;

async function sendMessage(chatId: number | string, text: string) {
	if (!API) return;
	try {
		await axios.post(`${API}/sendMessage`, { chat_id: chatId, text, parse_mode: "HTML" }, { timeout: 10000 });
	} catch (e: any) {
		console.warn("[telegram] send failed:", e?.message);
	}
}

export async function sendTelegramAlert(chatId: number | string, text: string) {
	await sendMessage(chatId, text);
}

async function handleCommand(text: string): Promise<string> {
	const parts = text.trim().split(/\s+/);
	const cmd = (parts[0] || "").toLowerCase();
	switch (cmd) {
		case "/start":
			engine.start();
			return "✅ Moteur démarré.";
		case "/stop":
			engine.stop();
			return "⏹ Moteur arrêté.";
		case "/signals": {
			const sigs = store.loadSignals().slice(0, 10);
			if (sigs.length === 0) return "Aucun signal.";
			return sigs
				.map((s) => `${s.side.toUpperCase()} ${s.mint.slice(0, 8)}… (${s.status})`)
				.join("\n");
		}
		case "/copiers": {
			const cs = getCopiers();
			if (cs.length === 0) return "Aucun copieur.";
			return cs.map((c) => `${c.pubkey.slice(0, 8)}… alloc=${c.allocationSol} SOL ${c.active ? "✅" : "⏸"} ${c.big ? "🐋" : ""}`).join("\n");
		}
		case "/follow": {
			const pubkey = parts[1];
			const alloc = parts[2] ? Number(parts[2]) : 0.01;
			if (!pubkey) return "Usage: /follow <creatorPubkey> [allocationSol]";
			addCreatorToWatchlist(pubkey);
			return `✅ Suivi de ${pubkey.slice(0, 8)}… (alloc ${alloc} SOL)`;
		}
		case "/unfollow": {
			const pubkey = parts[1];
			if (!pubkey) return "Usage: /unfollow <creatorPubkey>";
			const list = store.loadCreators().filter((c) => c.pubkey !== pubkey);
			store.saveCreators(list);
			return `✅ Ne suit plus ${pubkey.slice(0, 8)}…`;
		}
		case "/discover": {
			const pubkey = parts[1];
			if (!pubkey) return "Usage: /discover <creatorPubkey>";
			try {
				const { discoverCreatorMints } = await import("./creatorDiscovery");
				const mints = await discoverCreatorMints(pubkey, true);
				return `Découvert ${mints.length} mint(s) :\n${mints.map((m) => m.slice(0, 12) + "…").join("\n")}`;
			} catch (e: any) {
				return "Erreur: " + (e?.message ?? e);
			}
		}
		case "/help":
		default:
			return [
				"🤖 Pump.fun CopyTrade Bot",
				"/start - démarrer le moteur",
				"/stop - arrêter",
				"/signals - derniers signaux",
				"/copiers - lister les copieurs",
				"/follow <pubkey> [sol] - suivre un créateur",
				"/unfollow <pubkey> - ne plus suivre",
				"/discover <pubkey> - découvrir tous ses coins",
				"/help - aide",
			].join("\n");
	}
}

async function poll() {
	if (!API) return;
	running = true;
	while (running) {
		try {
			const r = await axios.get(`${API}/getUpdates`, { params: { offset, timeout: 25 }, timeout: 35000 });
			const updates = r.data?.result || [];
			for (const u of updates) {
				offset = u.update_id + 1;
				const msg = u.message;
				if (!msg || !msg.text) continue;
				// Allowlist check
				const allowed = process.env.TELEGRAM_ALLOWED_CHAT_IDS;
				if (allowed) {
					const ids = allowed.split(",").map((s) => s.trim());
					if (!ids.includes(String(msg.chat.id))) continue;
				}
				const reply = await handleCommand(msg.text);
				await sendMessage(msg.chat.id, reply);
			}
		} catch (e: any) {
			// back off on error
			await new Promise((r) => setTimeout(r, 3000));
		}
	}
}

export function startTelegramBot(): boolean {
	if (!isTelegramConfigured()) return false;
	if (!process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
		console.warn("[telegram] TELEGRAM_ALLOWED_CHAT_IDS not set — refusing to start (security).");
		return false;
	}
	void poll();
	console.log("[telegram] Bot started (long-polling).");
	return true;
}

export function stopTelegramBot() {
	running = false;
}