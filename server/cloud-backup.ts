import { parseHomeSnapshot, homeRestoreStatements, emptyHomeSnapshot, validateCover, type HomeSnapshot } from "../shared/home.js";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { unzipSync } from "fflate";
import { CLOUD_REFERENCE_BACKUP_MIME } from "../shared/cloud-backup-format.js";

import { BackupError, createBackup, type VerifiedBackup } from "./backup.js";
import { parseReadingSnapshot, insertAnnotationSql, annotationValues, insertConnectionSql, connectionValues, type ReadingSnapshot } from "../shared/reading-snapshot.js";
import { emptyStudySnapshot, parseStudySnapshot, studyRestoreStatements, type StudySnapshot } from "../shared/study-snapshot.js";
import { restoreLocalStudyTags } from "./study-portable.js";
import { CURRENT_SCHEMA_VERSION, KnowledgeDatabase, derivedTargetLanguage } from "./db.js";
import { detectImageMime } from "./assets.js";
import type { BackupRecord, DerivedResultType } from "../shared/types.js";
import { TRANSLATION_LANGUAGES } from "../shared/types.js";

/**
 * Import a `zhiye-cloud-backup` (the Cloudflare Worker's JSON archive) into the
 * desktop app as a real, restorable `.zhiye-backup`.
 *
 * The cloud archive is a plain JSON object of structured records; the app backup
 * is a ZIP of a SQLite snapshot plus snapshots/ and assets/ directories. This
 * module builds a temporary database that matches the app's current schema,
 * ingests the cloud records into it (preserving document and folder ids so
 * derived results stay attached), and then runs the app's own `createBackup`
 * pipeline to produce a validated, restorable `.zhiye-backup` directory.
 *
 * Cloud ZIP image assets, including cover-only images, are copied into the
 * local backup; HTML snapshots are not part of the cloud format.
 */

const FORMAT = "zhiye-cloud-backup";
const MAX_CLOUD_ARCHIVE_BYTES = 8 * 1024 * 1024;
const CLOUD_ORIGIN = "https://zhiye.sarainoq.cn";
const CLOUD_SESSION = /^CF_Authorization=[A-Za-z0-9_.~-]+(?:; CF_Binding=[A-Za-z0-9_.~=%+-]+)?$/u;
const PULL_ASSET_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "video/mp4"]);
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const safeIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u;
const sha256Re = /^[a-f0-9]{64}$/u;
const derivedTypes = new Set<DerivedResultType>([
  "summary",
  "outline",
  "keywords",
  "tag-suggestions",
  "translation",
]);

interface CloudFolder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

