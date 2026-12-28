import { localVideoPath, storeLocalVideo, videoByteRange, MAX_LOCAL_VIDEO_BYTES } from "./desktop-media.js";
import { historyBefore } from "../shared/document-history.js";
import { validQuestionScope } from "../shared/question-scope.js";
import { HomeError } from "../shared/home.js";
import { localHome, uploadHomeCover, localHomeCover } from "./home.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, createReadStream, existsSync, fsyncSync, openSync, rmSync, statSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { unzipSync } from "fflate";

import type {
  BatchDocumentAction,
  BatchDocumentsRequest,
  BrowserExtensionKind,
  CaptureErrorCode,
  CaptureMode,
  CaptureStatus,
  DataSafetyStatus,
  DocumentFilters,
  DocumentSearchScope,
  DocumentSort,
  DerivedResultType,
  KnowledgeDocument,
  ImportKind,
  ImportStrategy,
  LibraryItemKind,
  PaperBlock,
  RecentFilter,
  StartDerivedTaskInput,
  StartupStatus,
  TranslationLanguage,
} from "../shared/types.js";
import { TRANSLATION_LANGUAGES } from "../shared/types.js";
import { PAPER_MAX_PAGES, PAPER_PAGE_IMAGE_MAX_BYTES, PAPER_PAGE_IMAGE_TYPE, paperUploadFileName } from "../shared/paper.js";
import { EDITOR_IMAGE_MAX_BYTES, EDITOR_IMAGE_MIME } from "../shared/editor-image.js";
import { sanitizeEditorPng } from "../shared/editor-image-png.js";
import { cacheDocumentAssets, storeEditorImageFile, type AssetFetchFunction } from "./assets.js";
import { createAuth } from "./auth.js";
import { pluginWorkerDocument } from "../shared/plugin-worker.js";
import { parseSelectionTranslation, ReaderInputError } from "../shared/reader-tools.js";
import { createReadingRepository, ReadingDataError } from "../shared/reading-data.js";
import {
  BACKUP_ARCHIVE_MIME,
  BackupError,
  createBackupArchive,
  MAX_BACKUP_ARCHIVE_BYTES,
  recoverInterruptedRestore,
  restoreBackup,
} from "./backup.js";
import {
  cleanupOrphanSnapshots,
  createRecordedBackup,
  DataSafetyError,
  dataSafetyHealth,
  deleteRecordedBackup,
  defaultBackupRoot,
  errorDetails,
  importRecordedBackup,
  listRecoveryBackups,
  pruneAutomaticBackups,
  reconcileBackupRecords,
  resolveBackupRecord,
  verifyBackupRecord,
} from "./data-safety.js";
import { importCloudJsonBackup, importCloudZipBackup } from "./cloud-backup.js";
import {
  CURRENT_SCHEMA_VERSION,
  KnowledgeDatabase,
  migrateDatabase,
  openDatabase,
  type CaptureResult,
  type DocumentPatch,
} from "./db.js";
import {
  createDiagnosticBundle,
  createDiagnosticReport,
  diagnosticCode,
  type DiagnosticLogInput,
  type DiagnosticsLogger,
} from "./diagnostics.js";
import { extractHtml } from "./extract.js";
import { ImportParseError, parseImportRequest } from "./import.js";
import {
  createDerivedTasks,
  createDocumentTitle,
  LlmError,
  llmApiKeyInput,
  llmConnectionTestInput,
  llmSettingsInput,
  type ResolveLlmTarget,
} from "./llm.js";
import { createPaperTasks } from "./paper.js";
import { SemanticError, SemanticTasks, semanticApiKeyInput, semanticSettingsInput } from "./semantic.js";
import { parseSemanticVectorIds } from "../shared/semantic.js";
import { safeFetchBinary } from "./safe-fetch.js";
import { studyAdapter } from "../shared/study-adapter.js";
import { handleStudyApi } from "../shared/study-http.js";
import { prepareQuestion, parseStudyAnswer, QUESTION_PROMPT } from "../shared/study-analysis.js";
import { checkLocalSource } from "./study.js";
import {
  createPortableBundle,
  PortableError,
  promotePortableAssets,
  stagePortableBundle,
} from "./portable.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_COMPRESSED_SNAPSHOT_BYTES = 6 * 1024 * 1024;
const MAX_PAPER_PDF_BYTES = 50 * 1024 * 1024;
const MAX_PAPER_PAGE_IMAGE_BYTES = PAPER_PAGE_IMAGE_MAX_BYTES;
const DATA_EPOCH_HEADER = "X-Zhiye-Data-Epoch";
const unsafeControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const JSON_MUTATION_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const EXTENSION_PUBLIC_PATHS = new Set(["/api/browser-extension/pair", "/api/browser-extension/clips"]);
const captureErrorCodes = new Set<CaptureErrorCode>([
  "INVALID_URL",
  "BLOCKED_ADDRESS",
  "FETCH_TIMEOUT",
  "RESPONSE_TOO_LARGE",
  "UNSUPPORTED_CONTENT_TYPE",
  "HTTP_ERROR",
  "EXTRACTION_EMPTY",
  "BROWSER_FAILED",
  "CAPTURE_CANCELLED",
  "INTERNAL_ERROR",
]);
const statuses = new Set<CaptureStatus>(["queued", "fetching", "extracting", "ready", "failed"]);
const captureModes = new Set<CaptureMode>(["http", "browser"]);
const searchScopes = new Set<DocumentSearchScope>(["all", "title", "body", "source"]);
const libraryItemKinds = new Set<LibraryItemKind>(["article", "paper"]);
const documentSorts = new Set<DocumentSort>(["updated", "created", "title"]);
const derivedResultTypes = new Set<DerivedResultType>(["summary", "outline", "keywords", "tag-suggestions", "translation"]);
const importKinds = new Set<ImportKind>(["urls", "bookmarks", "markdown"]);
const importStrategies = new Set<ImportStrategy>(["skip", "copy", "update"]);
const documentFilterKeys = new Set([
  "q", "scope", "caseSensitive", "kind", "tag", "collectionId", "folderId", "unfiled", "status", "favorite", "archived", "unorganized",
  "from", "to", "captureMode", "sort", "page", "trash",
]);
const batchActions = new Set<BatchDocumentAction>([
  "add-tag",
  "remove-tag",
  "add-collection",
  "remove-collection",
  "archive",
  "unarchive",
  "trash",
  "restore",
]);
const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".zip": "application/zip",
};
const contentSecurityPolicy = [
  "default-src 'self'",
  "connect-src 'self' ipc: http://ipc.localhost",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "script-src 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

function securityHeaders() {
  return {
    "Content-Security-Policy": contentSecurityPolicy,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}

export interface CapturedPage {
  extractorVersion?: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  finalUrl: string;
  canonicalUrl: string | null;
  markdown: string;
  mode: CaptureMode;
  warning: string | null;
  rawHtml: string;
  httpStatus: number | null;
}

export type CaptureFunction = (url: string) => Promise<CapturedPage>;

export interface AppOptions {
  dataDir: string;
  database: KnowledgeDatabase | null;
  recoveryError?: unknown;
  backupRoot?: string;
  staticDir?: string;
  bootstrapToken?: string;
  sessionToken?: string;
  dev?: boolean;
  trustedLocalhost?: boolean;
  capture?: CaptureFunction;
  fetchAsset?: AssetFetchFunction;
  startWorker?: boolean;
  onDesktopCloseReady?: (attemptId: string) => void;
  llmApiKey?: string;
  llmApiKeyEndpoint?: string;
  semanticApiKey?: string;
  resolveLlmTarget?: ResolveLlmTarget;
  appVersion?: string;
  diagnostics?: DiagnosticsLogger;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...securityHeaders(),
  });
  response.end(JSON.stringify(value));
}

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  document?: unknown,
  draft?: unknown,
) {
  sendJson(response, status, {
    error: {
      code,
      message,
      ...(document !== undefined ? { document } : {}),
      ...(draft !== undefined ? { draft } : {}),
    },
  });
}

export function hasLocalHost(rawHeaders: readonly string[]) {
  const hosts: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === "host") hosts.push(rawHeaders[index + 1]!);
  }
  if (hosts.length !== 1) return false;
  const match = /^(?:localhost|127\.0\.0\.1)(?::(\d{1,5}))?$/iu.exec(hosts[0]!);
  if (!match) return false;
  const port = match[1] === undefined ? null : Number(match[1]);
  return port === null || (port > 0 && port <= 65_535);
}

function sameOrigin(request: IncomingMessage) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const expected = new URL(`http://${request.headers.host}`);
    return parsed.protocol === "http:" && parsed.origin === expected.origin;
  } catch {
    return false;
  }
}

function browserExtensionOrigin(value: string | undefined): BrowserExtensionKind | null {
  if (!value) return null;
  if (/^chrome-extension:\/\/[a-p]{32}$/u.test(value)) return "chrome";
  if (/^moz-extension:\/\/[0-9a-f-]{36}$/iu.test(value)) return "firefox";
  return null;
}

function pairingCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return [...randomBytes(10)].map((byte) => alphabet[byte! & 31]).join("");
}

function guardBrowserExtensionMutation(request: IncomingMessage) {
  const browser = browserExtensionOrigin(request.headers.origin);
  if (!browser) throw new HttpError(403, "EXTENSION_ORIGIN_REJECTED", "Browser extension origin required");
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new HttpError(415, "JSON_REQUIRED", "Content-Type must be application/json");
  return browser;
}

function extensionCorsHeaders(response: ServerResponse, origin: string) {
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "POST");
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  response.setHeader("Vary", "Origin");
}

function guardMutation(request: IncomingMessage) {
  if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "JSON_REQUIRED", "Content-Type must be application/json");
  }
}

async function readJson(request: IncomingMessage) {
  const limit = 10 * 1024 * 1024;
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, "REQUEST_TOO_LARGE", "JSON body is too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "REQUEST_TOO_LARGE", "JSON body is too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be a JSON object");
  }
}

async function readBinary(request: IncomingMessage, limit: number) {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "REQUEST_TOO_LARGE", "Request body is too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "REQUEST_TOO_LARGE", "Request body is too large");
    chunks.push(buffer);
  }
  if (!size) throw new HttpError(400, "EMPTY_ZIP", "ZIP request body is empty");
  return Buffer.concat(chunks);
}

function backupArchiveLength(request: IncomingMessage) {
  const value = request.headers["content-length"];
  if (value === undefined) {
    throw new HttpError(411, "CONTENT_LENGTH_REQUIRED", "Backup archive Content-Length is required");
  }
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new HttpError(400, "INVALID_CONTENT_LENGTH", "Backup archive Content-Length is invalid");
  }
  const bytes = Number(value);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_BACKUP_ARCHIVE_BYTES) {
    throw new HttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Backup archive exceeds 2 GiB");
  }
  return bytes;
}

/** A cloud backup is never larger than 8 MiB; buffer anything below this ceiling so we can sniff it. */
const CLOUD_JSON_BODY_LIMIT = 16 * 1024 * 1024;
const CLOUD_BACKUP_MIME = "application/vnd.zhiye.cloud-backup+json";
const CLOUD_ZIP_MIME = "application/vnd.zhiye.cloud-backup+zip";
const CLOUD_ZIP_FORMAT = "zhiye-cloud-backup";
const CLOUD_ZIP_BODY_LIMIT = 512 * 1024 * 1024;

function paperPdfUrl(value: string) {
  const url = new URL(value);
  if (url.hostname === "arxiv.org" && /^(?:\/abs|\/html)\//u.test(url.pathname)) {
    const id = url.pathname.split("/").filter(Boolean).at(-1)?.replace(/\.pdf$/iu, "");
    if (id) return `https://arxiv.org/pdf/${id}.pdf`;
  }
  return value;
}

async function fetchPaperPdf(value: string) {
  const final = await safeFetchBinary(paperPdfUrl(value), {
    maxBytes: MAX_PAPER_PDF_BYTES,
    accept: "application/pdf,application/octet-stream;q=0.8",
  });
  const contentType = final.contentType.toLowerCase();
  if (contentType !== "application/pdf" && final.body.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new HttpError(415, "PAPER_PDF_REQUIRED", "论文来源没有返回 PDF 文件");
  }
  return { ...final, sourceUrl: value };
}

function paperBlocksInput(value: unknown): PaperBlock[] {
  if (!Array.isArray(value) || value.length > 500) throw new HttpError(400, "INVALID_PAPER_PAGE", "translationBlocks is invalid");
  const allowed = new Set(["heading", "paragraph", "formula", "table", "figure", "caption", "reference"]);
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new HttpError(400, "INVALID_PAPER_PAGE", `Block ${index + 1} is invalid`);
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || item.id.length > 200 || typeof item.original !== "string" || typeof item.translation !== "string" ||
        !allowed.has(String(item.type)) || !Array.isArray(item.assetIds) || item.assetIds.some((asset) => typeof asset !== "string")) {
      throw new HttpError(400, "INVALID_PAPER_PAGE", `Block ${index + 1} is invalid`);
    }
    return {
      id: item.id,
      type: item.type as PaperBlock["type"],
      original: item.original,
      translation: item.translation,
      assetIds: [...new Set(item.assetIds as string[])],
    };
  });
}

async function readRequestBody(request: IncomingMessage, bytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > bytes) throw new HttpError(413, "BODY_TOO_LARGE", "Request body exceeds its declared length");
    chunks.push(value);
  }
  if (total !== bytes) throw new HttpError(400, "BODY_MISMATCH", "Request body length does not match Content-Length");
  return Buffer.concat(chunks, total);
}

function looksLikeCloudJsonArchive(body: Buffer) {
  // A ZIP archive never begins with an ASCII '{'; cloud JSON always does.
  if (body[0] !== 0x7b) return false;
  try {
    const value = JSON.parse(body.toString("utf8")) as unknown;
    return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
      (value as { format?: unknown }).format === CLOUD_ZIP_FORMAT;
  } catch {
    return false;
  }
}

function looksLikeCloudZipArchive(body: Buffer) {
  // A ZIP begins with the PK local-file header; peek at its manifest to tell a
  // cloud archive (zhiye-cloud-backup) apart from a local .zhiye-backup.
  if (body[0] !== 0x50 || body[1] !== 0x4b) return false;
  try {
    const unpacked = unzipSync(new Uint8Array(body));
    const manifest = unpacked["manifest.json"];
    if (!manifest) return false;
    const value = JSON.parse(new TextDecoder().decode(manifest)) as { format?: unknown };
    return value.format === CLOUD_ZIP_FORMAT;
  } catch {
    return false;
  }
}

async function* bufferedArchiveSource(body: Uint8Array): AsyncGenerator<Uint8Array> {
  yield body;
}

function operationAbort(request: IncomingMessage, response: ServerResponse) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const close = () => { if (!response.writableEnded) cancel(); };
  if (request.aborted || response.destroyed) cancel();
  request.once("aborted", cancel);
  response.once("close", close);
  return {
    signal: controller.signal,
    dispose() {
      request.off("aborted", cancel);
      response.off("close", close);
    },
  };
}

function normalizeUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) {
    throw new HttpError(400, "INVALID_URL", "A valid HTTP or HTTPS URL is required");
  }
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      throw new Error("unsupported URL");
    }
    url.hash = "";
    return url.toString();
  } catch {
    throw new HttpError(400, "INVALID_URL", "A valid HTTP or HTTPS URL is required");
  }
}

function decodeId(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "INVALID_PATH", "Invalid document identifier");
  }
}

function documentPatch(body: Record<string, unknown>) {
  const revision = bodyRevision(body);
  const allowed = new Set([
    "revision",
    "title",
    "markdown",
    "tags",
    "author",
    "publishedAt",
    "sourceNote",
    "favorite",
    "archived",
    "collectionIds",
    "folderId",
    "recordHistory",
  ]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    throw new HttpError(400, "INVALID_DOCUMENT_PATCH", "Document patch contains an unknown field");
  }
  const patch: DocumentPatch = {};
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 1000) {
      throw new HttpError(400, "INVALID_TITLE", "title must be a non-empty string under 1000 characters");
    }
    patch.title = body.title.trim();
  }
  if (body.markdown !== undefined) {
    if (typeof body.markdown !== "string") {
      throw new HttpError(400, "INVALID_MARKDOWN", "markdown must be a string");
    }
    patch.markdown = body.markdown;
  }
  if (body.tags !== undefined) {
    patch.tags = tagsValue(body.tags);
  }
  if (body.author !== undefined) {
    patch.author = nullableText(body.author, "author", 1000);
  }
  if (body.publishedAt !== undefined) {
    patch.publishedAt = publishedDate(body.publishedAt);
  }
  if (body.sourceNote !== undefined) {
    if (typeof body.sourceNote !== "string" || body.sourceNote.length > 50_000) {
      throw new HttpError(400, "INVALID_SOURCE_NOTE", "sourceNote must be a string under 50000 characters");
    }
    patch.sourceNote = body.sourceNote;
  }
  if (body.favorite !== undefined) {
    if (typeof body.favorite !== "boolean") {
      throw new HttpError(400, "INVALID_FAVORITE", "favorite must be boolean");
    }
    patch.favorite = body.favorite;
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean") {
      throw new HttpError(400, "INVALID_ARCHIVED", "archived must be boolean");
    }
    patch.archived = body.archived;
  }
  if (body.collectionIds !== undefined) {
    patch.collectionIds = collectionIdsValue(body.collectionIds);
  }
  if (body.folderId !== undefined) {
    patch.folderId = folderIdValue(body.folderId, true);
  }
  if (!Object.keys(patch).length) {
    throw new HttpError(400, "EMPTY_PATCH", "At least one editable field is required");
  }
  if (Object.hasOwn(body, "recordHistory") && typeof body.recordHistory !== "boolean") {
    throw new HttpError(400, "INVALID_DOCUMENT_PATCH", "recordHistory must be a boolean");
  }
  return { revision, patch, recordHistory: body.recordHistory !== false };
}

