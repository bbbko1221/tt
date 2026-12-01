import { createApp } from "./server";
import { engine } from "./engine";
import { PORT } from "./config";
import { startTelegramBot } from "./telegram";

async function main() {
	const app = createApp();
	const bindHost = process.env.BIND_HOST || "127.0.0.1";
	const server = app.listen(PORT, bindHost, () => {
		console.log(`[copytrade] Server listening on ${bindHost}:${PORT}`);
	});
	console.log("[copytrade] Pump.fun CopyTrade tool booting...");

	// start the copy trade engine on boot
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
