import { homeManifestFields, captureHomeSnapshot, parseHomeSnapshot, homeRestoreStatements, validateCover, type HomeSnapshot } from "../shared/home";
import { Zip, ZipPassThrough, Unzip, UnzipInflate, unzipSync, type UnzipFile } from "fflate";

import { CloudHttpError, FOLDER_PIN_SETTING_PREFIX, MAX_CLOUD_ROW_TEXT_BYTES, type D1Database, type D1Statement } from "./extension";
import { validateStoredLlmSettings } from "./ai";
import { TRANSLATION_LANGUAGES } from "../shared/types";
import { parseReadingSnapshot, insertAnnotationSql, annotationValues, insertConnectionSql, connectionValues, type ReadingSnapshot } from "../shared/reading-snapshot";
import { annotationColumns, annotationFromRow, connectionColumns, connectionFromRow } from "../shared/reading-data";
import { STUDY_TABLES } from "../shared/study-store";
import { connectionEvidenceColumns, connectionEvidenceFromRow } from "../shared/related";
import { emptyStudySnapshot, hasStudyData, parseStudySnapshot, studyRestoreStatements, studyRawBytesExpression, STUDY_SNAPSHOT_MAX_BYTES, STUDY_SNAPSHOT_MAX_RECORDS, type StudySnapshot } from "../shared/study-snapshot";
import { CLOUD_REFERENCE_BACKUP_EXTENSION, CLOUD_REFERENCE_BACKUP_MIME, CLOUD_BACKUP_ZIP_MIME, CLOUD_BACKUP_MANIFEST_LIMIT } from "../shared/cloud-backup-format";

const encoder = new TextEncoder();
const MAX_ARCHIVE_BYTES = CLOUD_BACKUP_MANIFEST_LIMIT;
const MAX_ARCHIVE_RECORDS = 32;
const MAX_CLOUD_ZIP_BYTES = 512 * 1024 * 1024;
const MAX_CLOUD_ZIP_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_CLOUD_ZIP_UNPACKED_BYTES = 96 * 1024 * 1024;
const REFERENCE_FORMAT = "zhiye-cloud-reference-backup";
const RESOURCE_PATH = "/api/data-safety/resources/";
const CONTENT_HASH = /^[a-f0-9]{64}$/u;
const ASSET_URI = /zhiye:\/\/asset\/([a-f0-9]{64})/gu;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

interface R2ObjectBody {
  body: ReadableStream<Uint8Array>;
  size: number;
  httpEtag: string;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2Bucket {
  put(key: string, value: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string>; onlyIf?: { etagDoesNotMatch: string } }): Promise<unknown>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null>;
  head(key: string): Promise<{ size: number; httpMetadata?: { contentType?: string } } | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
}

interface BackupReply { status?: number; body: unknown; epoch?: string }

interface ArchiveV1 {
  format: "zhiye-cloud-backup";
  version: 1;
  createdAt: string;
  documents: Record<string, unknown>[];
  derivedResults: Record<string, unknown>[];
  llmSettings: { value: string; revision: number } | null;
}

interface ArchiveV2 extends Omit<ArchiveV1, "version"> {
  version: 2;
  folders: Record<string, unknown>[];
}

interface ArchiveV3 extends Omit<ArchiveV2, "version"> {
  version: 3;
}

interface ArchiveV4 extends Omit<ArchiveV3, "version"> {
  version: 4;
}

interface ArchiveV5 extends Omit<ArchiveV4, "version"> {
  version: 5;
  assets: Array<{ hash: string; mime: string; bytes: number }>;
}

interface ArchiveV6 extends Omit<ArchiveV5, "version"> {
  version: 6;
  papers: Record<string, unknown>[];
  paperExtractions: Record<string, unknown>[];
  paperPages: Record<string, unknown>[];
  paperFiles: Array<{ hash: string; mime: string; bytes: number; r2_key: string }>;
}

interface ArchiveV7 extends Omit<ArchiveV6, "version"> { version: 7; readingData: ReadingSnapshot }
interface ArchiveV8 extends Omit<ArchiveV7, "version"> { version: 8; studyData: StudySnapshot }
interface ArchiveV9 extends Omit<ArchiveV8, "version"> { version: 9; home: HomeSnapshot }
type Archive = ArchiveV1 | ArchiveV2 | ArchiveV3 | ArchiveV4 | ArchiveV5 | ArchiveV6 | ArchiveV7 | ArchiveV8 | ArchiveV9;
type BackupMedia = "complete" | "reference";
type ResourceKind = "asset" | "paper";
interface ResourceReference { kind: ResourceKind; hash: string; bytes: number; mime: string; path: string }

function assetHashRefs(markdown: unknown): string[] {
  if (typeof markdown !== "string") return [];
  const hashes = new Set<string>();
  for (const match of markdown.matchAll(ASSET_URI)) hashes.add(match[1]!);
  return [...hashes];
}

async function referencedAssets(documents: Array<Record<string, unknown>>, images: R2Bucket) {
  const hashes = new Set<string>();
  for (const row of documents) {
    for (const hash of assetHashRefs(row.markdown)) hashes.add(hash);
  }
  const assets: Array<{ hash: string; mime: string; bytes: number }> = [];
  for (const hash of hashes) {
    const object = await images.head(hash);
    if (!object) throw new CloudHttpError(409, "ASSET_MISSING", "A referenced image object is missing from the store");
    assets.push({ hash, mime: object.httpMetadata?.contentType ?? "application/octet-stream", bytes: object.size });
  }
  return assets;
}

function resourceKey(kind: ResourceKind, hash: string) {
  return kind === "paper" ? `paper/${hash}` : hash;
}

function mediaReferences(archive: Archive): ResourceReference[] {
  const assets = (archive as Partial<ArchiveV5>).assets ?? [];
  const papers = (archive as Partial<ArchiveV6>).paperFiles ?? [];
  const references: ResourceReference[] = [];
  const keys = new Set<string>();
  const add = (kind: ResourceKind, hash: unknown, bytes: unknown, mime: unknown) => {
    if (typeof hash !== "string" || !CONTENT_HASH.test(hash) || !nonNegativeInteger(bytes) || Number(bytes) > MAX_CLOUD_ZIP_BYTES ||
      typeof mime !== "string" || !mime || control.test(mime)) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup resource metadata is invalid");
    }
    const path = `${RESOURCE_PATH}${kind}/${hash}`;
    if (keys.has(path)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup resource is duplicated");
    keys.add(path);
    references.push({ kind, hash, bytes: Number(bytes), mime, path });
  };
  for (const asset of assets) add("asset", asset.hash, asset.bytes, asset.mime);
  for (const paper of papers) {
    if (!record(paper) || paper.mime !== "application/pdf" || paper.r2_key !== resourceKey("paper", paper.hash)) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup PDF reference is invalid");
    }
    add("paper", paper.hash, paper.bytes, paper.mime);
  }
  const paperDocuments = new Set(archive.documents.filter((document) => String(document.source_url).startsWith("zhiye://paper/")).map((document) => document.id));
  const missingPaper = ((archive as Partial<ArchiveV6>).papers ?? []).some((paper) =>
    !record(paper) || !paperDocuments.delete(paper.id) || typeof paper.source_hash !== "string" || !keys.has(`${RESOURCE_PATH}paper/${paper.source_hash}`));
  if (missingPaper || paperDocuments.size || archive.documents.some((document) => assetHashRefs(document.markdown).some((hash) => !keys.has(`${RESOURCE_PATH}asset/${hash}`)))) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup is missing required resource references");
  }
  return references;
}

