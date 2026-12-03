import { test } from "node:test";
import assert from "node:assert/strict";
import {
  summarizeExecutors,
  bestExecutor,
} from "../src/executor-discovery";

test("executors: ranks trade users by frequency", () => {
  const summary = summarizeExecutors([
    { signers: ["A"], users: ["X"] },
    { signers: ["A"], users: ["X"] },
    { signers: ["B"], users: ["Y"] },
    { signers: ["B"], users: ["X", "Y"] },
  ]);
  assert.deepEqual(summary.users, [
    { wallet: "X", count: 3 },
    { wallet: "Y", count: 2 },
  ]);
  assert.deepEqual(summary.signers, [
    { wallet: "A", count: 2 },
    { wallet: "B", count: 2 },
  ]);
});

test("executors: bestExecutor is the most frequent trade user", () => {
  const summary = summarizeExecutors([
    { signers: ["A"], users: ["X"] },
    { signers: ["A"], users: ["X"] },
    { signers: ["A"], users: ["Y"] },
  ]);
  assert.deepEqual(bestExecutor(summary), { wallet: "X", count: 2 });
});

test("executors: no users => no executor", () => {
  const summary = summarizeExecutors([{ signers: ["A"], users: [] }]);
  assert.equal(bestExecutor(summary), null);
  assert.deepEqual(summary.users, []);
});

test("executors: empty input is safe", () => {
  const summary = summarizeExecutors([]);
  assert.deepEqual(summary.users, []);
  assert.deepEqual(summary.signers, []);
  assert.equal(bestExecutor(summary), null);
});