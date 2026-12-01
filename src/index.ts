import { createApp } from "./server";
import { engine } from "./engine";
import { PORT } from "./config";
import { startTelegramBot } from "./telegram";
import { store } from "./store";

async function main() {
	const app = createApp();
	const bindHost = process.env.BIND_HOST || "127.0.0.1";
	if (!process.env.API_AUTH_TOKEN && process.env.PAPER_TRADE !== "true") {
		console.warn("[copytrade] WARNING: API_AUTH_TOKEN not set — API is unauthenticated. Set it before exposing the port.");
	}
	if (process.env.AI_ANALYSIS_ENABLED === "true" && !process.env.OPENROUTER_API_KEY) {
		console.warn("[copytrade] WARNING: AI_ANALYSIS_ENABLED=true but OPENROUTER_API_KEY is empty — AI gate will be bypassed.");
	}
	const server = app.listen(PORT, bindHost, () => {
		console.log(`[copytrade] Server listening on ${bindHost}:${PORT}`);
	});
	console.log("[copytrade] Pump.fun CopyTrade tool booting...");

	// start the copy trade engine on boot
	// Reset any signals stuck in "processing" from a previous crash.
	const stuck = store.loadSignals().filter((s) => s.status === "processing");
	if (stuck.length > 0) {
		const all = store.loadSignals().map((s) =>
			s.status === "processing" ? { ...s, status: "pending_approval" as any } : s,
		);
		store.saveSignals(all);
		console.log(`[copytrade] Reset ${stuck.length} stuck processing signal(s).`);
	}

	const started = engine.start();
	console.log(`[copytrade] Copy trade engine ${started ? "started" : "not started (no tracked mints)"}`);

	if (startTelegramBot()) {
		console.log("[copytrade] Telegram bot started.");
	}

	server.on("close", () => {
		engine.stop();
	});
}

main().catch((err) => {
	console.error("[copytrade] Fatal error:", err);
	process.exit(1);
});
