import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// latency.ts reads KOBOLT_DATA_DIR at call time; isolate per test run.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kobolt-latency-"));
process.env.KOBOLT_DATA_DIR = dir;
const { markDetected, recordSend, latencyFile } = require("../src/latency");

test("latency: records poll detection -> send", () => {
  markDetected("sig-poll", "poll", 1_000);
  const rec = recordSend({
    signature: "sig-poll",
    mint: "M",
    side: "buy",
    sentAt: 1_250,
  })!;
  assert.equal(rec.mode, "poll");
  assert.equal(rec.latencyMs, 250);
  assert.equal(rec.detectedAt, 1_000);
  assert.equal(rec.sentAt, 1_250);

  const lines = fs.readFileSync(latencyFile(), "utf8").trim().split("\n");
  const parsed = JSON.parse(lines[lines.length - 1]);
  assert.equal(parsed.signature, "sig-poll");
  assert.equal(parsed.mode, "poll");
  assert.equal(parsed.latencyMs, 250);
});

test("latency: records ws detection and clamps negative latency", () => {
  markDetected("sig-ws", "ws", 2_000);
  const rec = recordSend({
    signature: "sig-ws",
    mint: "M",
    side: "sell",
    sentAt: 1_900, // clock skew
  })!;
  assert.equal(rec.mode, "ws");
  assert.equal(rec.latencyMs, 0);
});

test("latency: unknown signature writes nothing", () => {
  const before = fs.existsSync(latencyFile())
    ? fs.readFileSync(latencyFile(), "utf8")
    : "";
  const rec = recordSend({ signature: "never-seen", mint: "M", side: "buy" });
  assert.equal(rec, null);
  const after = fs.existsSync(latencyFile())
    ? fs.readFileSync(latencyFile(), "utf8")
    : "";
  assert.equal(after, before);
});

process.on("exit", () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
});