interface CloudDocument {
  id: string;
  sourceUrl: string;
  finalUrl: string | null;
  canonicalUrl: string | null;
  title: string;
  author: string | null;
  publishedAt: string | null;
  markdown: string;
  sourceNote: string;
  folderId: string | null;
  deletedAt: string | null;
  favorite: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface CloudDerivedResult {
  id: string;
  documentId: string;
  type: DerivedResultType;
  model: string;
  endpointId: string;
  promptVersion: string;
  inputHash: string;
  output: string;
  durationMs: number;
  usageJson: string | null;
  sourceChars: number;
  sentChars: number;
  truncated: boolean;
  pinned: boolean;
  targetLanguage: string | null;
  createdAt: string;
}

interface CloudDerivedAsset {
  hash: string;
  mime: string;
  bytes: number;
}

interface CloudArchive {
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  paperData?: {
    files: CloudDerivedAsset[];
    papers: Record<string, unknown>[];
    extractions: Record<string, unknown>[];
    pages: Record<string, unknown>[];
  };
  home: HomeSnapshot;
  readingData: ReadingSnapshot;
  studyData: StudySnapshot;
  createdAt: string;
  folders: CloudFolder[];
  documents: CloudDocument[];
  derivedResults: CloudDerivedResult[];
  llmSettings: { value: string; revision: number } | null;
  assets: CloudDerivedAsset[];
}

function fail(code: string, message: string, cause?: unknown): never {
  throw new BackupError(code, message, cause);
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && safeIdentifier.test(value);
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function safeUrl(value: unknown, paper = false) {
  if (typeof value !== "string" || value.length > 8_192) return false;
  try {
    const url = new URL(value);
    return ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) ||
      (url.protocol === "zhiye:" && (url.hostname === "article" || paper && url.hostname === "paper") && /^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(url.pathname));
  } catch {
    return false;
  }
}

function parseCloudArchive(bytes: Uint8Array, pull = false): CloudArchive {
  if (bytes.byteLength > MAX_CLOUD_ARCHIVE_BYTES) {
    fail("BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 8 MiB");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud backup is not valid JSON");
  }
  if (!record(value)) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup must be an object");
  const version = value.version;
  if (typeof version !== "number" || ![1, 2, 3, 4, 5, 7, 8, 9, ...(pull ? [6] : [])].includes(version)) {
    fail("UNSUPPORTED_FORMAT", "Unsupported cloud backup format version");
  }
  if (value.format !== FORMAT) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup format is unknown");
  if (version !== 8 && version !== 9 && Object.hasOwn(value, "studyData")) fail("INVALID_BACKUP_ARCHIVE", "Research data requires cloud backup v8");
  if (!pull && (version === 7 || version === 8 || version === 9) && ["papers", "paperExtractions", "paperPages", "paperFiles"].some((key) => !Array.isArray(value[key]) || value[key].length)) {
    fail("UNSUPPORTED_FORMAT", "Cloud paper archives cannot yet be converted to desktop backups");
  }
  if (!timestamp(value.createdAt)) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup createdAt is invalid");
  if (!Array.isArray(value.documents) || !Array.isArray(value.derivedResults)) {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud backup must contain documents and derivedResults");
  }
  const folders = version === 1 ? [] : value.folders;
  if (!Array.isArray(folders)) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup folders are invalid");

  const folderIds = new Set<string>();
  const folderNames = new Set<string>();
  const parsedFolders: CloudFolder[] = folders.map((entry, index) => {
    if (!record(entry)) fail("INVALID_BACKUP_ARCHIVE", `Cloud backup folder ${index} is invalid`);
    const id = entry.id;
    const name = entry.name;
    if (!identifier(id) || folderIds.has(id) || typeof name !== "string" || !name || name.length > 100 ||
      name !== name.normalize("NFKC").trim() || control.test(name) || folderNames.has(name.toLowerCase()) ||
      !timestamp(entry.created_at) || !timestamp(entry.updated_at)) {
      fail("INVALID_BACKUP_ARCHIVE", `Cloud backup folder ${index} is invalid`);
    }
    folderIds.add(id);
    folderNames.add(name.toLowerCase());
    return { id, name, createdAt: entry.created_at, updatedAt: entry.updated_at } as CloudFolder;
  });

  const documentIds = new Set<string>();
  const parsedDocuments: CloudDocument[] = value.documents.map((entry, index) => {
    if (!record(entry)) fail("INVALID_BACKUP_ARCHIVE", `Cloud backup document ${index} is invalid`);
    const id = entry.id;
    const title = entry.title;
    const markdown = entry.markdown;
    const sourceUrl = entry.source_url;
    const folderId = version === 1 ? null : entry.folder_id ?? null;
    const deletedAt = version >= 3 ? (entry.deleted_at ?? null) : null;
    const favorite = version >= 4 ? (entry.favorite ?? 0) : 0;
    if (!identifier(id) || documentIds.has(id) || typeof sourceUrl !== "string" || !safeUrl(sourceUrl, pull) ||
      typeof title !== "string" || !title.trim() || title.length > 1_000 ||
      typeof markdown !== "string" || typeof entry.source_note !== "string" || entry.source_note.length > 50_000 ||
      control.test(title) || control.test(markdown) || control.test(entry.source_note) ||
      entry.status !== "ready" || !positiveInteger(entry.revision) || !timestamp(entry.created_at) ||
      !timestamp(entry.updated_at) || ![entry.final_url, entry.canonical_url, entry.author, entry.published_at].every(
        (item) => item == null || typeof item === "string",
      ) || ([entry.final_url, entry.canonical_url].some((item) => item != null && !safeUrl(item))) ||
      (folderId !== null && (!identifier(folderId) || !folderIds.has(folderId))) ||
      (deletedAt !== null && !timestamp(deletedAt)) || (favorite !== 0 && favorite !== 1)) {
      fail("INVALID_BACKUP_ARCHIVE", `Cloud backup document ${index} is invalid`);
    }
    documentIds.add(id);
    return {
      id,
      sourceUrl,
      finalUrl: entry.final_url ?? null,
      canonicalUrl: entry.canonical_url ?? null,
      title,
      author: entry.author ?? null,
      publishedAt: entry.published_at ?? null,
      markdown,
      sourceNote: entry.source_note,
      folderId,
      deletedAt,
      favorite: favorite === 1,
      revision: entry.revision,
      createdAt: entry.created_at,
      updatedAt: entry.updated_at,
    } as CloudDocument;
  });

  const derivedResults: CloudDerivedResult[] = value.derivedResults.map((entry, index) => {
    if (!record(entry)) fail("INVALID_BACKUP_ARCHIVE", `Cloud backup AI result ${index} is invalid`);
    const id = entry.id;
    const type = entry.type;
    const language = entry.target_language;
    if (!identifier(id) || !identifier(entry.document_id) || !documentIds.has(entry.document_id) ||
      typeof type !== "string" || !derivedTypes.has(type as DerivedResultType) ||
      (type === "translation" ? typeof language !== "string" || !Object.hasOwn(TRANSLATION_LANGUAGES, language) : language != null) ||
      typeof entry.model !== "string" || typeof entry.endpoint_id !== "string" ||
      typeof entry.prompt_version !== "string" || typeof entry.input_hash !== "string" ||
      typeof entry.output !== "string" || !sha256Re.test(entry.input_hash) ||
      !nonNegativeInteger(entry.duration_ms) || !nonNegativeInteger(entry.source_chars) ||
      !nonNegativeInteger(entry.sent_chars) || (entry.truncated !== 0 && entry.truncated !== 1) ||
      (entry.pinned !== 0 && entry.pinned !== 1) || (entry.pinned === 1 && type !== "summary") ||
      !timestamp(entry.created_at) || (entry.usage_json != null && typeof entry.usage_json !== "string")) {
      fail("INVALID_BACKUP_ARCHIVE", `Cloud backup AI result ${index} is invalid`);
    }
    return {
      id,
      documentId: entry.document_id,
      type: type as DerivedResultType,
      model: entry.model,
      endpointId: entry.endpoint_id,
      promptVersion: entry.prompt_version,
      inputHash: entry.input_hash,
      output: entry.output,
      durationMs: entry.duration_ms,
      usageJson: entry.usage_json ?? null,
      sourceChars: entry.source_chars,
      sentChars: entry.sent_chars,
      truncated: entry.truncated === 1,
      pinned: entry.pinned === 1,
      targetLanguage: type === "translation" ? language : null,
      createdAt: entry.created_at,
    } as CloudDerivedResult;
  });

  let llmSettings: CloudArchive["llmSettings"] = null;
  if (value.llmSettings !== null) {
    if (!value.llmSettings || typeof value.llmSettings !== "object" || !record(value.llmSettings) ||
      typeof value.llmSettings.value !== "string" || !nonNegativeInteger(value.llmSettings.revision)) {
      fail("INVALID_BACKUP_ARCHIVE", "Cloud backup AI settings are invalid");
    }
    if (!parseLlmSettingsValue(value.llmSettings.value)) {
      fail("INVALID_BACKUP_ARCHIVE", "Cloud backup AI settings are invalid");
    }
    llmSettings = { value: value.llmSettings.value, revision: value.llmSettings.revision };
  }

  let assets: CloudDerivedAsset[] = [];
  if (version >= 5) {
    if (!Array.isArray(value.assets)) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup assets are invalid");
    const seen = new Set<string>();
    assets = value.assets.map((entry, index) => {
      if (!record(entry) || typeof entry.hash !== "string" || !/^[a-f0-9]{64}$/u.test(entry.hash) ||
        seen.has(entry.hash) || typeof entry.mime !== "string" || !entry.mime ||
        !Number.isSafeInteger(entry.bytes) || Number(entry.bytes) < 0 || Number(entry.bytes) > 512 * 1024 * 1024) {
        fail("INVALID_BACKUP_ARCHIVE", `Cloud backup asset ${index} is invalid`);
      }
      seen.add(entry.hash);
      return { hash: entry.hash, mime: entry.mime, bytes: Number(entry.bytes) };
    });
  }

  let readingData: ReadingSnapshot = { annotations: [], connections: [] };
  if (version === 7 || version === 8 || version === 9) try { readingData = parseReadingSnapshot(value.readingData, documentIds); } catch { fail("INVALID_BACKUP_ARCHIVE", "Cloud backup reading data is invalid"); }
  let studyData = emptyStudySnapshot();
  if (version === 8 || version === 9) try { studyData = parseStudySnapshot(value.studyData, documentIds, readingData); } catch { fail("INVALID_BACKUP_ARCHIVE", "Cloud backup research data is invalid"); }
  let home = emptyHomeSnapshot();
  if (version === 9) {
    try { home = parseHomeSnapshot(value.home, documentIds); }
    catch { fail("INVALID_BACKUP_ARCHIVE","Cloud backup home data is invalid"); }
    for (const cover of home.covers) if (!assets.some(a=>a.hash===cover.hash&&a.mime===cover.mime&&a.bytes===cover.bytes)) fail("INVALID_BACKUP_ARCHIVE","Cloud backup cover asset is missing");
  } else if (Object.hasOwn(value,"home")) fail("INVALID_BACKUP_ARCHIVE","Home data requires cloud backup v9");
  return {
    paperData: pull ? parsePulledPapers(value, parsedDocuments) : undefined,
    home,
    readingData,
    studyData,
    version: version as CloudArchive["version"],
    createdAt: value.createdAt as string,
    folders: parsedFolders,
    documents: parsedDocuments,
    derivedResults,
    llmSettings,
    assets,
  };
}

function parseLlmSettingsValue(value: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return false;
  }
  if (!record(parsed)) return false;
  const settings = parsed;
  const remote = settings.remote;
  const local = settings.local;
  if (!record(remote) || !record(local)) return false;
  return typeof settings.enabled === "boolean" &&
    (settings.target === "remote" || settings.target === "local") &&
    typeof remote.endpointUrl === "string" && typeof remote.model === "string" &&
    typeof local.endpointUrl === "string" && typeof local.model === "string" &&
    typeof local.trusted === "boolean";
}

