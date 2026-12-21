import type { ImageCompressionMode } from "../shared/editor-image";

const key = "zhiye:image-compression";

export function loadImageCompression(): ImageCompressionMode {
  try {
    const value = localStorage.getItem(key);
    return value === "quality" || value === "performance" ? value : "auto";
  } catch { return "auto"; }
}

export function saveImageCompression(value: ImageCompressionMode) {
  try { localStorage.setItem(key, value); return true; }
  catch { return false; }
}