function nullableText(value: unknown, field: string, maxLength: number) {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    const code = field.replace(/[A-Z]/gu, (letter) => `_${letter}`).toUpperCase();
    throw new HttpError(400, `INVALID_${code}`, `${field} must be null or a non-empty string under ${maxLength} characters`);
  }
  return value.trim();
}

function publishedDate(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, "INVALID_PUBLISHED_AT", "publishedAt must be null or a YYYY-MM-DD date");
  }
  const date = value.trim();
  const parsed = Date.parse(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== date) {
    throw new HttpError(400, "INVALID_PUBLISHED_AT", "publishedAt must be null or a real YYYY-MM-DD date");
  }
  return date;
}

function browserExtensionClipInput(body: Record<string, unknown>) {
  const allowed = new Set(["sourceUrl", "title", "author", "publishedAt", "markdown"]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    throw new HttpError(400, "INVALID_EXTENSION_CLIP", "Extension clip contains an unknown field");
  }
  const sourceUrl = normalizeUrl(body.sourceUrl);
  if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 1_000) {
    throw new HttpError(400, "INVALID_TITLE", "title must be a non-empty string under 1000 characters");
  }
  if (typeof body.markdown !== "string" || !body.markdown.trim()) {
    throw new HttpError(400, "INVALID_MARKDOWN", "markdown must be non-empty");
  }
  if (Buffer.byteLength(body.markdown, "utf8") > 2 * 1024 * 1024) {
    throw new HttpError(413, "MARKDOWN_TOO_LARGE", "markdown exceeds 2 MiB");
  }
  const hasUnsafeControl = (value: string) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
  if (hasUnsafeControl(body.title) || hasUnsafeControl(body.markdown)) {
    throw new HttpError(400, "INVALID_CONTROL_CHARACTER", "clip text contains a control character");
  }
  const author = body.author === undefined || body.author === null ? null : nullableText(body.author, "author", 1_000);
  if (author && hasUnsafeControl(author)) {
    throw new HttpError(400, "INVALID_CONTROL_CHARACTER", "clip text contains a control character");
  }
  const publishedAt = body.publishedAt === undefined || body.publishedAt === null ? null : publishedDate(body.publishedAt);
  return { sourceUrl, title: body.title.trim(), author, publishedAt, markdown: body.markdown };
}

function collectionIdsValue(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) {
    throw new HttpError(400, "INVALID_COLLECTION_IDS", "collectionIds must be an array with at most 100 items");
  }
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item || item.length > 200 || item !== item.trim()) {
      throw new HttpError(400, "INVALID_COLLECTION_IDS", "each collection ID must contain 1 to 200 characters");
    }
    unique.add(item);
  }
  return [...unique];
}

function collectionName(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => key !== "name")) {
    throw new HttpError(400, "INVALID_COLLECTION", "name must be the only field");
  }
  if (typeof body.name !== "string") {
    throw new HttpError(400, "INVALID_COLLECTION_NAME", "name must contain 1 to 100 characters");
  }
  const name = body.name.normalize("NFKC").trim();
  if (!name || name.length > 100) {
    throw new HttpError(400, "INVALID_COLLECTION_NAME", "name must contain 1 to 100 characters");
  }
  return name;
}

function folderIdValue(value: unknown): string;
function folderIdValue(value: unknown, nullable: true): string | null;
function folderIdValue(value: unknown, nullable = false) {
  if (nullable && value === null) return null;
  if (typeof value !== "string" || !value || value.length > 200 || value !== value.trim() || unsafeControl.test(value)) {
    throw new HttpError(400, "INVALID_FOLDER_ID", "folderId must be null or contain 1 to 200 characters");
  }
  return value;
}

function folderName(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => key !== "name")) {
    throw new HttpError(400, "INVALID_FOLDER", "name must be the only field");
  }
  if (typeof body.name !== "string") {
    throw new HttpError(400, "INVALID_FOLDER_NAME", "name must contain 1 to 100 characters");
  }
  const name = body.name.normalize("NFKC").trim();
  if (!name || name.length > 100 || unsafeControl.test(name)) {
    throw new HttpError(400, "INVALID_FOLDER_NAME", "name must contain 1 to 100 characters");
  }
  return name;
}

function tagsValue(value: unknown) {
  if (!Array.isArray(value) || value.length > 50) {
    throw new HttpError(400, "INVALID_TAGS", "tags must be an array with at most 50 items");
  }
  const unique = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new HttpError(400, "INVALID_TAGS", "each tag must contain 1 to 100 characters");
    }
    const name = item.normalize("NFKC").trim();
    if (!name || name.length > 100) {
      throw new HttpError(400, "INVALID_TAGS", "each tag must contain 1 to 100 characters");
    }
    unique.set(name.toLocaleLowerCase(), name);
  }
  return [...unique.values()];
}

function documentDraft(body: Record<string, unknown>) {
  const expectedDraftRevision = draftRevision(body.expectedDraftRevision, true);
  const baseRevision = bodyRevision({ revision: body.baseRevision });
  if (typeof body.title !== "string" || body.title.length > 1000) {
    throw new HttpError(400, "INVALID_TITLE", "title must be a string under 1000 characters");
  }
  if (typeof body.markdown !== "string") {
    throw new HttpError(400, "INVALID_MARKDOWN", "markdown must be a string");
  }
  return {
    expectedDraftRevision,
    baseRevision,
    title: body.title.trim(),
    markdown: body.markdown,
    tags: tagsValue(body.tags),
  };
}

function bodyRevision(body: Record<string, unknown>) {
  if (typeof body.revision !== "number" || !Number.isInteger(body.revision) || body.revision < 1) {
    throw new HttpError(400, "INVALID_REVISION", "revision must be a positive integer");
  }
  return body.revision;
}

function draftRevision(value: unknown, nullable = false) {
  if (nullable && value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "INVALID_DRAFT_REVISION", "draftRevision must be a positive integer");
  }
  return value;
}

function closeAttemptId(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/u.test(value)) {
    throw new HttpError(400, "INVALID_CLOSE_ATTEMPT", "attemptId must be a positive integer string");
  }
  return value;
}

function pathRevision(value: string) {
  const revision = Number(decodeId(value));
  if (!Number.isInteger(revision) || revision < 1) {
    throw new HttpError(400, "INVALID_REVISION", "revision must be a positive integer");
  }
  return revision;
}

function trashFilter(requestUrl: URL) {
  const trash = requestUrl.searchParams.get("trash") ?? undefined;
  if (trash && trash !== "only") throw new HttpError(400, "INVALID_TRASH_FILTER", "trash must be 'only'");
  return trash === "only" ? trash : undefined;
}

function tagNameValue(value: unknown) {
  return tagsValue([value])[0]!;
}

function tagName(body: Record<string, unknown>, field: "name" | "target") {
  if (Object.keys(body).some((key) => key !== field)) {
    throw new HttpError(400, "INVALID_TAG", `${field} must be the only field`);
  }
  return tagNameValue(body[field]);
}

function strictBoolean(value: string | null, field: string) {
  if (value === null) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new HttpError(400, "INVALID_FILTER", `${field} must be true or false`);
}