function parsePulledPapers(archive: Record<string, unknown>, documents: CloudDocument[]): CloudArchive["paperData"] {
  const expected = new Set(documents.filter(({ sourceUrl }) => new URL(sourceUrl).hostname === "paper" && sourceUrl.toLowerCase().startsWith("zhiye:")).map(({ id }) => id));
  const rows = (name: string) => {
    const value = archive[name];
    if (value === undefined && archive.version === 5) return [];
    if (!Array.isArray(value) || !value.every(record)) fail("INVALID_BACKUP_ARCHIVE", "Cloud paper data is invalid");
    return value;
  };
  const hashes = new Set<string>();
  const files = rows("paperFiles").map(({ hash, mime, bytes, r2_key }) => {
    if (typeof hash !== "string" || !sha256Re.test(hash) || hashes.has(hash) || mime !== "application/pdf" ||
      !positiveInteger(bytes) || Number(bytes) > 50 * 1024 * 1024 || r2_key !== `paper/${hash}`) {
      fail("INVALID_BACKUP_ARCHIVE", "Cloud paper file reference is invalid");
    }
    hashes.add(hash);
    return { hash, mime, bytes: Number(bytes) };
  });
  const papers = rows("papers");
  const sourceByPaper = new Map<unknown, unknown>();
  for (const paper of papers) {
    if (typeof paper.id !== "string" || !expected.delete(paper.id) || typeof paper.source_hash !== "string" || !hashes.has(paper.source_hash)) {
      fail("INVALID_BACKUP_ARCHIVE", "Cloud paper is missing its document or PDF");
    }
    sourceByPaper.set(paper.id, paper.source_hash);
  }
  if (expected.size) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup is missing paper records");
  const extractions = rows("paperExtractions");
  const paperByExtraction = new Map<unknown, unknown>();
  for (const extraction of extractions) {
    if (!identifier(extraction.id) || paperByExtraction.has(extraction.id) || !sourceByPaper.has(extraction.paper_id) ||
      extraction.source_hash !== sourceByPaper.get(extraction.paper_id)) fail("INVALID_BACKUP_ARCHIVE", "Cloud paper extraction is invalid");
    paperByExtraction.set(extraction.id, extraction.paper_id);
  }
  const pages = rows("paperPages");
  if (papers.some((paper) => paper.extraction_id != null && paperByExtraction.get(paper.extraction_id) !== paper.id) ||
    pages.some((page) => !paperByExtraction.has(page.extraction_id) || paperByExtraction.get(page.extraction_id) !== page.paper_id)) {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud backup contains an invalid paper page relationship");
  }
  return { files, papers, extractions, pages };
}

