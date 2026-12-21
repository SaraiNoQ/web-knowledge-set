import { assertEditorImageDimensions, EDITOR_IMAGE_MAX_BYTES, EDITOR_IMAGE_SIGNATURE } from "./editor-image.js";

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ ((index & 1) ? 0xedb88320 : 0);
  return index;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const value of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ value) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

const invalid = () => new Error("Invalid editor PNG");

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** The upload wire format is a bounded, static 8-bit RGB or RGBA PNG.
 * Validate the complete container and compressed scanlines, then emit only
 * pixel-bearing chunks. Neither client MIME nor metadata enters storage. */
export async function sanitizeEditorPng(input: Uint8Array) {
  if (input.length > EDITOR_IMAGE_MAX_BYTES || !EDITOR_IMAGE_SIGNATURE.every((value, i) => input[i] === value)) throw invalid();
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let header: Uint8Array | undefined;
  let rowSize = 0, height = 0, compressedSize = 0, ended = false, afterIdat = false;
  const parts: Uint8Array[] = [];
  for (let offset = 8, count = 0; offset < input.length; count++) {
    if (count >= 8192 || input.length - offset < 12) throw invalid();
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > input.length) throw invalid();
    const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type) ||
        crc32(input.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) throw invalid();
    const data = input.subarray(offset + 8, end - 4);
    if (!header && type !== "IHDR") throw invalid();
    offset = end;
    if (type === "IHDR") {
      if (header || length !== 13 || data[8] !== 8 || (data[9] !== 2 && data[9] !== 6) ||
          data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw invalid();
      const dimensions = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const width = dimensions.getUint32(0);
      height = dimensions.getUint32(4);
      assertEditorImageDimensions(width, height);
      rowSize = 1 + width * (data[9] === 2 ? 3 : 4);
      header = data;
    } else if (type === "IDAT") {
      if (afterIdat) throw invalid();
      parts.push(data);
      compressedSize += length;
    } else if (type === "IEND") {
      if (length !== 0 || end !== input.length) throw invalid();
      ended = true;
      break;
    } else {
      // Reject unsupported critical/animation chunks; strip non-pixel ancillary metadata.
      if (/^[A-Z]/u.test(type) || ["acTL", "fcTL", "fdAT", "tRNS"].includes(type)) throw invalid();
      if (parts.length) afterIdat = true;
    }
  }
  if (!header || !ended || compressedSize === 0) throw invalid();
  const compressed = new Uint8Array(compressedSize);
  let offset = 0;
  for (const part of parts) { compressed.set(part, offset); offset += part.length; }
  const expectedSize = rowSize * height;
  const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const rows = new Uint8Array(expectedSize);
  let decoded = 0, nextFilter = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      const end = decoded + item.value.length;
      if (end > expectedSize) throw invalid();
      for (; nextFilter < end; nextFilter += rowSize) {
        if (item.value[nextFilter - decoded]! > 4) throw invalid();
      }
      rows.set(item.value, decoded);
      decoded = end;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (decoded !== expectedSize) throw invalid();
  // Recompress validated scanlines so no original compressed stream or metadata is retained.
  const pixels = new Uint8Array(await new Response(new Blob([rows]).stream()
    .pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const out = new Uint8Array(57 + pixels.length);
  if (out.length > EDITOR_IMAGE_MAX_BYTES) throw invalid();
  out.set(EDITOR_IMAGE_SIGNATURE);
  out.set(chunk("IHDR", header), 8);
  out.set(chunk("IDAT", pixels), 33);
  out.set(chunk("IEND", new Uint8Array()), out.length - 12);
  return out;
}
