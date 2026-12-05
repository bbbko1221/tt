import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { WsWatcher, nextBackoffMs } from "../src/wsWatcher";

function makeFake() {
  const subs: Array<{ pda: any; cb: (log: any) => void; id: number }> = [];
  const removed: number[] = [];
  return {
    subs,
    removed,
    connection: {
      onLogs: (pda: any, cb: (log: any) => void) => {
        const id = subs.length + 1;
        subs.push({ pda, cb, id });
        return id;
      },
      removeOnLogsListener: async (id: number) => {
        removed.push(id);
      },
    },
  };
}

test("ws: nextBackoffMs doubles and caps", () => {
  assert.equal(nextBackoffMs(0), 1000);
  assert.equal(nextBackoffMs(1), 2000);
  assert.equal(nextBackoffMs(2), 4000);
  assert.equal(nextBackoffMs(10), 30_000);
  assert.equal(nextBackoffMs(2, 100, 1000), 400);
});

test("ws: subscribes on start, fires onSignature, unsubscribes on stop", async () => {
  const fake = makeFake();
  let mints = [{ mint: "M1", creatorPubkey: "C1" }];
  const calls: any[] = [];
  const w = new WsWatcher({
    connection: fake.connection,
    getMints: () => mints,
    bondingCurvePda: () => Keypair.generate().publicKey,
    onSignature: (m, c, s) => {
      calls.push([m, c, s]);
    },
    heartbeatMs: 1e9,
  });

  w.start();
  assert.equal(w.subscriptionCount, 1);
  assert.equal(fake.subs.length, 1);

  fake.subs[0].cb({ signature: "S1" });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [["M1", "C1", "S1"]]);

  mints = [{ mint: "M2", creatorPubkey: "C2" }];
  w.refresh();
  assert.equal(w.subscriptionCount, 1);
  assert.equal(fake.removed.length, 1);
  assert.equal(fake.subs.length, 2);

  w.stop();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(w.subscriptionCount, 0);
});

test("ws: errored logs are ignored", async () => {
  const fake = makeFake();
  const calls: any[] = [];
  const w = new WsWatcher({
    connection: fake.connection,
    getMints: () => [{ mint: "M1", creatorPubkey: "C1" }],
    bondingCurvePda: () => Keypair.generate().publicKey,
    onSignature: (m, c, s) => {
      calls.push([m, c, s]);
    },
    heartbeatMs: 1e9,
  });
  w.start();
  fake.subs[0].cb({ signature: "BAD", err: { err: 1 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.length, 0);
  w.stop();
});

test("ws: scheduleReconnect resubscribes after backoff", async () => {
  const fake = makeFake();
  const w = new WsWatcher({
    connection: fake.connection,
    getMints: () => [{ mint: "M1", creatorPubkey: "C1" }],
    bondingCurvePda: () => Keypair.generate().publicKey,
    onSignature: () => {},
    heartbeatMs: 1e9,
    backoffBaseMs: 1,
    backoffMaxMs: 5,
  });
  w.start();
  assert.equal(fake.subs.length, 1);
  w.scheduleReconnect();
  await new Promise((r) => setTimeout(r, 30));
  // initial + at least one resubscribe
  assert.ok(fake.subs.length >= 2, `subs=${fake.subs.length}`);
  w.stop();
});
