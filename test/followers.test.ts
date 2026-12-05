import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProfileStats } from "../src/followers";

const escaped = String.raw`serverUser\":{\"address\":\"WALLET123\",\"userId\":\"uuid-1\",\"username\":\"bob\",\"x_username\":\"bobx\",\"following\":19,\"followers\":444855}`;
const plain = `"serverUser":{"address":"W2","userId":"uuid-2","username":"alice","x_username":"alicex","following":7,"followers":12345}`;

test("followers: parses escaped serverUser payload", () => {
  const s = parseProfileStats(escaped)!;
  assert.equal(s.followers, 444855);
  assert.equal(s.following, 19);
  assert.equal(s.username, "bob");
  assert.equal(s.xUsername, "bobx");
  assert.equal(s.userId, "uuid-1");
  assert.equal(s.wallet, "WALLET123");
});

test("followers: parses plain (unescaped) payload", () => {
  const s = parseProfileStats(plain)!;
  assert.equal(s.followers, 12345);
  assert.equal(s.following, 7);
  assert.equal(s.username, "alice");
});

test("followers: null when no follower field", () => {
  assert.equal(parseProfileStats("<html>nothing</html>"), null);
});

test("followers: handles null following", () => {
  const s = parseProfileStats(
    String.raw`serverUser\":{\"followers\":100,\"following\":null}`,
  )!;
  assert.equal(s.followers, 100);
  assert.equal(s.following, 0);
});