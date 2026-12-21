import { assertEditorImageDimensions, EDITOR_IMAGE_MAX_BYTES } from "../../shared/editor-image";

function rasterHeader(bytes: Uint8Array): { type: string; width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (at: number, text: string) => Array.from(text).every((char, i) => bytes[at + i] === char.charCodeAt(0));
  const invalid = () => new Error("只支持有效的 PNG、JPEG 和静态 WebP 图片。");
  if (bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(8) === 13 && has(12, "IHDR")) {
    // Animated PNG isn't supported by the editor. Walk length-prefixed chunks
    // before decoding so a malformed chunk cannot defeat the animation check.
    for (let position = 8, count = 0; position < bytes.length; count++) {
      if (count >= 8192 || position + 12 > bytes.length) throw invalid();
      const length = view.getUint32(position);
      if (length > bytes.length - position - 12 || has(position + 4, "acTL")) throw invalid();
      position += length + 12;
      if (has(position - length - 8, "IEND") && (position !== bytes.length || length !== 0)) throw invalid();
    }
    return { type: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let offset = 2; offset < bytes.length;) {
      if (bytes[offset++] !== 0xff) throw invalid();
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) throw invalid();
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) throw invalid();
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (length < 8 || bytes[offset + 2] !== 8) throw invalid();
        return { type: "image/jpeg", width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
      }
      offset += length;
    }
  }
  if (bytes.length >= 25 && has(0, "RIFF") && has(8, "WEBP") && view.getUint32(4, true) === bytes.length - 8) {
    let declared: { width: number; height: number } | undefined;
    let frame: { width: number; height: number } | undefined;
    for (let at = 12, count = 0; at < bytes.length; count++) {
      if (count >= 8192 || at + 8 > bytes.length) throw invalid();
      const size = view.getUint32(at + 4, true);
      const payload = at + 8, next = payload + size + (size & 1);
      if (next > bytes.length || has(at, "ANIM") || has(at, "ANMF")) throw invalid();
      if (has(at, "VP8X")) {
        if (at !== 12 || size !== 10 || (bytes[payload]! & 2)) throw invalid();
        const dimension = (offset: number) => 1 + view.getUint16(offset, true) + 65536 * bytes[offset + 2]!;
        declared = { width: dimension(payload + 4), height: dimension(payload + 7) };
      } else if (has(at, "VP8L")) {
        if (frame || size < 5 || bytes[payload] !== 0x2f) throw invalid();
        const dimensions = view.getUint32(payload + 1, true);
        frame = { width: 1 + (dimensions & 0x3fff), height: 1 + ((dimensions >>> 14) & 0x3fff) };
      } else if (has(at, "VP8 ")) {
        if (frame || size < 10 || !has(payload + 3, "\x9d\x01\x2a")) throw invalid();
        frame = { width: view.getUint16(payload + 6, true) & 0x3fff, height: view.getUint16(payload + 8, true) & 0x3fff };
      }
      at = next;
    }
    if (frame && (!declared || (declared.width === frame.width && declared.height === frame.height))) return { type: "image/webp", ...frame };
  }
  throw invalid();
}

async function normalize(file: File) {
  if (!file.size || file.size > EDITOR_IMAGE_MAX_BYTES) throw new Error("图片文件需大于 0 且不超过 8 MiB。");
  const bytes = await file.arrayBuffer();
  const { type, width, height } = rasterHeader(new Uint8Array(bytes));
  try { assertEditorImageDimensions(width, height); }
  catch { throw new Error("图片尺寸过大：最长边不得超过 4096，且总像素不得超过 4194304。"); }
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    throw new Error("此浏览器不支持后台图片检查，请使用更新的浏览器。");
  }
  const bitmap = await createImageBitmap(new Blob([bytes], { type })).catch(() => {
    throw new Error("无法解码图片，文件可能已损坏。");
  });
  try {
    assertEditorImageDimensions(bitmap.width, bitmap.height);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法初始化图片检查。");
    context.drawImage(bitmap, 0, 0);
    // Upload only freshly encoded pixels, never the original file or its metadata.
    const png = await canvas.convertToBlob({ type: "image/png" });
    if (png.type !== "image/png" || !png.size || png.size > EDITOR_IMAGE_MAX_BYTES) {
      throw new Error("图片转换后超过 8 MiB，请缩小后重试。");
    }
    return png;
  } finally {
    bitmap.close();
  }
}

self.addEventListener("message", async (event: MessageEvent<File>) => {
  try {
    const image = await normalize(event.data);
    self.postMessage({ image });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "图片检查失败。" });
  }
});
