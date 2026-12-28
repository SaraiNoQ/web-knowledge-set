import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_DOCUMENT_SESSION_LIMIT, DocumentSessions, normalizeDocumentSessionLimit } from "../src/document-sessions";

test("normalizes a bounded session limit and defaults to five", () => {
  assert.equal(DEFAULT_DOCUMENT_SESSION_LIMIT, 5);
  for (const value of [null, "", "5", undefined, 0, NaN, Infinity, -1, 5.5, 21]) assert.equal(normalizeDocumentSessionLimit(value), 5);
  for (const value of [1, 3, 5, 10, 20]) assert.equal(normalizeDocumentSessionLimit(value), value);
});

test("five-session LRU includes the active tab and refreshes recency, not opening order", () => {
  const sessions = new DocumentSessions<{ epoch: string; saving?: boolean }>(entry => !!entry.saving);
  for (const id of ["a","b","c","d"]) sessions.put(id, { epoch: "epoch" });
  const a = sessions.take("a", "epoch")!;
  sessions.put("a", a);
  // Fifth inactive entry + currently active session would exceed the default.
  sessions.put("e", { epoch: "epoch" });
  sessions.trim(5, "active");
  assert.deepEqual(sessions.keys(), ["c","d","a","e"]);
  assert.equal(sessions.get("b", "epoch"), undefined);
  assert.ok(sessions.get("a", "epoch"));
});

test("pending and failed writes never evict their draft and different epochs cannot restore a session", () => {
  const sessions = new DocumentSessions<{ epoch: string; protected?: boolean }>(entry => !!entry.protected);
  sessions.put("pending", { epoch: "epoch", protected: true });
  sessions.put("failure", { epoch: "epoch", protected: true });
  sessions.put("clean", { epoch: "epoch" });
  sessions.trim(1, "active");
  assert.deepEqual(sessions.keys(), ["pending", "failure"]);
  assert.equal(sessions.take("pending", "different"), undefined);
  sessions.get("pending","epoch")!.protected = false;
  sessions.trim(1, "active");
  assert.deepEqual(sessions.keys(), ["failure"]);
  sessions.delete("failure");
  assert.deepEqual(sessions.keys(), []);
});
