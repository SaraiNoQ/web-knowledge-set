import { test } from "node:test";
import assert from "node:assert/strict";
import { mapReadingOffset, positionSource } from "../src/reader-editor-position.js";

const a = "# 标题\n\n重复标题\n\n段落 1：一段较长的共同正文与 emoji 🌳。\n\n";
const b = "重复标题\n\n段落 2：应当定位到这一段完全没有修改的原始正文。\n\n";
const c = "重复标题\n\n段落 3：结尾正文。\n";
const saved = a + b + c;
const needle = "段落 2：";

test("reader return maps normalized source positions across a discarded insertion", () => {
  const draft = positionSource(("# 新插入标题\n\n" + saved).replace(/\n/gu, "\r\n"));
  assert.equal(mapReadingOffset(draft, saved, draft.indexOf(needle)), saved.indexOf(needle));
  assert.equal(mapReadingOffset(saved, saved, saved.indexOf(needle)), saved.indexOf(needle));
});

test("reader return preserves unchanged interior context when both ends are edited", () => {
  const middle = b.repeat(1);
  const draft = "新开头\n\n" + middle + "新结尾";
  assert.equal(mapReadingOffset(draft, saved, draft.indexOf(needle)), saved.indexOf(needle));
});

test("reader return anchors a fully discarded paragraph to a nearby unchanged boundary", () => {
  const added = "新增后需要丢弃的段落，完全不在保存的文章之中。\n\n";
  const draft = a + added + b + c;
  assert.equal(mapReadingOffset(draft, saved, a.length + 5), a.length);
  assert.equal(mapReadingOffset("全新文档", saved, 0), 0);
  assert.equal(mapReadingOffset(draft, "", draft.length), 0);
});
