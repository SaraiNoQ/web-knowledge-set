import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { storeEditorImageFile } from "../server/assets.js";
import { openDatabase } from "../server/db.js";
import { createPortableBundle } from "../server/portable.js";
import { sanitizeEditorPng } from "../shared/editor-image-png.js";
import { assertEditorImageDimensions, resolveImageCompression } from "../shared/editor-image.js";
import { editorImageFixture } from "./editor-image-fixture.js";

test("editor PNG preserves pixels but strips authoring metadata", async () => {
  const clean = await sanitizeEditorPng(editorImageFixture());
  assert.equal(Buffer.from(clean).includes(Buffer.from("Author")), false);
  assert.deepEqual(await sanitizeEditorPng(clean), clean);
});

test("editor PNG rejects non-images, invalid filter, truncation and trailing bytes", async () => {
  const valid = editorImageFixture();
  for (const bytes of [Buffer.from("Not an image"), editorImageFixture(5), valid.subarray(0, -1),
    Buffer.concat([valid, Buffer.from([0])])]) {
    await assert.rejects(sanitizeEditorPng(bytes));
  }
  assert.throws(() => assertEditorImageDimensions(4096, 4096));
  assert.throws(() => assertEditorImageDimensions(4097, 1));
  assert.doesNotThrow(() => assertEditorImageDimensions(2048, 2048));
});

test("desktop editor images deduplicate and travel with portable document export", async () => {
  const root = mkdtempSync(join(tmpdir(), "zhiye-editor-image-"));
  const db = openDatabase(root);
  try {
    const document = db.createArticle("Editor attachment");
    const bytes = Buffer.from(await sanitizeEditorPng(editorImageFixture()));
    const hash = createHash("sha256").update(bytes).digest("hex");
    storeEditorImageFile(db, hash, bytes);
    assert.equal(db.attachEditorImage(document.id, hash, bytes.length), true);
    assert.equal(db.attachEditorImage(document.id, hash, bytes.length), true);
    assert.deepEqual({ ...db.editorImageBudget(document.id, hash) }, { count: 1, bytes: bytes.length, duplicate: 1 });
    const updated = db.updateDocument(document.id, document.revision, { markdown: `![图片](zhiye://asset/${hash})` });
    assert.equal(updated.kind, "updated");
    const bundle = unzipSync(await createPortableBundle(db, [document.id]));
    const path = Object.keys(bundle).find((name) => name.startsWith(`assets/${hash}-`));
    assert.ok(path);
    assert.deepEqual(Buffer.from(bundle[path]!), bytes);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("automatic editor compression keeps the inclusivity of both size boundaries", () => {
  const kib = 1024;
  assert.equal(resolveImageCompression("auto", 512 * kib - 1), "none");
  assert.equal(resolveImageCompression("auto", 512 * kib), "quality");
  assert.equal(resolveImageCompression("auto", 2 * 1024 * kib), "quality");
  assert.equal(resolveImageCompression("auto", 2 * 1024 * kib + 1), "performance");
  assert.equal(resolveImageCompression("quality", 8 * 1024 * kib), "quality");
  assert.equal(resolveImageCompression("performance", 128), "performance");
});