function ingestPulledPapers(database: KnowledgeDatabase, data: NonNullable<CloudArchive["paperData"]>) {
  const createdAt = new Date().toISOString();
  const file = database.sql.prepare("INSERT INTO paper_files(hash, mime, bytes, created_at) VALUES (?, ?, ?, ?)");
  for (const { hash, mime, bytes } of data.files) file.run(hash, mime, bytes, createdAt);
  const insert = (table: string, columns: string[], rows: Record<string, unknown>[]) => {
    const statement = database.sql.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
    for (const row of rows) statement.run(...columns.map((column) => {
      const value = row[column] ?? null;
      if (value !== null && typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) {
        fail("INVALID_BACKUP_ARCHIVE", "Cloud paper contains invalid column data");
      }
      return value as string | number | null;
    }));
  };
  insert("papers", ["id", "source_kind", "source_url", "original_file_name", "source_hash", "page_count", "status", "extraction_id", "created_at", "updated_at"], data.papers);
  insert("paper_extractions", ["id", "paper_id", "status", "content_mode", "model", "endpoint_id", "prompt_version", "source_hash", "page_count", "completed_pages", "error_code", "error_message", "created_at", "finished_at"], data.extractions);
  insert("paper_pages", ["paper_id", "extraction_id", "page_number", "original_json", "translation_json", "revision", "created_at", "updated_at"], data.pages);
}

