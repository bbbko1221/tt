import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TradeEventCache, defaultCachePath } from "../src/tx-cache";
import type { DecodedTradeEvent } from "../src/signalEngine";

function ev(mint: string): DecodedTradeEvent {
  return {
    mint,
    user: "u",
    creator: "c",
    isBuy: true,
    tokenAmount: "1",
    solAmount: "2",
    blockTime: 1,
    virtualSolReserves: "0",
    virtualTokenReserves: "0",
  };
}

test("cache: set/get/has, including empty event arrays", () => {
  const cache = new TradeEventCache();
  assert.equal(cache.has("a"), false);
  cache.set("a", [ev("M1")]);
  cache.set("b", []); // fetched, but no trade event
  assert.equal(cache.has("a"), true);
  assert.equal(cache.has("b"), true);
  assert.equal(cache.get("a")!.length, 1);
  assert.deepEqual(cache.get("b"), []);
  assert.equal(cache.size, 2);
});

test("cache: save + reload round-trips entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kobolt-cache-"));
  const file = path.join(dir, "cache.json");
  try {
    const a = new TradeEventCache(file);
    a.set("sig1", [ev("M1")]);
    a.set("sig2", []);
    a.save();
    assert.ok(fs.existsSync(file));

    const b = new TradeEventCache(file);
    assert.equal(b.size, 2);
    assert.equal(b.has("sig1"), true);
    assert.equal(b.get("sig1")![0].mint, "M1");
    assert.deepEqual(b.get("sig2"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: missing file starts empty", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kobolt-cache-"));
  try {
    const cache = new TradeEventCache(path.join(dir, "does-not-exist.json"));
    assert.equal(cache.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: corrupt file starts empty instead of throwing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kobolt-cache-"));
  const file = path.join(dir, "cache.json");
  try {
    fs.writeFileSync(file, "{not json");
    const cache = new TradeEventCache(file);
    assert.equal(cache.size, 0);
    cache.set("x", []);
    cache.save();
    const reloaded = new TradeEventCache(file);
    assert.equal(reloaded.has("x"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: default path honors KOBOLT_DATA_DIR", () => {
  const prev = process.env.KOBOLT_DATA_DIR;
  process.env.KOBOLT_DATA_DIR = path.join("C:", "tmp", "kobolt-x");
  try {
    assert.ok(defaultCachePath().startsWith(process.env.KOBOLT_DATA_DIR));
    assert.ok(defaultCachePath().endsWith("backtest-cache.json"));
  } finally {
    if (prev === undefined) delete process.env.KOBOLT_DATA_DIR;
    else process.env.KOBOLT_DATA_DIR = prev;
  }
});