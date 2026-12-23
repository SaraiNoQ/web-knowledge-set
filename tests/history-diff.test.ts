import assert from "node:assert/strict";
import test from "node:test";
import { historyDiff } from "../src/reader-tools/history-diff";

test("version history labels aligned old/new lines and insertion/deletion", () => {
  assert.deepEqual(historyDiff("heading\nold\nkeep", "heading\nnew\nkeep\nend").rows, [
    { kind: "same", oldLine: 1, newLine: 1, text: "heading" },
    { kind: "removed", oldLine: 2, text: "old" },
    { kind: "added", newLine: 2, text: "new" },
    { kind: "same", oldLine: 3, newLine: 3, text: "keep" },
    { kind: "added", newLine: 4, text: "end" },
  ]);
});
test("missing previous revision is a snapshot and not reported as additions", () => {
  assert.deepEqual(historyDiff(null, "line"), {
    rows: [{ kind: "snapshot", newLine: 1, text: "line" }],
    compared: false, truncated: false, limited: false,
  });
});
test("large edit comparison declines work instead of inventing changes", () => {
  const before = Array.from({ length: 900 }, (_, i) => "a" + i).join("\n");
  const after = Array.from({ length: 900 }, (_, i) => "b" + i).join("\n");
  const result = historyDiff(before, after);
  assert.equal(result.limited, true);
  assert.equal(result.compared, false);
  assert.equal(result.rows.length, 900);
  assert.ok(result.rows.every(row => row.kind === "snapshot"));
});
test("long snapshot preview is bounded with explicit truncated state", () => {
  const result = historyDiff("", "x".repeat(200_000));
  assert.equal(result.truncated, true);
  assert.equal(result.rows[0].text.length, 180_000);
  assert.equal(result.compared, false);
});
