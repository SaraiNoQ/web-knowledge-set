import assert from "node:assert/strict";
import test from "node:test";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkBold } from "../src/markdown-cjk-bold.js";
import { markdownOutline } from "../src/markdown-outline.js";

const standard = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkCjkBold);

test("CJK bold includes punctuation, pairs adjacent spans independently, and retains source positions", () => {
  const source = "前文**abc。**紧接**「第二项！」**正文";
  const [paragraph] = parser.parse(source).children;
  assert.equal(paragraph?.type, "paragraph");
  assert.deepEqual(paragraph.children.map(node => node.type), ["text", "strong", "text", "strong", "text"]);
  for (const [node, value] of [[paragraph.children[1]!, "abc。"], [paragraph.children[3]!, "「第二项！」"]] as const) {
    assert.equal(node.type, "strong");
    assert.deepEqual(node.children.map(child => child.type === "text" && child.value), [value]);
    assert.equal(source.slice(node.position?.start.offset, node.position?.end.offset), `**${value}**`);
  }
  assert.equal(markdownOutline("## 前文**abc。**紧接")[0]?.title, "前文abc。紧接");
});

test("CJK bold composes with GFM, links, inline code, and LaTeX", () => {
  const source = "| 格式 |\n| --- |\n| **[链接](https://example.test) `code` $x$ ~~删~~。**下文 |";
  const [table] = parser.parse(source).children;
  assert.equal(table?.type, "table");
  const [strong, suffix] = table.children[1]!.children[0]!.children;
  assert.equal(strong?.type, "strong");
  assert.deepEqual(strong.children.map(node => node.type), ["link", "text", "inlineCode", "text", "inlineMath", "text", "delete", "text"]);
  assert.equal(suffix?.type, "text");
  assert.equal(suffix.value, "下文");
});

test("CJK bold does not reinterpret code, math, escapes or unrelated delimiter syntax", () => {
  for (const source of [
    "**abc。**", "**abc。** 下一句", "前文**abc**。继续", "a**bold**b", 'a**"bold"**b',
    "公式 $**abc。**下文$。", "`**abc。**下文`", "```md\n**abc。**下文\n```",
    String.raw`\*\*abc。\*\*下文`, "*abc。*下文", "__abc。__下文", "**abc。**  **不应合并**",
    "** abc。**下文", "没有开头。**下文", "前文**「没有结尾",
  ]) {
    assert.deepEqual(parser.parse(source), standard.parse(source), source);
  }
});
