import { EDITOR_IMAGE_MAX_BYTES, EDITOR_IMAGE_MIME } from "../shared/editor-image";
import { sanitizeEditorPng } from "../shared/editor-image-png";
import type { R2Bucket } from "./backup";
import { CloudHttpError } from "./extension";

async function readImage(request: Request) {
  const tooLarge = () => new CloudHttpError(413, "REQUEST_TOO_LARGE", "Image exceeds the upload limit");
  if (Number(request.headers.get("Content-Length")) > EDITOR_IMAGE_MAX_BYTES) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw new CloudHttpError(422, "EDITOR_IMAGE_INVALID", "Image is empty");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > EDITOR_IMAGE_MAX_BYTES) throw tooLarge();
      chunks.push(item.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const input = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) { input.set(chunk, cursor); cursor += chunk.length; }
  return input;
}

export async function uploadEditorImage(request: Request, images: R2Bucket, assertWritable: () => Promise<void>) {
  const origin = request.headers.get("Origin");
  if (origin !== new URL(request.url).origin || request.headers.get("Sec-Fetch-Site") === "cross-site") {
    throw new CloudHttpError(403, "ORIGIN_REJECTED", "Cross-origin upload is not allowed");
  }
  if (request.headers.get("Content-Type") !== EDITOR_IMAGE_MIME) {
    throw new CloudHttpError(415, "EDITOR_IMAGE_INVALID", "Expected a PNG image");
  }
  await assertWritable();
  const input = await readImage(request);
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = await sanitizeEditorPng(input); }
  catch { throw new CloudHttpError(422, "EDITOR_IMAGE_INVALID", "Image is invalid or exceeds size limits"); }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  await assertWritable();
  await images.put(hash, bytes, { httpMetadata: { contentType: EDITOR_IMAGE_MIME }, onlyIf: { etagDoesNotMatch: "*" } });
  await assertWritable();
  return { hash };
}