function ingest(database: KnowledgeDatabase, archive: CloudArchive) {
  const sql = database.sql;
  const timestamp = new Date().toISOString();
  sql.exec("BEGIN IMMEDIATE");
  try {
    const insertFolder = sql.prepare(
      "INSERT INTO folders(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    for (const folder of archive.folders) {
      insertFolder.run(folder.id, folder.name, folder.createdAt, folder.updatedAt);
    }

    const insertDocument = sql.prepare(
      `INSERT INTO documents(
         id, kind, source_url, final_url, canonical_url, title, author, published_at, markdown, status,
         title_edited, markdown_edited, author_edited, published_at_edited, favorite, archived_at,
         source_note, folder_id, revision, deleted_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, 1, 1, 1, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    );
    const sourceUrls = new Set<string>();
    const paperIds = new Set(archive.paperData?.papers.map(({ id }) => id));
    for (const document of archive.documents) {
      let sourceUrl = document.sourceUrl;
      if (sourceUrls.has(sourceUrl)) {
        const url = new URL(sourceUrl);
        url.hash = `zhiye-cloud-copy-${document.id}`;
        sourceUrl = url.href;
        let suffix = 2;
        while (sourceUrls.has(sourceUrl)) {
          url.hash = `zhiye-cloud-copy-${document.id}-${suffix}`;
          sourceUrl = url.href;
          suffix += 1;
        }
      }
      sourceUrls.add(sourceUrl);
      insertDocument.run(
        document.id, paperIds.has(document.id) ? "paper" : "article", sourceUrl, document.finalUrl, document.canonicalUrl, document.title,
        document.author, document.publishedAt, document.markdown, document.favorite ? 1 : 0,
        document.sourceNote, document.folderId, document.revision, document.deletedAt,
        document.createdAt, document.updatedAt,
      );
    }
    if (archive.paperData) ingestPulledPapers(database, archive.paperData);

    const insertDerived = sql.prepare(
      `INSERT OR IGNORE INTO derived_results(
         id, document_id, type, model, endpoint_id, prompt_version, input_hash, output,
         duration_ms, usage_json, source_chars, sent_chars, truncated, pinned, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const result of archive.derivedResults) {
      ingestDerivedResult(insertDerived, result);
    }

    for (const row of archive.readingData.annotations) sql.prepare(insertAnnotationSql).run(...annotationValues(row));
    for (const row of archive.readingData.connections) sql.prepare(insertConnectionSql).run(...connectionValues(row));
    for (const statement of homeRestoreStatements(archive.home)) sql.prepare(statement.sql).run(...statement.values as never[]);
    for (const statement of studyRestoreStatements(archive.studyData)) sql.prepare(statement.sql).run(...statement.values as never[]);
    restoreLocalStudyTags(sql);
    if (archive.llmSettings) {
      sql.prepare(
        `INSERT INTO app_settings(key, value, revision, updated_at)
         VALUES ('llm', ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, revision = excluded.revision, updated_at = excluded.updated_at`,
      ).run(archive.llmSettings.value, Math.max(1, archive.llmSettings.revision), timestamp);
    }

    sql.exec("COMMIT");
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

function ingestDerivedResult(
  insert: StatementSync,
  result: CloudDerivedResult,
) {
  let promptVersion = result.promptVersion.slice(0, 100);
  if (result.type === "translation") {
    const language = result.targetLanguage && Object.hasOwn(TRANSLATION_LANGUAGES, result.targetLanguage)
      ? result.targetLanguage
      : null;
    if (language && !derivedTargetLanguage("translation", promptVersion)) {
      promptVersion = `translation-v1-p40000:${language}`;
    }
  }
  let model = result.model.slice(0, 200);
  let endpointId = result.endpointId.slice(0, 100);
  let sourceChars = result.sourceChars;
  let sentChars = result.sentChars;
  if (sourceChars < 1) sourceChars = 1;
  if (sourceChars > 10_485_760) sourceChars = 10_485_760;
  if (sentChars < 1) sentChars = 1;
  if (sentChars > sourceChars) sentChars = sourceChars;
  const durationMs = result.durationMs > 86_400_000 ? 86_400_000 : result.durationMs;
  let usageJson = result.usageJson;
  if (usageJson !== null) {
    try {
      const parsed: unknown = JSON.parse(usageJson);
      if (!record(parsed) || Array.isArray(parsed)) throw new Error("invalid usage");
    } catch {
      usageJson = null;
    }
  }
  if (!model || !endpointId || !promptVersion || !result.output || result.output.length < 1 ||
    Buffer.byteLength(result.output, "utf8") > 2 * 1024 * 1024) {
    return;
  }

  insert.run(
    randomUUID(), result.documentId, result.type, model, endpointId, promptVersion, result.inputHash,
    result.output, durationMs, usageJson, sourceChars, sentChars, sentChars < sourceChars ? 1 : 0,
    result.pinned ? 1 : 0, result.createdAt,
  );
}

function ingestAssets(database: KnowledgeDatabase, archive: CloudArchive, assetBytes?: Map<string, Uint8Array>) {
  if (!archive.assets.length) return;
  const timestamp = new Date().toISOString();
  if (!existsSync(database.assetsDir)) mkdirSync(database.assetsDir, { recursive: true, mode: 0o700 });
  const insertAsset = database.sql.prepare(
    "INSERT INTO assets(hash, mime, bytes, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING",
  );
  const insertMapping = database.sql.prepare(
    `INSERT INTO document_assets(document_id, source_url, status, asset_hash, created_at, updated_at)
     VALUES (?, ?, 'ready', ?, ?, ?)
     ON CONFLICT(document_id, source_url) DO UPDATE SET
       status = 'ready', asset_hash = ?, error_code = NULL, error_message = NULL, updated_at = excluded.updated_at`,
  );
  for (const asset of archive.assets) {
    if (assetBytes) {
      const bytes = assetBytes.get(asset.hash);
      if (!bytes || bytes.byteLength !== asset.bytes) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup asset bytes are missing");
      writeFileSync(database.assetFilePath(asset.hash), bytes, { mode: 0o600, flag: "wx" });
    }
    insertAsset.run(asset.hash, asset.mime, asset.bytes, timestamp);
    for (const document of archive.documents) {
      const uri = `zhiye://asset/${asset.hash}`;
      if (document.markdown.includes(uri)) {
        insertMapping.run(document.id, uri, asset.hash, timestamp, timestamp, asset.hash);
      }
    }
  }
}

function parseCloudZip(bytes: Uint8Array): { archive: CloudArchive; assetBytes: Map<string, Uint8Array> } {
  let unpacked: Record<string, Uint8Array>;
  try {
    unpacked = unzipSync(bytes);
  } catch {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is invalid");
  }
  let total = 0;
  for (const value of Object.values(unpacked)) {
    total += value.byteLength;
    if (total > 2 * 1024 * 1024 * 1024) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup unpacked data exceeds the archive budget");
  }
  const manifest = unpacked["manifest.json"];
  if (!manifest) fail("INVALID_BACKUP_ARCHIVE", "Cloud backup ZIP is missing its manifest");
  const archive = parseCloudArchive(manifest);
  const assetBytes = new Map<string, Uint8Array>();
  for (const asset of archive.assets) {
    const value = unpacked[`assets/${asset.hash}`];
    if (!value) fail("INVALID_BACKUP_ARCHIVE", `Cloud backup ZIP is missing an asset`);
    if (archive.home.covers.some(c=>c.hash===asset.hash)) {
      if (value.byteLength !== asset.bytes || createHash("sha256").update(value).digest("hex") !== asset.hash) fail("INVALID_BACKUP_ARCHIVE","Cloud backup cover checksum is invalid");
      try { validateCover(value); } catch { fail("INVALID_BACKUP_ARCHIVE","Cloud backup cover image is invalid"); }
    }
    assetBytes.set(asset.hash, value);
  }
  return { archive, assetBytes };
}

export async function importCloudZipBackup(
  db: KnowledgeDatabase | null,
  dataDir: string,
  backupRoot: string,
  bytes: Uint8Array,
  supportedSchemaVersion: number,
  signal?: AbortSignal,
): Promise<BackupRecord> {
  if (signal?.aborted) fail("REQUEST_ABORTED", "Backup archive operation was aborted");
  if (!Number.isSafeInteger(supportedSchemaVersion) || supportedSchemaVersion < 1) {
    fail("INVALID_SUPPORTED_SCHEMA", "supportedSchemaVersion must be a positive safe integer");
  }
  const { archive, assetBytes } = parseCloudZip(bytes);
  if (signal?.aborted) fail("REQUEST_ABORTED", "Backup archive operation was aborted");

  const temporaryDataDir = mkdtempSync(join(tmpdir(), "zhiye-cloud-"));
  chmodSync(temporaryDataDir, 0o700);
  let database: KnowledgeDatabase | undefined;
  try {
    database = new KnowledgeDatabase(temporaryDataDir);
    if (database.getSchemaVersion() !== CURRENT_SCHEMA_VERSION) {
      fail("UNSUPPORTED_SCHEMA", "Cloud backup could not be staged at the supported schema version");
    }
    ingest(database, archive);
    ingestAssets(database, archive, assetBytes);
    const backup = await createBackup({
      dataDir: temporaryDataDir,
      backupRoot,
      database: database.sql,
      reason: "manual",
    });
    if (backup.manifest.schemaVersion > supportedSchemaVersion) {
      fail("UNSUPPORTED_SCHEMA", "Cloud backup was created by a newer version of Zhiye");
    }
    const record = verifiedRecord(backup);
    db?.upsertBackupRecord(record);
    return record;
  } finally {
    database?.close();
    rmSync(temporaryDataDir, { recursive: true, force: true });
  }
}

export async function importCloudJsonBackup(
  db: KnowledgeDatabase | null,
  dataDir: string,
  backupRoot: string,
  bytes: Uint8Array,
  supportedSchemaVersion: number,
  signal?: AbortSignal,
): Promise<BackupRecord> {
  if (signal?.aborted) fail("REQUEST_ABORTED", "Backup archive operation was aborted");
  if (!Number.isSafeInteger(supportedSchemaVersion) || supportedSchemaVersion < 1) {
    fail("INVALID_SUPPORTED_SCHEMA", "supportedSchemaVersion must be a positive safe integer");
  }
  if (bytes.byteLength > MAX_CLOUD_ARCHIVE_BYTES) {
    fail("BACKUP_ARCHIVE_TOO_LARGE", "Cloud backup exceeds 8 MiB");
  }
  const archive = parseCloudArchive(bytes);
  if (archive.home.covers.length) fail("INVALID_BACKUP_ARCHIVE","A cover backup requires its ZIP image files");
  if (signal?.aborted) fail("REQUEST_ABORTED", "Backup archive operation was aborted");

  const temporaryDataDir = mkdtempSync(join(tmpdir(), "zhiye-cloud-"));
  chmodSync(temporaryDataDir, 0o700);
  let database: KnowledgeDatabase | undefined;
  try {
    database = new KnowledgeDatabase(temporaryDataDir);
    if (database.getSchemaVersion() !== CURRENT_SCHEMA_VERSION) {
      fail("UNSUPPORTED_SCHEMA", "Cloud backup could not be staged at the supported schema version");
    }
    ingest(database, archive);
    const backup = await createBackup({
      dataDir: temporaryDataDir,
      backupRoot,
      database: database.sql,
      reason: "manual",
    });
    if (backup.manifest.schemaVersion > supportedSchemaVersion) {
      fail("UNSUPPORTED_SCHEMA", "Cloud backup was created by a newer version of Zhiye");
    }
    const record = verifiedRecord(backup);
    db?.upsertBackupRecord(record);
    return record;
  } finally {
    database?.close();
    rmSync(temporaryDataDir, { recursive: true, force: true });
  }
}

function verifiedRecord(backup: VerifiedBackup): BackupRecord {
  const directoryName = basename(backup.path);
  const timestamp = new Date().toISOString();
  return {
    id: directoryName,
    directoryName,
    reason: "manual",
    status: "verified",
    createdAt: backup.manifest.createdAt,
    finishedAt: timestamp,
    verifiedAt: timestamp,
    totalBytes: backup.manifest.totalBytes,
    schemaVersion: backup.manifest.schemaVersion,
    errorCode: null,
    errorMessage: null,
  };
}

export async function pullCloudBackup(
  db: KnowledgeDatabase,
  backupRoot: string,
  session: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<BackupRecord> {
  if (session.length > 12_000 || !CLOUD_SESSION.test(session)) fail("CLOUD_PULL_AUTH_REQUIRED", "Invalid cloud session");
  const get = async (path: string) => {
    let response: Response;
    try {
      response = await fetcher(`${CLOUD_ORIGIN}${path}`, {
        headers: { Cookie: session }, redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
    } catch {
      if (signal.aborted) fail("REQUEST_ABORTED", "Cloud pull was cancelled");
      fail("CLOUD_PULL_UNAVAILABLE", "The cloud service could not be reached");
    }
    if (response.status === 401 || response.status === 403 || response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      fail("CLOUD_PULL_AUTH_REQUIRED", "Cloud Access requires a new session");
    }
    return response;
  };

  const snapshot = await get("/api/data-safety/pull");
  if (!snapshot.ok || !snapshot.body || snapshot.headers.get("Content-Type")?.split(";", 1)[0] !== CLOUD_REFERENCE_BACKUP_MIME) {
    await snapshot.body?.cancel().catch(() => undefined);
    fail(snapshot.status === 413 ? "CLOUD_BACKUP_ARCHIVE_TOO_LARGE" : "CLOUD_PULL_UNAVAILABLE", "Cloud data pull failed");
  }
  const reader = snapshot.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CLOUD_ARCHIVE_BYTES) fail("CLOUD_BACKUP_ARCHIVE_TOO_LARGE", "Cloud snapshot is too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  let envelope: unknown;
  try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { fail("INVALID_BACKUP_ARCHIVE", "Cloud snapshot is invalid JSON"); }
  if (!record(envelope) || envelope.format !== "zhiye-cloud-reference-backup" || envelope.version !== 1 || envelope.origin !== CLOUD_ORIGIN || !Array.isArray(envelope.resources)) {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud snapshot format is invalid");
  }

  const archive = parseCloudArchive(Buffer.from(JSON.stringify(envelope.archive)), true);
  if (archive.assets.some(({ mime }) => !PULL_ASSET_TYPES.has(mime))) fail("INVALID_BACKUP_ARCHIVE", "Cloud asset type is unsupported");
  const files = [
    ...archive.assets.map((asset) => ({ ...asset, kind: "asset" })),
    ...(archive.paperData?.files ?? []).map((asset) => ({ ...asset, kind: "paper" })),
  ];
  const declarations = new Map(envelope.resources.filter(record).map((file) => [file.path, file]));
  const paths = files.map((file) => `/api/data-safety/resources/${file.kind}/${file.hash}`);
  const assets = new Set(archive.assets.map(({ hash }) => hash));
  if (files.length !== envelope.resources.length || new Set(files.map(({ hash }) => hash)).size !== files.length ||
    declarations.size !== files.length || files.some((file, i) => {
      const item = declarations.get(paths[i]);
      return !item || item.hash !== file.hash || item.kind !== file.kind || item.bytes !== file.bytes || item.mime !== file.mime;
    }) || archive.documents.some(({ markdown }) => [...markdown.matchAll(/zhiye:\/\/asset\/([a-f0-9]{64})/gu)].some((match) => !assets.has(match[1]!)))) {
    fail("INVALID_BACKUP_ARCHIVE", "Cloud media references do not match the snapshot");
  }
  const videos = new Set(archive.assets.filter(({ mime }) => mime === "video/mp4").map(({ hash }) => hash));
  const localFiles = files.filter(({ mime }) => mime !== "video/mp4");
  if (localFiles.reduce((total, file) => total + file.bytes, 0) > 2 * 1024 * 1024 * 1024) {
    fail("BACKUP_ARCHIVE_TOO_LARGE", "Cloud media exceeds the local backup budget");
  }
  // Desktop backups keep videos as links because the local asset table stores images.
  archive.assets = archive.assets.filter(({ mime }) => mime !== "video/mp4");
  for (const document of archive.documents) {
    document.markdown = document.markdown.replace(/(!?)(\[[^\]\r\n]*\]\()zhiye:\/\/asset\/([a-f0-9]{64})(?=[)\s])/gu,
      (match, _image: string, label: string, hash: string) => videos.has(hash) ? `${label}${CLOUD_ORIGIN}/api/data-safety/resources/asset/${hash}` : match);
  }

  const temporaryDataDir = mkdtempSync(join(tmpdir(), "zhiye-cloud-pull-"));
  let staged: KnowledgeDatabase | undefined;
  try {
    staged = new KnowledgeDatabase(temporaryDataDir);
    for (const file of localFiles) {
      const response = await get(`/api/data-safety/resources/${file.kind}/${file.hash}`);
      if (!response.ok || !response.body || (snapshot.headers.has("X-Zhiye-Data-Epoch") &&
        snapshot.headers.get("X-Zhiye-Data-Epoch") !== response.headers.get("X-Zhiye-Data-Epoch"))) {
        await response.body?.cancel().catch(() => undefined);
        fail("BACKUP_RESOURCE_UNAVAILABLE", "A cloud resource was removed or the cloud library changed");
      }
      const hash = createHash("sha256");
      let bytes = 0;
      const prefix = Buffer.alloc(4096);
      let prefixLength = 0;
      const validate = new Transform({ transform(chunk: Buffer, _encoding, next) {
        bytes += chunk.length;
        if (bytes > file.bytes) return next(new BackupError("INVALID_BACKUP_ARCHIVE", "Cloud resource exceeds declared size"));
        if (prefixLength < prefix.length) prefixLength += chunk.copy(prefix, prefixLength);
        hash.update(chunk);
        next(null, chunk);
      } });
      const filename = staged.assetFilePath(file.hash);
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>), validate,
        createWriteStream(filename, { mode: 0o600, flags: "wx" }), { signal });
      if (bytes !== file.bytes || hash.digest("hex") !== file.hash) fail("INVALID_BACKUP_ARCHIVE", "Cloud resource checksum does not match");
      const signature = prefix.subarray(0, prefixLength);
      const validMime = file.kind === "paper" ? signature.subarray(0, 5).toString("ascii") === "%PDF-"
        : detectImageMime(signature) === file.mime;
      if (!validMime) fail("INVALID_BACKUP_ARCHIVE", "Cloud resource does not match its media type");
      if (archive.home.covers.some((cover) => cover.hash === file.hash)) {
        try { validateCover(readFileSync(filename)); }
        catch { fail("INVALID_BACKUP_ARCHIVE", "Cloud backup cover image is invalid"); }
      }
    }
    signal.throwIfAborted();
    ingest(staged, archive);
    ingestAssets(staged, archive);
    const record = verifiedRecord(await createBackup({ dataDir: temporaryDataDir, backupRoot, database: staged.sql, reason: "manual" }));
    db.upsertBackupRecord(record);
    return record;
  } finally {
    staged?.close();
    rmSync(temporaryDataDir, { recursive: true, force: true });
  }
}
