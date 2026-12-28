import assert from "node:assert/strict";
import test from "node:test";
import { importRelativeImages } from "../src/desktop-relative-images.js";

test("native Markdown only imports local, in-directory image syntax and preserves rest", async () => {
  const hash = "a".repeat(64);
  const input = [
    "![one](images/my%20picture.png)", "![two][img]", "[img]: images/my%20picture.png",
    "![remote](https://example.com/image.jpg)", "![outside](../secret.png)",
    "![encoded](%2e%2e/secret.png)", "[video](clips/movie.mp4)",
    "`![code](images/code.png)`", "![missing](missing.webp)",
  ].join("\n\n");
  const calls: string[] = [];
  const result = await importRelativeImages(input, async (path) => {
    calls.push(path);
    if (path === "missing.webp") throw new Error("Missing");
    if (path.endsWith(".mp4")) return `${hash}.mp4`;
    return hash;
  });
  assert.deepEqual(calls, ["images/my picture.png", "clips/movie.mp4", "missing.webp"]);
  assert.equal(result.failed, 1);
  assert.match(result.markdown, new RegExp(`!\\[one\\]\\(zhiye://asset/${hash}\\)`));
  assert.match(result.markdown, new RegExp(`!\\[two\\]\\(zhiye://asset/${hash}\\)`));
  assert.ok(result.markdown.includes(`![本地视频](zhiye://video/${hash}.mp4)`));
  for (const unchanged of input.split("\n\n").slice(2).filter(text => !text.startsWith("[video]"))) assert.ok(result.markdown.includes(unchanged), unchanged);
});
