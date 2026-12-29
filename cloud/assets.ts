import type { R2Bucket } from "./backup";
import { CloudHttpError } from "./extension";
import { publicUrl } from "./net";
import { fromMarkdown } from "mdast-util-from-markdown";
import { MAX_X_MEDIA_ITEMS } from "../shared/tweet-video";

/**
 * Cloud-side document image cache.
 *
 * A cloud document's Markdown references remote images by URL. To keep those
 * images available without re-hitting the origin (and without leaking the
 * reader's IP to a third party), capture and clip fetch the image bytes once,
 * store them in an R2 bucket keyed by their SHA-256 content hash, and rewrite
 * the Markdown image destination to the portable `zhiye://asset/<hash>` scheme.
 * That scheme is origin-agnostic: the web worker serves it as
 * `/api/assets/<hash>` and the desktop app resolves it to a local asset.
 *
 * The cloud never stores an image if it could not be fetched or does not pass
 * its content-type/signature check; such images keep their original URL so a
 * single failing asset never breaks the whole document. The D1 schema is
 * unchanged — references live in `markdown` and the bytes live in R2.
 */

/**
 * Per-document asset budget. Media-heavy articles exhaust a small budget well
 * before their last image: a GIF-heavy explainer measures about 55 MiB across
 * 39 images, and the original 20 MiB / 32-image budget ran out around the
 * seventeenth, leaving every later image without a cached copy. Since the
 * reader never re-connects to the origin, those images render as placeholders.
 * The per-file bound matches the app's offline-image ceiling, and one
 * document's total stays inside the cloud archive's decompression limit.
 * Concurrency is held at three: each in-flight response is buffered twice while
 * it is read and copied, so a larger per-file bound has to be paid for with
 * fewer simultaneous files.
 */
export const MAX_ASSETS_PER_DOCUMENT = 64;
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_ASSET_BYTES = 64 * 1024 * 1024;
export const ASSET_CONCURRENCY = 3;
const ASSET_HOST = "asset";
const ASSET_URI = /^zhiye:\/\/asset\/([a-f0-9]{64})$/u;
const HASH = /^[a-f0-9]{64}$/u;

export type AssetMimeType = "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/avif";

export function assetUri(hash: string): string {
  return `zhiye://${ASSET_HOST}/${hash}`;
}

export function assetHashFromUri(uri: string): string | null {
  if (typeof uri !== "string") return null;
  const match = ASSET_URI.exec(uri.trim());
  return match ? match[1]! : null;
}

export function detectImageMime(body: Uint8Array): AssetMimeType | null {
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return "image/jpeg";
  if (body.length >= 8 && body.subarray(0, 8).join(",") === "137,80,78,71,13,10,26,10") return "image/png";
  if (body.length >= 6 && ["GIF87a", "GIF89a"].includes(String.fromCharCode(...body.subarray(0, 6)))) return "image/gif";
  if (body.length >= 12 &&
    body.subarray(0, 4).every((byte, index) => byte === [82, 73, 70, 70][index]!) &&
    body.subarray(8, 12).every((byte, index) => byte === [87, 69, 66, 80][index]!)) return "image/webp";
  const isFtyp = body.length >= 16 &&
    body.subarray(4, 8).every((byte, index) => byte === [102, 116, 121, 112][index]!);
  if (isFtyp) {
    const boxSize = (body[0]! << 24) | (body[1]! << 16) | (body[2]! << 8) | body[3]!;
    if (boxSize >= 16 && boxSize <= body.length) {
      const brands: string[] = [String.fromCharCode(...body.subarray(8, 12))];
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        brands.push(String.fromCharCode(...body.subarray(offset, offset + 4)));
      }
      if (brands.some((brand) => brand === "avif" || brand === "avis")) return "image/avif";
    }
  }
  return null;
}

/** Allow common content-type aliases so a valid image is not rejected over header wording. */
function contentTypeMatches(mime: AssetMimeType, contentType: string): boolean {
  if (mime === "image/jpeg") return ["image/jpeg", "image/jpg", "image/pjpeg", "image/x-jpeg"].includes(contentType);
  if (mime === "image/png") return ["image/png", "image/x-png"].includes(contentType);
  if (mime === "image/gif") return contentType === "image/gif";
  if (mime === "image/webp") return contentType === "image/webp";
  if (mime === "image/avif") return contentType === "image/avif";
  return false;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether a Markdown image destination should be fetched (http/https, not an internal reference). */
function fetchableUrl(destination: string, baseUrl: string): string | null {
  if (!destination || destination.startsWith("zhiye:") || destination.startsWith("data:")) return null;
  const trimmed = destination.trim();
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.username || resolved.password || resolved.port === "0") return null;
    return resolved.href;
  } catch {
    return null;
  }
}

export interface FetchedAsset {
  bytes: Uint8Array;
  mime: AssetMimeType;
}

export type AssetResolver = (url: string) => Promise<void>;
export type AssetFetcher = (url: string, maxBytes: number) => Promise<FetchedAsset>;

