import { HOME_MAX_IMAGE_BYTES } from "../../shared/home";
import { assertEditorImageDimensions, EDITOR_IMAGE_MAX_BYTES, resolveImageCompression, type ImageCompressionMode } from "../../shared/editor-image";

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

interface ImageJob { file: File; preset: "article" | "cover"; compression: ImageCompressionMode }

async function encodePng(bitmap: ImageBitmap, edge: number, performance: boolean) {
  const ratio = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * ratio));
  const height = Math.max(1, Math.round(bitmap.height * ratio));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: performance });
  if (!context) throw new Error("无法初始化图片检查。");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  if (performance) {
    const frame = context.getImageData(0, 0, width, height);
    for (let i = 0; i < frame.data.length; i += 4) {
      // Lower RGB precision to give lossless PNG compression more repeated values.
      // Keep alpha unchanged so text overlays and transparent diagrams still work.
      for (let channel = 0; channel < 3; channel++) {
        const value = frame.data[i + channel]!;
        frame.data[i + channel] = Math.round(Math.round(value * 31 / 255) * 255 / 31);
      }
    }
    context.putImageData(frame, 0, 0);
  }
  // PNG ignores the canvas encoder's quality argument; alter pixels only for
  // the selected policy, and never send original bytes or metadata.
  const png = await canvas.convertToBlob({ type: "image/png" });
  if (png.type !== "image/png" || !png.size) throw new Error("图片编码失败。");
  return png;
}

async function normalize({ file, preset, compression }: ImageJob) {
  const cover = preset === "cover";
  const sourceLimit = cover ? 10 * 1024 * 1024 : EDITOR_IMAGE_MAX_BYTES;
  if (!file.size || file.size > sourceLimit) throw new Error(`图片文件需大于 0 且不超过 ${cover ? 10 : 8} MiB。`);
  const assertInputSize = (width: number, height: number) => {
    if (!cover) return assertEditorImageDimensions(width, height);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
        Math.max(width, height) > 8192 || width * height > 16_000_000) {
      throw new Error("封面原图最长边须不超过 8192 像素，总像素不超过 1600 万。");
    }
  };
  const bytes = await file.arrayBuffer();
  const { type, width, height } = rasterHeader(new Uint8Array(bytes));
  assertInputSize(width, height);
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    throw new Error("此浏览器不支持后台图片检查，请使用更新的浏览器。");
  }
  const bitmap = await createImageBitmap(new Blob([bytes], { type })).catch(() => {
    throw new Error("无法解码图片，文件可能已损坏。");
  });
  try {
    assertInputSize(bitmap.width, bitmap.height);
    const policy = resolveImageCompression(compression, file.size);
    const limit = cover ? HOME_MAX_IMAGE_BYTES : EDITOR_IMAGE_MAX_BYTES;
    const edge = Math.min(Math.max(bitmap.width, bitmap.height), cover ? 1600 : Infinity);
    const baseline = await encodePng(bitmap, edge, false);
    let best = baseline;

    if (policy === "quality" && baseline.size > Math.min(file.size, limit)) {
      // Try one modest reduction, keep full detail unless the result is smaller.
      const candidate = await encodePng(bitmap, Math.max(1, Math.floor(edge * .9)), false);
      if (candidate.size < best.size) best = candidate;
    } else if (policy === "performance") {
      const currentEdge = Math.min(edge, 1280);
      const target = Math.min(limit, Math.max(32 * 1024, Math.floor(file.size * .45)));
      for (const scale of [1, .75, .56, .42]) {
        const candidate = await encodePng(bitmap, Math.max(1, Math.floor(currentEdge * scale)), true);
        if (candidate.size < best.size) best = candidate;
        if (best.size <= target && candidate.size <= target) break;
      }
    }
    if (best.size > limit) {
      throw new Error(cover ? "转换后的封面超过 2 MB，请切换到性能档或缩小图片。" : "转换后的图片超过 8 MiB，请切换到性能档或缩小图片。");
    }
    return best;
  } finally {
    bitmap.close();
  }
}

self.addEventListener("message", async (event: MessageEvent<ImageJob>) => {
  try {
    const image = await normalize(event.data);
    self.postMessage({ image });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "图片检查失败。" });
  }
});
