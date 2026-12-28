import { defaultUrlTransform } from "react-markdown";

const ASSET_URI = /^zhiye:\/\/asset\/([a-f0-9]{64})$/u;

export function assetHashFromUri(src: string | undefined) {
  if (!src) return null;
  const match = ASSET_URI.exec(src.trim());
  return match ? match[1]! : null;
}

export function markdownUrlTransform(url: string) {
  return assetHashFromUri(url) || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && /^zhiye:\/\/video\/[a-f0-9]{64}\.(?:mp4|webm)$/u.test(url)) ? url : defaultUrlTransform(url);
}