/** Only X-owned photo URLs on a fixed HTTPS hostname on an X source page can use the
 * direct CDN route. The fixed provider-controlled hostname cannot be supplied
 * by an attacker; arbitrary hosts, credentials, ports and every other redirect
 * still go through the public-address check. Avoid two DNS fetches per photo:
 * 16 photos can exhaust the 50-external-subrequest Workers Free budget. */
function isXSource(baseUrl: string) {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "m.twitter.com"].includes(url.hostname);
  } catch { return false; }
}

function isXPhotoCdn(input: string) {
  try {
    const url = new URL(input);
    return url.protocol === "https:" && url.hostname === "pbs.twimg.com" &&
      !url.username && !url.password && !url.port &&
      /^\/media\/[A-Za-z0-9_-]+(?:\.(?:jpg|jpeg|png|gif|webp|avif))?$/iu.test(url.pathname);
  } catch { return false; }
}

async function defaultFetchImage(url: string, maxBytes: number, xSource: boolean): Promise<FetchedAsset> {
  // The caller already SSRF-validates the initial URL. Each redirect hop must
  // also be re-validated (mirrors cloud/capture.ts) so a public image server
  // cannot bounce the worker to a private/link-local address.
  let current = url;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetch(current, {
      redirect: "manual",
      headers: {
        Accept: "image/jpeg,image/png,image/gif,image/webp,image/avif",
        "User-Agent": "Zhiye/1.0 (+cloud image cache)",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel();
      if (!location || redirects === 5) {
        throw new CloudHttpError(502, "ASSET_FETCH_FAILED", "Image redirect is invalid or excessive");
      }
      const redirected = new URL(location, current).href;
      // Each redirect is checked independently, never allow a lookalike host.
      current = xSource && isXPhotoCdn(redirected) ? redirected : await publicUrl(redirected);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new CloudHttpError(502, "ASSET_FETCH_FAILED", "Image fetch returned a non-success status");
    }
    const contentType = (response.headers.get("Content-Type") || "").split(";", 1)[0]?.trim().toLowerCase();
    if (!contentType || !contentType.startsWith("image/")) {
      await response.body?.cancel();
      throw new CloudHttpError(415, "UNSUPPORTED_CONTENT_TYPE", "Image target did not return an image content type");
    }
    const declared = Number(response.headers.get("Content-Length") || 0);
    if (declared > maxBytes) {
      await response.body?.cancel();
      throw new CloudHttpError(413, "RESPONSE_TOO_LARGE", "Image exceeds the per-file limit");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new CloudHttpError(502, "ASSET_FETCH_FAILED", "Image response had no body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new CloudHttpError(413, "RESPONSE_TOO_LARGE", "Image exceeds the per-file limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const detected = detectImageMime(bytes);
    if (!detected || !contentTypeMatches(detected, contentType)) {
      throw new CloudHttpError(415, "UNSUPPORTED_CONTENT_TYPE", "Image content type does not match its file signature");
    }
    return { bytes, mime: detected };
  }
  throw new CloudHttpError(502, "ASSET_FETCH_FAILED", "Image redirect loop did not terminate");
}

interface MarkdownNode {
  type: string;
  alt?: string;
  title?: string | null;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

interface ImageDestination {
  node: MarkdownNode;
  start: number;
  end: number;
  title?: string | null;
  url: string | null;
}

function imageDestinations(markdown: string, baseUrl: string): ImageDestination[] {
  const destinations: ImageDestination[] = [];
  const seen = new Set<string>();
  let root: MarkdownNode;
  try {
    root = fromMarkdown(markdown) as MarkdownNode;
  } catch {
    return destinations;
  }
  const definitions = new Map<string, { url: string; title: string | null }>();
  const visitDefinitions = (node: MarkdownNode) => {
    if (node.type === "definition" && node.identifier && node.url) {
      definitions.set(node.identifier, { url: node.url, title: node.title ?? null });
    }
    for (const child of node.children ?? []) visitDefinitions(child);
  };
  visitDefinitions(root);
  const push = (node: MarkdownNode, raw: string, title = node.title) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined || end <= start || seen.has(`${start}:${end}`)) return;
    seen.add(`${start}:${end}`);
    destinations.push({ node, start, end, title, url: fetchableUrl(raw, baseUrl) });
  };
  const visitImages = (node: MarkdownNode) => {
    if (node.type === "image" && node.url) push(node, node.url);
    else if (node.type === "imageReference" && node.identifier) {
      const definition = definitions.get(node.identifier);
      if (definition) push(node, definition.url, definition.title);
    }
    for (const child of node.children ?? []) visitImages(child);
  };
  visitImages(root);
  return destinations;
}

function inlineImage(node: MarkdownNode, uri: string, title = node.title) {
  const alt = (node.alt ?? "").replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const suffix = typeof title === "string" ? ` ${JSON.stringify(title)}` : "";
  return `![${alt}](${uri}${suffix})`;
}

function rewriteMarkdown(markdown: string, rewritten: Map<ImageDestination, string>): string {
  if (!rewritten.size) return markdown;
  let result = markdown;
  for (const [destination, uri] of [...rewritten].sort(([left], [right]) => right.start - left.start)) {
    result = `${result.slice(0, destination.start)}${inlineImage(destination.node, uri, destination.title)}${result.slice(destination.end)}`;
  }
  return result;
}

export async function fetchDocumentAssets(
  env: { IMAGES: R2Bucket },
  markdown: string,
  baseUrl: string,
  options: { resolve?: AssetResolver; fetch?: AssetFetcher } = {},
): Promise<{ markdown: string; fetched: number }> {
  const xSource = isXSource(baseUrl);
  const resolve = options.resolve ?? (async (url: string) => {
    if (!(xSource && isXPhotoCdn(url))) await publicUrl(url);
  });
  const fetchAsset = options.fetch ?? ((url: string, maxBytes: number) => defaultFetchImage(url, maxBytes, xSource));
  // Filter to fetchable http(s) URLs first so internal/scheme references do not
  // consume the per-document budget.
  const candidates = imageDestinations(markdown, baseUrl)
    .filter((destination): destination is ImageDestination & { url: string } => destination.url !== null)
  const seenUrls = new Set<string>();
  const fetcheable = candidates.filter(({ url }) => {
    if (seenUrls.has(url)) return false;
    seenUrls.add(url);
    return true;
  }).slice(0, xSource ? MAX_X_MEDIA_ITEMS : MAX_ASSETS_PER_DOCUMENT);
  const rewritten = new Map<ImageDestination, string>();
  let fetched = 0;
  let storedBytes = 0;
  let reservedBytes = 0;
  const rawByUrl = new Map<string, ImageDestination[]>();
  for (const destination of candidates) {
    const list = rawByUrl.get(destination.url!) ?? [];
    list.push(destination);
    rawByUrl.set(destination.url!, list);
  }

  let next = 0;
  const run = async () => {
    while (next < fetcheable.length) {
      // Only committed bytes are allowed to end the loop for good: charging each
      // worker its maximum allocation up front made one worker exit while its
      // peers were still fetching, dropping trailing images that still fit.
      if (storedBytes >= MAX_DOCUMENT_ASSET_BYTES) break;
      const destination = fetcheable[next++]!;
      const url = destination.url!;
      const allocation = Math.min(MAX_ASSET_BYTES, MAX_DOCUMENT_ASSET_BYTES - storedBytes);
      let reserved = 0;
      try {
        await resolve(url);
        const asset = await fetchAsset(url, allocation);
        // Reserve the bytes before the first await: two workers checking the same
        // stale count would otherwise both commit and overshoot the budget.
        if (storedBytes + reservedBytes + asset.bytes.length > MAX_DOCUMENT_ASSET_BYTES) continue;
        reserved = asset.bytes.length;
        reservedBytes += reserved;
        const hash = await sha256(asset.bytes);
        await env.IMAGES.put(hash, asset.bytes, { httpMetadata: { contentType: asset.mime } });
        reservedBytes -= reserved;
        reserved = 0;
        storedBytes += asset.bytes.length;
        const uri = assetUri(hash);
        for (const item of rawByUrl.get(url) ?? []) rewritten.set(item, uri);
        fetched += 1;
      } catch {
        reservedBytes -= reserved;
        // A failing image keeps its original URL so the document stays usable.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ASSET_CONCURRENCY, fetcheable.length) }, run));

  return { markdown: rewriteMarkdown(markdown, rewritten), fetched };
}

export async function handleAssetRequest(
  images: R2Bucket,
  url: URL,
  rangeHeader: string | null = null,
  head = false,
): Promise<Response | null> {
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/assets/")) return null;
  const hash = pathname.slice("/api/assets/".length);
  if (!HASH.test(hash)) return new Response(null, { status: 404 });
  // Ordinary image reads keep their existing single R2 request; only ranges/HEAD need metadata first.
  const wholeRequest = !head && !rangeHeader;
  const whole = wholeRequest ? await images.get(hash) : null;
  const metadata = wholeRequest ? whole : await images.head(hash);
  if (!metadata) return new Response(null, { status: 404 });
  const headers = new Headers({
    "Cache-Control": "private, max-age=31536000, immutable",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Type": metadata.httpMetadata?.contentType ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": String(metadata.size),
  });
  let range: { offset: number; length: number } | undefined;
  if (rangeHeader && !head) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader);
    const size = metadata.size;
    let start = match?.[1] ? Number(match[1]) : NaN;
    let end = match?.[2] ? Number(match[2]) : size - 1;
    if (match && !match[1] && match[2]) { start = Math.max(0, size - Number(match[2])); end = size - 1; }
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start || (!match[1] && Number(match[2]) === 0)) {
      headers.set("Content-Range", `bytes */${size}`); headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }
    end = Math.min(end, size - 1);
    range = { offset: start, length: end - start + 1 };
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(range.length));
  }
  if (head) return new Response(null, { headers });
  const object = whole ?? await images.get(hash, range ? { range } : undefined);
  if (!object) return new Response(null, { status: 404 });
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
