export const EDITOR_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const EDITOR_IMAGE_MAX_PIXELS = 4_194_304;
export const EDITOR_IMAGE_MAX_SIDE = 4096;
export const EDITOR_IMAGE_MIME = "image/png";
export const EDITOR_IMAGE_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

export function assertEditorImageDimensions(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width > EDITOR_IMAGE_MAX_SIDE || height > EDITOR_IMAGE_MAX_SIDE || width * height > EDITOR_IMAGE_MAX_PIXELS) {
    throw new Error("图片尺寸过大或无效（最长边 4096 像素，最多约 419 万像素）。");
  }
}

export type ImageCompressionMode = "auto" | "quality" | "performance";
export const IMAGE_AUTO_SMALL_BYTES = 512 * 1024;
export const IMAGE_AUTO_LARGE_BYTES = 2 * 1024 * 1024;

export function resolveImageCompression(mode: ImageCompressionMode, sourceBytes: number): "none" | "quality" | "performance" {
  if (mode === "quality" || mode === "performance") return mode;
  if (sourceBytes < IMAGE_AUTO_SMALL_BYTES) return "none";
  return sourceBytes <= IMAGE_AUTO_LARGE_BYTES ? "quality" : "performance";
}
