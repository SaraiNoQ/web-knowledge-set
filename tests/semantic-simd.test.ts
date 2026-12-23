import assert from "node:assert/strict";
import test from "node:test";
import { computeSemanticGraph, createSemanticGraphState } from "../shared/semantic-graph.js";
import { createSemanticSimdScorer } from "../src/semantic-simd";
import type { SemanticVectorEntry } from "../shared/types.js";

function entries(count: number, dimension: number): SemanticVectorEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String(index).padStart(4, "0"), sourceHash: String(index).padStart(64, "0"), model: "test", formatVersion: "test",
    vector: Array.from({ length: dimension }, (_, axis) => Math.sin((index % 13 + 1) * (axis + 1))),
  }));
}

test("semantic graph SIMD matches scalar scores and tie order exactly", () => {
  const input = entries(67, 513);
  const scorer = createSemanticSimdScorer();
  let calls = 0;
  const result = createSemanticGraphState(input, (vectors, pairs) => {
    const score = scorer(vectors, pairs);
    assert.ok(score, "fixture must use WebAssembly SIMD");
    return (left, right) => { calls++; return score(left, right); };
  }).graph;
  assert.equal(calls, 67 * 66 / 2);
  assert.deepEqual(result, computeSemanticGraph(input));
  assert.deepEqual(createSemanticGraphState(input, createSemanticSimdScorer(false)).graph, result);
  assert.throws(() => createSemanticGraphState([...input.slice(0, -1), { ...input.at(-1)!, vector: [1] }], scorer));
  input[0]!.vector[0] = NaN;
  assert.throws(() => createSemanticGraphState(input, scorer));
});