function filterDate(value: string | null, field: "from" | "to") {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== trimmed) {
      throw new HttpError(400, "INVALID_DATE_FILTER", `${field} must be a real date or ISO timestamp`);
    }
    return field === "from"
      ? `${trimmed}T00:00:00.000Z`
      : new Date(parsed + 24 * 60 * 60 * 1000).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (!trimmed || trimmed.length > 50 || !Number.isFinite(parsed)) {
    throw new HttpError(400, "INVALID_DATE_FILTER", `${field} must be a real date or ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

function documentFilters(requestUrl: URL): DocumentFilters {
  for (const key of requestUrl.searchParams.keys()) {
    if (!documentFilterKeys.has(key)) throw new HttpError(400, "INVALID_FILTER", `Unknown document filter: ${key}`);
    if (requestUrl.searchParams.getAll(key).length !== 1) {
      throw new HttpError(400, "INVALID_FILTER", `Document filter may only appear once: ${key}`);
    }
  }

  const q = requestUrl.searchParams.get("q")?.trim() || undefined;
  if (q && q.length > 500) throw new HttpError(400, "INVALID_QUERY", "Search query is too long");
  const scopeValue = requestUrl.searchParams.get("scope") ?? undefined;
  if (scopeValue && !searchScopes.has(scopeValue as DocumentSearchScope)) {
    throw new HttpError(400, "INVALID_FILTER", "Unknown search scope");
  }
  const tagValue = requestUrl.searchParams.get("tag");
  const tag = tagValue === null ? undefined : tagNameValue(tagValue);
  const collectionIdValue = requestUrl.searchParams.get("collectionId");
  const collectionId = collectionIdValue === null ? undefined : collectionIdsValue([collectionIdValue])[0];
  const kindValue = requestUrl.searchParams.get("kind") ?? undefined;
  if (kindValue && !libraryItemKinds.has(kindValue as LibraryItemKind)) {
    throw new HttpError(400, "INVALID_FILTER", "Unknown document kind");
  }
  const folderIdInput = requestUrl.searchParams.get("folderId");
  const folderId = folderIdInput === null ? undefined : folderIdValue(folderIdInput);
  const unfiled = strictBoolean(requestUrl.searchParams.get("unfiled"), "unfiled");
  if (folderId !== undefined && unfiled !== undefined) {
    throw new HttpError(400, "INVALID_FILTER", "folderId and unfiled cannot be combined");
  }
  const statusValue = requestUrl.searchParams.get("status") ?? undefined;
  if (statusValue && !statuses.has(statusValue as CaptureStatus)) {
    throw new HttpError(400, "INVALID_STATUS", "Unknown capture status");
  }
  const captureModeValue = requestUrl.searchParams.get("captureMode") ?? undefined;
  if (captureModeValue && !captureModes.has(captureModeValue as CaptureMode)) {
    throw new HttpError(400, "INVALID_FILTER", "Unknown capture mode");
  }
  const sortValue = requestUrl.searchParams.get("sort") ?? undefined;
  if (sortValue && !documentSorts.has(sortValue as DocumentSort)) {
    throw new HttpError(400, "INVALID_FILTER", "Unknown document sort");
  }
  const pageValue = requestUrl.searchParams.get("page");
  const page = pageValue === null ? 1 : Number(pageValue);
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000) {
    throw new HttpError(400, "INVALID_PAGE", "page must be an integer from 1 to 1000000");
  }
  const from = filterDate(requestUrl.searchParams.get("from"), "from");
  const to = filterDate(requestUrl.searchParams.get("to"), "to");
  if (from && to && from > to) throw new HttpError(400, "INVALID_DATE_FILTER", "from must not be after to");
  return {
    q,
    scope: scopeValue as DocumentSearchScope | undefined,
    caseSensitive: strictBoolean(requestUrl.searchParams.get("caseSensitive"), "caseSensitive"),
    kind: kindValue as LibraryItemKind | undefined,
    tag,
    collectionId,
    folderId,
    unfiled,
    status: statusValue as CaptureStatus | undefined,
    favorite: strictBoolean(requestUrl.searchParams.get("favorite"), "favorite"),
    archived: strictBoolean(requestUrl.searchParams.get("archived"), "archived"),
    unorganized: strictBoolean(requestUrl.searchParams.get("unorganized"), "unorganized"),
    from,
    to,
    captureMode: captureModeValue as CaptureMode | undefined,
    sort: sortValue as DocumentSort | undefined,
    page,
    trash: trashFilter(requestUrl),
  };
}

function recentFiltersValue(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => key !== "filters" && key !== "revision") || !Array.isArray(body.filters) || body.filters.length > 5) {
    throw new HttpError(400, "INVALID_RECENT_FILTERS", "filters must be an array with at most 5 items");
  }
  return body.filters.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "each recent filter must be an object");
    }
    const input = value as Record<string, unknown>;
    const required = [
      "label", "query", "scope", "tag", "collectionId", "status", "unorganized", "captureMode", "from", "to", "sort",
    ];
    const allowed = new Set([...required, "favorite", "archived"]);
    if (required.some((key) => !(key in input)) || Object.keys(input).some((key) => !allowed.has(key))) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "recent filter contains an unknown field");
    }
    if (typeof input.label !== "string") {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "label must contain 1 to 100 characters");
    }
    const label = input.label.normalize("NFKC").trim();
    if (!label || label.length > 100) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "label must contain 1 to 100 characters");
    }
    if (typeof input.query !== "string" || input.query.length > 500) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "query must be a string under 500 characters");
    }
    if (typeof input.scope !== "string" || !searchScopes.has(input.scope as DocumentSearchScope)) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "Unknown search scope");
    }
    if (typeof input.tag !== "string" || input.tag.length > 100) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "tag must be empty or contain at most 100 characters");
    }
    const tag = input.tag ? tagNameValue(input.tag) : "";
    if (typeof input.collectionId !== "string" || input.collectionId.length > 200) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "collectionId must be empty or contain at most 200 characters");
    }
    const collectionId = input.collectionId ? collectionIdsValue([input.collectionId])[0]! : "";
    if (typeof input.status !== "string" || (input.status !== "" && !statuses.has(input.status as CaptureStatus))) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "Unknown capture status");
    }
    if (typeof input.unorganized !== "boolean") {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "unorganized must be boolean");
    }
    const optional: Pick<RecentFilter, "favorite" | "archived"> = {};
    for (const field of ["favorite", "archived"] as const) {
      if (input[field] === undefined) continue;
      if (typeof input[field] !== "boolean") {
        throw new HttpError(400, "INVALID_RECENT_FILTERS", `${field} must be boolean`);
      }
      optional[field] = input[field];
    }
    if (
      typeof input.captureMode !== "string" ||
      (input.captureMode !== "" && !captureModes.has(input.captureMode as CaptureMode))
    ) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "Unknown capture mode");
    }
    if (typeof input.from !== "string" || typeof input.to !== "string") {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "from and to must be dates or empty strings");
    }
    const normalizedFrom = input.from ? filterDate(input.from, "from") : undefined;
    const normalizedTo = input.to ? filterDate(input.to, "to") : undefined;
    if (normalizedFrom && normalizedTo && normalizedFrom > normalizedTo) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "from must not be after to");
    }
    if (typeof input.sort !== "string" || !documentSorts.has(input.sort as DocumentSort)) {
      throw new HttpError(400, "INVALID_RECENT_FILTERS", "Unknown document sort");
    }
    return {
      label,
      query: input.query.trim(),
      scope: input.scope as DocumentSearchScope,
      tag,
      collectionId,
      status: input.status as CaptureStatus | "",
      ...optional,
      unorganized: input.unorganized,
      captureMode: input.captureMode as CaptureMode | "",
      from: input.from.trim(),
      to: input.to.trim(),
      sort: input.sort as DocumentSort,
    } satisfies RecentFilter;
  });
}

function batchDocumentsRequest(body: Record<string, unknown>): BatchDocumentsRequest {
  if (Object.keys(body).some((key) => key !== "documents" && key !== "action" && key !== "value")) {
    throw new HttpError(400, "INVALID_BATCH", "Batch request contains an unknown field");
  }
  if (!Array.isArray(body.documents) || body.documents.length < 1 || body.documents.length > 30) {
    throw new HttpError(400, "INVALID_BATCH", "documents must contain 1 to 30 current-page items");
  }
  const seen = new Set<string>();
  const documents = body.documents.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "INVALID_BATCH", "each document target must contain id and revision");
    }
    const target = item as Record<string, unknown>;
    if (Object.keys(target).some((key) => key !== "id" && key !== "revision")) {
      throw new HttpError(400, "INVALID_BATCH", "document target contains an unknown field");
    }
    if (typeof target.id !== "string" || !target.id || target.id.length > 200 || target.id !== target.id.trim()) {
      throw new HttpError(400, "INVALID_BATCH", "document id must contain 1 to 200 characters");
    }
    if (seen.has(target.id)) throw new HttpError(400, "INVALID_BATCH", "document ids must be unique");
    seen.add(target.id);
    return { id: target.id, revision: bodyRevision({ revision: target.revision }) };
  });
  if (typeof body.action !== "string" || !batchActions.has(body.action as BatchDocumentAction)) {
    throw new HttpError(400, "INVALID_BATCH", "Unknown batch action");
  }
  const action = body.action as BatchDocumentAction;
  const needsValue = action === "add-tag" || action === "remove-tag" ||
    action === "add-collection" || action === "remove-collection";
  if (!needsValue && body.value !== undefined) {
    throw new HttpError(400, "INVALID_BATCH", "This batch action does not accept value");
  }
  let value: string | undefined;
  if (action === "add-tag" || action === "remove-tag") value = tagNameValue(body.value);
  if (action === "add-collection" || action === "remove-collection") {
    value = collectionIdsValue([body.value])[0];
  }
  return { documents, action, ...(value === undefined ? {} : { value }) };
}

function derivedType(value: unknown) {
  if (typeof value !== "string" || !derivedResultTypes.has(value as DerivedResultType)) {
    throw new HttpError(400, "INVALID_DERIVED_TYPE", "Unknown derived result type");
  }
  return value as DerivedResultType;
}

function translationLanguage(type: DerivedResultType, value: unknown) {
  if (type === "translation") {
    if (typeof value !== "string" || !Object.hasOwn(TRANSLATION_LANGUAGES, value)) {
      throw new HttpError(400, "INVALID_TRANSLATION_LANGUAGE", "Translation requires a supported targetLanguage");
    }
    return value as TranslationLanguage;
  }
  if (value !== undefined) {
    throw new HttpError(400, "INVALID_TRANSLATION_LANGUAGE", "targetLanguage is accepted only for translation");
  }
  return undefined;
}

function customPrompt(type: DerivedResultType, value: unknown) {
  if (value === undefined) return undefined;
  if (type !== "summary" || typeof value !== "string") throw new HttpError(400, "INVALID_CUSTOM_PROMPT", "customPrompt is accepted only for summary");
  const prompt = value.normalize("NFKC").trim();
  if (!prompt || prompt.length > 4_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(prompt)) {
    throw new HttpError(400, "INVALID_CUSTOM_PROMPT", "customPrompt must be 1 to 4000 characters without control characters");
  }
  return prompt;
}

function derivedPreviewRequest(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => !["type", "revision", "targetLanguage", "customPrompt", "questionScope"].includes(key))) {
    throw new HttpError(400, "INVALID_DERIVED_PREVIEW", "Preview request contains an unknown field");
  }
  if (body.questionScope !== undefined && !validQuestionScope(body.questionScope)) throw new HttpError(400, "INVALID_CUSTOM_PROMPT", "文章范围无效");
  const type = derivedType(body.type);
  return { questionScope: body.questionScope, type, revision: bodyRevision(body), targetLanguage: translationLanguage(type, body.targetLanguage), customPrompt: customPrompt(type, body.customPrompt) };
}

function startDerivedTaskRequest(body: Record<string, unknown>): StartDerivedTaskInput {
  if (Object.keys(body).some((key) => !["type", "revision", "inputHash", "sendHash", "settingsRevision", "targetLanguage", "customPrompt", "questionScope"].includes(key))) {
    throw new HttpError(400, "INVALID_DERIVED_TASK", "Derived task request contains an unknown field");
  }
  if (typeof body.inputHash !== "string" || !/^[a-f0-9]{64}$/u.test(body.inputHash)) {
    throw new HttpError(400, "INVALID_DERIVED_TASK", "inputHash must be a lowercase SHA-256 value");
  }
  if (typeof body.sendHash !== "string" || !/^[a-f0-9]{64}$/u.test(body.sendHash)) {
    throw new HttpError(400, "INVALID_DERIVED_TASK", "sendHash must be a lowercase SHA-256 value");
  }
  if (!Number.isSafeInteger(body.settingsRevision) || (body.settingsRevision as number) < 1) {
    throw new HttpError(400, "INVALID_DERIVED_TASK", "settingsRevision must be a positive integer");
  }
  if (body.questionScope !== undefined && !validQuestionScope(body.questionScope)) throw new HttpError(400, "INVALID_CUSTOM_PROMPT", "文章范围无效");
  const type = derivedType(body.type);
  const prompt = customPrompt(type, body.customPrompt);
  return {
    questionScope: body.questionScope,
    type,
    ...(prompt ? { customPrompt: prompt } : {}),
    ...(translationLanguage(type, body.targetLanguage) ? { targetLanguage: body.targetLanguage as TranslationLanguage } : {}),
    revision: bodyRevision(body),
    inputHash: body.inputHash,
    sendHash: body.sendHash,
    settingsRevision: body.settingsRevision as number,
  };
}

function captureFailure(error: unknown): { code: CaptureErrorCode; message: string } {
  const candidate = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const code = captureErrorCodes.has(candidate as CaptureErrorCode)
    ? (candidate as CaptureErrorCode)
    : "INTERNAL_ERROR";
  const message = error instanceof Error ? error.message : "Capture failed";
  return { code, message: message.slice(0, 2000) || "Capture failed" };
}

async function readSnapshotHtml(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      throw new HttpError(409, "SNAPSHOT_MISSING", "The HTML snapshot file is missing");
    }
    throw new HttpError(422, "SNAPSHOT_INVALID", "The HTML snapshot cannot be opened safely");
  });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_COMPRESSED_SNAPSHOT_BYTES) {
      throw new HttpError(422, "SNAPSHOT_INVALID", "The HTML snapshot is invalid or too large");
    }
    const html = await gunzipAsync(await file.readFile(), { maxOutputLength: MAX_HTML_BYTES });
    return html.toString("utf8");
  } catch (cause) {
    if (cause instanceof HttpError) throw cause;
    throw new HttpError(422, "SNAPSHOT_INVALID", "The HTML snapshot is corrupt or exceeds 5 MiB");
  } finally {
    await file.close();
  }
}

async function serveAsset(
  request: IncomingMessage,
  response: ServerResponse,
  database: KnowledgeDatabase,
  hash: string,
) {
  if (!/^[a-f0-9]{64}$/u.test(hash)) {
    throw new HttpError(400, "INVALID_ASSET_HASH", "Asset hash must be 64 lowercase hexadecimal characters");
  }
  const asset = database.getAsset(hash);
  if (!asset) throw new HttpError(404, "ASSET_NOT_FOUND", "Cached asset not found");
  const file = await open(database.assetFilePath(hash), constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(404, "ASSET_MISSING", "Cached asset file is missing");
      }
      throw new HttpError(422, "ASSET_INVALID", "Cached asset cannot be opened safely");
    },
  );
  const etag = `"${hash}"`;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== asset.byteSize) {
      throw new HttpError(422, "ASSET_INVALID", "Cached asset does not match its database record");
    }
    const headers = {
      "Content-Type": asset.mimeType,
      "Content-Length": String(asset.byteSize),
      "Cache-Control": "private, max-age=31536000, immutable",
      "Cross-Origin-Resource-Policy": "same-origin",
      ETag: etag,
      ...securityHeaders(),
    };
    if (request.headers["if-none-match"] === etag) {
      await file.close();
      response.writeHead(304, headers);
      response.end();
      return;
    }
    response.writeHead(200, headers);
    if (request.method === "HEAD") {
      await file.close();
      response.end();
      return;
    }
    file.createReadStream({ autoClose: true })
      .on("error", (error) => response.destroy(error))
      .pipe(response);
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}

function exportedMarkdown(document: KnowledgeDocument, folder: string | null) {
  const frontMatter = [
    "---",
    `title: ${JSON.stringify(document.title)}`,
    `source: ${JSON.stringify(document.sourceUrl)}`,
    ...(document.finalUrl && document.finalUrl !== document.sourceUrl
      ? [`final_url: ${JSON.stringify(document.finalUrl)}`]
      : []),
    ...(document.canonicalUrl ? [`canonical_url: ${JSON.stringify(document.canonicalUrl)}`] : []),
    ...(document.author ? [`author: ${JSON.stringify(document.author)}`] : []),
    ...(document.publishedAt ? [`published_at: ${JSON.stringify(document.publishedAt)}`] : []),
    `captured_at: ${JSON.stringify(document.createdAt)}`,
    `tags: ${JSON.stringify(document.tags)}`,
    `collections: ${JSON.stringify(document.collections.map(({ name }) => name))}`,
    `folder: ${JSON.stringify(folder)}`,
    `favorite: ${JSON.stringify(document.favorite)}`,
    `archived_at: ${JSON.stringify(document.archivedAt)}`,
    `source_note: ${JSON.stringify(document.sourceNote)}`,
    "---",
    "",
  ];
  return `${frontMatter.join("\n")}\n${document.markdown.trimEnd()}\n`;
}

function createWorker(
  getDb: () => KnowledgeDatabase | null,
  capture: CaptureFunction,
  fetchAsset: AssetFetchFunction | undefined,
  enabled: boolean,
  diagnosticLog?: (entry: DiagnosticLogInput) => unknown,
  documentTitle?: (markdown: string) => Promise<string | null>,
) {
  let userPaused = !enabled;
  let maintenancePaused = false;
  let stopped = false;
  let current: Promise<void> | null = null;
  const paused = () => userPaused || maintenancePaused;

  const run = async () => {
    while (!paused() && !stopped) {
      const db = getDb();
      if (!db) return;
      const job = db.claimNextCapture();
      if (!job) return;
      try {
        const page = await capture(job.url);
        db.markExtracting(job, page.mode, page.httpStatus);
        let snapshotPath: string | null = null;
        if (page.rawHtml) {
          const filename = `${job.captureId}.html.gz`;
          snapshotPath = join("snapshots", filename);
          await writeFile(join(db.snapshotsDir, filename), await gzipAsync(page.rawHtml), {
            mode: 0o600,
            flag: "wx",
            flush: true,
          });
          if (process.platform !== "win32") {
            const snapshotsDescriptor = openSync(db.snapshotsDir, "r");
            try {
              fsyncSync(snapshotsDescriptor);
            } finally {
              closeSync(snapshotsDescriptor);
          }
          }
          db.planCaptureSnapshot(job, snapshotPath);
        }
        const previous = db.getDocument(job.documentId)!;
        let generated: string | null = null;
        if (documentTitle && page.markdown.trim()) {
          try {
            generated = await documentTitle(page.markdown);
          } catch (error) {
            diagnosticLog?.({ level: "warning", event: "title_failed", code: diagnosticCode(error, "TITLE_FAILED") });
          }
        }
        const result: CaptureResult = {
          extractorVersion: page.extractorVersion,
          title: generated || page.title.trim() || previous.title,
          author: page.author || null,
          publishedAt: page.publishedAt || null,
          finalUrl: page.finalUrl,
          canonicalUrl: page.canonicalUrl || null,
          markdown: page.markdown,
          mode: page.mode,
          warning: page.warning || null,
          httpStatus: page.httpStatus ?? null,
        };
        const document = db.completeCapture(job, result, snapshotPath);
        try {
          await cacheDocumentAssets(
            db,
            document.id,
            document.markdown,
            document.finalUrl ?? document.sourceUrl,
            fetchAsset,
          );
        } catch (error) {
          diagnosticLog?.({ level: "error", event: "asset_cache_failed", code: diagnosticCode(error) });
        }
      } catch (error) {
        const failure = captureFailure(error);
        db.failCapture(job, failure.code, failure.message);
        diagnosticLog?.({ level: "warning", event: "capture_failed", code: failure.code });
      }
    }
  };

  const wake = () => {
    if (paused() || stopped || current) return;
    current = run().finally(() => {
      current = null;
      if (!paused() && !stopped && getDb()?.hasPendingCaptures()) queueMicrotask(wake);
    });
  };

  if (enabled) queueMicrotask(wake);
  return {
    wake,
    isPaused() {
      return userPaused;
    },
    setPaused(value: boolean) {
      if (stopped || !enabled) return;
      userPaused = value;
      if (!paused()) wake();
    },
    async pause() {
      maintenancePaused = true;
      await current;
    },
    resume() {
      if (stopped || !enabled) return;
      maintenancePaused = false;
      if (!paused()) wake();
    },
    async stop() {
      maintenancePaused = true;
      stopped = true;
      await current;
    },
  };
}

function serveStatic(request: IncomingMessage, response: ServerResponse, pathname: string, staticDir?: string) {
  if (!staticDir || (request.method !== "GET" && request.method !== "HEAD")) return false;
  const root = resolve(staticDir);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, "INVALID_PATH", "Invalid path");
  }
  const requested = resolve(root, `.${decoded === "/" ? "/index.html" : decoded}`);
  const safe = requested === root || requested.startsWith(`${root}${sep}`);
  let file = safe && existsSync(requested) && statSync(requested).isFile() ? requested : join(root, "index.html");
  if (!file.startsWith(`${root}${sep}`) || !existsSync(file) || !statSync(file).isFile()) return false;
  // Only build-generated, content-addressed assets may outlive a page load.
  // HTML (including SPA fallbacks) and non-versioned files must remain fresh.
  const immutableAsset = file === requested && /^\/assets\/[^/]+-[a-zA-Z0-9_-]{8,}\.(?:js|mjs|css|woff2?|ttf|svg|png|webp)$/u.test(decoded);
  response.writeHead(200, {
    "Content-Type": contentTypes[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": immutableAsset ? "private, max-age=31536000, immutable" : "no-store",
    ...securityHeaders(),
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(file).on("error", (error) => response.destroy(error)).pipe(response);
  return true;
}

export function createApp(options: AppOptions) {
  let db = options.database;
  let semanticApiKey = options.semanticApiKey ?? null;
  let dataEpoch = randomUUID();
  let recoveryError: unknown = options.recoveryError ?? null;
  const backupRoot = options.backupRoot ?? defaultBackupRoot(options.dataDir);
  const trustedLocalhost = options.trustedLocalhost ?? process.env.KB_TRUST_LOCALHOST === "1";
  if (trustedLocalhost && options.onDesktopCloseReady) {
    throw new Error("KB_TRUST_LOCALHOST cannot be used in desktop mode");
  }
  const auth = createAuth({
    bootstrapToken: options.bootstrapToken ?? process.env.KB_BOOTSTRAP_TOKEN,
    sessionToken: options.sessionToken,
    dev: options.dev,
    trustedLocalhost,
  });
  const capture: CaptureFunction =
    options.capture ?? (async (url) => (await import("./capture.js")).captureUrl(url));
  const documentTitle = createDocumentTitle({
    database: () => db,
    apiKey: options.llmApiKey,
    apiKeyEndpoint: options.llmApiKeyEndpoint,
    resolveTarget: options.resolveLlmTarget,
  });
  let worker = createWorker(
    () => db,
    capture,
    options.fetchAsset,
    options.startWorker !== false && db !== null,
    (entry) => options.diagnostics?.log(entry),
    documentTitle,
  );
  const derivedTasks = createDerivedTasks({
    database: () => {
      if (!db) throw new LlmError(503, "DATA_UNAVAILABLE", "Knowledge-base data needs recovery");
      return db;
    },
    apiKey: options.llmApiKey,
    apiKeyEndpoint: options.llmApiKeyEndpoint,
    resolveTarget: options.resolveLlmTarget,
  });
  const paperTasks = createPaperTasks({
    database: () => {
      if (!db) throw new LlmError(503, "DATA_UNAVAILABLE", "Knowledge-base data needs recovery");
      return db;
    },
    apiKey: options.llmApiKey,
    apiKeyEndpoint: options.llmApiKeyEndpoint,
    resolveTarget: options.resolveLlmTarget,
  });
  const semanticTasks = new SemanticTasks(() => {
    if (!db) throw new SemanticError(503, "DATA_UNAVAILABLE", "Knowledge-base data needs recovery");
    return db;
  }, () => semanticApiKey);
  let maintenanceKind: string | null = null;
  let maintenanceDone: Promise<void> | null = null;
  let finishMaintenance: (() => void) | null = null;
  let extensionPairingCode: { hash: Buffer; expiresAt: number; failures: number } | null = null;

  const requireDatabase = () => {
    if (maintenanceKind) {
      throw new HttpError(503, "MAINTENANCE", `Data maintenance is in progress: ${maintenanceKind}`);
    }
    if (!db) throw new HttpError(503, "DATA_UNAVAILABLE", "Knowledge-base data needs recovery");
    return db;
  };

  function assertDataEpoch(
    enteringEpoch: string | string[] | null | undefined,
  ): asserts enteringEpoch is string {
    if (enteringEpoch !== dataEpoch) {
      throw new HttpError(409, "STALE_DATA_EPOCH", "Knowledge-base data was restored; reload before writing");
    }
  }

  const guardDataMutation = (request: IncomingMessage) => {
    const pathname = new URL(request.url ?? "/", `http://${request.headers.host}`).pathname;
    if (pathname === "/api/papers/upload") {
      if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
      const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== "application/pdf" && contentType !== "application/octet-stream") throw new HttpError(415, "PAPER_PDF_REQUIRED", "Content-Type must be application/pdf");
    } else if (/^\/api\/papers\/[^/]+\/pages\/[0-9]+\/image$/u.test(pathname)) {
      if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
      const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType !== PAPER_PAGE_IMAGE_TYPE) throw new HttpError(415, "PAPER_PAGE_IMAGE_INVALID", "Content-Type must be image/jpeg");
    } else if (request.method === "POST" && /^\/api\/documents\/[^/]+\/assets$/u.test(pathname)) {
      if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
      if (request.headers["content-type"] !== EDITOR_IMAGE_MIME) throw new HttpError(415, "EDITOR_IMAGE_INVALID", "Expected a PNG image");
    } else if (pathname === "/api/desktop/videos" && request.method === "POST" && options.onDesktopCloseReady) {
      if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
      if (request.headers["content-type"] !== "application/octet-stream") throw new HttpError(415, "VIDEO_FORMAT_UNSUPPORTED", "Expected local video bytes");
    } else guardMutation(request);
    const enteringEpoch = request.headers[DATA_EPOCH_HEADER.toLowerCase()];
    assertDataEpoch(enteringEpoch);
    return enteringEpoch;
  };

  const guardBundleMutation = (request: IncomingMessage) => {
    if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
    if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/zip") {
      throw new HttpError(415, "ZIP_REQUIRED", "Content-Type must be application/zip");
    }
    const enteringEpoch = request.headers[DATA_EPOCH_HEADER.toLowerCase()];
    assertDataEpoch(enteringEpoch);
    return enteringEpoch;
  };

  const guardBackupArchiveMutation = (request: IncomingMessage) => {
    if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
    const type = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (type !== BACKUP_ARCHIVE_MIME && type !== CLOUD_BACKUP_MIME && type !== CLOUD_ZIP_MIME) {
      throw new HttpError(415, "BACKUP_ARCHIVE_REQUIRED", `Content-Type must be ${BACKUP_ARCHIVE_MIME}`);
    }
    const enteringEpoch = request.headers[DATA_EPOCH_HEADER.toLowerCase()];
    assertDataEpoch(enteringEpoch);
    return enteringEpoch;
  };

  const mutationBody = async (request: IncomingMessage) => {
    const enteringEpoch = request.headers[DATA_EPOCH_HEADER.toLowerCase()];
    const body = await readJson(request);
    assertDataEpoch(enteringEpoch);
    requireDatabase();
    return body;
  };

  const queueStatus = () => ({ paused: worker.isPaused(), ...requireDatabase().getCaptureQueueCounts() });

  const runMaintenance = async <T,>(kind: string, operation: () => Promise<T>) => {
    if (maintenanceKind) throw new HttpError(503, "MAINTENANCE", "Another data operation is in progress");
    maintenanceKind = kind;
    maintenanceDone = new Promise<void>((resolveDone) => {
      finishMaintenance = resolveDone;
    });
    try {
      await derivedTasks.pause();
      await paperTasks.pause();
      return await operation();
    } finally {
      derivedTasks.resume();
      paperTasks.resume();
      maintenanceKind = null;
      finishMaintenance?.();
      finishMaintenance = null;
      maintenanceDone = null;
    }
  };

  const status = async (): Promise<DataSafetyStatus> => {
    if (maintenanceKind) {
      return {
        mode: db ? "ready" : "recovery",
        maintenance: true,
        recoveryError: recoveryError ? errorDetails(recoveryError) : null,
        health: null,
        backups: [],
        settings: null,
      };
    }
    if (!db) {
      return {
        mode: "recovery",
        maintenance: false,
        recoveryError: recoveryError ? errorDetails(recoveryError) : null,
        health: null,
        backups: await listRecoveryBackups(backupRoot),
        settings: null,
      };
    }
    return {
      mode: "ready",
      maintenance: false,
      recoveryError: null,
      health: dataSafetyHealth(db),
      backups: db.listBackupRecords(),
      settings: db.getBackupSettings(),
    };
  };

  const diagnosticReport = () => {
    const database = maintenanceKind === null ? db : null;
    return createDiagnosticReport({
      appVersion: options.appVersion ?? "development",
      desktop: Boolean(options.onDesktopCloseReady),
      supportedSchema: CURRENT_SCHEMA_VERSION,
      currentSchema: database?.getSchemaVersion() ?? null,
      queue: database ? { paused: worker.isPaused(), ...database.getCaptureQueueCounts() } : null,
      health: database ? dataSafetyHealth(database) : null,
      recoveryCode: recoveryError ? diagnosticCode(recoveryError) : null,
      logs: options.diagnostics?.entries() ?? [],
    });
  };

  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      if (!hasLocalHost(request.rawHeaders)) {
        sendError(response, 400, "INVALID_HOST", "Only localhost requests are accepted");
        return;
      }
      const requestUrl = new URL(request.url ?? "/", `http://${request.headers.host}`);
      const { pathname } = requestUrl;
      if (pathname.startsWith("/api/")) response.setHeader(DATA_EPOCH_HEADER, dataEpoch);

      const extensionBrowser = browserExtensionOrigin(request.headers.origin);
      if (EXTENSION_PUBLIC_PATHS.has(pathname) && extensionBrowser) {
        extensionCorsHeaders(response, request.headers.origin!);
      }
      if (EXTENSION_PUBLIC_PATHS.has(pathname) && request.method === "POST" && !extensionBrowser) {
        throw new HttpError(403, "EXTENSION_ORIGIN_REJECTED", "Browser extension origin required");
      }
      if (extensionBrowser && pathname.startsWith("/api/") && !EXTENSION_PUBLIC_PATHS.has(pathname)) {
        throw new HttpError(403, "EXTENSION_SCOPE_REJECTED", "Browser extensions may only pair and create clips");
      }

      if (request.method === "OPTIONS" && EXTENSION_PUBLIC_PATHS.has(pathname)) {
        if (!extensionBrowser) throw new HttpError(403, "EXTENSION_ORIGIN_REJECTED", "Browser extension origin required");
        const requestedMethod = request.headers["access-control-request-method"];
        const requestedHeaders = String(request.headers["access-control-request-headers"] ?? "")
          .split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
        if (requestedMethod !== "POST" || requestedHeaders.some((value) => value !== "authorization" && value !== "content-type")) {
          throw new HttpError(403, "EXTENSION_PREFLIGHT_REJECTED", "Extension preflight rejected");
        }
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      if (pathname === "/api/browser-extension/pair" && request.method === "POST") {
        const browser = guardBrowserExtensionMutation(request);
        const body = await readJson(request);
        if (Object.keys(body).some((key) => key !== "code" && key !== "browser") || body.browser !== browser ||
          typeof body.code !== "string" || !/^[A-Z2-9]{10}$/u.test(body.code)) {
          throw new HttpError(400, "INVALID_PAIRING_REQUEST", "A valid pairing code and browser are required");
        }
        const candidateHash = createHash("sha256").update(body.code).digest();
        const pairing = extensionPairingCode;
        if (!pairing || Date.now() >= pairing.expiresAt || pairing.failures >= 5 ||
          !timingSafeEqual(candidateHash, pairing.hash)) {
          if (pairing) {
            pairing.failures += 1;
            if (pairing.failures >= 5 || Date.now() >= pairing.expiresAt) extensionPairingCode = null;
          }
          throw new HttpError(401, "PAIRING_CODE_REJECTED", "Pairing code is invalid or expired");
        }
        extensionPairingCode = null;
        const token = randomBytes(32).toString("base64url");
        const paired = requireDatabase().addBrowserExtensionPairing(
          browser,
          createHash("sha256").update(token).digest("hex"),
        );
        if (!paired) throw new HttpError(409, "PAIRING_LIMIT", "At most 20 browser extensions may be paired");
        sendJson(response, 201, { token, pairing: paired });
        return;
      }

      if (pathname === "/api/browser-extension/clips" && request.method === "POST") {
        guardBrowserExtensionMutation(request);
        const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? "");
        if (!match) throw new HttpError(401, "EXTENSION_UNAUTHORIZED", "Extension token required");
        const tokenHash = createHash("sha256").update(match[1]!).digest("hex");
        if (!requireDatabase().hasBrowserExtensionTokenHash(tokenHash)) {
          throw new HttpError(401, "EXTENSION_UNAUTHORIZED", "Extension token is invalid or revoked");
        }
        const document = requireDatabase().createBrowserExtensionClip(browserExtensionClipInput(await readJson(request)));
        sendJson(response, 201, { documentId: document.id });
        return;
      }

      if (request.method === "GET" && pathname === "/health") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && pathname === "/launch") {
        auth.launch(requestUrl, response);
        return;
      }
      if (request.method === "GET" && pathname === "/" && auth.establishTrustedSession(request, response)) return;
      if (pathname === "/reader-plugin-worker" && (request.method === "GET" || request.method === "HEAD")) {
        const worker = pluginWorkerDocument(); response.writeHead(200, worker.headers); response.end(request.method === "HEAD" ? undefined : worker.script); return;
      }
      if (pathname.startsWith("/api/") && !auth.isAuthenticated(request)) {
        sendError(response, 401, "UNAUTHORIZED", "Authentication required");
        return;
      }
      if (
        request.method === "GET" &&
        (pathname === "/api/diagnostics" || pathname === "/api/diagnostics/export.zip")
      ) {
        if (requestUrl.search) {
          throw new HttpError(400, "INVALID_DIAGNOSTICS_QUERY", "Diagnostics do not accept query parameters");
        }
        const report = diagnosticReport();
        if (pathname === "/api/diagnostics") {
          sendJson(response, 200, report);
        } else {
          const archive = createDiagnosticBundle(report);
          const filename = `zhiye-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`;
          response.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Content-Length": String(archive.length),
            "Cache-Control": "no-store",
            ...securityHeaders(),
          });
          response.end(archive);
        }
        return;
      }
      const bundlePreview = pathname === "/api/imports/bundle/preview" && request.method === "POST";
      const backupArchiveImport = pathname === "/api/data-safety/backups/import" && request.method === "POST";
      const enteringDataEpoch = pathname.startsWith("/api/") && JSON_MUTATION_METHODS.has(request.method ?? "")
        ? bundlePreview
          ? guardBundleMutation(request)
          : backupArchiveImport
            ? guardBackupArchiveMutation(request)
            : guardDataMutation(request)
        : null;

      if (pathname === "/api/settings/browser-extension/pairing-code" && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_PAIRING_REQUEST", "Pairing code request accepts no fields");
        const code = pairingCode();
        const expiresAt = Date.now() + 5 * 60_000;
        extensionPairingCode = { hash: createHash("sha256").update(code).digest(), expiresAt, failures: 0 };
        sendJson(response, 201, { code, expiresAt: new Date(expiresAt).toISOString() });
        return;
      }

      if (pathname === "/api/settings/browser-extension/pairings" && request.method === "GET") {
        sendJson(response, 200, { pairings: requireDatabase().listBrowserExtensionPairings() });
        return;
      }

      const extensionPairingMatch = pathname.match(/^\/api\/settings\/browser-extension\/pairings\/([^/]+)$/u);
      if (extensionPairingMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_PAIRING_DELETE", "Pairing deletion accepts no fields");
        if (!requireDatabase().revokeBrowserExtensionPairing(decodeId(extensionPairingMatch[1]))) {
          throw new HttpError(404, "PAIRING_NOT_FOUND", "Browser extension pairing not found");
        }
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      if (pathname === "/api/startup-status" && request.method === "GET") {
        const startupStatus: StartupStatus = { mode: db ? "ready" : "recovery", maintenance: Boolean(maintenanceKind) };
        sendJson(response, 200, startupStatus);
        return;
      }

      if (pathname === "/api/data-safety" && request.method === "GET") {
        sendJson(response, 200, await status());
        return;
      }

      if (pathname === "/api/settings/desktop-theme" && (request.method === "GET" || request.method === "PUT")) {
        if (!options.onDesktopCloseReady) throw new HttpError(404, "NOT_FOUND", "API endpoint not found");
        if (request.method === "GET") sendJson(response, 200, { theme: requireDatabase().getDesktopTheme() });
        else {
          const body = await mutationBody(request);
          if (body.theme !== "default" && body.theme !== "paper-ink") throw new HttpError(400, "INVALID_APPEARANCE", "Invalid desktop theme");
          sendJson(response, 200, { theme: requireDatabase().setDesktopTheme(body.theme) });
        }
        return;
      }

      if (pathname === "/api/settings/appearance" && (request.method === "GET" || request.method === "PUT")) {
        if (requestUrl.searchParams.size) {
          throw new HttpError(400, "INVALID_APPEARANCE", "Appearance settings do not accept query parameters");
        }
        if (request.method === "GET") {
          sendJson(response, 200, requireDatabase().getAppearance());
        } else {
          const body = await mutationBody(request);
          if (typeof body.immersiveMode !== "boolean" || Object.keys(body).some((key) => key !== "immersiveMode")) {
            throw new HttpError(400, "INVALID_APPEARANCE", "immersiveMode must be a boolean");
          }
          sendJson(response, 200, requireDatabase().setAppearance({ immersiveMode: body.immersiveMode }));
        }
        return;
      }

      if (pathname === "/api/settings/recent-filters" && request.method === "GET") {
        if (requestUrl.searchParams.size) {
          throw new HttpError(400, "INVALID_RECENT_FILTERS", "Recent filters do not accept query parameters");
        }
        sendJson(response, 200, requireDatabase().getRecentFilters());
        return;
      }

      if (pathname === "/api/settings/semantic" && request.method === "GET") {
        const estimate = requestUrl.searchParams.get("estimate");
        if ([...requestUrl.searchParams.keys()].some((key) => key !== "estimate") || requestUrl.searchParams.getAll("estimate").length > 1 || (estimate !== null && estimate !== "true")) {
          throw new SemanticError(400, "INVALID_SEMANTIC_SETTINGS", "Semantic settings query parameters are invalid");
        }
        sendJson(response, 200, semanticTasks.settings(estimate === "true"));
        return;
      }
      if (pathname === "/api/settings/semantic" && request.method === "PUT") {
        const input = semanticSettingsInput(await mutationBody(request));
        if (input.enabled && !semanticApiKey) throw new SemanticError(409, "SEMANTIC_KEY_MISSING", "Set the embedding API key before enabling semantic indexing");
        const result = requireDatabase().setSemanticSettings(input, Boolean(semanticApiKey));
        if (result.kind === "conflict") throw new SemanticError(409, "SEMANTIC_SETTINGS_CONFLICT", "Semantic settings changed in another window");
        if (result.kind === "model_change_requires_pause") throw new SemanticError(409, "SEMANTIC_MODEL_CHANGE_REQUIRES_PAUSE", "Pause semantic indexing before changing its model");
        sendJson(response, 200, result.settings);
        return;
      }
      if (pathname === "/api/settings/semantic/key" && request.method === "GET") {
        if (requestUrl.searchParams.size) throw new SemanticError(400, "INVALID_SEMANTIC_KEY", "Embedding key status does not accept query parameters");
        sendJson(response, 200, semanticTasks.apiKeyStatus());
        return;
      }
      if (pathname === "/api/settings/semantic/key" && request.method === "PUT") {
        semanticApiKey = semanticApiKeyInput(await mutationBody(request));
        sendJson(response, 200, semanticTasks.apiKeyStatus());
        return;
      }
      if (pathname === "/api/settings/semantic/key" && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new SemanticError(400, "INVALID_SEMANTIC_KEY", "Embedding key deletion accepts no fields");
        semanticApiKey = null;
        const current = requireDatabase().getSemanticSettings(false);
        requireDatabase().setSemanticSettings({ enabled: false, model: current.model, revision: current.revision }, false);
        sendJson(response, 200, semanticTasks.apiKeyStatus());
        return;
      }
      if (pathname === "/api/semantic/test" && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length !== 1 || typeof body.model !== "string") throw new SemanticError(400, "INVALID_SEMANTIC_SETTINGS", "model is required");
        const operation = operationAbort(request, response);
        try { sendJson(response, 200, await semanticTasks.test(body.model, operation.signal)); }
        finally { operation.dispose(); }
        return;
      }
      if (pathname === "/api/semantic/index-step" && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new SemanticError(400, "INVALID_SEMANTIC_REQUEST", "Index step accepts no fields");
        const operation = operationAbort(request, response);
        try { sendJson(response, 200, await semanticTasks.step(operation.signal, () => enteringDataEpoch === dataEpoch && !maintenanceKind)); }
        finally { operation.dispose(); }
        return;
      }
      if ((pathname === "/api/semantic/retry" || pathname === "/api/semantic/rebuild") && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new SemanticError(400, "INVALID_SEMANTIC_REQUEST", "This semantic action accepts no fields");
        const affectedDocuments = pathname.endsWith("/retry") ? semanticTasks.retryFailures() : semanticTasks.rebuild();
        sendJson(response, 200, { affectedDocuments });
        return;
      }
      if (pathname === "/api/knowledge-map/vectors" && request.method === "GET") {
        for (const key of requestUrl.searchParams.keys()) if (!["cursor", "limit", "ids"].includes(key) || requestUrl.searchParams.getAll(key).length !== 1) {
          throw new SemanticError(400, "INVALID_SEMANTIC_PAGE", "Vector pagination parameters are invalid");
        }
        const cursor = requestUrl.searchParams.get("cursor") ?? "0";
        const limit = requestUrl.searchParams.get("limit") ?? "250";
        if (!/^(?:0|[1-9]\d*)$/u.test(cursor) || Number(cursor) > 1_000_000 || !/^[1-9]\d*$/u.test(limit) || Number(limit) > 500) {
          throw new SemanticError(400, "INVALID_SEMANTIC_PAGE", "Vector pagination parameters are invalid");
        }
        let ids: string[] | undefined;
        try { ids = parseSemanticVectorIds(requestUrl.searchParams.get("ids")); }
        catch { throw new SemanticError(400, "INVALID_SEMANTIC_PAGE", "Vector pagination parameters are invalid"); }
        sendJson(response, 200, semanticTasks.vectors(Number(cursor), Number(limit), ids));
        return;
      }

      if (pathname === "/api/settings/onboarding" && request.method === "GET") {
        if (requestUrl.searchParams.size) {
          throw new HttpError(400, "INVALID_ONBOARDING", "Onboarding does not accept query parameters");
        }
        sendJson(response, 200, requireDatabase().getOnboarding());
        return;
      }

      if (pathname === "/api/settings/onboarding" && request.method === "PUT") {
        const body = await mutationBody(request);
        if (
          typeof body.completed !== "boolean" ||
          !Number.isSafeInteger(body.revision) ||
          (body.revision as number) < 0 ||
          Object.keys(body).some((key) => key !== "completed" && key !== "revision")
        ) {
          throw new HttpError(400, "INVALID_ONBOARDING", "completed and a non-negative revision are required");
        }
        const result = requireDatabase().setOnboarding(body.completed, body.revision as number);
        if (result.kind === "conflict") {
          sendJson(response, 409, { error: { code: "ONBOARDING_CONFLICT", message: "Onboarding changed in another window" }, state: result.state });
          return;
        }
        sendJson(response, 200, result.state);
        return;
      }

      if (pathname === "/api/settings/recent-filters" && request.method === "PUT") {
        const body = await mutationBody(request);
        const filters = recentFiltersValue(body);
        if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
          throw new HttpError(400, "INVALID_RECENT_FILTERS", "revision must be a non-negative integer");
        }
        const result = requireDatabase().setRecentFilters(filters, body.revision as number);
        if (result.kind === "conflict") {
          sendError(response, 409, "RECENT_FILTERS_CONFLICT", "Recent filters changed in another window");
          return;
        }
        sendJson(response, 200, result.state);
        return;
      }

      if (pathname === "/api/settings/llm" && request.method === "GET") {
        if (requestUrl.searchParams.size) {
          throw new HttpError(400, "INVALID_LLM_SETTINGS", "LLM settings do not accept query parameters");
        }
        sendJson(response, 200, derivedTasks.settings());
        return;
      }

      if (pathname === "/api/settings/llm/key" && request.method === "GET") {
        if (requestUrl.searchParams.size) {
          throw new LlmError(400, "INVALID_LLM_API_KEY", "API key status does not accept query parameters");
        }
        sendJson(response, 200, derivedTasks.apiKeyStatus());
        return;
      }

      if (pathname === "/api/settings/llm/test" && request.method === "POST") {
        if (requestUrl.searchParams.size) {
          throw new LlmError(400, "INVALID_LLM_TEST", "Connection tests do not accept query parameters");
        }
        const input = llmConnectionTestInput(await mutationBody(request));
        const operation = operationAbort(request, response);
        try {
          sendJson(response, 200, await derivedTasks.testConnection(input, operation.signal));
        } finally {
          operation.dispose();
        }
        return;
      }

      if (pathname === "/api/settings/llm/key" && request.method === "PUT") {
        const credential = llmApiKeyInput(await mutationBody(request));
        await derivedTasks.pause();
        await paperTasks.pause();
        try {
          derivedTasks.setApiKey(credential.apiKey, credential.endpointUrl);
          paperTasks.setApiKey(credential.apiKey, credential.endpointUrl);
          sendJson(response, 200, derivedTasks.apiKeyStatus());
        } finally {
          derivedTasks.resume();
          paperTasks.resume();
        }
        return;
      }

      if (pathname === "/api/settings/llm/key" && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new LlmError(400, "INVALID_LLM_API_KEY", "API key deletion does not accept fields");
        }
        await derivedTasks.pause();
        await paperTasks.pause();
        try {
          derivedTasks.deleteApiKey();
          paperTasks.deleteApiKey();
          sendJson(response, 200, derivedTasks.apiKeyStatus());
        } finally {
          derivedTasks.resume();
          paperTasks.resume();
        }
        return;
      }

      if (pathname === "/api/settings/llm" && request.method === "PUT") {
        const value = llmSettingsInput(await mutationBody(request));
        const apiKeyConfigured = derivedTasks.hasApiKey(value.remote.endpointUrl);
        if (value.enabled && value.target === "remote" && !apiKeyConfigured) {
          throw new LlmError(409, "LLM_KEY_MISSING", "Remote LLM use requires a configured API key");
        }
        await derivedTasks.pause();
        await paperTasks.pause();
        try {
          const result = requireDatabase().setLlmSettings({
            enabled: value.enabled,
            target: value.target,
            remote: value.remote,
            local: value.local,
          }, value.revision, apiKeyConfigured);
          if (result.kind === "conflict") {
            throw new HttpError(409, "LLM_SETTINGS_CONFLICT", "LLM settings changed in another window");
          }
          sendJson(response, 200, result.settings);
        } finally {
          derivedTasks.resume();
          paperTasks.resume();
        }
        return;
      }

      if (pathname === "/api/settings/llm/disable" && request.method === "POST") {
        const body = await mutationBody(request);
        if (!Number.isSafeInteger(body.revision) || (body.revision as number) < 0 ||
            typeof body.deleteResults !== "boolean" ||
            Object.keys(body).some((key) => key !== "revision" && key !== "deleteResults")) {
          throw new HttpError(400, "INVALID_LLM_DISABLE", "revision and deleteResults are required");
        }
        await derivedTasks.pause();
        await paperTasks.pause();
        try {
          const apiKeyConfigured = derivedTasks.settings().apiKeyConfigured;
          const result = requireDatabase().disableLlm(
            body.revision as number,
            body.deleteResults,
            apiKeyConfigured,
          );
          if (result.kind === "conflict") {
            throw new HttpError(409, "LLM_SETTINGS_CONFLICT", "LLM settings changed in another window");
          }
          if (body.deleteResults) derivedTasks.clearHistory();
          sendJson(response, 200, { settings: result.settings, deletedResults: result.deletedResults });
        } finally {
          derivedTasks.resume();
          paperTasks.resume();
        }
        return;
      }

      if (pathname === "/api/capture-queue" && request.method === "GET") {
        sendJson(response, 200, queueStatus());
        return;
      }

      if (pathname === "/api/capture-queue" && request.method === "PATCH") {
        const body = await mutationBody(request);
        if (typeof body.paused !== "boolean" || Object.keys(body).some((key) => key !== "paused")) {
          throw new HttpError(400, "INVALID_QUEUE_STATE", "paused must be the only field and must be boolean");
        }
        worker.setPaused(body.paused);
        sendJson(response, 200, queueStatus());
        return;
      }

      if (pathname === "/api/imports/preview" && request.method === "POST") {
        const body = await mutationBody(request);
        if (!importKinds.has(body.kind as ImportKind)) {
          throw new HttpError(400, "INVALID_IMPORT_KIND", "kind must be urls, bookmarks, or markdown");
        }
        const kind = body.kind as ImportKind;
        const allowed = kind === "markdown" ? new Set(["kind", "files"]) : new Set(["kind", "content"]);
        if (Object.keys(body).some((key) => !allowed.has(key))) {
          throw new HttpError(400, "INVALID_IMPORT", "Import request contains an unknown field");
        }
        try {
          sendJson(response, 201, requireDatabase().createImportBatch(kind, parseImportRequest(kind, body)));
        } catch (error) {
          if (error instanceof ImportParseError) throw new HttpError(400, error.code, error.message);
          throw error;
        }
        return;
      }

      if (pathname === "/api/imports/bundle/preview" && request.method === "POST") {
        const archive = await readBinary(request, 100 * 1024 * 1024);
        assertDataEpoch(enteringDataEpoch);
        const operation = operationAbort(request, response);
        try {
          sendJson(response, 201, await stagePortableBundle(requireDatabase(), archive, operation.signal));
        } finally {
          operation.dispose();
        }
        return;
      }

      if (pathname === "/api/exports/portable" && request.method === "POST") {
        const body = await mutationBody(request);
        if (body.scope !== "all" && body.scope !== "selected") {
          throw new HttpError(400, "INVALID_EXPORT_SCOPE", "scope must be all or selected");
        }
        const allowed = body.scope === "all" ? new Set(["scope"]) : new Set(["scope", "documentIds"]);
        if (Object.keys(body).some((key) => !allowed.has(key))) {
          throw new HttpError(400, "INVALID_EXPORT", "Portable export request contains an unknown field");
        }
        let documentIds: string[] | undefined;
        if (body.scope === "selected") {
          if (
            !Array.isArray(body.documentIds) || !body.documentIds.length || body.documentIds.length > 1_000 ||
            body.documentIds.some((id) => typeof id !== "string" || !id || id.length > 200) ||
            new Set(body.documentIds as string[]).size !== body.documentIds.length
          ) throw new HttpError(400, "INVALID_EXPORT_IDS", "documentIds must contain 1 to 1000 unique document IDs");
          documentIds = body.documentIds as string[];
        }
        const operation = operationAbort(request, response);
        let archive: Buffer;
        try {
          archive = await createPortableBundle(requireDatabase(), documentIds, operation.signal);
        } finally {
          operation.dispose();
        }
        const filename = `zhiye-export-${new Date().toISOString().slice(0, 10)}.zip`;
        response.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(archive.length),
          "Cache-Control": "no-store",
          ...securityHeaders(),
        });
        response.end(archive);
        return;
      }

      const applyImportMatch = pathname.match(/^\/api\/imports\/([^/]+)\/apply$/u);
      if (applyImportMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (!importStrategies.has(body.strategy as ImportStrategy) || Object.keys(body).some((key) => key !== "strategy")) {
          throw new HttpError(400, "INVALID_IMPORT_STRATEGY", "strategy must be skip, copy, or update");
        }
        const database = requireDatabase();
        const importId = decodeId(applyImportMatch[1]);
        promotePortableAssets(database, importId);
        let result: ReturnType<KnowledgeDatabase["applyImportBatch"]>;
        try {
          result = database.applyImportBatch(importId, body.strategy as ImportStrategy);
        } finally {
          database.cleanupUnreferencedAssets();
        }
        if (!result) throw new HttpError(404, "IMPORT_NOT_FOUND", "Import preview not found");
        worker.wake();
        sendJson(response, 200, result);
        return;
      }

      const importMatch = pathname.match(/^\/api\/imports\/([^/]+)$/u);
      if (importMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_IMPORT_DELETE", "Import deletion accepts no options");
        if (!requireDatabase().deleteImportBatch(decodeId(importMatch[1]))) {
          throw new HttpError(404, "IMPORT_NOT_FOUND", "Import preview not found");
        }
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      if (pathname === "/api/desktop/close-ready" && request.method === "POST") {
        if (!options.onDesktopCloseReady) throw new HttpError(404, "NOT_FOUND", "API endpoint not found");
        const closeBody = await readJson(request);
        assertDataEpoch(enteringDataEpoch);
        const attemptId = closeAttemptId(closeBody.attemptId);
        await maintenanceDone;
        assertDataEpoch(enteringDataEpoch);
        sendJson(response, 200, { ok: true });
        setImmediate(() => options.onDesktopCloseReady?.(attemptId));
        return;
      }

      if (maintenanceKind && pathname.startsWith("/api/")) {
        throw new HttpError(503, "MAINTENANCE", `Data maintenance is in progress: ${maintenanceKind}`);
      }

      const exportBackupMatch = pathname.match(/^\/api\/data-safety\/backups\/([^/]+)\/export\.zhiye-backup$/u);
      if (exportBackupMatch && request.method === "GET") {
        if (requestUrl.search) throw new HttpError(400, "INVALID_BACKUP_EXPORT", "Backup export does not accept query parameters");
        const operation = operationAbort(request, response);
        let archive: Awaited<ReturnType<typeof createBackupArchive>>;
        try {
          archive = await runMaintenance("backup export", async () => {
            await worker.pause();
            try {
              const selected = await resolveBackupRecord(db, backupRoot, decodeId(exportBackupMatch[1]));
              return await createBackupArchive({
                dataDir: options.dataDir,
                backupRoot,
                backupPath: selected.backupValue.path,
                signal: operation.signal,
              });
            } finally {
              worker.resume();
            }
          });
        } finally {
          operation.dispose();
        }
        if (response.destroyed) {
          rmSync(archive.path, { force: true });
          return;
        }
        let cleaned = false;
        const stream = createReadStream(archive.path);
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          rmSync(archive.path, { force: true });
        };
        response.once("finish", () => {
          stream.destroy();
          cleanup();
        });
        response.once("close", () => {
          if (!response.writableFinished) stream.destroy();
          cleanup();
        });
        stream.once("error", (error) => {
          cleanup();
          response.destroy(error);
        });
        response.writeHead(200, {
          "Content-Type": BACKUP_ARCHIVE_MIME,
          "Content-Disposition": `attachment; filename="${archive.filename}"`,
          "Content-Length": String(archive.bytes),
          "Cache-Control": "no-store",
          ...securityHeaders(),
        });
        stream.pipe(response);
        return;
      }

      if (pathname === "/api/data-safety/backups/import" && request.method === "POST") {
        if (requestUrl.search) throw new HttpError(400, "INVALID_BACKUP_IMPORT", "Backup import does not accept query parameters");
        const declaredBytes = backupArchiveLength(request);
        const operation = operationAbort(request, response);
        try {
          const record = await runMaintenance("backup import", async () => {
            await worker.pause();
            const importContentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
            try {
              if (importContentType === CLOUD_ZIP_MIME) {
                if (declaredBytes > CLOUD_ZIP_BODY_LIMIT) throw new HttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds its import limit");
                const body = await readRequestBody(request, declaredBytes);
                return await importCloudZipBackup(
                  db,
                  options.dataDir,
                  backupRoot,
                  body,
                  CURRENT_SCHEMA_VERSION,
                  operation.signal,
                );
              }
              if (declaredBytes <= CLOUD_JSON_BODY_LIMIT) {
                const body = await readRequestBody(request, declaredBytes);
                if (looksLikeCloudJsonArchive(body)) {
                  return await importCloudJsonBackup(
                    db,
                    options.dataDir,
                    backupRoot,
                    body,
                    CURRENT_SCHEMA_VERSION,
                    operation.signal,
                  );
                }
                if (looksLikeCloudZipArchive(body)) {
                  return await importCloudZipBackup(
                    db,
                    options.dataDir,
                    backupRoot,
                    body,
                    CURRENT_SCHEMA_VERSION,
                    operation.signal,
                  );
                }
                return await importRecordedBackup(
                  db,
                  options.dataDir,
                  backupRoot,
                  bufferedArchiveSource(body),
                  declaredBytes,
                  CURRENT_SCHEMA_VERSION,
                  operation.signal,
                );
              }
              return await importRecordedBackup(
                db,
                options.dataDir,
                backupRoot,
                request,
                declaredBytes,
                CURRENT_SCHEMA_VERSION,
                operation.signal,
              );
            } finally {
              worker.resume();
            }
          });
          assertDataEpoch(enteringDataEpoch);
          sendJson(response, 201, record);
        } finally {
          operation.dispose();
        }
        return;
      }

      if (pathname === "/api/data-safety/backups" && request.method === "POST") {
        await mutationBody(request);
        const database = requireDatabase();
        const record = await runMaintenance("backup", async () => {
          await worker.pause();
          try {
            return await createRecordedBackup(database, options.dataDir, backupRoot, "manual");
          } finally {
            worker.resume();
          }
        });
        sendJson(response, 201, record);
        return;
      }

      const verifyBackupMatch = pathname.match(/^\/api\/data-safety\/backups\/([^/]+)\/verify$/u);
      if (verifyBackupMatch && request.method === "POST") {
        await mutationBody(request);
        const database = requireDatabase();
        const record = await runMaintenance("backup verification", async () => {
          await worker.pause();
          try {
            return await verifyBackupRecord(database, backupRoot, decodeId(verifyBackupMatch[1]));
          } finally {
            worker.resume();
          }
        });
        sendJson(response, 200, record);
        return;
      }

      const deleteBackupMatch = pathname.match(/^\/api\/data-safety\/backups\/([^/]+)$/u);
      if (deleteBackupMatch && request.method === "DELETE") {
        const body = await readJson(request);
        assertDataEpoch(enteringDataEpoch);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_BACKUP_DELETE", "Backup deletion accepts no fields");
        const result = await runMaintenance("backup deletion", async () => {
          await worker.pause();
          try {
            return await deleteRecordedBackup(db, backupRoot, decodeId(deleteBackupMatch[1]));
          } finally {
            worker.resume();
          }
        });
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/api/data-safety/settings" && request.method === "PATCH") {
        const body = await mutationBody(request);
        if (
          typeof body.automaticRetentionCount !== "number" ||
          !Number.isInteger(body.automaticRetentionCount) ||
          body.automaticRetentionCount < 1 ||
          body.automaticRetentionCount > 100
        ) {
          throw new HttpError(400, "INVALID_RETENTION", "automaticRetentionCount must be an integer from 1 to 100");
        }
        const database = requireDatabase();
        const settings = await runMaintenance("backup retention", async () => {
          await worker.pause();
          try {
            const updated = database.setAutomaticRetentionCount(body.automaticRetentionCount as number);
            await pruneAutomaticBackups(database, backupRoot);
            return updated;
          } finally {
            worker.resume();
          }
        });
        sendJson(response, 200, settings);
        return;
      }

      if (pathname === "/api/data-safety/cleanup" && request.method === "POST") {
        await mutationBody(request);
        const database = requireDatabase();
        const result = await runMaintenance("storage cleanup", async () => {
          await worker.pause();
          try {
            return cleanupOrphanSnapshots(database);
          } finally {
            worker.resume();
          }
        });
        sendJson(response, 200, result);
        return;
      }

      const restoreBackupMatch = pathname.match(/^\/api\/data-safety\/backups\/([^/]+)\/restore$/u);
      if (restoreBackupMatch && request.method === "POST") {
        const body = await readJson(request);
        assertDataEpoch(enteringDataEpoch);
        if (maintenanceKind) throw new HttpError(503, "MAINTENANCE", "Another data operation is in progress");
        if (Object.keys(body).some((key) => key !== "allowQuarantine")) {
          throw new HttpError(400, "INVALID_RESTORE_REQUEST", "Only allowQuarantine may be provided");
        }
        if (body.allowQuarantine !== undefined && typeof body.allowQuarantine !== "boolean") {
          throw new HttpError(400, "INVALID_RESTORE_REQUEST", "allowQuarantine must be a boolean");
        }
        const queueWasPaused = worker.isPaused();
        const result = await runMaintenance("restore", async () => {
          await worker.stop();
          assertDataEpoch(enteringDataEpoch);
          const reopenExpected = db !== null;
          try {
            const selected = await resolveBackupRecord(
              db,
              backupRoot,
              decodeId(restoreBackupMatch[1]),
            );
            db?.close();
            db = null;
            const restored = await restoreBackup({
              dataDir: options.dataDir,
              backupRoot,
              backupPath: selected.backupValue.path,
              supportedSchemaVersion: CURRENT_SCHEMA_VERSION,
              allowQuarantine: body.allowQuarantine as boolean | undefined,
              prepareStaging(stagingDataDir) {
                migrateDatabase(stagingDataDir);
                const candidate = openDatabase(stagingDataDir);
                try {
                  candidate.clearBrowserExtensionPairings();
                  candidate.disableSemanticAfterRestore();
                  const health = candidate.getDatabaseHealth();
                  if (
                    health.integrityCheck.length !== 1 ||
                    health.integrityCheck[0] !== "ok" ||
                    health.foreignKeyViolations.length
                  ) {
                    throw new Error("Restored database health check failed");
                  }
                } finally {
                  candidate.close();
                }
              },
            });
            db = openDatabase(options.dataDir);
            db.clearBrowserExtensionPairings();
            db.disableSemanticAfterRestore();
            semanticApiKey = null;
            dataEpoch = randomUUID();
            derivedTasks.clearHistory();
            recoveryError = null;
            try {
              await reconcileBackupRecords(db, backupRoot);
            } catch (error) {
              options.diagnostics?.log({
                level: "error",
                event: "restore_reconciliation_failed",
                code: diagnosticCode(error),
              });
            }
            return {
              backupId: selected.record.id,
              preRestoreBackupId: restored.preRestoreBackup
                ? db.getBackupRecordByDirectoryName(basename(restored.preRestoreBackup.path))?.id ?? null
                : null,
              quarantinedDataPath: restored.quarantinedDataPath,
              cleanupPending: restored.cleanupPending,
            };
          } catch (error) {
            if (!db) {
              recoveryError = error;
              if (reopenExpected) {
                try {
                  recoverInterruptedRestore(options.dataDir);
                  db = openDatabase(options.dataDir);
                  recoveryError = null;
                  try {
                    await reconcileBackupRecords(db, backupRoot);
                  } catch (reconcileError) {
                    options.diagnostics?.log({
                      level: "error",
                      event: "restore_reconciliation_failed",
                      code: diagnosticCode(reconcileError),
                      mode: "recovery",
                    });
                  }
                } catch (reopenError) {
                  recoveryError = new AggregateError([error, reopenError], "Restore failed and data could not reopen");
                }
              }
            } else {
              recoveryError = null;
            }
            throw error;
          } finally {
            worker = createWorker(
              () => db,
              capture,
              options.fetchAsset,
              options.startWorker !== false && db !== null,
              (entry) => options.diagnostics?.log(entry),
              documentTitle,
            );
            worker.setPaused(queueWasPaused);
          }
        });
        response.setHeader(DATA_EPOCH_HEADER, dataEpoch);
        sendJson(response, 200, result);
        return;
      }

      if (!db && pathname.startsWith("/api/")) {
        throw new HttpError(503, "DATA_UNAVAILABLE", "Knowledge-base data needs recovery");
      }

      if (pathname === "/api/documents/batch" && request.method === "POST") {
        const body = batchDocumentsRequest(await mutationBody(request));
        const result = requireDatabase().batchDocuments(body.documents, body.action, body.value);
        if (result.kind === "missing") {
          throw new HttpError(404, "BATCH_DOCUMENT_NOT_FOUND", "One or more selected documents no longer exist");
        }
        if (result.kind === "conflict") {
          throw new HttpError(409, "BATCH_CONFLICT", "One or more selected documents changed since selection");
        }
        if (result.kind === "invalid_state") {
          throw new HttpError(409, "BATCH_INVALID_STATE", "Selected documents are not in the state required by this action");
        }
        if (result.kind === "invalid_collection") {
          throw new HttpError(400, "INVALID_COLLECTION_IDS", "The selected collection does not exist");
        }
        if (result.kind === "tag_limit") {
          throw new HttpError(400, "TAG_LIMIT", "A selected document already has the maximum of 50 tags");
        }
        if (result.kind === "collection_limit") {
          throw new HttpError(400, "COLLECTION_LIMIT", "A selected document already has the maximum of 100 collections");
        }
        if (result.kind === "invalid_tag") throw new HttpError(400, "INVALID_TAG", "A tag is required");
        if (body.action === "restore" && result.response.affectedDocuments) worker.wake();
        sendJson(response, 200, result.response);
        return;
      }

      if (pathname === "/api/papers" && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length !== 1 || typeof body.url !== "string") {
          throw new HttpError(400, "INVALID_PAPER_REQUEST", "Only a paper URL may be provided");
        }
        const sourceUrl = normalizeUrl(body.url);
        const fetched = await fetchPaperPdf(sourceUrl);
        const hash = createHash("sha256").update(fetched.body).digest("hex");
        const result = requireDatabase().createPaper({
          sourceKind: "url",
          sourceUrl,
          originalFileName: basename(new URL(fetched.finalUrl).pathname) || null,
          hash,
          content: fetched.body,
        });
        sendJson(response, result.created ? 201 : 200, result);
        return;
      }

      if (pathname === "/api/papers/upload" && request.method === "POST") {
        if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
        const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/pdf" && contentType !== "application/octet-stream") {
          throw new HttpError(415, "PAPER_PDF_REQUIRED", "Content-Type must be application/pdf");
        }
        const pdf = await readBinary(request, MAX_PAPER_PDF_BYTES);
        if (pdf.subarray(0, 5).toString("ascii") !== "%PDF-") throw new HttpError(415, "PAPER_PDF_REQUIRED", "上传内容不是有效 PDF");
        const fileName = paperUploadFileName(String(request.headers["x-filename"] ?? ""), String(request.headers["x-filename-utf8"] ?? ""));
        const hash = createHash("sha256").update(pdf).digest("hex");
        const result = requireDatabase().createPaper({ sourceKind: "pdf", sourceUrl: null, originalFileName: fileName, hash, content: pdf });
        sendJson(response, result.created ? 201 : 200, result);
        return;
      }

      const paperSourceMatch = pathname.match(/^\/api\/papers\/([^/]+)\/source\.pdf$/u);
      if (paperSourceMatch && request.method === "GET") {
        const database = requireDatabase();
        const id = decodeId(paperSourceMatch[1]);
        const paper = database.getPaper(id);
        const path = database.paperFilePath(id);
        if (!paper || !path || !existsSync(path)) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        const info = statSync(path);
        response.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Length": String(info.size),
          "Content-Disposition": `inline; filename="${(paper.originalFileName || "paper.pdf").replace(/[^\w.-]+/gu, "-")}"`,
          "Cache-Control": "private, max-age=3600",
          ...securityHeaders(),
        });
        createReadStream(path).on("error", (error) => response.destroy(error)).pipe(response);
        return;
      }

      const paperPageMatch = pathname.match(/^\/api\/papers\/([^/]+)\/pages\/([0-9]+)$/u);
      if (paperPageMatch && request.method === "GET") {
        const page = requireDatabase().getPaperPage(decodeId(paperPageMatch[1]), Number(paperPageMatch[2]));
        if (!page) throw new HttpError(404, "PAPER_PAGE_NOT_FOUND", "Paper page not found");
        sendJson(response, 200, page);
        return;
      }

      const paperExtractionMatch = pathname.match(/^\/api\/papers\/([^/]+)\/extractions$/u);
      if (paperExtractionMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_PAPER_EXTRACTION", "Extraction request accepts no fields");
        const task = paperTasks.start(decodeId(paperExtractionMatch[1]));
        sendJson(response, 202, task);
        return;
      }

      const paperPlanMatch = pathname.match(/^\/api\/papers\/([^/]+)\/extraction-plan$/u);
      if (paperPlanMatch && request.method === "GET") {
        const plan = paperTasks.plan(decodeId(paperPlanMatch[1]));
        if (!plan) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        sendJson(response, 200, plan);
        return;
      }

      const paperRendersMatch = pathname.match(/^\/api\/papers\/([^/]+)\/page-renders$/u);
      if (paperRendersMatch && request.method === "POST") {
        const body = await mutationBody(request);
        const pageCount = body.pageCount;
        if (Object.keys(body).length !== 1 || !Number.isSafeInteger(pageCount) || (pageCount as number) < 1 || (pageCount as number) > PAPER_MAX_PAGES) {
          throw new HttpError(400, "INVALID_PAPER_REQUEST", `pageCount must be an integer between 1 and ${PAPER_MAX_PAGES}`);
        }
        const database = requireDatabase();
        const id = decodeId(paperRendersMatch[1]);
        if (!database.getPaper(id)) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        database.setPaperPageCount(id, pageCount as number);
        sendJson(response, 200, { pageCount, rendered: database.paperPageImages(id) });
        return;
      }

      const paperPageImageMatch = pathname.match(/^\/api\/papers\/([^/]+)\/pages\/([0-9]+)\/image$/u);
      if (paperPageImageMatch && request.method === "PUT") {
        if (!sameOrigin(request)) throw new HttpError(403, "ORIGIN_REJECTED", "Cross-origin mutations are not allowed");
        const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== PAPER_PAGE_IMAGE_TYPE) throw new HttpError(415, "PAPER_PAGE_IMAGE_INVALID", "Content-Type must be image/jpeg");
        const id = decodeId(paperPageImageMatch[1]);
        const page = Number(paperPageImageMatch[2]);
        if (!Number.isSafeInteger(page) || page < 1 || page > PAPER_MAX_PAGES) {
          throw new HttpError(400, "INVALID_PAPER_REQUEST", `Page number must be between 1 and ${PAPER_MAX_PAGES}`);
        }
        const database = requireDatabase();
        if (!database.getPaper(id)) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        // readBinary serves several raw-body routes and names its own limits for
        // a ZIP archive; a page image reports the image-sized failure instead.
        let image: Buffer;
        try {
          image = await readBinary(request, MAX_PAPER_PAGE_IMAGE_BYTES);
        } catch (error) {
          if (error instanceof HttpError && (error.status === 413 || error.code === "EMPTY_ZIP")) {
            throw new HttpError(413, "PAPER_PAGE_IMAGE_TOO_LARGE", `页图必须是不超过 ${PAPER_PAGE_IMAGE_MAX_BYTES} 字节的 JPEG`);
          }
          throw error;
        }
        if (image.length < 3 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
          throw new HttpError(415, "PAPER_PAGE_IMAGE_INVALID", "A JPEG page image is required");
        }
        if (!database.savePaperPageImage(id, page, image)) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        sendJson(response, 200, { pageNumber: page, bytes: image.length });
        return;
      }

      const paperTaskMatch = pathname.match(/^\/api\/paper-tasks\/([^/]+)$/u);
      if (paperTaskMatch && request.method === "GET") {
        const task = paperTasks.get(decodeId(paperTaskMatch[1]));
        if (!task) throw new HttpError(404, "PAPER_TASK_NOT_FOUND", "Paper task not found");
        sendJson(response, 200, task);
        return;
      }

      const paperTaskStepMatch = pathname.match(/^\/api\/paper-tasks\/([^/]+)\/pages$/u);
      if (paperTaskStepMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_PAPER_REQUEST", "Advancing a paper task accepts no fields");
        sendJson(response, 202, await paperTasks.advance(decodeId(paperTaskStepMatch[1])));
        return;
      }

      const paperMatch = pathname.match(/^\/api\/papers\/([^/]+)$/u);
      if (paperMatch && request.method === "GET") {
        const paper = requireDatabase().getPaper(decodeId(paperMatch[1]));
        if (!paper) throw new HttpError(404, "PAPER_NOT_FOUND", "Paper not found");
        sendJson(response, 200, paper);
        return;
      }

      const paperPagePatchMatch = pathname.match(/^\/api\/papers\/([^/]+)\/pages\/([0-9]+)$/u);
      if (paperPagePatchMatch && request.method === "PATCH") {
        const body = await mutationBody(request);
        if (!Number.isSafeInteger(body.revision) || typeof body.revision !== "number" || Object.keys(body).some((key) => !["revision", "translationBlocks"].includes(key))) {
          throw new HttpError(400, "INVALID_PAPER_PAGE", "revision and translationBlocks are required");
        }
        const result = requireDatabase().updatePaperPage(
          decodeId(paperPagePatchMatch[1]),
          Number(paperPagePatchMatch[2]),
          body.revision as number,
          paperBlocksInput(body.translationBlocks),
        );
        if (result.kind === "missing") throw new HttpError(404, "PAPER_PAGE_NOT_FOUND", "Paper page not found");
        if (result.kind === "conflict") {
          sendJson(response, 409, { error: { code: "PAPER_PAGE_CONFLICT", message: "Paper page changed since it was loaded" }, page: result.page });
          return;
        }
        sendJson(response, 200, result.page);
        return;
      }

      if (pathname === "/api/documents" && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.hasOwn(body, "title")) {
          if (Object.keys(body).some(key => key !== "title" && key !== "folderId") || typeof body.title !== "string" || !body.title.trim() || body.title.length > 1000) {
            throw new HttpError(400, "INVALID_TITLE", "title must be a non-empty string under 1000 characters");
          }
          const folderId = Object.hasOwn(body, "folderId") ? folderIdValue(body.folderId, true) : null;
          const document = requireDatabase().createArticle(body.title.trim(), folderId);
          if (!document) throw new HttpError(404, "FOLDER_NOT_FOUND", "目标文件夹不存在，未创建文章。");
          sendJson(response, 201, { document, created: true, duplicateKind: null });
          return;
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new HttpError(400, "INVALID_FORCE", "force must be boolean");
        }
        if (Object.keys(body).some((key) => key !== "url" && key !== "force")) {
          throw new HttpError(400, "INVALID_IMPORT_REQUEST", "Only url and force may be provided");
        }
        const result = requireDatabase().createOrGetDocument(normalizeUrl(body.url), body.force === true);
        if (result.created) worker.wake();
        sendJson(response, result.created ? 202 : 200, result);
        return;
      }

      if ((pathname === "/api/documents" || pathname === "/api/library") && request.method === "GET") {
        sendJson(response, 200, requireDatabase().listDocuments(documentFilters(requestUrl)));
        return;
      }

      if (pathname === "/api/knowledge-map" && request.method === "GET") {
        const allowed = new Set(["cursor", "limit", "q", "kind", "folderId", "favorite", "includeArchived"]);
        for (const key of requestUrl.searchParams.keys()) {
          if (!allowed.has(key) || requestUrl.searchParams.getAll(key).length !== 1) {
            throw new HttpError(400, "INVALID_FILTER", "Knowledge map filters must be known and appear once");
          }
        }
        const cursorValue = requestUrl.searchParams.get("cursor") ?? "0";
        const limitValue = requestUrl.searchParams.get("limit") ?? "250";
        if (!/^(?:0|[1-9]\d*)$/u.test(cursorValue) || Number(cursorValue) > 1_000_000 || !/^[1-9]\d*$/u.test(limitValue) || Number(limitValue) > 500) {
          throw new HttpError(400, "INVALID_PAGE", "Knowledge map cursor or limit is invalid");
        }
        const q = requestUrl.searchParams.get("q")?.trim() || undefined;
        if (q && q.length > 200) throw new HttpError(400, "INVALID_QUERY", "Knowledge map title query is too long");
        const kindValue = requestUrl.searchParams.get("kind") ?? undefined;
        if (kindValue && kindValue !== "article" && kindValue !== "paper") throw new HttpError(400, "INVALID_FILTER", "kind must be article or paper");
        const folderValue = requestUrl.searchParams.get("folderId");
        const favorite = strictBoolean(requestUrl.searchParams.get("favorite"), "favorite");
        const includeArchived = strictBoolean(requestUrl.searchParams.get("includeArchived"), "includeArchived") ?? false;
        sendJson(response, 200, requireDatabase().listKnowledgeMap({
          cursor: Number(cursorValue), limit: Number(limitValue), q, kind: kindValue as LibraryItemKind | undefined,
          folderId: folderValue === null ? undefined : folderIdValue(folderValue), favorite, includeArchived,
        }));
        return;
      }

      if (pathname === "/api/tags/manage" && request.method === "GET") {
        sendJson(response, 200, requireDatabase().listManagedTags());
        return;
      }

      if (pathname === "/api/tags" && request.method === "GET") {
        sendJson(response, 200, requireDatabase().listTags(trashFilter(requestUrl)));
        return;
      }

      const mergeTagMatch = pathname.match(/^\/api\/tags\/([^/]+)\/merge$/u);
      if (mergeTagMatch && request.method === "POST") {
        const source = tagNameValue(decodeId(mergeTagMatch[1]));
        const target = tagName(await mutationBody(request), "target");
        const result = requireDatabase().mergeTag(source, target);
        if (result.kind === "missing") throw new HttpError(404, "TAG_NOT_FOUND", "Source or target tag not found");
        if (result.kind === "same") throw new HttpError(400, "SAME_TAG", "A tag cannot be merged into itself");
        sendJson(response, 200, result.response);
        return;
      }

      const tagMatch = pathname.match(/^\/api\/tags\/([^/]+)$/u);
      if (tagMatch && request.method === "PATCH") {
        const currentName = tagNameValue(decodeId(tagMatch[1]));
        const result = requireDatabase().renameTag(currentName, tagName(await mutationBody(request), "name"));
        if (result.kind === "missing") throw new HttpError(404, "TAG_NOT_FOUND", "Tag not found");
        if (result.kind === "duplicate") {
          throw new HttpError(409, "TAG_NAME_CONFLICT", "A tag with this name already exists");
        }
        sendJson(response, 200, result.response);
        return;
      }
      if (tagMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_TAG_DELETE", "Tag deletion accepts no options");
        const result = requireDatabase().deleteTag(tagNameValue(decodeId(tagMatch[1])));
        if (result.kind === "missing") throw new HttpError(404, "TAG_NOT_FOUND", "Tag not found");
        sendJson(response, 200, result.response);
        return;
      }

      if (pathname === "/api/collections" && request.method === "GET") {
        sendJson(response, 200, requireDatabase().listCollections());
        return;
      }

      if (pathname === "/api/collections" && request.method === "POST") {
        const name = collectionName(await mutationBody(request));
        const result = requireDatabase().createCollection(name);
        if (result.kind === "duplicate") {
          throw new HttpError(409, "COLLECTION_NAME_CONFLICT", "A collection with this name already exists");
        }
        sendJson(response, 201, result.collection);
        return;
      }

      const mergeCollectionMatch = pathname.match(/^\/api\/collections\/([^/]+)\/merge$/u);
      if (mergeCollectionMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).some((key) => key !== "targetId")) {
          throw new HttpError(400, "INVALID_COLLECTION_MERGE", "targetId must be the only field");
        }
        const [targetId] = collectionIdsValue([body.targetId]);
        const result = requireDatabase().mergeCollection(decodeId(mergeCollectionMatch[1]), targetId!);
        if (result.kind === "missing") {
          throw new HttpError(404, "COLLECTION_NOT_FOUND", "Source or target collection not found");
        }
        if (result.kind === "same") {
          throw new HttpError(400, "SAME_COLLECTION", "A collection cannot be merged into itself");
        }
        sendJson(response, 200, {
          collection: result.collection,
          affectedDocuments: result.affectedDocuments,
        });
        return;
      }

      const collectionMatch = pathname.match(/^\/api\/collections\/([^/]+)$/u);
      if (collectionMatch && request.method === "PATCH") {
        const name = collectionName(await mutationBody(request));
        const result = requireDatabase().renameCollection(decodeId(collectionMatch[1]), name);
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Collection not found");
        if (result.kind === "duplicate") {
          throw new HttpError(409, "COLLECTION_NAME_CONFLICT", "A collection with this name already exists");
        }
        sendJson(response, 200, result.collection);
        return;
      }

      if (collectionMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new HttpError(400, "INVALID_COLLECTION_DELETE", "Collection deletion does not accept options");
        }
        const result = requireDatabase().deleteCollection(decodeId(collectionMatch[1]));
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Collection not found");
        sendJson(response, 200, { deleted: true, affectedDocuments: result.affectedDocuments });
        return;
      }

      if (pathname === "/api/folders" && request.method === "GET") {
        sendJson(response, 200, requireDatabase().listFolders());
        return;
      }

      if (pathname === "/api/folders" && request.method === "POST") {
        const result = requireDatabase().createFolder(folderName(await mutationBody(request)));
        if (result.kind === "duplicate") {
          throw new HttpError(409, "FOLDER_NAME_CONFLICT", "A folder with this name already exists");
        }
        sendJson(response, 201, result.folder);
        return;
      }

      const folderMatch = pathname.match(/^\/api\/folders\/([^/]+)$/u);
      if (folderMatch && request.method === "PATCH") {
        const result = requireDatabase().renameFolder(
          decodeId(folderMatch[1]),
          folderName(await mutationBody(request)),
        );
        if (result.kind === "missing") throw new HttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
        if (result.kind === "duplicate") {
          throw new HttpError(409, "FOLDER_NAME_CONFLICT", "A folder with this name already exists");
        }
        sendJson(response, 200, result.folder);
        return;
      }

      if (folderMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new HttpError(400, "INVALID_FOLDER_DELETE", "Folder deletion does not accept options");
        }
        const result = requireDatabase().deleteFolder(decodeId(folderMatch[1]));
        if (result.kind === "missing") throw new HttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
        sendJson(response, 200, { deleted: true, affectedDocuments: result.affectedDocuments });
        return;
      }

      if (pathname === "/api/derived-results" && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (body.confirm !== true || Object.keys(body).some((key) => key !== "confirm")) {
          throw new HttpError(400, "CONFIRMATION_REQUIRED", "confirm must be the only field and must be true");
        }
        await derivedTasks.pause();
        await paperTasks.pause();
        try {
          const deletedResults = requireDatabase().deleteAllDerivedResults();
          derivedTasks.clearHistory();
          sendJson(response, 200, {
            deleted: true,
            deletedResults,
          });
        } finally {
          derivedTasks.resume();
          paperTasks.resume();
        }
        return;
      }

      if (pathname.startsWith("/api/study/")) {
        const enteringEpoch=dataEpoch,body=request.method==="GET"?undefined:await mutationBody(request),controller=new AbortController();
        const abort=()=>controller.abort();response.once("close",abort);
        const db=studyAdapter({documentsTable:"documents",all:async(sql,values)=>requireDatabase().sql.prepare(sql).all(...values as import("node:sqlite").SQLInputValue[]),run:async(sql,values)=>{assertDataEpoch(enteringEpoch);return Number(requireDatabase().sql.prepare(sql).run(...values as import("node:sqlite").SQLInputValue[]).changes);},batch:async(statements)=>{
          assertDataEpoch(enteringEpoch);const sql=requireDatabase().sql;sql.exec("BEGIN IMMEDIATE");try{for(const s of statements)sql.prepare(s.sql).all(...s.values as import("node:sqlite").SQLInputValue[]);sql.exec("COMMIT");}catch(error){sql.exec("ROLLBACK");throw error;}
        }});
        try {
          const result=await handleStudyApi(request.method??"GET",requestUrl,body,db,{source:async(url,signal)=>{assertDataEpoch(enteringEpoch);return checkLocalSource(url,signal);},question:async(topicId,q,revision,settingsRevision,signal,scope)=>{
            const prepared=await prepareQuestion(db,topicId,q,revision,scope);await prepared.verify();assertDataEpoch(enteringEpoch);
            if(!prepared.evidence.length)return {answer:"当前专题没有找到足够证据，请补充资料或缩小问题。",citations:[],refused:true};
            const text=await derivedTasks.answerQuestion(prepared.payload,settingsRevision,QUESTION_PROMPT,signal,()=>enteringEpoch===dataEpoch&&!maintenanceKind);
            await prepared.verify();assertDataEpoch(enteringEpoch);signal.throwIfAborted();return parseStudyAnswer(text,prepared.evidence);
          }},controller.signal);assertDataEpoch(enteringEpoch);sendJson(response,200,result);
        } catch(error) { if(error instanceof ReaderInputError)throw new HttpError(400,"INVALID_STUDY_REQUEST",error.message);if(error instanceof ReadingDataError)throw new HttpError(error.status,error.code,error.message);if(/malformed JSON|STUDY_CONFLICT/iu.test(String((error as Error).message)))throw new HttpError(409,"REVISION_CONFLICT","记录已变化，请刷新后重试。");throw error; }
        finally{response.off("close",abort);controller.abort();}return;
      }

      if (pathname === "/api/home" || pathname.startsWith("/api/home/")) {
        const enteringEpoch = dataEpoch;
        const database = requireDatabase();
        try {
          if (pathname === "/api/home" && request.method === "GET") sendJson(response,200,await localHome(database,()=>assertDataEpoch(enteringEpoch)).list(requestUrl));
          else if (pathname === "/api/home" && request.method === "PUT") sendJson(response,200,await localHome(database,()=>assertDataEpoch(enteringEpoch)).save(await mutationBody(request)));
          else if (pathname === "/api/home/covers" && request.method === "POST") {
            const body = await mutationBody(request); assertDataEpoch(enteringEpoch);
            sendJson(response,200,await uploadHomeCover(database,body,()=>{assertDataEpoch(enteringEpoch);requireDatabase();}));
          } else if (request.method === "GET" && /^\/api\/home\/covers\/[a-f0-9]{64}$/.test(pathname)) {
            const bytes=localHomeCover(database,pathname.split("/").at(-1)!);
            response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"private, max-age=3600","X-Content-Type-Options":"nosniff"});response.end(bytes);
          } else throw new HomeError(405,"不支持的首页操作。");
        } catch(error) {
          if(error instanceof HomeError)throw new HttpError(error.status,"HOME_ERROR",error.message);
          if(/HOME_CONFLICT|malformed JSON|FOREIGN KEY/iu.test(String((error as Error).message)))throw new HttpError(409,"REVISION_CONFLICT","首页或文章已变化，请重新加载。");
          throw error;
        }
        return;
      }

      const readingData = /^\/api\/reader-tools\/documents\/([^/]+)\/(data|annotations|connections)(?:\/([^/]+))?$/u.exec(pathname);
      if (readingData) {
        const id = decodeId(readingData[1]), entry = readingData[3] ? decodeId(readingData[3]) : "";
        const enteringEpoch = dataEpoch;
        const repository = createReadingRepository({ documentsTable: "documents",
          document: async (value) => requireDatabase().getDocument(value),
          all: async (sql, values) => requireDatabase().sql.prepare(sql).all(...values as import("node:sqlite").SQLInputValue[]),
          run: async (sql, values) => { assertDataEpoch(enteringEpoch); return Number(requireDatabase().sql.prepare(sql).run(...values as import("node:sqlite").SQLInputValue[]).changes); },
        });
        try {
          let result: unknown;
          if (readingData[2] === "data" && request.method === "GET" && !entry) result = await repository.list(id, Number(requestUrl.searchParams.get("page") ?? 1), requestUrl.searchParams.get("projection") !== "connections");
          else {
            const body = await mutationBody(request);
            if (readingData[2] === "annotations" && request.method === "POST" && !entry) result = await repository.createAnnotation(id, body);
            else if (readingData[2] === "annotations" && request.method === "PATCH" && entry) result = await repository.updateAnnotation(id, entry, body);
            else if (readingData[2] === "annotations" && request.method === "DELETE" && entry) result = await repository.deleteAnnotation(id, entry, body);
            else if (readingData[2] === "connections" && request.method === "POST" && !entry) result = await repository.connect(id, body);
            else if (readingData[2] === "connections" && request.method === "DELETE" && entry) result = await repository.disconnect(id, entry, body);
            else throw new HttpError(405, "METHOD_NOT_ALLOWED", "Unsupported reading data action");
          }
          sendJson(response, 200, result);
        } catch (cause) {
          if (cause instanceof ReaderInputError) throw new HttpError(400, "INVALID_READER_TOOL_REQUEST", cause.message);
          if (cause instanceof ReadingDataError) throw new HttpError(cause.status, cause.code, cause.message);
          throw cause;
        }
        return;
      }

      const selectionTranslation = pathname.match(/^\/api\/reader-tools\/documents\/([^/]+)\/translate$/u);
      if (selectionTranslation && request.method === "POST") {
        const body = await mutationBody(request);
        let input;
        try { input = parseSelectionTranslation(body); } catch (cause) {
          if (cause instanceof ReaderInputError) throw new HttpError(400, "INVALID_READER_TOOL_REQUEST", "Invalid selected text or language");
          throw cause;
        }
        const enteringEpoch = dataEpoch;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once("close", cancel);
        const packet = (value: unknown) => {
          if (response.destroyed || controller.signal.aborted) return;
          if (!response.headersSent) response.writeHead(200, { ...securityHeaders(), "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", [DATA_EPOCH_HEADER]: enteringEpoch });
          response.write(JSON.stringify(value) + "\n");
        };
        try {
          await derivedTasks.translateSelection(decodeId(selectionTranslation[1]), input, (text) => packet({ type: "delta", text }), controller.signal, () => enteringEpoch === dataEpoch && !maintenanceKind);
          packet({ type: "done" });
          response.end();
        } catch (cause) {
          if (!response.headersSent && !response.destroyed) throw cause;
          packet({ type: "error", code: cause instanceof LlmError ? cause.code : "LLM_NETWORK_ERROR" });
          response.end();
        } finally { response.off("close", cancel); controller.abort(); }
        return;
      }

      const derivedPreviewMatch = pathname.match(/^\/api\/documents\/([^/]+)\/derived-preview$/u);
      if (derivedPreviewMatch && request.method === "POST") {
        const input = derivedPreviewRequest(await mutationBody(request));
        sendJson(response, 200, derivedTasks.preview(
          decodeId(derivedPreviewMatch[1]), input.type, input.revision, input.targetLanguage, input.customPrompt, input.questionScope,
        ));
        return;
      }

      const documentDerivedTaskMatch = pathname.match(/^\/api\/documents\/([^/]+)\/derived-task$/u);
      if (documentDerivedTaskMatch && request.method === "GET") {
        const documentId = decodeId(documentDerivedTaskMatch[1]);
        if (!requireDatabase().getDocument(documentId)) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, derivedTasks.getForDocument(documentId));
        return;
      }
      if (documentDerivedTaskMatch && request.method === "POST") {
        const input = startDerivedTaskRequest(await mutationBody(request));
        const result = derivedTasks.start(decodeId(documentDerivedTaskMatch[1]), input);
        sendJson(response, result.cached ? 200 : 202, result.task);
        return;
      }

      const retryDerivedTaskMatch = pathname.match(/^\/api\/derived-tasks\/([^/]+)\/retry$/u);
      if (retryDerivedTaskMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_DERIVED_RETRY", "Retry accepts no options");
        const result = await derivedTasks.retry(decodeId(retryDerivedTaskMatch[1]));
        if (!result) throw new HttpError(404, "DERIVED_TASK_NOT_FOUND", "Derived task not found");
        sendJson(response, result.cached ? 200 : 202, result.task);
        return;
      }

      const derivedTaskMatch = pathname.match(/^\/api\/derived-tasks\/([^/]+)$/u);
      if (derivedTaskMatch && request.method === "GET") {
        const task = derivedTasks.get(decodeId(derivedTaskMatch[1]));
        if (!task) throw new HttpError(404, "DERIVED_TASK_NOT_FOUND", "Derived task not found");
        sendJson(response, 200, task);
        return;
      }
      if (derivedTaskMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) throw new HttpError(400, "INVALID_DERIVED_CANCEL", "Cancellation accepts no options");
        const task = await derivedTasks.cancel(decodeId(derivedTaskMatch[1]));
        if (!task) throw new HttpError(404, "DERIVED_TASK_NOT_FOUND", "Derived task not found");
        sendJson(response, 200, task);
        return;
      }

      if (pathname === "/api/desktop/videos" && request.method === "POST") {
        if (!options.onDesktopCloseReady) throw new HttpError(404, "NOT_FOUND", "API endpoint not found");
        const bytes = await readBinary(request, MAX_LOCAL_VIDEO_BYTES);
        assertDataEpoch(enteringDataEpoch);
        requireDatabase();
        let filename: string;
        try { filename = storeLocalVideo(options.dataDir, bytes); } catch { throw new HttpError(422, "VIDEO_FORMAT_UNSUPPORTED", "Invalid local video"); }
        sendJson(response, 201, { filename });
        return;
      }
      const videoMatch = pathname.match(/^\/api\/desktop\/videos\/([a-f0-9]{64}\.(?:mp4|webm))$/u);
      if (videoMatch && (request.method === "GET" || request.method === "HEAD")) {
        if (!options.onDesktopCloseReady) throw new HttpError(404, "NOT_FOUND", "API endpoint not found");
        requireDatabase();
        let path: string;
        try { path = localVideoPath(options.dataDir, videoMatch[1]!); }
        catch { throw new HttpError(404, "ASSET_NOT_FOUND", "Local video not found"); }
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > MAX_LOCAL_VIDEO_BYTES || stat.size < 1) throw new HttpError(422, "ASSET_INVALID", "Invalid video file");
          let range: {start:number;end:number} | null;
          try { range = videoByteRange(request.headers.range, stat.size); }
          catch { response.writeHead(416, { "Content-Range": `bytes */${stat.size}`, ...securityHeaders() }); response.end(); await file.close(); return; }
          const start = range?.start ?? 0, end = range?.end ?? stat.size - 1;
          response.writeHead(range ? 206 : 200, {
            "Content-Type": path.endsWith(".mp4") ? "video/mp4" : "video/webm", "Content-Length": end-start+1,
            "Accept-Ranges": "bytes", "Cross-Origin-Resource-Policy": "same-origin",
            ...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
            "Cache-Control": "private, max-age=31536000, immutable", ...securityHeaders(),
          });
          if (request.method === "HEAD") { await file.close(); response.end(); }
          else file.createReadStream({ start, end, autoClose: true }).on("error", error => response.destroy(error)).pipe(response);
        } catch (error) { await file.close().catch(() => undefined); throw error; }
        return;
      }

      const assetFileMatch = pathname.match(/^\/api\/assets\/([^/]+)$/u);
      if (assetFileMatch && (request.method === "GET" || request.method === "HEAD")) {
        await serveAsset(request, response, requireDatabase(), decodeId(assetFileMatch[1]));
        return;
      }

      const documentAssetsMatch = pathname.match(/^\/api\/documents\/([^/]+)\/assets$/u);
      if (documentAssetsMatch && request.method === "POST") {
        const id = decodeId(documentAssetsMatch[1]);
        const editable = () => {
          assertDataEpoch(enteringDataEpoch);
          const database = requireDatabase();
          const document = database.getDocument(id);
          if (!document || document.deletedAt || document.status !== "ready" || document.kind === "paper") {
            throw new HttpError(404, "DOCUMENT_NOT_FOUND", "Editable document not found");
          }
          return database;
        };
        const database = editable();
        let bytes: Buffer;
        const input = await readBinary(request, EDITOR_IMAGE_MAX_BYTES).catch((error) => {
          if (error instanceof HttpError && error.code === "EMPTY_ZIP") throw new HttpError(422, "EDITOR_IMAGE_INVALID", "Image is empty");
          throw error;
        });
        try { bytes = Buffer.from(await sanitizeEditorPng(input)); }
        catch { throw new HttpError(422, "EDITOR_IMAGE_INVALID", "Image is invalid or exceeds size limits"); }
        const hash = createHash("sha256").update(bytes).digest("hex");
        editable();
        const budget = database.editorImageBudget(id, hash);
        if (!budget.duplicate && (budget.count >= 64 || budget.bytes + bytes.length > 64 * 1024 * 1024)) {
          throw new HttpError(413, "EDITOR_IMAGE_LIMIT", "Document image budget exceeded");
        }
        storeEditorImageFile(database, hash, bytes);
        if (!database.attachEditorImage(id, hash, bytes.length)) {
          throw new HttpError(404, "DOCUMENT_NOT_FOUND", "Editable document not found");
        }
        sendJson(response, 201, { hash });
        return;
      }
      if (documentAssetsMatch && request.method === "GET") {
        const assets = requireDatabase().listDocumentAssets(decodeId(documentAssetsMatch[1]));
        if (!assets) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, assets);
        return;
      }

      const derivedResultsMatch = pathname.match(/^\/api\/documents\/([^/]+)\/derived-results$/u);
      if (derivedResultsMatch && request.method === "GET") {
        if ([...requestUrl.searchParams.keys()].some((key) => key !== "page") || requestUrl.searchParams.getAll("page").length > 1) {
          throw new HttpError(400, "INVALID_DERIVED_RESULTS_QUERY", "Derived results only accept one page parameter");
        }
        const pageText = requestUrl.searchParams.get("page");
        const page = pageText === null ? 1 : Number(pageText);
        if (
          !Number.isSafeInteger(page) || page < 1 || page > 1_000_000 ||
          (pageText !== null && String(page) !== pageText)
        ) {
          throw new HttpError(400, "INVALID_DERIVED_RESULTS_PAGE", "page must be an integer from 1 to 1000000");
        }
        const results = requireDatabase().listDerivedResults(decodeId(derivedResultsMatch[1]), page);
        if (!results) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, results);
        return;
      }

      const derivedResultMatch = pathname.match(/^\/api\/documents\/([^/]+)\/derived-results\/([^/]+)$/u);
      if (derivedResultMatch && request.method === "PATCH") {
        const body = await mutationBody(request);
        if (typeof body.pinned !== "boolean" || Object.keys(body).some((key) => key !== "pinned")) {
          throw new HttpError(400, "INVALID_DERIVED_RESULT_PIN", "pinned must be the only field and must be boolean");
        }
        const result = requireDatabase().pinDerivedResult(
          decodeId(derivedResultMatch[1]),
          decodeId(derivedResultMatch[2]),
          body.pinned,
        );
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "result_missing") {
          throw new HttpError(404, "DERIVED_RESULT_NOT_FOUND", "Derived result not found");
        }
        if (result.kind === "not_summary") {
          throw new HttpError(400, "DERIVED_RESULT_NOT_SUMMARY", "Only summaries can be pinned");
        }
        sendJson(response, 200, result.result);
        return;
      }
      if (derivedResultMatch && request.method === "DELETE") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new HttpError(400, "INVALID_DERIVED_RESULT_DELETE", "Derived result deletion accepts no options");
        }
        const result = requireDatabase().deleteDerivedResult(
          decodeId(derivedResultMatch[1]),
          decodeId(derivedResultMatch[2]),
        );
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "result_missing") {
          throw new HttpError(404, "DERIVED_RESULT_NOT_FOUND", "Derived result not found");
        }
        derivedTasks.forgetResult(decodeId(derivedResultMatch[2]));
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      const duplicateMatch = pathname.match(/^\/api\/documents\/([^/]+)\/duplicate$/u);
      if (duplicateMatch && request.method === "GET") {
        const database = requireDatabase();
        const id = decodeId(duplicateMatch[1]);
        if (!database.getDocument(id)) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, database.findDuplicateDocument(id));
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/documents\/([^/]+)\/cancel$/u);
      if (cancelMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new HttpError(400, "INVALID_CANCEL_REQUEST", "Cancellation does not accept options");
        }
        const result = requireDatabase().cancelQueuedCapture(decodeId(cancelMatch[1]));
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "not_queued") {
          sendError(response, 409, "CAPTURE_NOT_QUEUED", "Only queued captures can be cancelled", result.document);
          return;
        }
        sendJson(response, 200, result.document);
        return;
      }

      const reextractMatch = pathname.match(/^\/api\/documents\/([^/]+)\/captures\/([^/]+)\/reextract$/u);
      if (reextractMatch && request.method === "POST") {
        const body = await mutationBody(request);
        if (Object.keys(body).length) {
          throw new HttpError(400, "INVALID_REEXTRACTION_REQUEST", "Re-extraction does not accept options");
        }
        const database = requireDatabase();
        const documentId = decodeId(reextractMatch[1]);
        const captureId = decodeId(reextractMatch[2]);
        const initialDocument = database.getDocument(documentId);
        if (!initialDocument) throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (initialDocument.deletedAt) {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before re-extracting", initialDocument);
          return;
        }
        const source = database.getCaptureSnapshotSource(documentId, captureId);
        if (source.kind === "missing") throw new HttpError(404, "CAPTURE_NOT_FOUND", "Capture not found");
        if (source.kind === "snapshot_missing") {
          throw new HttpError(409, "SNAPSHOT_MISSING", "This capture has no HTML snapshot");
        }
        if (source.kind === "snapshot_invalid") {
          throw new HttpError(422, "SNAPSHOT_INVALID", "The capture references an unsafe HTML snapshot");
        }
        let extracted: Awaited<ReturnType<typeof extractHtml>>;
        try {
          extracted = await extractHtml(await readSnapshotHtml(source.path), source.sourceUrl);
        } catch (cause) {
          if (cause instanceof HttpError) throw cause;
          throw new HttpError(422, "REEXTRACTION_FAILED", "The HTML snapshot could not be extracted");
        }
        if (!extracted.markdown.trim()) {
          throw new HttpError(422, "EXTRACTION_EMPTY", "The HTML snapshot contains no extractable body");
        }
        const currentDatabase = requireDatabase();
        if (currentDatabase !== database) {
          throw new HttpError(409, "DATA_CHANGED", "Local data changed while the snapshot was being extracted");
        }
        const document = currentDatabase.getDocument(documentId);
        if (!document) throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (document.deletedAt) {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before re-extracting", document);
          return;
        }
        sendJson(response, 200, {
          captureId,
          baseRevision: document.revision,
          extractorVersion: extracted.extractorVersion,
          before: { title: document.title, markdown: document.markdown },
          after: { title: extracted.title, markdown: extracted.markdown },
          createdAt: new Date().toISOString(),
        });
        return;
      }

      const captureHistoryMatch = pathname.match(/^\/api\/documents\/([^/]+)\/captures$/u);
      if (captureHistoryMatch && request.method === "GET") {
        const history = requireDatabase().listCaptureHistory(decodeId(captureHistoryMatch[1]));
        if (!history) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, history);
        return;
      }

      const draftMatch = pathname.match(/^\/api\/documents\/([^/]+)\/draft$/u);
      if (draftMatch && request.method === "GET") {
        const id = decodeId(draftMatch[1]);
        const database = requireDatabase();
        if (!database.getDocument(id)) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, database.getDocumentDraft(id));
        return;
      }
      if (draftMatch && request.method === "PUT") {
        const id = decodeId(draftMatch[1]);
        const draft = documentDraft(await mutationBody(request));
        const result = requireDatabase().saveDocumentDraft(
          id,
          draft.expectedDraftRevision,
          draft.baseRevision,
          draft.title,
          draft.markdown,
          draft.tags,
        );
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "conflict") {
          sendError(response, 409, "DRAFT_CONFLICT", "Draft changed since it was loaded", undefined, result.draft);
          return;
        }
        sendJson(response, 200, result.draft);
        return;
      }
      if (draftMatch && request.method === "DELETE") {
        const expectedRevision = draftRevision((await mutationBody(request)).draftRevision);
        const id = decodeId(draftMatch[1]);
        const database = requireDatabase();
        if (!database.getDocument(id)) throw new HttpError(404, "NOT_FOUND", "Document not found");
        const result = database.deleteDocumentDraft(id, expectedRevision!);
        if (result.kind === "conflict") {
          sendError(response, 409, "DRAFT_CONFLICT", "Draft changed since it was loaded", undefined, result.draft);
          return;
        }
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      const revisionRestoreMatch = pathname.match(
        /^\/api\/documents\/([^/]+)\/revisions\/([^/]+)\/restore$/u,
      );
      if (request.method === "POST" && revisionRestoreMatch) {
        const currentRevision = bodyRevision(await mutationBody(request));
        const result = requireDatabase().restoreDocumentRevision(
          decodeId(revisionRestoreMatch[1]),
          pathRevision(revisionRestoreMatch[2]),
          currentRevision,
        );
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "revision_missing") {
          throw new HttpError(404, "REVISION_NOT_FOUND", "Document revision not found");
        }
        if (result.kind === "deleted") {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before changing it", result.document);
          return;
        }
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        sendJson(response, 200, result.document);
        return;
      }

      const revisionsMatch = pathname.match(/^\/api\/documents\/([^/]+)\/revisions(?:\/(\d+))?$/u);
      if (request.method === "GET" && revisionsMatch) {
        const db = requireDatabase(), id = decodeId(revisionsMatch[1]);
        if (revisionsMatch[2]) {
          const revision = db.getDocumentRevision(id, pathRevision(revisionsMatch[2]));
          if (!revision) throw new HttpError(404, "REVISION_NOT_FOUND", "Document version not found");
          sendJson(response, 200, revision);
          return;
        }
        const search = new URL(request.url ?? "/", "http://localhost").searchParams;
        if (search.get("view") !== "history") {
          const revisions = db.listDocumentRevisions(id);
          if (!revisions) throw new HttpError(404, "NOT_FOUND", "Document not found");
          sendJson(response, 200, revisions);
          return;
        }
        let before: number | null;
        try { before = historyBefore(search); }
        catch { throw new HttpError(400, "INVALID_HISTORY_CURSOR", "Invalid history cursor"); }
        const result = db.listDocumentHistory(id, before);
        if (!result) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, result);
        return;
      }

      const restoreMatch = pathname.match(/^\/api\/documents\/([^/]+)\/restore$/u);
      if (request.method === "POST" && restoreMatch) {
        const revision = bodyRevision(await mutationBody(request));
        const result = requireDatabase().restoreDocument(decodeId(restoreMatch[1]), revision);
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        if (result.kind === "not_deleted") {
          sendError(response, 409, "NOT_IN_TRASH", "Document is not in the trash", result.document);
          return;
        }
        worker.wake();
        sendJson(response, 200, result.document);
        return;
      }

      const permanentMatch = pathname.match(/^\/api\/documents\/([^/]+)\/permanent$/u);
      if (request.method === "DELETE" && permanentMatch) {
        const body = await mutationBody(request);
        const revision = bodyRevision(body);
        const confirmedDraftRevision = draftRevision(body.draftRevision, true);
        const documentId = decodeId(permanentMatch[1]);
        const result = requireDatabase().permanentlyDeleteDocument(
          documentId,
          revision,
          confirmedDraftRevision,
        );
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "not_deleted") {
          sendError(response, 409, "NOT_IN_TRASH", "Document must be in the trash before permanent deletion", result.document);
          return;
        }
        if (result.kind === "capture_running") {
          sendError(response, 409, "CAPTURE_IN_PROGRESS", "Wait for the active capture to finish", result.document);
          return;
        }
        if (result.kind === "draft_exists") {
          sendError(response, 409, "DRAFT_EXISTS", "A newer draft must be reviewed before deletion", result.document);
          return;
        }
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        if (result.kind === "snapshot_failed") {
          throw new HttpError(500, "SNAPSHOT_DELETE_FAILED", "Snapshot files could not be deleted");
        }
        derivedTasks.forgetDocument(documentId);
        response.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders() });
        response.end();
        return;
      }

      const exportMatch = pathname.match(/^\/api\/documents\/([^/]+)\/export\.md$/u);
      if (request.method === "GET" && exportMatch) {
        const document = requireDatabase().getDocument(decodeId(exportMatch[1]));
        if (!document) throw new HttpError(404, "NOT_FOUND", "Document not found");
        const folder = document.folderId ? requireDatabase().getFolder(document.folderId)?.name ?? null : null;
        const filename = encodeURIComponent(Buffer.from((document.title || document.id).slice(0, 150)).toString("utf8"));
        response.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename*=UTF-8''${filename}.md`,
          "Cache-Control": "no-store",
          ...securityHeaders(),
        });
        response.end(exportedMarkdown(document, folder));
        return;
      }

      const retryMatch = pathname.match(/^\/api\/documents\/([^/]+)\/retry$/u);
      if (request.method === "POST" && retryMatch) {
        await mutationBody(request);
        const result = requireDatabase().retryDocument(decodeId(retryMatch[1]));
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "deleted") {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before retrying", result.document);
          return;
        }
        if (result.kind === "not_failed") {
          sendError(response, 409, "NOT_FAILED", "Only failed captures can be retried", result.document);
          return;
        }
        worker.wake();
        sendJson(response, 202, result.document);
        return;
      }

      const manualMatch = pathname.match(/^\/api\/documents\/([^/]+)\/manual$/u);
      if (request.method === "POST" && manualMatch) {
        const revision = bodyRevision(await mutationBody(request));
        const result = requireDatabase().convertFailedDocumentToManual(decodeId(manualMatch[1]), revision);
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "deleted") {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before editing it", result.document);
          return;
        }
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        if (result.kind === "not_failed") {
          sendError(response, 409, "NOT_FAILED", "Only failed captures can become manual excerpts", result.document);
          return;
        }
        sendJson(response, 200, result.document);
        return;
      }

      const documentMatch = pathname.match(/^\/api\/documents\/([^/]+)$/u);
      if (documentMatch && request.method === "GET") {
        const document = requireDatabase().getDocument(decodeId(documentMatch[1]));
        if (!document) throw new HttpError(404, "NOT_FOUND", "Document not found");
        sendJson(response, 200, document);
        return;
      }
      if (documentMatch && request.method === "PATCH") {
        const { revision, patch, recordHistory } = documentPatch(await mutationBody(request));
        const result = requireDatabase().updateDocument(decodeId(documentMatch[1]), revision, patch, recordHistory);
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "deleted") {
          sendError(response, 409, "DOCUMENT_DELETED", "Restore the document before changing it", result.document);
          return;
        }
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        if (result.kind === "invalid_collections") {
          sendJson(response, 400, {
            error: {
              code: "INVALID_COLLECTION_IDS",
              message: "One or more collections do not exist",
              missingCollectionIds: result.missingCollectionIds,
            },
          });
          return;
        }
        if (result.kind === "invalid_folder") {
          throw new HttpError(400, "INVALID_FOLDER_ID", "The selected folder does not exist");
        }
        sendJson(response, 200, result.document);
        return;
      }
      if (documentMatch && request.method === "DELETE") {
        const revision = bodyRevision(await mutationBody(request));
        const result = requireDatabase().softDeleteDocument(decodeId(documentMatch[1]), revision);
        if (result.kind === "missing") throw new HttpError(404, "NOT_FOUND", "Document not found");
        if (result.kind === "conflict") {
          sendError(response, 409, "REVISION_CONFLICT", "Document changed since it was loaded", result.document);
          return;
        }
        if (result.kind === "already_deleted") {
          sendError(response, 409, "ALREADY_IN_TRASH", "Document is already in the trash", result.document);
          return;
        }
        sendJson(response, 200, result.document);
        return;
      }

      if (pathname.startsWith("/api/")) {
        throw new HttpError(404, "NOT_FOUND", "API endpoint not found");
      }
      if (serveStatic(request, response, pathname, options.staticDir)) return;
      throw new HttpError(404, "NOT_FOUND", "Not found");
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy(error instanceof Error ? error : undefined);
        return;
      }
      if ((request.url ?? "").startsWith("/api/")) response.setHeader(DATA_EPOCH_HEADER, dataEpoch);
      if (error instanceof HttpError) sendError(response, error.status, error.code, error.message);
      else if (error instanceof LlmError) sendError(response, error.status, error.code, error.message);
      else if (error instanceof SemanticError) sendError(response, error.status, error.code, error.message);
      else if (error instanceof DataSafetyError) sendError(response, error.status, error.code, error.message);
      else if (error instanceof BackupError) {
        sendError(
          response,
          error.code === "QUARANTINE_REQUIRED"
            ? 409
            : error.code === "BACKUP_ARCHIVE_TOO_LARGE"
              ? 413
              : 400,
          error.code,
          error.message,
        );
      }
      else if (error instanceof PortableError) sendError(response, error.status, error.code, error.message);
      else {
        options.diagnostics?.log({
          level: "error",
          event: "unexpected_api_error",
          code: diagnosticCode(error),
        });
        sendError(response, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  };

  let closed = false;
  let shutdownRequested = false;
  let startupMaintenanceStarted = false;
  return {
    handler,
    get db() {
      if (!db) throw new Error("Knowledge-base data is unavailable");
      return db;
    },
    bootstrapToken: auth.bootstrapToken,
    async startStartupMaintenance(operation: (database: KnowledgeDatabase) => Promise<void>) {
      if (closed || shutdownRequested || startupMaintenanceStarted || !db) return;
      startupMaintenanceStarted = true;
      const database = db;
      // Take the same lock as manual maintenance before the server accepts requests.
      // Pausing synchronously also prevents the queued capture worker from starting.
      const capturePaused = worker.pause();
      try {
        await runMaintenance("startup", async () => {
          await capturePaused;
          await operation(database);
        });
      } finally {
        if (!closed && !shutdownRequested) worker.resume();
      }
    },
    beginShutdown() {
      // HTTP requests must drain before SQLite closes, but maintenance must not
      // start a fresh capture while the server is already shutting down.
      shutdownRequested = true;
    },
    async close() {
      if (closed) return;
      closed = true;
      shutdownRequested = true;
      await maintenanceDone;
      await derivedTasks.stop();
      await paperTasks.pause();
      await worker.stop();
      db?.close();
      db = null;
    },
  };
}
