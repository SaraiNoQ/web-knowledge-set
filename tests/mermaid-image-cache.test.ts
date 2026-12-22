import assert from "node:assert/strict";
import { test } from "node:test";
import { cachedMermaidImage, getMermaidImage } from "../src/components/mermaid-image-cache.js";

test("coalesces identical draws, reuses them and retries failures", async () => {
  let count = 0;
  const draw = async () => { count++; return "svg"; };
  const first = getMermaidImage("same", draw);
  const second = getMermaidImage("same", draw);
  assert.equal(first, second);
  assert.deepEqual(await Promise.all([first, second]), ["svg", "svg"]);
  assert.equal(await getMermaidImage("same", draw), "svg");
  assert.equal(count, 1);
  await assert.rejects(getMermaidImage("retry", async () => { throw new Error("failed"); }));
  assert.equal(await getMermaidImage("retry", draw), "svg");
  assert.equal(count, 2);
});

test("limits retained images by count and estimated bytes", async () => {
  for (let i = 0; i < 25; i++) await getMermaidImage(`entry-${i}`, async () => "svg");
  assert.equal(cachedMermaidImage("entry-0"), undefined);
  assert.equal(cachedMermaidImage("entry-24"), "svg");
  const big = "x".repeat(1_200_000);
  await getMermaidImage("large-1", async () => big);
  await getMermaidImage("large-2", async () => big);
  assert.equal(cachedMermaidImage("large-1"), undefined);
  assert.equal(cachedMermaidImage("large-2"), big);
  await getMermaidImage("oversize", async () => big + big);
  assert.equal(cachedMermaidImage("oversize"), undefined);
});
