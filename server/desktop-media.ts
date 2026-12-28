import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, lstatSync, mkdirSync, renameSync, rmSync, existsSync, readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_LOCAL_VIDEO_BYTES = 64 * 1024 * 1024;
export function localVideoType(body: Uint8Array): "mp4" | "webm" | null {
  const b = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (b.length >= 16 && b.toString("ascii", 4, 8) === "ftyp" && b.readUInt32BE(0) >= 16 && b.readUInt32BE(0) <= b.length) return "mp4";
  // EBML magic and WebM DocType; exclude arbitrary Matroska or mislabeled data.
  if (b.length >= 16 && b.readUInt32BE(0) === 0x1a45dfa3 && b.subarray(0, 128).includes(Buffer.from([0x42,0x82,0x84,0x77,0x65,0x62,0x6d]))) return "webm";
  return null;
}

function videosRoot(dataDir: string, create: boolean) {
  const root = join(dataDir, "videos");
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("Unsafe video directory");
  return root;
}
export function localVideoPath(dataDir: string, filename: string) {
  if (!/^[a-f0-9]{64}\.(?:mp4|webm)$/u.test(filename)) throw new Error("Invalid video identifier");
  const path = join(videosRoot(dataDir, false), filename);
  if (!lstatSync(path).isFile()) throw new Error("Unsafe video file");
  return path;
}

export function storeLocalVideo(dataDir: string, body: Buffer) {
  const format = localVideoType(body);
  if (!format || body.length > MAX_LOCAL_VIDEO_BYTES) throw new Error("Invalid or oversized video");
  const hash = createHash("sha256").update(body).digest("hex");
  const filename = `${hash}.${format}`;
  const root = videosRoot(dataDir, true);
  const path = join(root, filename);
  if (existsSync(path)) {
    const existing = localVideoPath(dataDir, filename);
    if (lstatSync(existing).size !== body.length || createHash("sha256").update(readFileSync(existing)).digest("hex") !== hash)
      throw new Error("Existing video content is invalid");
    return filename;
  }
  const temp = join(root, `.video-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, body, { mode: 0o600, flush: true, flag: "wx" });
    renameSync(temp, path);
    if (process.platform !== "win32") { const dir = openSync(root, "r"); try { fsyncSync(dir); } finally { closeSync(dir); } }
  } finally { rmSync(temp, { force: true }); }
  return filename;
}

export function videoByteRange(header: string | undefined, size: number) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header);
  if (!match || (!match[1] && !match[2])) throw new Error("Invalid range");
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) throw new Error("Invalid range");
  return {start, end};
}
