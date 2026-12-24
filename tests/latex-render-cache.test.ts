import test from "node:test";
import assert from "node:assert/strict";
import { createFormulaCache } from "../src/components/latex-render-cache.js";

test("formula cache coalesces pending render and distinguishes engine/display", async () => {
  const cache = createFormulaCache();
  const key = { engine: "katex" as const, display: false, source: "x^2" };
  let calls = 0;
  const render = async () => String(++calls);
  assert.deepEqual(await Promise.all([cache.render(key, render), cache.render(key, render)]), ["1", "1"]);
  assert.equal(await cache.render(key, render), "1");
  assert.equal(await cache.render({ ...key, display: true }, render), "2");
  assert.equal(await cache.render({ ...key, engine: "mathjax" }, render), "3");
});

test("formula cache is bounded, evicts least recently used and never caches failures", async () => {
  const cache = createFormulaCache(2, 2048);
  const key = { engine: "katex" as const, display: false };
  let calls = 0;
  const run = (source: string) => cache.render({ ...key, source }, async () => String(++calls));
  await run("a"); await run("b"); await run("a"); await run("c");
  assert.equal(await run("a"), "1");
  assert.equal(await run("b"), "4");
  const fail = { ...key, source: "fail" };
  await assert.rejects(cache.render(fail, async () => { throw Error("failure"); }));
  assert.equal(await cache.render(fail, async () => null), null);
  assert.equal(await cache.render(fail, async () => "recovered"), "recovered");
  const oversize = createFormulaCache(10, 64);
  let large = 0;
  const produce = async () => { large++; return "x".repeat(100); };
  await oversize.render(fail, produce); await oversize.render(fail, produce);
  assert.equal(large, 2);
});