async function verifyReferenceResources(images: R2Bucket, references: ResourceReference[]) {
  for (const resource of references) {
    const object = await images.head(resourceKey(resource.kind, resource.hash));
    if (!object || object.size !== resource.bytes || (object.httpMetadata?.contentType ?? "application/octet-stream") !== resource.mime) {
      throw new CloudHttpError(409, "BACKUP_RESOURCE_UNAVAILABLE", "A referenced Cloudflare resource is missing or changed");
    }
  }
}

function exportArchive(archive: Archive) {
  return archive.version === 9 ? { ...archive, ...homeManifestFields(archive.home) } : archive;
}

function referenceBytes(archive: Archive, origin: string, resources: ResourceReference[]) {
  const bytes = encoder.encode(JSON.stringify({ format: REFERENCE_FORMAT, version: 1, origin, archive: exportArchive(archive), resources }));
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud reference backup exceeds 8 MiB");
  return bytes;
}

function changes(result: { meta: { changes?: number } }) {
  return result.meta.changes ?? 0;
}

async function sha256(bytes: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function backupRecord(row: Record<string, unknown>) {
  return {
    id: String(row.id), directoryName: String(row.objectKey), reason: row.reason,
    ...(String(row.objectKey).endsWith(CLOUD_REFERENCE_BACKUP_EXTENSION) ? { media: "reference" as const } : {}),
    status: row.status, createdAt: String(row.createdAt), finishedAt: row.verifiedAt ? String(row.verifiedAt) : null,
    verifiedAt: row.verifiedAt ? String(row.verifiedAt) : null, totalBytes: row.totalBytes == null ? null : Number(row.totalBytes),
    schemaVersion: 9, errorCode: row.errorCode ? String(row.errorCode) : null, errorMessage: null,
  };
}

const backupColumns = `id, object_key AS objectKey, reason, status, created_at AS createdAt,
  verified_at AS verifiedAt, total_bytes AS totalBytes, sha256, error_code AS errorCode`;

function decodeArchive(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup is not valid JSON"); }
}

function parseArchive(bytes: Uint8Array): Archive {
  return parseArchiveValue(decodeArchive(bytes));
}

function parseArchiveValue(value: unknown): Archive {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup must be an object");
  }
  const raw = value as Record<string, unknown>;
  const version = typeof raw.version === "number" ? raw.version : 0;
  const topFields = version === 1
    ? ["format", "version", "createdAt", "documents", "derivedResults", "llmSettings"]
    : ["format", "version", "createdAt", "folders", "documents", "derivedResults", "llmSettings", ...(version >= 5 ? ["assets"] : []), ...(version >= 6 ? ["papers", "paperExtractions", "paperPages", "paperFiles"] : []), ...(version >= 7 ? ["readingData"] : []), ...(version >= 8 ? ["studyData"] : []), ...(version === 9 ? ["home"] : [])];
  if (version === 9 && Object.hasOwn(raw,"homeCoverSkins")) topFields.push("homeCoverSkins");
  if (version === 9 && Object.hasOwn(raw,"homeCoverDesigns")) topFields.push("homeCoverDesigns");
  if ((version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9) || !exact(raw, topFields) || raw.format !== "zhiye-cloud-backup" ||
    !timestamp(raw.createdAt) || !Array.isArray(raw.documents) || !Array.isArray(raw.derivedResults) ||
    (version !== 1 && !Array.isArray(raw.folders))) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup schema is invalid");
  }
  if (version >= 5 && !Array.isArray(raw.assets)) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup assets are invalid");
  }
  if (version >= 6 && (!Array.isArray(raw.papers) || !Array.isArray(raw.paperExtractions) || !Array.isArray(raw.paperPages) || !Array.isArray(raw.paperFiles))) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup paper data is invalid");
  }
  if (version >= 5) {
    const seen = new Set<string>();
    for (const row of raw.assets as Array<Record<string, unknown>>) {
      if (!record(row) || !exact(row, ["hash", "mime", "bytes"]) || !/^[a-f0-9]{64}$/u.test(String(row.hash)) ||
        seen.has(String(row.hash)) || typeof row.mime !== "string" || !row.mime ||
        !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 0 || Number(row.bytes) > MAX_CLOUD_ZIP_BYTES) {
        throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup asset row is invalid");
      }
      seen.add(String(row.hash));
    }
  }
  const result = { ...raw } as unknown as Archive;
  const folders = result.version === 1 ? [] : result.folders;
  if (folders.length + result.documents.length + result.derivedResults.length > MAX_ARCHIVE_RECORDS) {
    throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 32 records");
  }

  const folderIds = new Set<string>();
  const folderNames = new Set<string>();
  for (const row of folders) {
    if (!record(row)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup folder row is invalid");
    const id = row.id;
    const name = row.name;
    if (!exact(row, ["id", "name", "created_at", "updated_at"]) || !identifier(id) || folderIds.has(id) ||
      typeof name !== "string" || !name || name.length > 100 || name !== name.normalize("NFKC").trim() || control.test(name) ||
      folderNames.has(sqliteNoCase(name)) || !timestamp(row.created_at) || !timestamp(row.updated_at)) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup folder row is invalid");
    }
    folderIds.add(id);
    folderNames.add(sqliteNoCase(name));
  }

  const documentIds = new Set<string>();
  const documentFields = ["id", "source_url", "final_url", "canonical_url", "title", "author", "published_at", "markdown", "status", "source_note", "revision", "created_at", "updated_at"];
  for (const row of result.documents) {
    if (!record(row)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup document row is invalid");
    const id = row.id;
    const title = row.title;
    const markdown = row.markdown;
    const note = row.source_note;
    const folderId = result.version === 1 ? null : row.folder_id;
    const deletedAt = result.version >= 3 ? row.deleted_at : null;
    const favorite = result.version >= 4 ? row.favorite : 0;
    const expectedFields = result.version === 1 ? documentFields : result.version === 2 ? [...documentFields, "folder_id"] : result.version === 3 ? [...documentFields, "folder_id", "deleted_at"] : [...documentFields, "folder_id", "deleted_at", "favorite"];
    if (!exact(row, expectedFields) || !identifier(id) || documentIds.has(id) ||
      !safeUrl(row.source_url) || ![row.final_url, row.canonical_url].every((entry) => entry == null || safeUrl(entry)) ||
      typeof title !== "string" || !title.trim() || title.length > 1_000 || typeof markdown !== "string" ||
      rowBytes(row) > MAX_CLOUD_ROW_TEXT_BYTES || typeof note !== "string" || note.length > 50_000 ||
      control.test(title) || control.test(markdown) || control.test(note) || row.status !== "ready" ||
      !positiveInteger(row.revision) || !timestamp(row.created_at) || !timestamp(row.updated_at) ||
      (deletedAt !== null && !timestamp(deletedAt)) ||
      (favorite !== 0 && favorite !== 1) ||
      [row.final_url, row.canonical_url, row.author, row.published_at].some((entry) => entry != null && typeof entry !== "string") ||
      (folderId !== null && (!identifier(folderId) || !folderIds.has(folderId)))) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup document row is invalid");
    }
    documentIds.add(id);
  }

  const resultIds = new Set<string>();
  for (const row of result.derivedResults) {
    if (!record(row)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup AI result row is invalid");
    const resultId = row.id;
    const type = row.type;
    const language = row.target_language;
    if (!exact(row, ["id", "document_id", "type", "target_language", "model", "endpoint_id", "prompt_version", "input_hash", "output", "duration_ms", "usage_json", "source_chars", "sent_chars", "truncated", "pinned", "source_revision", "created_at"]) ||
      !identifier(resultId) || resultIds.has(resultId) || !identifier(row.document_id) || !documentIds.has(row.document_id) ||
      typeof type !== "string" || !["summary", "outline", "keywords", "translation"].includes(type) ||
      ![row.model, row.endpoint_id, row.prompt_version, row.input_hash, row.output].every((entry) => typeof entry === "string") ||
      rowBytes(row) > MAX_CLOUD_ROW_TEXT_BYTES || !nonNegativeInteger(row.duration_ms) || !nonNegativeInteger(row.source_chars) ||
      !nonNegativeInteger(row.sent_chars) || (row.truncated !== 0 && row.truncated !== 1) || (row.pinned !== 0 && row.pinned !== 1) ||
      !positiveInteger(row.source_revision) || !timestamp(row.created_at) ||
      (type === "translation" ? typeof language !== "string" || !Object.hasOwn(TRANSLATION_LANGUAGES, language) : language != null) ||
      (row.pinned === 1 && type !== "summary")) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup AI result row is invalid");
    }
    resultIds.add(resultId);
    if (row.usage_json != null) try {
      const usage = JSON.parse(String(row.usage_json)) as unknown;
      if (!usage || typeof usage !== "object" || Array.isArray(usage) ||
        Object.entries(usage).some(([name, entry]) => !["inputTokens", "outputTokens", "totalTokens"].includes(name) || !nonNegativeInteger(entry))) {
        throw new Error("invalid");
      }
    } catch { throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup usage data is invalid"); }
  }

  if (result.llmSettings !== null) {
    if (!result.llmSettings || typeof result.llmSettings !== "object" ||
      !exact(result.llmSettings as unknown as Record<string, unknown>, ["value", "revision"]) ||
      typeof result.llmSettings.value !== "string" || !nonNegativeInteger(result.llmSettings.revision)) {
      throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup AI settings are invalid");
    }
    validateStoredLlmSettings(result.llmSettings.value);
  }
  if (result.version === 7 || result.version === 8 || result.version === 9) {
    try { result.readingData = parseReadingSnapshot(result.readingData, documentIds); }
    catch { throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup reading data is invalid"); }
    if (folders.length + result.documents.length + result.derivedResults.length + result.readingData.annotations.length + result.readingData.connections.length > MAX_ARCHIVE_RECORDS) throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 32 records");
  }
  if (result.version === 8 || result.version === 9) {
    try { result.studyData = parseStudySnapshot(result.studyData, documentIds, result.readingData); }
    catch { throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup research data is invalid"); }
  }
  if (result.version === 9) {
    try {
      result.home = parseHomeSnapshot(result.home, documentIds, raw.homeCoverSkins, raw.homeCoverDesigns);
      const wire = result as ArchiveV9 & { homeCoverSkins?: unknown; homeCoverDesigns?: unknown };
      delete wire.homeCoverSkins;
      delete wire.homeCoverDesigns;
    }
    catch { throw new CloudHttpError(400,"INVALID_BACKUP_ARCHIVE","首页备份无效。"); }
    for (const cover of result.home.covers) if(!result.assets.some(a=>a.hash===cover.hash&&a.mime===cover.mime&&a.bytes===cover.bytes)) throw new CloudHttpError(400,"INVALID_BACKUP_ARCHIVE","封面资源缺失。");
  }
  return result;
}

function parseReferenceArchive(value: Record<string, unknown>, origin: string) {
  if (!exact(value, ["format", "version", "origin", "archive", "resources"]) || value.version !== 1 || !Array.isArray(value.resources)) {
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud reference backup schema is invalid");
  }
  if (value.origin !== origin) {
    throw new CloudHttpError(409, "BACKUP_REFERENCE_ORIGIN_MISMATCH", "Import the reference backup on its original Cloudflare site");
  }
  const archive = parseArchiveValue(value.archive);
  const references = mediaReferences(archive);
  const declared = value.resources as unknown[];
  if (declared.length !== references.length || !references.every((resource, index) => {
    const entry = declared[index];
    return record(entry) && exact(entry, Object.keys(resource)) && Object.entries(resource).every(([key, expected]) => entry[key] === expected);
  })) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud reference backup links do not match its manifest");
  return { archive, references };
}

function exact(row: Record<string, unknown>, fields: string[]) {
  return Object.keys(row).length === fields.length && fields.every((name) => Object.hasOwn(row, name));
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && value === value.trim() && !control.test(value);
}

function timestamp(value: unknown) {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function positiveInteger(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function nonNegativeInteger(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function sqliteNoCase(value: string) {
  return value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function rowBytes(row: Record<string, unknown>) {
  return Object.values(row).reduce<number>((sum, value) => sum + (typeof value === "string" ? encoder.encode(value).byteLength : 0), 0);
}

function uniqueDocumentSources(documents: Record<string, unknown>[]) {
  const seen = new Set<string>();
  return documents.map((document) => {
    const sourceUrl = typeof document.source_url === "string" ? document.source_url : "";
    if (!sourceUrl || !seen.has(sourceUrl)) {
      if (sourceUrl) seen.add(sourceUrl);
      return document;
    }
    const url = new URL(sourceUrl);
    const id = typeof document.id === "string" ? document.id : crypto.randomUUID();
    url.hash = `zhiye-cloud-copy-${id}`;
    let unique = url.href;
    let suffix = 2;
    while (seen.has(unique)) {
      url.hash = `zhiye-cloud-copy-${id}-${suffix}`;
      unique = url.href;
      suffix += 1;
    }
    seen.add(unique);
    return { ...document, source_url: unique };
  });
}

function safeUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 8_192) return false;
  try {
    const url = new URL(value);
    return ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) ||
      (url.protocol === "zhiye:" && (url.hostname === "article" || url.hostname === "paper") && /^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(url.pathname));
  } catch { return false; }
}

async function requestBytes(request: Request, maxBytes = MAX_ARCHIVE_BYTES) {
  const declared = request.headers.get("Content-Length");
  if (declared && (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)) {
    throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds its size limit");
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds its size limit");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function snapshot(db: D1Database, images: R2Bucket): Promise<Archive> {
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  // Reject an oversized library before loading any Markdown or derived text.
  // This is only a fast rejection: retain the snapshot's authoritative check
  // below because concurrent writes can occur after this count.
  const count = await db.prepare(`SELECT
    (SELECT COUNT(*) FROM cloud_folders) + (SELECT COUNT(*) FROM cloud_documents) +
    (SELECT COUNT(*) FROM cloud_derived_results) + (SELECT COUNT(*) FROM reading_annotations) +
    (SELECT COUNT(*) FROM document_connections) AS count,
    ${[...STUDY_TABLES.map(({ name }) => name), "reading_connection_evidence"].map((name) => `(SELECT COUNT(*) FROM ${name})`).join("+")} AS studyCount,${studyRawBytesExpression} AS studyBytes`).first<{ count: number; studyCount: number; studyBytes: number }>();
  if ((count?.count ?? 0) > MAX_ARCHIVE_RECORDS) {
    throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 32 records");
  }
  if ((count?.studyCount ?? 0) > STUDY_SNAPSHOT_MAX_RECORDS || (count?.studyBytes ?? 0) > STUDY_SNAPSHOT_MAX_BYTES) throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup research data exceeds its budget");
  const [folders, documents, derived, settings, annotations, connections, papers, paperExtractions, paperPages, paperFiles, ...studyRows] = await db.batch([
    db.prepare("SELECT * FROM cloud_folders ORDER BY created_at"),
    db.prepare("SELECT id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note, revision, created_at, updated_at, folder_id, deleted_at, favorite FROM cloud_documents ORDER BY created_at"),
    db.prepare("SELECT * FROM cloud_derived_results ORDER BY created_at"),
    db.prepare("SELECT value, revision FROM app_settings WHERE key = 'llm_settings'"),
    db.prepare(`SELECT ${annotationColumns} FROM reading_annotations ORDER BY id`),
    db.prepare(`SELECT ${connectionColumns} FROM document_connections ORDER BY id`),
    db.prepare("SELECT * FROM cloud_papers ORDER BY created_at"),
    db.prepare("SELECT * FROM cloud_paper_extractions ORDER BY created_at"),
    db.prepare("SELECT * FROM cloud_paper_pages ORDER BY paper_id, page_number"),
    db.prepare("SELECT hash, mime, bytes, r2_key FROM cloud_paper_files ORDER BY hash"),
    ...STUDY_TABLES.map(({ name, columns }) => db.prepare(`SELECT ${columns.join(",")} FROM ${name} LIMIT ${STUDY_SNAPSHOT_MAX_RECORDS + 1}`)),
    db.prepare(`SELECT ${connectionEvidenceColumns} FROM reading_connection_evidence LIMIT ${STUDY_SNAPSHOT_MAX_RECORDS + 1}`),
  ]);
  if (folders.results.length + documents.results.length + derived.results.length + annotations.results.length + connections.results.length > MAX_ARCHIVE_RECORDS) {
    throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 32 records");
  }
  const base = {
    format: "zhiye-cloud-backup" as const, version: 4, createdAt: new Date().toISOString(),
    folders: folders.results as Record<string, unknown>[], documents: documents.results as Record<string, unknown>[],
    derivedResults: derived.results as Record<string, unknown>[],
    llmSettings: settings.results[0] as { value: string; revision: number } | undefined ?? null,
  };
  const home = await captureHomeSnapshot(async(sql,values)=>(await db.prepare(sql).bind(...values).all<Record<string,unknown>>()).results,base.documents.map(d=>String(d.id)));
  const assets = await referencedAssets([...base.documents,...home.covers.map(c=>({markdown:`zhiye://asset/${c.hash}`}))], images);
  const readingData = { annotations: (annotations.results as Record<string, unknown>[]).map(annotationFromRow), connections: (connections.results as Record<string, unknown>[]).map(connectionFromRow) };
  let studyData = emptyStudySnapshot();
  for (const [index, spec] of STUDY_TABLES.entries()) studyData.tables[spec.name] = studyRows[index]!.results as Record<string, unknown>[];
  studyData.connectionEvidence = (studyRows[STUDY_TABLES.length]!.results as Record<string, unknown>[]).map(connectionEvidenceFromRow);
  try { studyData = parseStudySnapshot(studyData, new Set(base.documents.map((row) => String(row.id))), readingData); }
  catch { throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup research data is inconsistent or exceeds its size budget"); }
  const attachStudy = (archive: ArchiveV5 | ArchiveV6 | ArchiveV7): Archive => home.presentations.length ? {papers:[],paperExtractions:[],paperPages:[],paperFiles:[],...archive,version:9,readingData,studyData,home} : hasStudyData(studyData) ? { papers: [], paperExtractions: [], paperPages: [], paperFiles: [], ...archive, version: 8, readingData, studyData } : archive;
  const hasReading = readingData.annotations.length + readingData.connections.length > 0;
  if (!papers.results.length) return attachStudy(hasReading
    ? { ...base, version: 7, assets, papers: [], paperExtractions: [], paperPages: [], paperFiles: [], readingData }
    : { ...base, version: 5, assets });
  const paperArchive: ArchiveV6 = {
    ...base,
    version: 6,
    assets,
    papers: papers.results as ArchiveV6["papers"],
    paperExtractions: paperExtractions.results as ArchiveV6["paperExtractions"],
    paperPages: paperPages.results as ArchiveV6["paperPages"],
    paperFiles: paperFiles.results as ArchiveV6["paperFiles"],
  };
  return attachStudy(hasReading ? { ...paperArchive, version: 7, readingData } : paperArchive);
}

function ensureCompleteBackupBudget(archive: Archive, manifestBytes: number) {
  const assets = (archive as Partial<ArchiveV5>).assets ?? [];
  const papers = (archive as Partial<ArchiveV6>).paperFiles ?? [];
  const payloadBytes = manifestBytes + [...assets, ...papers].reduce((sum, file) => sum + file.bytes, 0);
  // Stored ZIP entries use bounded hash filenames; allow 512 bytes per entry for all headers.
  const zipBytes = payloadBytes + (1 + assets.length + papers.length) * 512 + 64;
  if (manifestBytes > MAX_ARCHIVE_BYTES || zipBytes > MAX_CLOUD_ZIP_REQUEST_BYTES || payloadBytes > MAX_CLOUD_ZIP_UNPACKED_BYTES) {
    throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup media exceeds the restorable archive budget");
  }
}

async function storeBackup(db: D1Database, bucket: R2Bucket, bytes: Uint8Array, media: BackupMedia, reason: "manual" | "pre-restore" = "manual") {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 8 MiB");
  const hash = await sha256(bytes);
  const objectKey = `backups/${id}${media === "reference" ? CLOUD_REFERENCE_BACKUP_EXTENSION : ".zhiye-cloud-backup"}`;
  await bucket.put(objectKey, bytes, { httpMetadata: { contentType: media === "reference" ? CLOUD_REFERENCE_BACKUP_MIME : "application/vnd.zhiye.cloud-backup+json" }, customMetadata: { sha256: hash } });
  await db.prepare(`INSERT INTO cloud_backups(id, object_key, reason, status, created_at, verified_at, total_bytes, sha256, error_code)
    VALUES (?, ?, ?, 'verified', ?, ?, ?, ?, NULL)`).bind(id, objectKey, reason, createdAt, createdAt, bytes.byteLength, hash).run();
  return backupRecord({ id, objectKey, reason, status: "verified", createdAt, verifiedAt: createdAt, totalBytes: bytes.byteLength, sha256: hash, errorCode: null });
}

async function createBackup(db: D1Database, bucket: R2Bucket, images: R2Bucket, media: BackupMedia, origin: string, reason: "manual" | "pre-restore" = "manual") {
  const archive = await snapshot(db, images);
  if (media === "reference") {
    const references = mediaReferences(parseArchiveValue(archive));
    const bytes = referenceBytes(archive, origin, references);
    // Snapshot assembly already checks all image and video objects.
    await verifyReferenceResources(images, references.filter(({ kind }) => kind === "paper"));
    return storeBackup(db, bucket, bytes, media, reason);
  }
  ensureCompleteBackupBudget(archive, encoder.encode(JSON.stringify({ ...exportArchive(archive), documents: uniqueDocumentSources(archive.documents) })).byteLength);
  return storeBackup(db, bucket, encoder.encode(JSON.stringify(archive)), media, reason);
}

async function archiveBytes(db: D1Database, bucket: R2Bucket, id: string, origin: string) {
  const row = await db.prepare(`SELECT ${backupColumns} FROM cloud_backups WHERE id = ?`).bind(id).first<Record<string, unknown>>();
  if (!row) throw new CloudHttpError(404, "BACKUP_NOT_FOUND", "Cloud backup not found");
  const object = await bucket.get(String(row.objectKey));
  if (!object) throw new CloudHttpError(404, "BACKUP_MISSING", "Cloud backup object is missing");
  if (object.size > MAX_ARCHIVE_BYTES) throw new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 8 MiB");
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (await sha256(bytes) !== row.sha256) throw new CloudHttpError(409, "BACKUP_HASH_MISMATCH", "Cloud backup hash does not match");
  const reference = String(row.objectKey).endsWith(CLOUD_REFERENCE_BACKUP_EXTENSION);
  if (reference) {
    const value = decodeArchive(bytes);
    if (!record(value) || value.format !== REFERENCE_FORMAT) throw new CloudHttpError(409, "INVALID_BACKUP_ARCHIVE", "Cloud reference backup is invalid");
    const { archive, references } = parseReferenceArchive(value, origin);
    return { row, object, archive, reference: true, references, bytes };
  }
  return { row, object, archive: parseArchive(bytes), reference: false, references: [], bytes };
}

function referenceResponse(bytes: Uint8Array<ArrayBuffer>, name: string) {
  return new Response(bytes, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": CLOUD_REFERENCE_BACKUP_MIME,
      "Content-Disposition": `attachment; filename="${name}${CLOUD_REFERENCE_BACKUP_EXTENSION}"`,
    },
  });
}

function field(row: Record<string, unknown>, name: string) {
  if (!(name in row)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", `Backup row is missing ${name}`);
  return row[name];
}

async function verifyHomeCoverFiles(archive: Archive, images: R2Bucket) {
  if (archive.version !== 9) return;
  for (const cover of archive.home.covers) {
    const object = await images.get(cover.hash);
    if (!object || object.size !== cover.bytes) throw new CloudHttpError(409,"ASSET_MISSING","备份封面缺失或尺寸不符，请重新导入完整 ZIP 备份。");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== cover.bytes || await sha256(bytes) !== cover.hash) throw new CloudHttpError(409,"ASSET_INVALID","备份封面校验失败，当前资料库未修改。");
    try { validateCover(bytes); }
    catch { throw new CloudHttpError(409,"ASSET_INVALID","备份封面不是有效图片，当前资料库未修改。"); }
  }
}

async function reserveRestore(db: D1Database, expectedEpoch: string) {
  const token = `restore:${Date.now() + 15 * 60_000}:${crypto.randomUUID()}`;
  const reserved = await db.prepare(
    "UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ? WHERE key = 'data_epoch' AND value = ?",
  ).bind(token, new Date().toISOString(), expectedEpoch).run();
  if (changes(reserved) !== 1) {
    throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud data changed; reload before restoring");
  }
  return token;
}

async function releaseRestore(db: D1Database, token: string, expectedEpoch: string) {  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  const timestamp = new Date().toISOString();
  const [, released] = await db.batch([
    db.prepare(`UPDATE cloud_capture_jobs SET status = 'failed', error_code = 'RESTORE_INTERRUPTED',
      revision = revision + 1, updated_at = ? WHERE status IN ('queued', 'fetching')
      AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'data_epoch' AND value = ?)`).bind(timestamp, token),
    db.prepare(
      "UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ? WHERE key = 'data_epoch' AND value = ?",
    ).bind(expectedEpoch, timestamp, token),
  ]);
  if (changes(released!) === 1) return expectedEpoch;
  return (await db.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").first<{ value: string }>())?.value ?? expectedEpoch;
}

async function restoreArchive(db: D1Database, archive: Archive, reservation: string, finalEpoch: string) {
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  const statements: D1Statement[] = [
    db.prepare(`SELECT CASE
      WHEN EXISTS (SELECT 1 FROM app_settings WHERE key = 'data_epoch' AND value = ?) THEN 1
      ELSE json('invalid restore reservation')
    END AS guarded`).bind(reservation),
    db.prepare("DELETE FROM browser_extension_pairing_code"),
    db.prepare("DELETE FROM browser_extension_pairings"),
    db.prepare("DELETE FROM cloud_capture_jobs"),
    db.prepare("DELETE FROM cloud_derived_results"),
    db.prepare("DELETE FROM cloud_paper_pages"),
    db.prepare("DELETE FROM cloud_paper_extractions"),
    db.prepare("DELETE FROM cloud_papers"),
    db.prepare("DELETE FROM cloud_paper_files"),
    db.prepare("DELETE FROM study_topics"),
    db.prepare("DELETE FROM home_presentations"),
    db.prepare("INSERT INTO home_settings(id,revision) VALUES(1,2) ON CONFLICT(id) DO UPDATE SET revision=home_settings.revision+1"),
    db.prepare("DELETE FROM cloud_documents"),
    db.prepare("DELETE FROM cloud_folders"),
    db.prepare("DELETE FROM app_settings WHERE key IN ('semantic_settings', 'semantic_runtime')"),
  ];
  if (archive.version !== 1) for (const row of archive.folders) statements.push(db.prepare(`INSERT INTO cloud_folders(
    id, name, created_at, updated_at
  ) VALUES (?, ?, ?, ?)`).bind(field(row, "id"), field(row, "name"), field(row, "created_at"), field(row, "updated_at")));
  // Pins are live library preferences, not part of the portable document archive.
  // Preserve explicit decisions for restored IDs, prune absent folders and
  // initialize newly restored IDs as unpinned so an old browser cannot import
  // stale local pins into a restored library.
  statements.push(db.prepare(`DELETE FROM app_settings
    WHERE substr(key, 1, ?) = ? AND NOT EXISTS (SELECT 1 FROM cloud_folders WHERE key = ? || id)`)
    .bind(FOLDER_PIN_SETTING_PREFIX.length, FOLDER_PIN_SETTING_PREFIX, FOLDER_PIN_SETTING_PREFIX));
  statements.push(db.prepare(`INSERT INTO app_settings(key, value)
    SELECT ? || id, 'false' FROM cloud_folders WHERE 1 ON CONFLICT(key) DO NOTHING`).bind(FOLDER_PIN_SETTING_PREFIX));
  const paperIds = new Set(archive.version === 6 || archive.version === 7 || archive.version === 8 || archive.version === 9 ? archive.papers.map((row) => String(row.id)) : []);
  for (const row of archive.documents) statements.push(db.prepare(`INSERT INTO cloud_documents(
    id, kind, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note, folder_id, favorite, revision, created_at, updated_at, deleted_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    field(row, "id"), paperIds.has(String(row.id)) ? "paper" : "article", field(row, "source_url"), row.final_url ?? null, row.canonical_url ?? null, field(row, "title"), row.author ?? null,
    row.published_at ?? null, field(row, "markdown"), field(row, "status"), field(row, "source_note"), archive.version === 1 ? null : row.folder_id,
    archive.version >= 4 ? field(row, "favorite") : 0, field(row, "revision"), field(row, "created_at"), field(row, "updated_at"), archive.version >= 3 ? row.deleted_at : null,
  ));
  if (archive.version === 6 || archive.version === 7 || archive.version === 8 || archive.version === 9) {
    for (const row of archive.paperFiles) statements.push(db.prepare("INSERT INTO cloud_paper_files(hash, mime, bytes, r2_key, created_at) VALUES (?, ?, ?, ?, ?)").bind(row.hash, row.mime, row.bytes, row.r2_key, new Date().toISOString()));
    for (const row of archive.papers) statements.push(db.prepare(`INSERT INTO cloud_papers(id, source_kind, source_url, original_file_name, source_hash, page_count, status, extraction_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(row.id, row.source_kind, row.source_url ?? null, row.original_file_name ?? null, row.source_hash, row.page_count ?? null, row.status, row.extraction_id ?? null, row.created_at, row.updated_at));
    for (const row of archive.paperExtractions) statements.push(db.prepare(`INSERT INTO cloud_paper_extractions(id, paper_id, status, model, endpoint_id, prompt_version, source_hash, page_count, completed_pages, error_code, error_message, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(row.id, row.paper_id, row.status, row.model ?? null, row.endpoint_id ?? null, row.prompt_version ?? null, row.source_hash, row.page_count ?? null, row.completed_pages ?? 0, row.error_code ?? null, row.error_message ?? null, row.created_at, row.finished_at ?? null));
    for (const row of archive.paperPages) statements.push(db.prepare(`INSERT INTO cloud_paper_pages(paper_id, extraction_id, page_number, original_json, translation_json, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(row.paper_id, row.extraction_id, row.page_number, row.original_json, row.translation_json, row.revision, row.created_at, row.updated_at));
  }
  if (archive.version === 7 || archive.version === 8 || archive.version === 9) {
    for (const row of archive.readingData.annotations) statements.push(db.prepare(insertAnnotationSql).bind(...annotationValues(row)));
    for (const row of archive.readingData.connections) statements.push(db.prepare(insertConnectionSql).bind(...connectionValues(row)));
  }
  if (archive.version === 9) for (const s of homeRestoreStatements(archive.home)) statements.push(db.prepare(s.sql).bind(...s.values));
  if (archive.version === 8 || archive.version === 9) for (const statement of studyRestoreStatements(archive.studyData)) statements.push(db.prepare(statement.sql).bind(...statement.values));
  for (const row of archive.derivedResults) statements.push(db.prepare(`INSERT INTO cloud_derived_results(
    id, document_id, type, target_language, model, endpoint_id, prompt_version, input_hash, output, duration_ms,
    usage_json, source_chars, sent_chars, truncated, pinned, source_revision, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    field(row, "id"), field(row, "document_id"), field(row, "type"), row.target_language ?? null, field(row, "model"), field(row, "endpoint_id"),
    field(row, "prompt_version"), field(row, "input_hash"), field(row, "output"), field(row, "duration_ms"), row.usage_json ?? null,
    field(row, "source_chars"), field(row, "sent_chars"), field(row, "truncated"), field(row, "pinned"), field(row, "source_revision"), field(row, "created_at"),
  ));
  if (archive.llmSettings) statements.push(db.prepare("UPDATE app_settings SET value = ?, revision = ?, updated_at = ? WHERE key = 'llm_settings'")
    .bind(archive.llmSettings.value, archive.llmSettings.revision, new Date().toISOString()));
  statements.push(db.prepare(
    "UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ? WHERE key = 'data_epoch' AND value = ?",
  ).bind(finalEpoch, new Date().toISOString(), reservation));
  await db.batch(statements);
}

/** Stream a `.zhiye-cloud-backup` ZIP (manifest.json + assets/<hash>) from the stored manifest and R2 images. */
function streamArchiveZip(archive: Archive, images: R2Bucket): ReadableStream<Uint8Array> {
  const exported = { ...exportArchive(archive), documents: uniqueDocumentSources(archive.documents) };
  const manifest = encoder.encode(JSON.stringify(exported));
  const assets = (exported as ArchiveV5).assets ?? [];
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const archiveZip = new Zip((error, chunk, final) => {
        if (error) { if (!closed) { closed = true; controller.error(error); } return; }
        if (chunk) { if (!closed) try { controller.enqueue(chunk); } catch {} }
        if (final && !closed) { closed = true; try { controller.close(); } catch {} }
      });
      const file = (path: string) => {
        const stream = new ZipPassThrough(path);
        stream.os = 3;
        stream.attrs = 0o100600 * 0x1_0000;
        stream.mtime = new Date("1980-01-01T00:00:00.000Z");
        archiveZip.add(stream);
        return stream;
      };
      try {
        const manifestStream = file("manifest.json");
        manifestStream.push(manifest, true);
        for (const asset of assets) {
          const object = await images.get(asset.hash);
          if (!object) throw new CloudHttpError(409, "ASSET_MISSING", "A referenced image object is missing from the store");
          const assetStream = file(`assets/${asset.hash}`);
          const reader = object.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              assetStream.push(value);
            }
          } finally {
            reader.releaseLock();
          }
          assetStream.push(new Uint8Array(), true);
        }
        for (const paper of (exported as ArchiveV6).paperFiles ?? []) {
          const object = await images.get(paper.r2_key);
          if (!object) throw new CloudHttpError(409, "PAPER_SOURCE_MISSING", "A referenced paper PDF is missing from the store");
          const paperStream = file(`paper/${paper.hash}`);
          const reader = object.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              paperStream.push(value);
            }
          } finally { reader.releaseLock(); }
          paperStream.push(new Uint8Array(), true);
        }
        archiveZip.end();
      } catch (error) {
        if (!closed) { closed = true; try { controller.error(error); } catch {} }
        try { archiveZip.terminate(); } catch {}
      }
    },
  });
}

/** Parse an uploaded `.zhiye-cloud-backup` ZIP container into its manifest and asset bytes. */
function parseCloudZip(bytes: Uint8Array): { archive: Archive; assetBytes: Map<string, Uint8Array>; paperBytes: Map<string, Uint8Array> } {
  const unpacked: Record<string, Uint8Array> = Object.create(null);
  const entries = new Set<string>();
  const declaredSizes = new Map<string, number>();
  const active = new Set<UnzipFile>();
  let total = 0;
  const tooLarge = () => new CloudHttpError(413, "BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup unpacked data exceeds the archive budget");
  const unzip = new Unzip((file) => {
    if (!declaredSizes.has(file.name)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP has an unlisted entry");
    if (entries.has(file.name)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP has duplicate entries");
    entries.add(file.name);
    const limit = file.name === "manifest.json" ? MAX_ARCHIVE_BYTES : MAX_CLOUD_ZIP_UNPACKED_BYTES;
    if (file.originalSize !== undefined && (file.originalSize > limit || file.originalSize > MAX_CLOUD_ZIP_UNPACKED_BYTES - total)) throw tooLarge();
    active.add(file);
    // The central directory was budget-checked without inflating. Write into
    // that bounded allocation directly instead of retaining chunks plus a
    // second full-size concatenation buffer.
    const value = new Uint8Array(declaredSizes.get(file.name)!);
    let size = 0;
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      size += chunk.byteLength;
      total += chunk.byteLength;
      if (size > limit || total > MAX_CLOUD_ZIP_UNPACKED_BYTES) throw tooLarge();
      if (size > value.byteLength) throw new Error("ZIP entry exceeds its declared size");
      value.set(chunk, size - chunk.byteLength);
      if (final) {
        if (size !== value.byteLength) throw new Error("ZIP entry size mismatch");
        unpacked[file.name] = value;
        active.delete(file);
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  try {
    // Read only the central directory first. A false filter skips every
    // extraction/allocation in unzipSync, including declared oversized files.
    let declaredTotal = 0;
    unzipSync(bytes, { filter: (file) => {
      if (declaredSizes.has(file.name)) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP has duplicate entries");
      const limit = file.name === "manifest.json" ? MAX_ARCHIVE_BYTES : MAX_CLOUD_ZIP_UNPACKED_BYTES;
      declaredTotal += file.originalSize;
      if (file.originalSize > limit || declaredTotal > MAX_CLOUD_ZIP_UNPACKED_BYTES) throw tooLarge();
      declaredSizes.set(file.name, file.originalSize);
      return false;
    } });
    // Small compressed input slices bound inflation between budget checks,
    // including streaming ZIP entries whose originalSize is not declared.
    for (let offset = 0; offset < bytes.byteLength; offset += 1024) {
      unzip.push(bytes.subarray(offset, offset + 1024), offset + 1024 >= bytes.byteLength);
    }
    if (active.size || entries.size !== declaredSizes.size) throw new Error("incomplete ZIP entry");
  } catch (error) {
    for (const file of active) file.terminate();
    if (error instanceof CloudHttpError) throw error;
    throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is invalid");
  }
  const manifest = unpacked["manifest.json"];
  if (!manifest) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is missing its manifest");
  const archive = parseArchive(manifest);
  const assetBytes = new Map<string, Uint8Array>();
  for (const asset of (archive as ArchiveV5).assets ?? []) {
    const value = unpacked[`assets/${asset.hash}`];
    if (!value) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is missing an asset");
    if (archive.version === 9 && archive.home.covers.some(c=>c.hash===asset.hash)) {
      if (value.byteLength !== asset.bytes) throw new CloudHttpError(400,"INVALID_BACKUP_ARCHIVE","封面文件校验失败。");
      try { validateCover(value); } catch { throw new CloudHttpError(400,"INVALID_BACKUP_ARCHIVE","封面图片无效。"); }
    }
    assetBytes.set(asset.hash, value);
  }
  const paperBytes = new Map<string, Uint8Array>();
  for (const paper of (archive as ArchiveV6).paperFiles ?? []) {
    const value = unpacked[`paper/${paper.hash}`];
    if (!value) throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is missing a paper PDF");
    paperBytes.set(paper.hash, value);
  }
  return { archive, assetBytes, paperBytes };
}

export async function handleBackupApi(
  request: Request,
  db: D1Database,
  bucket: R2Bucket,
  images: R2Bucket,
  url: URL,
  expectedEpoch?: string,
): Promise<BackupReply | Response | null> {
  if (!url.pathname.startsWith("/api/data-safety")) return null;
  if (url.pathname === "/api/data-safety/pull" && request.method === "GET") {
    const archive = parseArchiveValue(await snapshot(db, images));
    const resources = mediaReferences(archive);
    await verifyReferenceResources(images, resources.filter(({ kind }) => kind === "paper"));
    const bytes = referenceBytes(archive, url.origin, resources);
    const current = await db.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").first<{ value: string }>();
    if (current?.value !== expectedEpoch) throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud data changed during pull; retry");
    return referenceResponse(bytes, "zhiye-cloud-current");
  }
  if (url.pathname.startsWith(RESOURCE_PATH) && request.method === "GET") {
    const [kind, hash, ...extra] = url.pathname.slice(RESOURCE_PATH.length).split("/");
    if ((kind !== "asset" && kind !== "paper") || !hash || !CONTENT_HASH.test(hash) || extra.length) {
      throw new CloudHttpError(404, "NOT_FOUND", "Cloud backup resource not found");
    }
    const object = await images.get(resourceKey(kind, hash));
    if (!object) throw new CloudHttpError(404, "BACKUP_RESOURCE_UNAVAILABLE", "Cloud backup resource not found");
    return new Response(object.body, { headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${hash}${kind === "paper" ? ".pdf" : ""}"`,
      "Content-Length": String(object.size),
    } });
  }
  if (url.pathname === "/api/data-safety" && request.method === "GET") {
    const rows = await db.prepare(`SELECT ${backupColumns} FROM cloud_backups ORDER BY created_at DESC`).all<Record<string, unknown>>();
    const backups = rows.results.map(backupRecord);
    return { body: {
      mode: "ready", maintenance: false, recoveryError: null,
      health: { database: { integrityCheck: ["ok"], foreignKeyViolations: [], referencedSnapshotPaths: [], referencedAssetPaths: [], pendingFileDeletions: [], recentErrors: [] }, missingSnapshots: [], orphanSnapshots: [], unsafeSnapshotEntries: [], missingAssets: [], orphanAssets: [], unsafeAssetEntries: [], storageBytes: backups.reduce((sum, value) => sum + (value.totalBytes ?? 0), 0), recentBackup: backups[0] ?? null },
      backups, settings: { automaticRetentionCount: 7 },
    } };
  }
  if (url.pathname === "/api/data-safety/backups" && request.method === "POST") {
    const body = await request.json().catch(() => null) as unknown;
    if (!record(body) || (!exact(body, []) && !(exact(body, ["media"]) && body.media === "reference"))) {
      throw new CloudHttpError(400, "INVALID_BACKUP_REQUEST", "Backup creation accepts an empty object or reference media mode");
    }
    return { status: 201, body: await createBackup(db, bucket, images, body.media === "reference" ? "reference" : "complete", url.origin) };
  }
  if (url.pathname === "/api/data-safety/backups/import" && request.method === "POST") {
    const contentType = (request.headers.get("Content-Type") || "").split(";", 1)[0]?.trim().toLowerCase();
    const zipRequested = contentType === CLOUD_BACKUP_ZIP_MIME;
    const bytes = await requestBytes(request, zipRequested ? MAX_CLOUD_ZIP_REQUEST_BYTES : MAX_ARCHIVE_BYTES);
    const isZip = zipRequested || (bytes[0] === 0x50 && bytes[1] === 0x4b);
    if (isZip) {
      const { archive, assetBytes, paperBytes } = parseCloudZip(bytes);
      for (const [hash, value] of assetBytes) {
        const asset = (archive as ArchiveV5).assets.find((entry) => entry.hash === hash);
        const mime = asset?.mime ?? "application/octet-stream";
        // Content-addressed store: the bytes must hash to the manifest's key and match its size.
        if (!asset || asset.bytes !== value.byteLength || await sha256(value) !== hash) {
          throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud backup asset content does not match its hash");
        }
        await images.put(hash, value, { httpMetadata: { contentType: mime } });
      }
      for (const [hash, value] of paperBytes) {
        const file = (archive as ArchiveV6).paperFiles.find((entry) => entry.hash === hash);
        if (!file || file.bytes !== value.byteLength || await sha256(value) !== hash) {
          throw new CloudHttpError(400, "INVALID_BACKUP_ARCHIVE", "Cloud paper content does not match its hash");
        }
        await images.put(file.r2_key, value, { httpMetadata: { contentType: file.mime } });
      }
      // The ledger holds the manifest snapshot; the ZIP is the export artifact.
      const manifestBytes = encoder.encode(JSON.stringify(archive));
      return { status: 201, body: await storeBackup(db, bucket, manifestBytes, "complete") };
    }
    const value = decodeArchive(bytes);
    if (record(value) && value.format === REFERENCE_FORMAT) {
      const { archive, references } = parseReferenceArchive(value, url.origin);
      await verifyReferenceResources(images, references);
      await verifyHomeCoverFiles(archive, images);
      return { status: 201, body: await storeBackup(db, bucket, bytes, "reference") };
    }
    const archive = parseArchiveValue(value);
    if (archive.version === 9 && archive.home.covers.length) throw new CloudHttpError(400,"INVALID_BACKUP_ARCHIVE","含封面的备份必须导入包含图片的 ZIP 文件。");
    return { status: 201, body: await storeBackup(db, bucket, bytes, "complete") };
  }
  const match = /^\/api\/data-safety\/backups\/([^/]+)(?:\/(verify|restore|export\.zhiye-backup))?$/u.exec(url.pathname);
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  if (match[2] === "export.zhiye-backup" && request.method === "GET") {
    const { object, archive, reference, references, bytes } = await archiveBytes(db, bucket, id, url.origin);
    const media = url.searchParams.get("media") ?? (reference ? "reference" : "complete");
    if (media === "reference") {
      const resources = reference ? references : mediaReferences(archive);
      await verifyReferenceResources(images, resources);
      return referenceResponse(reference ? bytes : referenceBytes(archive, url.origin, resources), `zhiye-cloud-${id}`);
    }
    if (media !== "complete") throw new CloudHttpError(400, "INVALID_BACKUP_REQUEST", "Unknown backup media mode");
    if (reference) ensureCompleteBackupBudget(archive, encoder.encode(JSON.stringify({ ...exportArchive(archive), documents: uniqueDocumentSources(archive.documents) })).byteLength);
    // Pre-flight every referenced asset so a missing image fails cleanly with a
    // 409 instead of mid-stream, which would otherwise surface as a truncated 200.
    for (const asset of (archive as ArchiveV5).assets ?? []) {
      if (!await images.head(asset.hash)) {
        throw new CloudHttpError(409, "ASSET_MISSING", "A referenced image object is missing from the store");
      }
    }
    for (const paper of (archive as ArchiveV6).paperFiles ?? []) {
      if (!await images.head(paper.r2_key)) throw new CloudHttpError(409, "PAPER_SOURCE_MISSING", "A referenced paper PDF is missing from the store");
    }
    return new Response(streamArchiveZip(archive, images), {
      headers: {
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="zhiye-cloud-${id}.zhiye-cloud-backup"`,
        "Content-Type": CLOUD_BACKUP_ZIP_MIME,
        "ETag": object.httpEtag,
      },
    });
  }
  if (match[2] === "verify" && request.method === "POST") {
    const body = await request.json().catch(() => null) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) throw new CloudHttpError(400, "INVALID_BACKUP_REQUEST", "Backup verification accepts an empty JSON object");
    const { row, references } = await archiveBytes(db, bucket, id, url.origin);
    await verifyReferenceResources(images, references);
    const verifiedAt = new Date().toISOString();
    await db.prepare("UPDATE cloud_backups SET status = 'verified', verified_at = ?, error_code = NULL WHERE id = ?").bind(verifiedAt, id).run();
    return { body: backupRecord({ ...row, status: "verified", verifiedAt, errorCode: null }) };
  }
  if (!match[2] && request.method === "DELETE") {
    const row = await db.prepare(`SELECT ${backupColumns} FROM cloud_backups WHERE id = ?`).bind(id).first<Record<string, unknown>>();
    if (!row) throw new CloudHttpError(404, "BACKUP_NOT_FOUND", "Cloud backup not found");
    const marked = await db.prepare("UPDATE cloud_backups SET status = 'missing', error_code = 'BACKUP_DELETE_PENDING' WHERE id = ?").bind(id).run();
    if (changes(marked) !== 1) throw new CloudHttpError(404, "BACKUP_NOT_FOUND", "Cloud backup not found");
    await bucket.delete(String(row.objectKey));
    const deleted = await db.prepare("DELETE FROM cloud_backups WHERE id = ?").bind(id).run();
    if (changes(deleted) !== 1) throw new CloudHttpError(404, "BACKUP_NOT_FOUND", "Cloud backup not found");
    return new Response(null, { status: 204 });
  }
  if (match[2] === "restore" && request.method === "POST") {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || Object.keys(body).some((name) => name !== "allowQuarantine") || (body.allowQuarantine !== undefined && typeof body.allowQuarantine !== "boolean")) {
      throw new CloudHttpError(400, "INVALID_BACKUP_REQUEST", "Backup restore request is invalid");
    }
    const { archive, reference, references } = await archiveBytes(db, bucket, id, url.origin);
    if (!expectedEpoch) throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud restore requires the current data epoch");
    await verifyReferenceResources(images, references);
    await verifyHomeCoverFiles(archive, images);
    const reservation = await reserveRestore(db, expectedEpoch);
    try {
      const preRestore = await createBackup(db, bucket, images, reference ? "reference" : "complete", url.origin, "pre-restore");
      await verifyReferenceResources(images, references);
      const finalEpoch = `cloud-${crypto.randomUUID()}`;
      await restoreArchive(db, archive, reservation, finalEpoch);
      return {
        body: { backupId: id, preRestoreBackupId: preRestore.id, quarantinedDataPath: null, cleanupPending: false },
        epoch: finalEpoch,
      };
    } catch (cause) {
      await releaseRestore(db, reservation, expectedEpoch);
      throw cause;
    }
  }
  return null;
}
