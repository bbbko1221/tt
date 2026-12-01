import axios from "axios";
import { PublicKey } from "@solana/web3.js";
import { engine } from "./engine";
import { store } from "./store";
import {
	addCopier as addCopierToEngine,
	setCopierCreators as setCopierCreatorsRaw,
	getCopiers,
} from "./copyManager";
import {
	Copier,
	TradeSignal,
	TrackedCreator,
	WhatsAppCommandAction,
} from "./types";

export interface WhatsAppState {
	engineRunning: boolean;
	creators: TrackedCreator[];
	signals: TradeSignal[];
	copiers: Copier[];
}

export async function getWhatsAppState(): Promise<WhatsAppState> {
	const engineState = engine.getState();
	return {
		engineRunning: engineState.running,
		creators: store.loadCreators(),
		signals: store.loadSignals(),
		copiers: store.loadCopiers(),
	};
}

function isValidPubkey(value: string): boolean {
	try {
		new PublicKey(value);
		return true;
	} catch {
		return false;
	}
}

export async function handleWhatsAppCommand(
	raw: string,
): Promise<{ reply: string; actions?: WhatsAppCommandAction[] }> {
	// Only the command keyword is case-insensitive: Solana pubkeys are
	// base58 and therefore case-sensitive, so args must keep their case.
	const parts = (raw || "")
		.trim()
		.split(/\s+/)
		.filter((p) => p.length > 0);
	const command = (parts[0] || "").toLowerCase().replace(/^\//, "");
	const args = parts.slice(1);

	const state = await getWhatsAppState();

	switch (command) {
		case "help":
		case "aide":
			return {
				reply:
					"🤖 Bot Pump.fun CopyTrade.\nCommandes :\n/start - démarrer le moteur\n/stop - arrêter le moteur\n/signals - derniers signaux\n/copiers - lister les copieurs\nfollow <creatorPubkey> [allocationSol] - suivre un créateur\nunfollow <creatorPubkey> - ne plus suivre un créateur",
			};

		case "start":
			engine.start();
			return { reply: "✅ Moteur de copy trading démarré." };

		case "stop":
			engine.stop();
			return { reply: "⏹️ Moteur de copy trading arrêté." };

		case "signals": {
			if (state.signals.length === 0) {
				return { reply: "📭 Aucun signal pour le moment." };
			}
			const lines = state.signals.slice(0, 10).map(
				(s) =>
					`${s.side === "buy" ? "🟢 BUY" : "🔴 SELL"} ${s.mint} sig=${s.signature.slice(0, 8)}... status=${s.status}`,
			);
			return { reply: `📈 Signaux récents :\n${lines.join("\n")}` };
		}

		case "copiers": {
			if (state.copiers.length === 0) {
				return { reply: "👥 Aucun copieur. Utilisez : follow <creatorPubkey>" };
			}
			const lines = state.copiers.map(
				(c) =>
					`${c.pubkey} alloc=${c.allocationSol} active=${c.active} creators=${c.creators.length}`,
			);
			return { reply: `👥 Copieurs :\n${lines.join("\n")}` };
		}

		case "follow": {
			if (args.length < 1) {
				return { reply: "❌ Usage : follow <creatorPubkey> [allocationSol]" };
			}
			const creatorPubkey = args[0];
			if (!isValidPubkey(creatorPubkey)) {
				return { reply: `❌ Pubkey de créateur invalide : ${creatorPubkey}` };
			}
			const allocationSol = args[1] ? parseFloat(args[1]) : 0.01;
			// A copier is a wallet we control: generate a keypair and follow the creator.
			const copier = addCopierToEngine({
				allocationSol,
				creators: [creatorPubkey],
			});
			return {
				reply: `✅ Créateur ${creatorPubkey} suivi.\nNouveau wallet copieur : ${copier.pubkey}\nAllocation : ${allocationSol} SOL (à approvisionner).`,
				actions: [{ type: "follow", pubkey: creatorPubkey, allocationSol }],
			};
		}

		case "unfollow": {
			if (args.length < 1) {
				return { reply: "❌ Usage : unfollow <creatorPubkey>" };
			}
			const creatorPubkey = args[0];
			const updated = unfollowFromEngine(creatorPubkey);
			return {
				reply: updated
					? `✅ Créateur ${creatorPubkey} retiré de ${updated} copieur(s).`
					: `ℹ️ Aucun copieur ne suivait ${creatorPubkey}.`,
			};
		}

		default:
			return {
				reply: `❌ Commande inconnue : ${command}. Tapez /help pour la liste des commandes.`,
			};
	}
}

function unfollowFromEngine(creatorPubkey: string): number {
	let updated = 0;
	for (const copier of getCopiers()) {
		if (!copier.creators.includes(creatorPubkey)) continue;
		const remaining = copier.creators.filter((c) => c !== creatorPubkey);
		setCopierCreatorsRaw(copier.pubkey, remaining);
		updated++;
	}
	return updated;
}

// ---------------- Signal alerts (WhatsApp bridge out) ----------------

export type WhatsAppAlertSender = (
	phone: string,
	message: string,
) => Promise<void>;

let alertSender: WhatsAppAlertSender | null = null;

export function setWhatsAppAlertSender(sender: WhatsAppAlertSender | null): void {
	alertSender = sender;
}

export function buildSignalAlert(signal: TradeSignal): string {
	const side = signal?.side === "sell" ? "🔴 SELL" : "🟢 BUY";
	return (
		`🚨 *Pump.fun CopyTrade Signal*\n` +
		`Side: ${side}\n` +
		`Mint: ${signal?.mint}\n` +
		`Creator: ${signal?.creatorPubkey}\n` +
		`Token Amount: ${signal?.tokenAmount}\n` +
		`SOL Amount: ${signal?.solAmount}\n` +
		`Sig: ${signal?.signature}`
	);
}

export async function notifyCopier(signal: TradeSignal, copier: Copier): Promise<void> {
	if (!copier.phone) {
		return;
	}
	if (!alertSender) return;
	const message = buildSignalAlert(signal);
	await alertSender(copier.phone, message);
}

// ---------------- Twilio WhatsApp transport ----------------

export function isTwilioConfigured(): boolean {
	return Boolean(
		process.env.TWILIO_ACCOUNT_SID &&
			process.env.TWILIO_AUTH_TOKEN &&
			process.env.TWILIO_WHATSAPP_FROM,
	);
}

export async function sendWhatsAppViaTwilio(
	phone: string,
	message: string,
): Promise<void> {
	const sid = process.env.TWILIO_ACCOUNT_SID;
	const token = process.env.TWILIO_AUTH_TOKEN;
	const from = process.env.TWILIO_WHATSAPP_FROM;
	if (!sid || !token || !from) {
		console.warn("[whatsapp] Twilio non configuré : message sortant ignoré.");
		return;
	}
	const to = phone.startsWith("whatsapp:") ? phone : `whatsapp:${phone}`;
	const form = new URLSearchParams({ From: from, To: to, Body: message });
	await axios.post(
		`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
		form.toString(),
		{
			auth: { username: sid, password: token },
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			timeout: 15000,
		},
	);
}

// Build the TwiML XML response expected by the Twilio WhatsApp webhook.
export function buildTwimlResponse(message: string): string {
	const escaped = message
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
	return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>`;
}
