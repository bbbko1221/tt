import express, { Request, Response } from "express";
import * as fs from "fs";
import * as path from "path";
import { engine } from "./engine";
import { store, updateSignalStatus } from "./store";
import { runBacktest } from "./backtest";
import { addCopier, getCopiers, removeCopier, setCopierActive, setCopierCreators, setCopierBig } from "./copyManager";
import {
	refreshTopCreators,
	addCreatorToWatchlist,
	loadWatchlist,
	saveWatchlist,
} from "./creators";
import {
	buildTwimlResponse,
	handleWhatsAppCommand,
	isTwilioConfigured,
	notifyCopier,
	sendWhatsAppViaTwilio,
	setWhatsAppAlertSender,
} from "./whatsapp";
import { TradeSignal } from "./types";
import { positionLedger } from "./position-ledger";
import { PublicKey } from "@solana/web3.js";

export function createApp(): any {
	const app = express();
	app.set("trust proxy", 1);
	app.use(express.json());
	app.use(express.urlencoded({ extended: false }));

	// Bearer token auth on all /api/* routes except health and webhook.
	const authToken = process.env.API_AUTH_TOKEN;
	if (authToken) {
		app.use("/api", (req: Request, res: Response, next: any) => {
			if (req.path === "/health" || req.path === "/whatsapp/webhook") {
				return next();
			}
			const header = req.headers.authorization || "";
			const token = header.startsWith("Bearer ") ? header.slice(7) : "";
			if (token !== authToken) {
				res.status(401).json({ ok: false, error: "unauthorized" });
				return;
			}
			next();
		});
	}

	if (isTwilioConfigured()) {
		setWhatsAppAlertSender(sendWhatsAppViaTwilio);
	}
	engine.onExecuted((signal, copier) => {
		void notifyCopier(signal, copier).catch((err: any) =>
			console.error("[whatsapp] Failed to send alert:", err?.message),
		);
	});

	app.get("/api/health", (_req: Request, res: Response) => {
		res.json({ ok: true, engine: engine.getState() });
	});

	app.get("/api/creators", (_req: Request, res: Response) => {
		res.json({ creators: store.loadCreators() });
	});

	app.post("/api/creators", (req: Request, res: Response) => {
		const { pubkey, mint } = req.body ?? {};
		if (!pubkey) {
			res.status(400).json({ ok: false, error: "pubkey required" });
			return;
		}
		const creators = addCreatorToWatchlist(
			String(pubkey),
			mint ? String(mint) : undefined,
		);
		res.json({ ok: true, creators });
	});

	app.post("/api/creators/:pubkey/discover", async (req: Request, res: Response) => {
		const { pubkey } = req.params;
		try {
			const { discoverCreatorMints } = await import("./creatorDiscovery");
			const mints = await discoverCreatorMints(String(pubkey), true);
			const list = loadWatchlist();
			const c = list.find((x) => x.pubkey === pubkey);
			if (c) {
				for (const m of mints) {
					if (!c.mints.includes(m)) c.mints.push(m);
				}
				saveWatchlist(list);
			}
			res.json({ ok: true, mints, creators: list });
		} catch (e: any) {
			res.status(500).json({ ok: false, error: e?.message ?? String(e) });
		}
	});

	app.post("/api/creators/refresh", async (_req: Request, res: Response) => {
		const creators = await refreshTopCreators(25);
		res.json({ ok: true, creators });
	});

	app.get("/api/signals", (_req: Request, res: Response) => {
		const signals = store.loadSignals().slice(0, 100);
		res.json({ signals });
	});

	app.get("/api/copiers", (req: Request, res: Response) => {
		const sort = String(req.query.sort || "created");
		let copiers = getCopiers();
		switch (sort) {
			case "allocation":
				copiers = [...copiers].sort((a, b) => b.allocationSol - a.allocationSol);
				break;
			case "creators":
				copiers = [...copiers].sort((a, b) => b.creators.length - a.creators.length);
				break;
			case "active":
				copiers = [...copiers].sort((a, b) => Number(b.active) - Number(a.active));
				break;
			default:
				copiers = [...copiers].sort((a, b) => b.createdAt - a.createdAt);
		}
		res.json({ copiers });
	});

	app.post("/api/signals/:signature/approve", async (req: Request, res: Response) => {
		const { signature } = req.params;
		const signal = store.loadSignals().find((s) => s.signature === signature);
		if (!signal) {
			res.status(404).json({ ok: false });
			return;
		}
		if (signal.status === "executed") {
			res.json({ ok: true, signal });
			return;
		}
		if (signal.status !== "pending_approval") {
			res.status(409).json({ ok: false, error: "signal already processed", signal });
			return;
		}
		// Replay/drift guards now live in engine.processSignal (all routes).
		updateSignalStatus(signature, "processing");
		await engine.processSignal(signal);
		const finalSignal = store.loadSignals().find((s) => s.signature === signature) ?? signal;
		res.status(finalSignal.status === "executed" ? 200 : 409).json({ ok: finalSignal.status === "executed", signal: finalSignal });
	});

	// Virtual position ledger: paper-mode PnL per copier and/or creator.
	// Query: ?copier=<pubkey>&creator=<pubkey> (both optional).
	app.get("/api/pnl", (req: Request, res: Response) => {
		const copier = req.query.copier ? String(req.query.copier) : undefined;
		const creator = req.query.creator ? String(req.query.creator) : undefined;
		try {
			const out: Record<string, any> = {};
			if (copier) out.copier = positionLedger.getCopierSummary(new PublicKey(copier));
			if (creator) out.creator = positionLedger.getCreatorSummary(new PublicKey(creator));
			if (!copier && !creator) {
				// Aggregate across all open + closed positions.
				let realized = 0n;
				let unrealized = 0n;
				let wins = 0;
				let losses = 0;
				for (const pos of positionLedger.getAllPositions().values()) {
					realized += pos.realizedLamports;
					unrealized += pos.unrealizedLamports;
					wins += pos.winCount;
					losses += pos.lossCount;
				}
				out.aggregate = {
					openPositions: positionLedger.getAllPositions().size,
					totalRealizedSol: (Number(realized) / 1e9).toFixed(4),
					totalUnrealizedSol: (Number(unrealized) / 1e9).toFixed(4),
					winningTrades: wins,
					losingTrades: losses,
				};
			}
			res.json({ ok: true, ...out });
		} catch (e: any) {
			res.status(400).json({ ok: false, error: e?.message ?? "bad request" });
		}
	});

	app.get("/api/autosell", (_req: Request, res: Response) => {
		res.json({ policy: engine.getState().autoSell });
	});

	app.post("/api/autosell", (req: Request, res: Response) => {
		const { enabled, sellPercent, sellAtMultiple, stopLossMultiple } = req.body ?? {};
		engine.setAutoSellPolicy({
			enabled: Boolean(enabled),
			sellPercent: Number(sellPercent ?? 0),
			sellAtMultiple: Number(sellAtMultiple ?? 0),
			stopLossMultiple: Number(stopLossMultiple ?? 0.5),
		});
		res.json({ ok: true, policy: engine.getState().autoSell });
	});

	app.post("/api/autosell/run", async (_req: Request, res: Response) => {
		const sold = await engine.runAutoSell();
		res.json({ ok: true, sold });
	});

	app.post("/api/backtest", async (req: Request, res: Response) => {
		const { signals } = req.body ?? {};
		const report = runBacktest({ signals: Array.isArray(signals) ? signals : [] });
		res.json(report);
	});

	app.post("/api/copiers", (req: Request, res: Response) => {
		const { pubkey, allocationSol, creators, phone, big } = req.body ?? {};
	 const copier = addCopier({
			pubkey: pubkey ?? undefined,
			allocationSol: Number(allocationSol ?? 0.01),
			creators: Array.isArray(creators) ? creators : [],
			phone,
			big: Boolean(big),
		});
		res.json({ ok: true, copier });
	});

	app.post("/api/copiers/:pubkey/big", (req: Request, res: Response) => {
		const { pubkey } = req.params;
		const { big } = req.body ?? {};
		setCopierBig(pubkey, Boolean(big));
		res.json({ ok: true, big });
	});

	app.post("/api/copiers/:pubkey/toggle", (req: Request, res: Response) => {
		const { pubkey } = req.params;
		const { active } = req.body ?? {};
		setCopierActive(pubkey, Boolean(active));
		res.json({ ok: true });
	});

	app.post("/api/copiers/:pubkey/unfollow", (req: Request, res: Response) => {
		const { pubkey } = req.params;
		const { creatorPubkey } = req.body ?? {};
		setCopierCreators(pubkey, (getCopiers().find((c) => c.pubkey === pubkey)?.creators ?? []).filter((c) => c !== creatorPubkey));
		res.json({ ok: true });
	});

	app.post("/api/engine/start", (_req: Request, res: Response) => {
		const started = engine.start();
		res.json({ ok: true, started });
	});

	app.post("/api/engine/stop", (_req: Request, res: Response) => {
		engine.stop();
		res.json({ ok: true });
	});

	app.post("/api/signals/:signature/execute", async (req: Request, res: Response) => {
		const { signature } = req.params;
		const signal = store.loadSignals().find((s) => s.signature === signature);
		if (!signal) {
			res.status(404).json({ ok: false });
			return;
		}
		if (signal.status === "executed" || signal.status === "failed" || signal.status === "processing") {
			res.status(409).json({ ok: false, error: "signal already processed" });
			return;
		}
		updateSignalStatus(signature, "processing");
		await engine.processSignal(signal);
		const finalSignal = store.loadSignals().find((s) => s.signature === signature) ?? signal;
		res.status(finalSignal.status === "executed" ? 200 : 409).json({ ok: finalSignal.status === "executed", signal: finalSignal });
	});

	app.post("/api/whatsapp", async (req: Request, res: Response) => {
		const { message } = req.body ?? {};
		const result = await handleWhatsAppCommand(String(message ?? ""));
		res.json(result);
	});

	// Twilio WhatsApp inbound webhook (application/x-www-form-urlencoded).
	// Configure this URL in Twilio: https://<host>/api/whatsapp/webhook
	app.post("/api/whatsapp/webhook", async (req: Request, res: Response) => {
		// Verify Twilio signature if auth token is configured.
		const twilioToken = process.env.TWILIO_AUTH_TOKEN;
		if (twilioToken) {
			const sig = (req.headers["x-twilio-signature"] as string) || "";
			// Use x-forwarded-proto/host if behind a proxy (trust proxy).
			const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol;
			const host = (req.headers["x-forwarded-host"] as string) || req.get("host");
			const url = `${proto}://${host}${req.originalUrl}`;
			const params = req.body || {};
			const sortedKeys = Object.keys(params).sort();
			let data = url;
			for (const key of sortedKeys) {
				data += key + params[key];
			}
			const crypto = require("crypto");
			const expected = crypto.createHmac("sha1", twilioToken).update(data).digest("base64");
			const sigBuf = Buffer.from(sig);
			const expBuf = Buffer.from(expected);
			if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
				res.status(403).send("forbidden");
				return;
			}
		}
		const body = req.body ?? {};
		const message = String(body.Body ?? body.message ?? "");
		const result = await handleWhatsAppCommand(message);
		res.type("text/xml");
		res.send(buildTwimlResponse(result.reply));
	});

	// serve the UI
	app.use(express.static(path.join(__dirname, "..", "public")));

	app.get("*", (_req: Request, res: Response) => {
		res.sendFile(path.join(__dirname, "..", "public", "index.html"));
	});

	return app;
}

