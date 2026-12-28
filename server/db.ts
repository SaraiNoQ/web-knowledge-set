import { DOCUMENT_HISTORY_PAGE_SIZE, historyPage, type HistoryEntry } from "../shared/document-history.js";
import { parseHomeSnapshot, homeRestoreStatements } from "../shared/home.js";
import { HOME_SCHEMA, HOME_SKIN_MIGRATION } from "../shared/home.js";
import type { ImportPayload, PreparedImportItem } from "../shared/types.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { escapeLike, paperPageTextSql, paperTextMatch, searchExcerptSql, searchMatches, searchTerms } from "../shared/search.js";
import { READING_DATA_SCHEMA } from "../shared/reading-data.js";
import { STUDY_SCHEMA } from "../shared/study-store.js";
import { CONNECTION_EVIDENCE_SCHEMA } from "../shared/related.js";
import { SEMANTIC_ANN_SCHEMA, annInsert } from "../shared/semantic-ann.js";
import { parseReadingSnapshot, insertAnnotationSql, annotationValues, insertConnectionSql, connectionValues } from "../shared/reading-snapshot.js";
import { parseStudySnapshot } from "../shared/study-snapshot.js";
import { applyPortableStudyData, readPortableStudyData } from "./study-portable.js";

import type {
  AppearanceSettings,
  AssetMimeType,
  AssetSettings,
  AssetStatus,
  BackupRecord,
  BackupSettings,
  BrowserExtensionKind,
  BrowserExtensionPairing,
  BatchDocumentAction,
  BatchDocumentsResponse,
  CaptureErrorCode,
  CaptureHistoryItem,
  CaptureMode,
  CaptureStatus,
  DatabaseHealth,
  DocumentCollection,
  DocumentFilters,
  DocumentListResponse,
  DocumentDraft,
  DocumentRevision,
  DocumentSummary,
  DocumentAsset,
  DerivedResult,
  DerivedResultListResponse,
  DerivedResultType,
  DerivedResultUsage,
  KnowledgeDocument,
  KnowledgeCollection,
  KnowledgeFolder,
  LibraryItemKind,
  KnowledgeMapNode,
  KnowledgeTag,
  ImportApplyResult,
  ImportKind,
  ImportPreview,
  ImportStrategy,
  LlmEndpointKind,
  LlmSettings,
  OnboardingState,
  PaperBlock,
  PaperDocument,
  PaperExtractionTask,
  PaperPage,
  PaperStatus,
  PaperSummary,
  RecentFilter,
  SaveDerivedResultInput,
  SemanticSettings,
  SemanticSettingsInput,
  SemanticVectorEntry,
  TagMutationResponse,
} from "../shared/types.js";
import { TRANSLATION_LANGUAGES } from "../shared/types.js";
import { PAPER_MAX_PAGES } from "../shared/paper.js";
import type { SemanticChunk, SemanticSourceSection } from "../shared/semantic.js";
import {
  extractSemanticMarkdown,
  estimateSemanticChunkCount,
  isRetryableSemanticError,
  SEMANTIC_FORMAT_VERSION,
  SEMANTIC_MAX_ATTEMPTS,
  SEMANTIC_RETRY_DELAYS_MS,
} from "../shared/semantic.js";

const PAGE_SIZE = 30;
const SEMANTIC_SOURCE_CURRENT = "EXISTS (SELECT 1 FROM documents d LEFT JOIN papers p ON p.id = d.id " +
  "WHERE d.id = ? AND d.revision = ? AND d.deleted_at IS NULL AND d.status = 'ready' AND " +
  "((d.kind = 'article' AND ? IS NULL) OR (d.kind = 'paper' AND p.status = 'ready' AND p.extraction_id = ?)))";

interface StoredLlmSettings {
  enabled: boolean;
  target: LlmEndpointKind;
  remote: { endpointUrl: string; model: string };
  local: { endpointUrl: string; model: string; trusted: boolean };
}

const defaultLlmSettings: StoredLlmSettings = {
  enabled: false,
  target: "remote",
  remote: { endpointUrl: "", model: "" },
  local: { endpointUrl: "", model: "", trusted: false },
};

interface StoredBrowserExtensionPairing extends BrowserExtensionPairing {
  tokenHash: string;
}

function parseBrowserExtensionPairings(value: string): StoredBrowserExtensionPairing[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length > 20 || parsed.some((item) => {
    if (!item || typeof item !== "object") return true;
    const value = item as Partial<StoredBrowserExtensionPairing>;
    return typeof value.id !== "string" || !/^[0-9a-f-]{36}$/u.test(value.id) ||
      (value.browser !== "chrome" && value.browser !== "firefox") ||
      typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.tokenHash !== "string" || !/^[0-9a-f]{64}$/u.test(value.tokenHash);
  })) throw new Error("Stored browser extension pairings are invalid");
  return parsed as StoredBrowserExtensionPairing[];
}

function parseLlmSettings(value: string): StoredLlmSettings {
  const parsed = JSON.parse(value) as Partial<StoredLlmSettings>;
  if (
    typeof parsed.enabled !== "boolean" ||
    (parsed.target !== "remote" && parsed.target !== "local") ||
    !parsed.remote || typeof parsed.remote.endpointUrl !== "string" || typeof parsed.remote.model !== "string" ||
    !parsed.local || typeof parsed.local.endpointUrl !== "string" || typeof parsed.local.model !== "string" ||
    typeof parsed.local.trusted !== "boolean"
  ) throw new Error("Stored LLM settings are invalid");
  return parsed as StoredLlmSettings;
}

const migrations = [
  `
  CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    source_url TEXT NOT NULL UNIQUE,
    canonical_url TEXT,
    title TEXT NOT NULL,
    author TEXT,
    published_at TEXT,
    markdown TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('queued', 'fetching', 'extracting', 'ready', 'failed')),
    warning TEXT,
    error_code TEXT,
    error_message TEXT,
    capture_mode TEXT CHECK (capture_mode IS NULL OR capture_mode IN ('http', 'browser')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE captures (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    job_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('fetching', 'extracting', 'ready', 'failed')),
    mode TEXT CHECK (mode IS NULL OR mode IN ('http', 'browser')),
    http_status INTEGER,
    snapshot_path TEXT,
    warning TEXT,
    error_code TEXT,
    error_message TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE capture_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX capture_jobs_one_active
    ON capture_jobs(document_id)
    WHERE status IN ('queued', 'running');
  CREATE INDEX capture_jobs_next ON capture_jobs(status, available_at, id);
  CREATE INDEX captures_document ON captures(document_id, started_at DESC);

  CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE
  );

  CREATE TABLE document_tags (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (document_id, tag_id)
  );
  CREATE INDEX document_tags_tag ON document_tags(tag_id, document_id);

  CREATE VIRTUAL TABLE documents_fts USING fts5(
    title,
    markdown,
    content='documents',
    content_rowid='rowid',
    tokenize='unicode61'
  );

  CREATE TRIGGER documents_fts_insert AFTER INSERT ON documents BEGIN
    INSERT INTO documents_fts(rowid, title, markdown)
    VALUES (new.rowid, new.title, new.markdown);
  END;
  CREATE TRIGGER documents_fts_delete AFTER DELETE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, markdown)
    VALUES ('delete', old.rowid, old.title, old.markdown);
  END;
  CREATE TRIGGER documents_fts_update AFTER UPDATE OF title, markdown ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, markdown)
    VALUES ('delete', old.rowid, old.title, old.markdown);
    INSERT INTO documents_fts(rowid, title, markdown)
    VALUES (new.rowid, new.title, new.markdown);
  END;
  `,
  `
  ALTER TABLE documents ADD COLUMN title_edited INTEGER NOT NULL DEFAULT 0
    CHECK (title_edited IN (0, 1));
  ALTER TABLE documents ADD COLUMN markdown_edited INTEGER NOT NULL DEFAULT 0
    CHECK (markdown_edited IN (0, 1));

  DROP TRIGGER documents_fts_insert;
  DROP TRIGGER documents_fts_delete;
  DROP TRIGGER documents_fts_update;
  DROP TABLE documents_fts;

  CREATE VIRTUAL TABLE documents_fts USING fts5(
    title,
    markdown,
    source_url,
    content='documents',
    content_rowid='rowid',
    tokenize='trigram'
  );
  INSERT INTO documents_fts(rowid, title, markdown, source_url)
    SELECT rowid, title, markdown, source_url FROM documents;

  CREATE TRIGGER documents_fts_insert AFTER INSERT ON documents BEGIN
    INSERT INTO documents_fts(rowid, title, markdown, source_url)
    VALUES (new.rowid, new.title, new.markdown, new.source_url);
  END;
  CREATE TRIGGER documents_fts_delete AFTER DELETE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, markdown, source_url)
    VALUES ('delete', old.rowid, old.title, old.markdown, old.source_url);
  END;
  CREATE TRIGGER documents_fts_update AFTER UPDATE OF title, markdown, source_url ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, markdown, source_url)
    VALUES ('delete', old.rowid, old.title, old.markdown, old.source_url);
    INSERT INTO documents_fts(rowid, title, markdown, source_url)
    VALUES (new.rowid, new.title, new.markdown, new.source_url);
  END;
  `,
  `
  ALTER TABLE documents ADD COLUMN final_url TEXT;
  ALTER TABLE captures ADD COLUMN request_url TEXT;
  ALTER TABLE captures ADD COLUMN final_url TEXT;
  ALTER TABLE captures ADD COLUMN extracted_title TEXT;
  ALTER TABLE captures ADD COLUMN extracted_author TEXT;
  ALTER TABLE captures ADD COLUMN extracted_published_at TEXT;
  ALTER TABLE captures ADD COLUMN extracted_canonical_url TEXT;
  ALTER TABLE captures ADD COLUMN extracted_markdown TEXT;

  UPDATE captures SET request_url = (
    SELECT source_url FROM documents WHERE documents.id = captures.document_id
  ) WHERE request_url IS NULL;
  `,
  `
  ALTER TABLE documents ADD COLUMN deleted_at TEXT;
  CREATE INDEX documents_deleted_updated ON documents(deleted_at, updated_at DESC);

  CREATE TABLE document_revisions (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (document_id, revision)
  );
  CREATE INDEX document_revisions_document
    ON document_revisions(document_id, revision DESC);

  INSERT INTO document_revisions(document_id, revision, title, markdown, tags_json, created_at)
  SELECT d.id, d.revision, d.title, d.markdown,
         COALESCE((
           SELECT json_group_array(name) FROM (
             SELECT t.name AS name FROM tags t
             JOIN document_tags dt ON dt.tag_id = t.id
             WHERE dt.document_id = d.id
             ORDER BY lower(t.name), t.name
           )
         ), '[]'),
         d.updated_at
  FROM documents d;
  `,
  `
  CREATE TABLE file_deletions (
    path TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE document_drafts (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    draft_revision INTEGER NOT NULL CHECK (draft_revision >= 1),
    base_revision INTEGER NOT NULL CHECK (base_revision >= 1),
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE backup_records (
    id TEXT PRIMARY KEY,
    directory_name TEXT UNIQUE,
    reason TEXT NOT NULL CHECK (reason IN ('manual', 'automatic', 'pre-migration', 'pre-restore')),
    status TEXT NOT NULL CHECK (status IN ('creating', 'verified', 'failed', 'invalid', 'missing')),
    created_at TEXT NOT NULL,
    finished_at TEXT,
    verified_at TEXT,
    total_bytes INTEGER CHECK (total_bytes IS NULL OR total_bytes >= 0),
    schema_version INTEGER CHECK (schema_version IS NULL OR schema_version >= 1),
    error_code TEXT,
    error_message TEXT
  );
  CREATE INDEX backup_records_created ON backup_records(created_at DESC, id DESC);

  CREATE TABLE backup_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    automatic_retention_count INTEGER NOT NULL DEFAULT 7
      CHECK (automatic_retention_count BETWEEN 1 AND 100)
  );
  INSERT INTO backup_settings(id, automatic_retention_count) VALUES (1, 7);
  `,
  `
  ALTER TABLE captures ADD COLUMN extractor_version TEXT;
  `,
  `
  CREATE TABLE assets (
    hash TEXT PRIMARY KEY
      CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
    mime TEXT NOT NULL
      CHECK (mime IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif')),
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    created_at TEXT NOT NULL
  );

  CREATE TABLE document_assets (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    source_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'fetching', 'ready', 'failed')),
    asset_hash TEXT REFERENCES assets(hash) ON DELETE RESTRICT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (document_id, source_url),
    CHECK ((status = 'ready' AND asset_hash IS NOT NULL) OR
           (status <> 'ready' AND asset_hash IS NULL))
  );
  CREATE INDEX document_assets_status ON document_assets(status, updated_at);
  CREATE INDEX document_assets_hash ON document_assets(asset_hash)
    WHERE asset_hash IS NOT NULL;

  CREATE TABLE asset_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    max_asset_bytes INTEGER NOT NULL DEFAULT 10485760
      CHECK (max_asset_bytes BETWEEN 1 AND 10485760),
    max_assets_per_document INTEGER NOT NULL DEFAULT 100
      CHECK (max_assets_per_document BETWEEN 1 AND 100),
    max_document_asset_bytes INTEGER NOT NULL DEFAULT 104857600
      CHECK (max_document_asset_bytes BETWEEN 1 AND 104857600),
    concurrency INTEGER NOT NULL DEFAULT 3 CHECK (concurrency BETWEEN 1 AND 3)
  );
  INSERT INTO asset_settings(
    id, max_asset_bytes, max_assets_per_document, max_document_asset_bytes, concurrency
  ) VALUES (1, 10485760, 100, 104857600, 3);
  `,
  `
  ALTER TABLE documents ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0
    CHECK (favorite IN (0, 1));
  ALTER TABLE documents ADD COLUMN archived_at TEXT;
  ALTER TABLE documents ADD COLUMN source_note TEXT NOT NULL DEFAULT '';
  ALTER TABLE documents ADD COLUMN author_edited INTEGER NOT NULL DEFAULT 0
    CHECK (author_edited IN (0, 1));
  ALTER TABLE documents ADD COLUMN published_at_edited INTEGER NOT NULL DEFAULT 0
    CHECK (published_at_edited IN (0, 1));
  CREATE INDEX documents_archive_favorite_updated
    ON documents(deleted_at, archived_at, favorite, updated_at DESC);

  CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE document_collections (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    PRIMARY KEY (document_id, collection_id)
  );
  CREATE INDEX document_collections_collection
    ON document_collections(collection_id, document_id);
  `,
  `
  CREATE TABLE app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE import_batches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('urls', 'bookmarks', 'markdown')),
    status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'applied')),
    strategy TEXT CHECK (strategy IS NULL OR strategy IN ('skip', 'copy', 'update')),
    created_at TEXT NOT NULL,
    applied_at TEXT
  );

  CREATE TABLE import_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
    item_index INTEGER NOT NULL,
    label TEXT NOT NULL,
    source_url TEXT,
    preview_status TEXT NOT NULL CHECK (preview_status IN ('valid', 'duplicate', 'invalid')),
    existing_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    expected_revision INTEGER,
    warnings_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    payload_json TEXT NOT NULL,
    result_status TEXT CHECK (result_status IS NULL OR result_status IN ('created', 'updated', 'skipped', 'conflict', 'failed')),
    result_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    result_error TEXT,
    UNIQUE(batch_id, item_index)
  );
  CREATE INDEX import_items_batch ON import_items(batch_id, item_index);
  `,
  `
  ALTER TABLE import_items RENAME TO import_items_v12;
  ALTER TABLE import_batches RENAME TO import_batches_v12;
  DROP INDEX import_items_batch;

  CREATE TABLE import_batches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('urls', 'bookmarks', 'markdown', 'bundle')),
    status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'applied')),
    strategy TEXT CHECK (strategy IS NULL OR strategy IN ('skip', 'copy', 'update')),
    staging_path TEXT,
    asset_count INTEGER NOT NULL DEFAULT 0 CHECK (asset_count >= 0),
    created_at TEXT NOT NULL,
    applied_at TEXT
  );

  CREATE TABLE import_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
    item_index INTEGER NOT NULL,
    label TEXT NOT NULL,
    source_url TEXT,
    preview_status TEXT NOT NULL CHECK (preview_status IN ('valid', 'duplicate', 'invalid')),
    existing_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    expected_revision INTEGER,
    warnings_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    payload_json TEXT NOT NULL,
    result_status TEXT CHECK (result_status IS NULL OR result_status IN ('created', 'updated', 'skipped', 'conflict', 'failed')),
    result_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    result_error TEXT,
    UNIQUE(batch_id, item_index)
  );

  INSERT INTO import_batches(id, kind, status, strategy, created_at, applied_at)
    SELECT id, kind, status, strategy, created_at, applied_at FROM import_batches_v12;
  INSERT INTO import_items
    SELECT * FROM import_items_v12;
  DROP TABLE import_items_v12;
  DROP TABLE import_batches_v12;
  CREATE INDEX import_items_batch ON import_items(batch_id, item_index);
  `,
  `
  CREATE TABLE derived_results (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('summary', 'outline', 'keywords', 'tag-suggestions')),
    model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
    endpoint_id TEXT NOT NULL CHECK (length(endpoint_id) BETWEEN 1 AND 100),
    prompt_version TEXT NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 100),
    input_hash TEXT NOT NULL
      CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
    output TEXT NOT NULL CHECK (length(output) BETWEEN 1 AND 2097152),
    duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 86400000),
    usage_json TEXT CHECK (
      usage_json IS NULL OR (json_valid(usage_json) AND json_type(usage_json) = 'object')
    ),
    source_chars INTEGER NOT NULL CHECK (source_chars BETWEEN 1 AND 10485760),
    sent_chars INTEGER NOT NULL CHECK (sent_chars BETWEEN 1 AND source_chars),
    truncated INTEGER NOT NULL CHECK (
      (truncated = 0 AND sent_chars = source_chars) OR
      (truncated = 1 AND sent_chars < source_chars)
    ),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (
      pinned IN (0, 1) AND (pinned = 0 OR type = 'summary')
    ),
    created_at TEXT NOT NULL,
    UNIQUE(document_id, type, model, endpoint_id, prompt_version, input_hash)
  );
  CREATE INDEX derived_results_document_created
    ON derived_results(document_id, created_at DESC, id DESC);
  CREATE UNIQUE INDEX derived_results_one_pinned_summary
    ON derived_results(document_id) WHERE type = 'summary' AND pinned = 1;

  CREATE TRIGGER derived_results_immutable
  BEFORE UPDATE OF id, document_id, type, model, endpoint_id, prompt_version,
                   input_hash, output, duration_ms, usage_json, source_chars,
                   sent_chars, truncated, created_at
  ON derived_results BEGIN
    SELECT RAISE(ABORT, 'derived results are immutable');
  END;
  `,
  `
  DROP TRIGGER derived_results_immutable;
  DROP INDEX derived_results_one_pinned_summary;
  DROP INDEX derived_results_document_created;
  ALTER TABLE derived_results RENAME TO derived_results_v14;

  CREATE TABLE derived_results (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('summary', 'outline', 'keywords', 'tag-suggestions', 'translation')),
    model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
    endpoint_id TEXT NOT NULL CHECK (length(endpoint_id) BETWEEN 1 AND 100),
    prompt_version TEXT NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 100),
    input_hash TEXT NOT NULL
      CHECK (length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
    output TEXT NOT NULL CHECK (length(output) BETWEEN 1 AND 2097152),
    duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 86400000),
    usage_json TEXT CHECK (
      usage_json IS NULL OR (json_valid(usage_json) AND json_type(usage_json) = 'object')
    ),
    source_chars INTEGER NOT NULL CHECK (source_chars BETWEEN 1 AND 10485760),
    sent_chars INTEGER NOT NULL CHECK (sent_chars BETWEEN 1 AND source_chars),
    truncated INTEGER NOT NULL CHECK (
      (truncated = 0 AND sent_chars = source_chars) OR
      (truncated = 1 AND sent_chars < source_chars)
    ),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (
      pinned IN (0, 1) AND (pinned = 0 OR type = 'summary')
    ),
    created_at TEXT NOT NULL,
    UNIQUE(document_id, type, model, endpoint_id, prompt_version, input_hash)
  );
  INSERT INTO derived_results SELECT * FROM derived_results_v14;
  DROP TABLE derived_results_v14;
  CREATE INDEX derived_results_document_created
    ON derived_results(document_id, created_at DESC, id DESC);
  CREATE UNIQUE INDEX derived_results_one_pinned_summary
    ON derived_results(document_id) WHERE type = 'summary' AND pinned = 1;
  CREATE TRIGGER derived_results_immutable
  BEFORE UPDATE OF id, document_id, type, model, endpoint_id, prompt_version,
                   input_hash, output, duration_ms, usage_json, source_chars,
                   sent_chars, truncated, created_at
  ON derived_results BEGIN
    SELECT RAISE(ABORT, 'derived results are immutable');
  END;
  `,
  `
  CREATE TABLE folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  ALTER TABLE documents ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
  CREATE INDEX documents_folder_updated
    ON documents(folder_id, deleted_at, updated_at DESC, id);
  `,
  `
  ALTER TABLE documents ADD COLUMN kind TEXT NOT NULL DEFAULT 'article'
    CHECK (kind IN ('article', 'paper'));

  CREATE TABLE paper_files (
    hash TEXT PRIMARY KEY
      CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
    mime TEXT NOT NULL CHECK (mime = 'application/pdf'),
    bytes INTEGER NOT NULL CHECK (bytes > 0),
    created_at TEXT NOT NULL
  );

  CREATE TABLE papers (
    id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('url', 'pdf')),
    source_url TEXT,
    original_file_name TEXT,
    source_hash TEXT NOT NULL REFERENCES paper_files(hash) ON DELETE RESTRICT,
    page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 1 AND 1000),
    status TEXT NOT NULL CHECK (status IN ('queued', 'extracting', 'ready', 'failed')),
    extraction_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE paper_extractions (
    id TEXT PRIMARY KEY,
    paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
    model TEXT,
    endpoint_id TEXT,
    prompt_version TEXT,
    source_hash TEXT NOT NULL REFERENCES paper_files(hash) ON DELETE RESTRICT,
    page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 1 AND 1000),
    completed_pages INTEGER NOT NULL DEFAULT 0 CHECK (completed_pages >= 0),
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX paper_extractions_paper ON paper_extractions(paper_id, created_at DESC);

  CREATE TABLE paper_pages (
    paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    extraction_id TEXT NOT NULL REFERENCES paper_extractions(id) ON DELETE CASCADE,
    page_number INTEGER NOT NULL CHECK (page_number >= 1),
    original_json TEXT NOT NULL CHECK (json_valid(original_json)),
    translation_json TEXT NOT NULL CHECK (json_valid(translation_json)),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (extraction_id, page_number)
  );
  CREATE INDEX paper_pages_current ON paper_pages(paper_id, page_number);

  CREATE TABLE paper_assets (
    paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    extraction_id TEXT NOT NULL REFERENCES paper_extractions(id) ON DELETE CASCADE,
    page_number INTEGER NOT NULL,
    block_id TEXT NOT NULL,
    asset_hash TEXT NOT NULL REFERENCES assets(hash) ON DELETE RESTRICT,
    PRIMARY KEY (extraction_id, page_number, block_id, asset_hash)
  );
  `,
  `
  ALTER TABLE paper_extractions ADD COLUMN content_mode TEXT
    CHECK (content_mode IS NULL OR content_mode IN ('pdf', 'image'));
  `,
  `
  CREATE TABLE semantic_indexes (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    source_hash TEXT NOT NULL CHECK (length(source_hash) = 64),
    model TEXT NOT NULL,
    format_version TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'indexing', 'ready', 'failed')),
    chunk_total INTEGER NOT NULL DEFAULT 0 CHECK (chunk_total >= 0),
    chunk_done INTEGER NOT NULL DEFAULT 0 CHECK (chunk_done >= 0 AND chunk_done <= chunk_total),
    vector_json TEXT CHECK (vector_json IS NULL OR json_valid(vector_json)),
    lease_token TEXT,
    lease_until INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    error_code TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX semantic_indexes_state ON semantic_indexes(state, updated_at, document_id);

  CREATE TABLE semantic_chunks (
    document_id TEXT NOT NULL REFERENCES semantic_indexes(document_id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    page_number INTEGER CHECK (page_number IS NULL OR page_number >= 1),
    start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
    end_offset INTEGER NOT NULL CHECK (end_offset >= start_offset),
    text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
    vector_json TEXT NOT NULL CHECK (json_valid(vector_json)),
    PRIMARY KEY (document_id, chunk_index)
  );
  `,
  READING_DATA_SCHEMA,
  STUDY_SCHEMA + CONNECTION_EVIDENCE_SCHEMA,
  SEMANTIC_ANN_SCHEMA,
  HOME_SCHEMA,
  HOME_SKIN_MIGRATION,
];

export const CURRENT_SCHEMA_VERSION = migrations.length;

export type DatabaseSchemaStatus = "empty" | "pending" | "current" | "future" | "non-contiguous";

export interface DatabaseSchemaInspection {
  status: DatabaseSchemaStatus;
  currentVersion: number;
  supportedVersion: number;
  appliedVersions: number[];
  pendingVersions: number[];
}

export class DatabaseSchemaError extends Error {
  readonly code: "FUTURE_SCHEMA" | "NON_CONTIGUOUS_MIGRATIONS";
  readonly inspection: DatabaseSchemaInspection;

  constructor(inspection: DatabaseSchemaInspection) {
    const future = inspection.status === "future";
    super(future ? "Database schema is newer than this application" : "Database migrations are non-contiguous");
    this.name = "DatabaseSchemaError";
    this.code = future ? "FUTURE_SCHEMA" : "NON_CONTIGUOUS_MIGRATIONS";
    this.inspection = inspection;
  }
}

interface DocumentRow {
  id: string;
  kind: "article" | "paper";
  source_url: string;
  final_url: string | null;
  canonical_url: string | null;
  title: string;
  author: string | null;
  published_at: string | null;
  markdown: string;
  status: CaptureStatus;
  warning: string | null;
  error_code: CaptureErrorCode | null;
  error_message: string | null;
  capture_mode: CaptureMode | null;
  favorite: number;
  archived_at: string | null;
  source_note: string;
  folder_id: string | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface PaperRow {
  id: string;
  kind: "paper";
  source_url: string;
  title: string;
  author: string | null;
  folder_id: string | null;
  favorite: number;
  archived_at: string | null;
  revision: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  source_kind: "url" | "pdf";
  paper_source_url: string | null;
  original_file_name: string | null;
  source_hash: string;
  page_count: number | null;
  paper_status: PaperStatus;
  extraction_id: string | null;
  paper_error_code: string | null;
  paper_error_message: string | null;
}

interface PaperPageRow {
  paper_id: string;
  extraction_id: string;
  page_number: number;
  original_json: string;
  translation_json: string;
  revision: number;
  document_revision: number;
}

interface PaperExtractionRow {
  id: string;
  paper_id: string;
  status: PaperExtractionTask["status"];
  content_mode: string | null;
  model: string | null;
  endpoint_id: string | null;
  prompt_version: string | null;
  source_hash: string;
  page_count: number | null;
  completed_pages: number;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  finished_at: string | null;
}

interface CollectionRow {
  id: string;
  name: string;
  document_count: number;
  created_at: string;
  updated_at: string;
}

interface FolderRow {
  id: string;
  name: string;
  document_count: number;
  created_at: string;
  updated_at: string;
}

interface TagRow {
  name: string;
  document_count: number;
}

interface DocumentDraftRow {
  document_id: string;
  draft_revision: number;
  base_revision: number;
  title: string;
  markdown: string;
  tags_json: string;
  deleted: number;
  updated_at: string;
}

interface BackupRecordRow {
  id: string;
  directory_name: string | null;
  reason: BackupRecord["reason"];
  status: BackupRecord["status"];
  created_at: string;
  finished_at: string | null;
  verified_at: string | null;
  total_bytes: number | null;
  schema_version: number | null;
  error_code: string | null;
  error_message: string | null;
}

interface CaptureRow {
  id: string;
  document_id: string;
  status: Exclude<CaptureStatus, "queued">;
  mode: CaptureMode | null;
  http_status: number | null;
  snapshot_path: string | null;
  warning: string | null;
  error_code: CaptureErrorCode | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
  request_url: string | null;
  final_url: string | null;
  extractor_version: string | null;
}

interface DocumentAssetRow {
  document_id: string;
  source_url: string;
  status: AssetStatus;
  asset_hash: string | null;
  mime: AssetMimeType | null;
  bytes: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

interface DerivedResultRow {
  id: string;
  document_id: string;
  type: DerivedResultType;
  model: string;
  endpoint_id: string;
  prompt_version: string;
  input_hash: string;
  output: string;
  duration_ms: number;
  usage_json: string | null;
  source_chars: number;
  sent_chars: number;
  truncated: number;
  pinned: number;
  created_at: string;
}

export interface CaptureJob {
  id: number;
  captureId: string;
  documentId: string;
  url: string;
}

export interface CaptureResult {
  extractorVersion?: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  finalUrl: string;
  canonicalUrl: string | null;
  markdown: string;
  mode: CaptureMode;
  warning: string | null;
  httpStatus: number | null;
}

export interface DocumentPatch {
  title?: string;
  markdown?: string;
  tags?: string[];
  author?: string | null;
  publishedAt?: string | null;
  sourceNote?: string;
  favorite?: boolean;
  archived?: boolean;
  collectionIds?: string[];
  folderId?: string | null;
}

export type { ImportPayload, PreparedImportItem } from "../shared/types.js";


interface ImportBatchRow {
  id: string;
  kind: ImportKind;
  status: "preview" | "applied";
  strategy: ImportStrategy | null;
  staging_path: string | null;
  asset_count: number;
  created_at: string;
}

interface ImportItemRow {
  id: string;
  item_index: number;
  label: string;
  source_url: string | null;
  preview_status: "valid" | "duplicate" | "invalid";
  existing_document_id: string | null;
  expected_revision: number | null;
  warnings_json: string;
  error: string | null;
  payload_json: string;
  result_status: "created" | "updated" | "skipped" | "conflict" | "failed" | null;
  result_document_id: string | null;
  result_error: string | null;
}

export type ListFilters = DocumentFilters;

const derivedResultTypes = new Set<DerivedResultType>([
  "summary",
  "outline",
  "keywords",
  "tag-suggestions",
  "translation",
]);

export function derivedTargetLanguage(type: DerivedResultType, promptVersion: string) {
  if (type !== "translation") return null;
  const match = /^(?:translation-v1-p40000|translation-v2-b40000-p12000):(.+)$/u.exec(promptVersion);
  const language = match?.[1] ?? "";
  return Object.hasOwn(TRANSLATION_LANGUAGES, language)
    ? language as keyof typeof TRANSLATION_LANGUAGES
    : null;
}

function now() {
  return new Date().toISOString();
}

export function derivedInputHash(title: string, markdown: string) {
  return createHash("sha256")
    .update("zhiye-derived-input-v1\0", "utf8")
    .update(JSON.stringify([title, markdown]), "utf8")
    .digest("hex");
}

function validDerivedUsage(value: unknown): value is DerivedResultUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(["inputTokens", "outputTokens", "totalTokens"]);
  return keys.length > 0 && keys.every((key) => allowed.has(key)) &&
    Object.values(value).every((item) => Number.isSafeInteger(item) && (item as number) >= 0);
}

function parseDerivedUsage(value: string | null) {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return validDerivedUsage(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizedDerivedResult(input: SaveDerivedResultInput) {
  if (!derivedResultTypes.has(input.type)) throw new RangeError("Derived result type is invalid");
  const model = input.model.trim();
  const endpointId = input.endpointId.trim();
  const promptVersion = input.promptVersion.trim();
  if (!model || model.length > 200) throw new RangeError("Derived result model must be 1 to 200 characters");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/u.test(endpointId)) {
    throw new RangeError("Derived result endpoint ID must be a non-secret identifier, not a URL");
  }
  if (!promptVersion || promptVersion.length > 100) throw new RangeError("Derived result prompt version must be 1 to 100 characters");
  if (input.type === "translation" && !derivedTargetLanguage(input.type, promptVersion)) {
    throw new RangeError("Translation prompt version must include a supported target language");
  }
  if (!/^[a-f0-9]{64}$/u.test(input.inputHash)) throw new RangeError("Derived result input hash must be lowercase SHA-256");
  if (!input.output.trim() || Buffer.byteLength(input.output, "utf8") > 2 * 1024 * 1024) {
    throw new RangeError("Derived result output must be non-empty and no larger than 2 MiB");
  }
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0 || input.durationMs > 86_400_000) {
    throw new RangeError("Derived result duration must be an integer from 0 to 86400000 milliseconds");
  }
  if (!Number.isSafeInteger(input.sourceChars) || input.sourceChars < 1 || input.sourceChars > 10_485_760) {
    throw new RangeError("Derived result source character count is invalid");
  }
  if (!Number.isSafeInteger(input.sentChars) || input.sentChars < 1 || input.sentChars > input.sourceChars) {
    throw new RangeError("Derived result sent character count is invalid");
  }
  if (typeof input.truncated !== "boolean" || input.truncated !== (input.sentChars < input.sourceChars)) {
    throw new RangeError("Derived result truncation flag must match its coverage");
  }
  let usageJson: string | null = null;
  if (input.usage !== undefined && input.usage !== null) {
    if (!validDerivedUsage(input.usage)) {
      throw new RangeError("Derived result usage contains unknown or no fields");
    }
    usageJson = JSON.stringify(input.usage);
  }
  return { ...input, model, endpointId, promptVersion, usageJson };
}

function durationMs(startedAt: string, finishedAt: string | null) {
  if (!finishedAt) return null;
  const duration = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) ? Math.max(0, duration) : null;
}

function transaction<T>(sql: DatabaseSync, work: () => T): T {
  sql.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    sql.exec("COMMIT");
    return result;
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

function emptySchemaInspection(status: "empty" | "non-contiguous" = "empty"): DatabaseSchemaInspection {
  return {
    status,
    currentVersion: 0,
    supportedVersion: CURRENT_SCHEMA_VERSION,
    appliedVersions: [],
    pendingVersions: status === "empty" ? Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1) : [],
  };
}

function inspectSchema(sql: DatabaseSync): DatabaseSchemaInspection {
  const migrationTable = sql
    .prepare("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'")
    .get() as { found: number } | undefined;
  if (!migrationTable) {
    const row = sql
      .prepare("SELECT count(*) AS total FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
      .get() as { total: number };
    return emptySchemaInspection(Number(row.total) === 0 ? "empty" : "non-contiguous");
  }

  const rawVersions = (
    sql.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: unknown }>
  ).map(({ version }) => version);
  const appliedVersions = rawVersions.filter(
    (version): version is number => typeof version === "number" && Number.isSafeInteger(version),
  );
  const otherTables = sql
    .prepare(
      `SELECT count(*) AS total FROM sqlite_schema
       WHERE name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'`,
    )
    .get() as { total: number };
  if (!rawVersions.length) {
    return Number(otherTables.total) === 0 ? emptySchemaInspection() : emptySchemaInspection("non-contiguous");
  }

  const currentVersion = appliedVersions.at(-1) ?? 0;
  const contiguous =
    appliedVersions.length === rawVersions.length &&
    appliedVersions.every((version, index) => version === index + 1);
  const status: DatabaseSchemaStatus = !contiguous
    ? "non-contiguous"
    : currentVersion > CURRENT_SCHEMA_VERSION
      ? "future"
      : currentVersion === CURRENT_SCHEMA_VERSION
        ? "current"
        : "pending";
  return {
    status,
    currentVersion,
    supportedVersion: CURRENT_SCHEMA_VERSION,
    appliedVersions,
    pendingVersions:
      status === "pending"
        ? Array.from({ length: CURRENT_SCHEMA_VERSION - currentVersion }, (_, index) => currentVersion + index + 1)
        : [],
  };
}

function applyMigrations(sql: DatabaseSync) {
  const inspection = inspectSchema(sql);
  assertMigratable(inspection);
  if (inspection.status === "current") return inspection;

  transaction(sql, () => {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    for (const version of inspection.pendingVersions) {
      sql.exec(migrations[version - 1]!);
      sql.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(version, now());
    }
  });
  return inspectSchema(sql);
}

function assertMigratable(inspection: DatabaseSchemaInspection) {
  if (inspection.status === "future" || inspection.status === "non-contiguous") {
    throw new DatabaseSchemaError(inspection);
  }
}

function databaseFile(dataDir: string) {
  return join(dataDir, "zhiye.sqlite3");
}

function regularFileExists(path: string) {
  try {
    if (!lstatSync(path).isFile()) throw new Error("Database path must be a regular file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertDatabaseFile(path: string) {
  const exists = regularFileExists(path);
  for (const suffix of ["-wal", "-shm"]) regularFileExists(`${path}${suffix}`);
  return exists;
}

function syncDirectory(path: string) {
  if (process.platform === "win32" && process.env.KB_DESKTOP === "1") return;
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function secureStorageDirectory(path: string) {
  let created = false;
  try {
    if (!lstatSync(path).isDirectory()) throw new Error("Storage path must be a real directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    created = true;
    if (!lstatSync(path).isDirectory()) throw new Error("Storage path must be a real directory");
  }
  chmodSync(path, 0o700);
  syncDirectory(path);
  if (created) syncDirectory(dirname(path));
}

function cleanupAssetTemporaries(path: string) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isFile() && /^\.asset-[a-f0-9-]{36}\.tmp$/u.test(entry.name)) unlinkSync(join(path, entry.name));
  }
  syncDirectory(path);
}

function configureDatabase(sql: DatabaseSync) {
  sql.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
}

function secureDatabaseFiles(path: string) {
  if (!assertDatabaseFile(path)) throw new Error("Database file is missing");
  chmodSync(path, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${path}${suffix}`;
    if (regularFileExists(sidecar)) chmodSync(sidecar, 0o600);
  }
}

function assertBackupDirectoryName(name: string) {
  if (
    name !== basename(name) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/u.test(name)
  ) {
    throw new RangeError("Backup directory name must be a safe basename");
  }
}

function assertRetentionCount(count: number) {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new RangeError("Automatic backup retention must be an integer from 1 to 100");
  }
}

export function inspectDatabaseSchema(dataDir: string): DatabaseSchemaInspection {
  const path = databaseFile(dataDir);
  if (!assertDatabaseFile(path)) return emptySchemaInspection();
  const sql = new DatabaseSync(path, { readOnly: true });
  try {
    sql.exec("PRAGMA query_only = ON");
    return inspectSchema(sql);
  } finally {
    sql.close();
  }
}

export function migrateDatabase(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  assertMigratable(inspectDatabaseSchema(dataDir));
  const path = databaseFile(dataDir);
  assertDatabaseFile(path);
  const sql = new DatabaseSync(path);
  try {
    secureDatabaseFiles(path);
    configureDatabase(sql);
    const inspection = applyMigrations(sql);
    secureDatabaseFiles(path);
    return inspection;
  } finally {
    sql.close();
  }
}

export class KnowledgeDatabase {
  readonly dataDir: string;
  readonly snapshotsDir: string;
  readonly assetsDir: string;
  readonly importStagingDir: string;
  readonly sql: DatabaseSync;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.snapshotsDir = join(dataDir, "snapshots");
    this.assetsDir = join(dataDir, "assets");
    this.importStagingDir = join(dataDir, "import-staging");
    secureStorageDirectory(this.snapshotsDir);
    secureStorageDirectory(this.assetsDir);
    secureStorageDirectory(this.importStagingDir);
    cleanupAssetTemporaries(this.assetsDir);
    const databasePath = databaseFile(dataDir);
    assertMigratable(inspectDatabaseSchema(dataDir));
    assertDatabaseFile(databasePath);
    this.sql = new DatabaseSync(databasePath);
    try {
      secureDatabaseFiles(databasePath);
      configureDatabase(this.sql);
      applyMigrations(this.sql);
      secureDatabaseFiles(databasePath);
      this.processPendingFileDeletions();
      this.cleanupUnreferencedAssets();
      this.recoverInterruptedJobs();
      this.cleanupExpiredImports();
      this.cleanupOrphanImportStaging();
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  private recoverInterruptedJobs() {
    const timestamp = now();
    transaction(this.sql, () => {
      this.sql
        .prepare(
          `UPDATE captures
           SET status = 'failed', error_code = 'INTERNAL_ERROR',
               error_message = 'Capture interrupted by application restart', finished_at = ?
           WHERE status IN ('fetching', 'extracting')`,
        )
        .run(timestamp);
      this.sql
        .prepare(
          `UPDATE capture_jobs
           SET status = 'queued', available_at = ?, updated_at = ?,
               last_error = 'Interrupted by application restart'
           WHERE status = 'running'`,
        )
        .run(timestamp, timestamp);
      this.sql
        .prepare(
          `UPDATE documents SET status = 'queued', updated_at = ?
           WHERE status IN ('fetching', 'extracting')`,
        )
        .run(timestamp);
      this.sql
        .prepare(
          `UPDATE document_assets
           SET status = 'failed', asset_hash = NULL, error_code = 'INTERRUPTED',
               error_message = 'Asset caching interrupted by application restart', updated_at = ?
           WHERE status IN ('queued', 'fetching')`,
        )
        .run(timestamp);
    });
  }

  close() {
    this.sql.close();
  }

  private cleanupExpiredImports() {
    const rows = this.sql.prepare("SELECT id, staging_path FROM import_batches WHERE created_at < ?")
      .all(new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString()) as Array<{ id: string; staging_path: string | null }>;
    for (const row of rows) {
      if (row.staging_path) this.removeImportStaging(row.staging_path);
      this.sql.prepare("DELETE FROM import_batches WHERE id = ?").run(row.id);
    }
  }

  private cleanupOrphanImportStaging() {
    const referenced = new Set(
      (this.sql.prepare("SELECT staging_path FROM import_batches WHERE staging_path IS NOT NULL").all() as Array<{ staging_path: string }>)
        .map(({ staging_path }) => staging_path),
    );
    for (const entry of readdirSync(this.importStagingDir, { withFileTypes: true })) {
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(entry.name) || !entry.isDirectory()) {
        throw new Error(`Unsafe import staging entry: ${entry.name}`);
      }
      if (!referenced.has(entry.name)) rmSync(join(this.importStagingDir, entry.name), { recursive: true });
    }
    syncDirectory(this.importStagingDir);
  }

  createImportStaging() {
    const name = randomUUID();
    mkdirSync(join(this.importStagingDir, name), { mode: 0o700 });
    syncDirectory(this.importStagingDir);
    return name;
  }

  importStagingPath(name: string) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(name) || name !== basename(name)) throw new Error("Invalid import staging path");
    const root = resolve(this.importStagingDir);
    if (!lstatSync(root).isDirectory()) throw new Error("Import staging root is unsafe");
    return join(root, name);
  }

  private removeImportStaging(name: string) {
    const path = this.importStagingPath(name);
    try {
      if (!lstatSync(path).isDirectory()) throw new Error("Import staging path is unsafe");
      rmSync(path, { recursive: true });
      syncDirectory(this.importStagingDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private storedSemanticSettings() {
    const row = this.sql.prepare("SELECT value, revision FROM app_settings WHERE key = 'semantic_settings'")
      .get() as { value: string; revision: number } | undefined;
    const stored = row ? JSON.parse(row.value) as { enabled?: unknown; model?: unknown } : null;
    if (stored && (typeof stored.enabled !== "boolean" || typeof stored.model !== "string")) {
      throw new Error("Stored semantic settings are invalid");
    }
    return { enabled: stored?.enabled === true, model: typeof stored?.model === "string" ? stored.model : "BAAI/bge-m3", revision: row?.revision ?? 0 };
  }

  private invalidateSemanticIndex(documentId: string) {
    this.sql.prepare("DELETE FROM semantic_indexes WHERE document_id = ?").run(documentId);
  }

  getSemanticSettings(apiKeyConfigured = false, includeEstimate = false): SemanticSettings {
    const stored = this.storedSemanticSettings();
    const counts = this.sql.prepare([
      "SELECT SUM(CASE WHEN si.state IS NULL OR si.state = 'pending' THEN 1 ELSE 0 END) AS pending,",
      "SUM(CASE WHEN si.state = 'indexing' THEN 1 ELSE 0 END) AS indexing,",
      "SUM(CASE WHEN si.state = 'ready' THEN 1 ELSE 0 END) AS ready,",
      "SUM(CASE WHEN si.state = 'failed' THEN 1 ELSE 0 END) AS failed,",
      "COALESCE(SUM(si.chunk_done), 0) AS chunksDone, COALESCE(SUM(si.chunk_total), 0) AS chunksTotal",
      "FROM documents d LEFT JOIN papers p ON p.id = d.id LEFT JOIN semantic_indexes si ON si.document_id = d.id " +
      "AND si.model = json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') AND si.format_version = ?",
      "WHERE d.deleted_at IS NULL AND ((d.kind = 'article' AND d.status = 'ready') OR (d.kind = 'paper' AND p.status = 'ready' AND p.extraction_id IS NOT NULL))",
    ].join(" ")).get(SEMANTIC_FORMAT_VERSION) as { pending: number | null; indexing: number | null; ready: number | null; failed: number | null; chunksDone: number; chunksTotal: number };
    const runtime = this.sql.prepare("SELECT value FROM app_settings WHERE key = 'semantic_runtime'").get() as { value: string } | undefined;
    const details = runtime ? JSON.parse(runtime.value) as { consecutiveFailures?: number; lastError?: string | null } : {};
    const estimateRows = includeEstimate ? this.sql.prepare(
      "SELECT d.kind, CASE WHEN d.kind = 'article' THEN length(d.markdown) ELSE COALESCE((" +
      "SELECT SUM(length(json_extract(block.value, '$.original'))) FROM paper_pages page, json_each(page.original_json) block " +
      "WHERE page.paper_id = d.id AND page.extraction_id = p.extraction_id), 0) END AS sourceChars, " +
      "si.chunk_total AS chunkTotal, si.chunk_done AS chunkDone FROM documents d LEFT JOIN papers p ON p.id = d.id " +
      "LEFT JOIN semantic_indexes si ON si.document_id = d.id AND si.model = ? AND si.format_version = ? " +
      "WHERE d.deleted_at IS NULL AND ((d.kind = 'article' AND d.status = 'ready') OR " +
      "(d.kind = 'paper' AND p.status = 'ready' AND p.extraction_id IS NOT NULL)) " +
      "AND (si.state IS NULL OR si.state IN ('pending', 'indexing'))",
    ).all(stored.model, SEMANTIC_FORMAT_VERSION) as Array<{ sourceChars: number; chunkTotal: number | null; chunkDone: number | null }> : [];
    const estimatedPendingChunks = includeEstimate ? estimateRows.reduce((sum, row) => sum + (
      row.chunkTotal ? Math.max(0, row.chunkTotal - Number(row.chunkDone ?? 0)) : estimateSemanticChunkCount(Number(row.sourceChars ?? 0))
    ), 0) : null;
    return {
      ...stored, apiKeyConfigured,
      pendingDocuments: Number(counts.pending ?? 0), indexingDocuments: Number(counts.indexing ?? 0),
      indexedDocuments: Number(counts.ready ?? 0), failedDocuments: Number(counts.failed ?? 0),
      completedChunks: Number(counts.chunksDone), totalChunks: Number(counts.chunksTotal),
      estimatedPendingChunks,
      consecutiveFailures: details.consecutiveFailures ?? 0, lastError: details.lastError ?? null,
    };
  }

  setSemanticSettings(input: SemanticSettingsInput, apiKeyConfigured = false) {
    return transaction(this.sql, () => {
      const current = this.storedSemanticSettings();
      if (input.revision !== current.revision) return { kind: "conflict" as const, settings: this.getSemanticSettings(apiKeyConfigured) };
      if (current.model !== input.model && input.enabled) return { kind: "model_change_requires_pause" as const, settings: this.getSemanticSettings(apiKeyConfigured) };
      const timestamp = now();
      const value = JSON.stringify({ enabled: input.enabled, model: input.model });
      const result = input.revision === 0
        ? this.sql.prepare("INSERT OR IGNORE INTO app_settings(key, value, revision, updated_at) VALUES ('semantic_settings', ?, 1, ?)").run(value, timestamp)
        : this.sql.prepare("UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ? WHERE key = 'semantic_settings' AND revision = ?").run(value, timestamp, input.revision);
      if (result.changes !== 1) return { kind: "conflict" as const, settings: this.getSemanticSettings(apiKeyConfigured) };
      if (current.model !== input.model) {
        this.clearSemanticIndexes();
        this.sql.prepare("DELETE FROM app_settings WHERE key = 'semantic_runtime'").run();
      }
      return { kind: "updated" as const, settings: this.getSemanticSettings(apiKeyConfigured) };
    });
  }

  recordSemanticFailure(code: string) {
    return transaction(this.sql, () => {
      const row = this.sql.prepare("SELECT value FROM app_settings WHERE key = 'semantic_runtime'").get() as { value: string } | undefined;
      const current = row ? JSON.parse(row.value) as { consecutiveFailures?: number } : {};
      const consecutiveFailures = (current.consecutiveFailures ?? 0) + 1;
      const timestamp = now();
      this.sql.prepare("INSERT INTO app_settings(key, value, revision, updated_at) VALUES ('semantic_runtime', ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, revision = app_settings.revision + 1, updated_at = excluded.updated_at")
        .run(JSON.stringify({ consecutiveFailures, lastError: code }), timestamp);
      if (consecutiveFailures >= 3 || code === "SEMANTIC_AUTH_FAILED" || code === "SEMANTIC_KEY_INVALID") {
        this.sql.prepare("UPDATE app_settings SET value = json_set(value, '$.enabled', json('false')), revision = revision + 1, updated_at = ? WHERE key = 'semantic_settings'").run(timestamp);
      }
      return consecutiveFailures;
    });
  }

  recordSemanticSuccess() {
    this.sql.prepare("DELETE FROM app_settings WHERE key = 'semantic_runtime'").run();
  }

  clearSemanticIndexes() {
    const affectedDocuments = Number((this.sql.prepare("SELECT COUNT(*) AS count FROM semantic_indexes").get() as { count: number }).count);
    this.sql.prepare("DELETE FROM semantic_indexes").run();
    this.sql.prepare("DELETE FROM app_settings WHERE key = 'semantic_runtime'").run();
    return affectedDocuments;
  }

  disableSemanticAfterRestore() {
    this.clearSemanticIndexes();
    this.sql.prepare("UPDATE app_settings SET value = json_set(value, '$.enabled', json('false')), revision = revision + 1, updated_at = ? WHERE key = 'semantic_settings'")
      .run(now());
    this.sql.prepare("DELETE FROM app_settings WHERE key = 'semantic_runtime'").run();
  }

  retrySemanticFailures() {
    return transaction(this.sql, () => {
      const count = this.sql.prepare("UPDATE semantic_indexes SET state = 'pending', lease_token = NULL, lease_until = NULL, attempts = 0, error_code = NULL, vector_json = NULL, updated_at = ? WHERE state = 'failed'")
        .run(now()).changes;
      this.sql.prepare("DELETE FROM app_settings WHERE key = 'semantic_runtime'").run();
      return count;
    });
  }

  getSemanticSource(id: string): { id: string; title: string; kind: LibraryItemKind; revision: number; extractionId: string | null; sections: SemanticSourceSection[] } | null {
    const document = this.getDocument(id);
    if (!document || document.deletedAt || document.status !== "ready") return null;
    if (document.kind === "article") {
      const text = extractSemanticMarkdown(document.markdown);
      return { id, title: document.title, kind: "article", revision: document.revision, extractionId: null, sections: text ? [{ pageNumber: null, text }] : [] };
    }
    const paper = this.paperRow(id);
    if (!paper || paper.paper_status !== "ready" || !paper.extraction_id) return null;
    const pages = this.sql.prepare("SELECT page_number AS pageNumber, original_json AS originalJson FROM paper_pages WHERE paper_id = ? AND extraction_id = ? ORDER BY page_number")
      .all(id, paper.extraction_id) as Array<{ pageNumber: number; originalJson: string }>;
    return {
      id, title: paper.title, kind: "paper", revision: document.revision, extractionId: paper.extraction_id,
      sections: pages.map((page) => ({
        pageNumber: page.pageNumber,
        text: (JSON.parse(page.originalJson) as PaperBlock[]).map((block) => block.original).filter(Boolean).join("\n"),
      })).filter((section) => section.text.trim()),
    };
  }

  nextSemanticDocument(nowMs: number, model: string, formatVersion: string) {
    const row = this.sql.prepare("SELECT d.id FROM documents d LEFT JOIN papers p ON p.id = d.id LEFT JOIN semantic_indexes si ON si.document_id = d.id " +
      "WHERE d.deleted_at IS NULL AND ((d.kind = 'article' AND d.status = 'ready') OR (d.kind = 'paper' AND p.status = 'ready' AND p.extraction_id IS NOT NULL)) " +
      "AND (si.document_id IS NULL OR si.model <> ? OR si.format_version <> ? OR " +
      "(si.state = 'pending' AND (si.attempts = 0 OR (si.attempts = 1 AND si.updated_at <= ?) OR (si.attempts = 2 AND si.updated_at <= ?))) OR " +
      "(si.state = 'indexing' AND COALESCE(si.lease_until, 0) < ?)) " +
      "ORDER BY d.updated_at, d.id LIMIT 1").get(
        model, formatVersion,
        new Date(nowMs - SEMANTIC_RETRY_DELAYS_MS[0]).toISOString(),
        new Date(nowMs - SEMANTIC_RETRY_DELAYS_MS[1]).toISOString(),
        nowMs,
      ) as { id: string } | undefined;
    return row?.id ?? null;
  }

  claimSemanticIndex(id: string, sourceRevision: number, extractionId: string | null, settingsRevision: number,
    sourceHash: string, model: string, formatVersion: string, chunkTotal: number, token: string, nowMs: number, leaseUntil: number) {
    return transaction(this.sql, () => {
      const settings = this.storedSemanticSettings();
      if (!settings.enabled || settings.model !== model || settings.revision !== settingsRevision ||
        !this.sql.prepare("SELECT " + SEMANTIC_SOURCE_CURRENT).get(id, sourceRevision, extractionId, extractionId)) return false;
      const current = this.sql.prepare("SELECT source_hash AS sourceHash, model, format_version AS formatVersion FROM semantic_indexes WHERE document_id = ?")
        .get(id) as { sourceHash: string; model: string; formatVersion: string } | undefined;
      if (current && (current.sourceHash !== sourceHash || current.model !== model || current.formatVersion !== formatVersion)) {
        this.sql.prepare("DELETE FROM semantic_indexes WHERE document_id = ?").run(id);
      }
      this.sql.prepare("INSERT OR IGNORE INTO semantic_indexes(document_id, source_hash, model, format_version, state, chunk_total, updated_at) " +
        "SELECT ?, ?, ?, ?, 'pending', ?, ? WHERE " + SEMANTIC_SOURCE_CURRENT)
        .run(id, sourceHash, model, formatVersion, chunkTotal, now(), id, sourceRevision, extractionId, extractionId);
      const updated = this.sql.prepare("UPDATE semantic_indexes SET state = 'indexing', chunk_total = ?, lease_token = ?, lease_until = ?, updated_at = ? " +
        "WHERE document_id = ? AND source_hash = ? AND model = ? AND format_version = ? AND state IN ('pending', 'indexing') " +
        "AND (lease_token IS NULL OR lease_until IS NULL OR lease_until < ? OR lease_token = ?) " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') = ? " +
        "AND (SELECT revision FROM app_settings WHERE key = 'semantic_settings') = ? AND " + SEMANTIC_SOURCE_CURRENT)
        .run(chunkTotal, token, leaseUntil, now(), id, sourceHash, model, formatVersion, nowMs, token,
          model, settingsRevision, id, sourceRevision, extractionId, extractionId);
      return updated.changes === 1;
    });
  }

  missingSemanticChunks(id: string, chunkTotal: number) {
    const rows = this.sql.prepare("SELECT chunk_index AS chunkIndex FROM semantic_chunks WHERE document_id = ? ORDER BY chunk_index")
      .all(id) as Array<{ chunkIndex: number }>;
    const existing = new Set(rows.map(({ chunkIndex }) => chunkIndex));
    return Array.from({ length: chunkTotal }, (_, index) => index).filter((index) => !existing.has(index));
  }

  saveSemanticChunks(id: string, sourceRevision: number, extractionId: string | null, settingsRevision: number,
    sourceHash: string, model: string, formatVersion: string, token: string, chunks: Array<{ chunk: SemanticChunk; vector: number[] }>) {
    return transaction(this.sql, () => {
      const claim = this.sql.prepare("SELECT 1 FROM semantic_indexes WHERE document_id = ? AND source_hash = ? AND model = ? AND format_version = ? " +
        "AND state = 'indexing' AND lease_token = ? AND lease_until >= ? " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') = ? " +
        "AND (SELECT revision FROM app_settings WHERE key = 'semantic_settings') = ? AND " + SEMANTIC_SOURCE_CURRENT)
        .get(id, sourceHash, model, formatVersion, token, Date.now(), model, settingsRevision,
          id, sourceRevision, extractionId, extractionId);
      if (!claim) return false;
      const insert = this.sql.prepare("INSERT INTO semantic_chunks(document_id, chunk_index, page_number, start_offset, end_offset, text_hash, vector_json) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(document_id, chunk_index) DO UPDATE SET page_number = excluded.page_number, " +
        "start_offset = excluded.start_offset, end_offset = excluded.end_offset, text_hash = excluded.text_hash, vector_json = excluded.vector_json");
      for (const { chunk, vector } of chunks) {
        insert.run(id, chunk.index, chunk.pageNumber, chunk.startOffset, chunk.endOffset, chunk.textHash, JSON.stringify(vector));
      }
      const done = this.sql.prepare("SELECT COUNT(*) AS count FROM semantic_chunks WHERE document_id = ?").get(id) as { count: number };
      this.sql.prepare("UPDATE semantic_indexes SET chunk_done = ?, updated_at = ? WHERE document_id = ? AND lease_token = ?")
        .run(done.count, now(), id, token);
      return true;
    });
  }

  semanticChunks(id: string) {
    const rows = this.sql.prepare("SELECT vector_json AS vectorJson FROM semantic_chunks WHERE document_id = ? ORDER BY chunk_index")
      .all(id) as Array<{ vectorJson: string }>;
    return rows.map(({ vectorJson }) => JSON.parse(vectorJson) as number[]);
  }

  releaseSemanticLease(id: string, token: string) {
    return this.sql.prepare("UPDATE semantic_indexes SET lease_token = NULL, lease_until = NULL, updated_at = ? WHERE document_id = ? AND state = 'indexing' AND lease_token = ?")
      .run(now(), id, token).changes === 1;
  }

  completeSemanticIndex(id: string, sourceRevision: number, extractionId: string | null, settingsRevision: number,
    sourceHash: string, model: string, formatVersion: string, token: string, vector: number[]) {
    return transaction(this.sql, () => {
      const result = this.sql.prepare("UPDATE semantic_indexes SET state = 'ready', vector_json = ?, lease_token = NULL, lease_until = NULL, " +
        "error_code = NULL, chunk_done = chunk_total, updated_at = ? WHERE document_id = ? AND source_hash = ? AND model = ? AND format_version = ? " +
        "AND state = 'indexing' AND lease_token = ? AND lease_until >= ? AND chunk_done = chunk_total " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 " +
        "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') = ? " +
        "AND (SELECT revision FROM app_settings WHERE key = 'semantic_settings') = ? AND " + SEMANTIC_SOURCE_CURRENT)
        .run(JSON.stringify(vector), now(), id, sourceHash, model, formatVersion, token, Date.now(), model, settingsRevision,
          id, sourceRevision, extractionId, extractionId);
      if (result.changes === 1) {
        const insert = annInsert("documents", id, sourceHash, model, formatVersion, vector);
        if (insert) this.sql.prepare(insert.sql).run(...insert.values as never[]);
      }
      return result.changes === 1;
    });
  }

  failSemanticIndex(id: string, sourceRevision: number, extractionId: string | null, settingsRevision: number,
    model: string, token: string, code: string) {
    const current = this.sql.prepare("SELECT attempts FROM semantic_indexes WHERE document_id = ? AND state = 'indexing' AND lease_token = ? " +
      "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 " +
      "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') = ? " +
      "AND (SELECT revision FROM app_settings WHERE key = 'semantic_settings') = ? AND " + SEMANTIC_SOURCE_CURRENT)
      .get(id, token, model, settingsRevision, id, sourceRevision, extractionId, extractionId) as { attempts: number } | undefined;
    if (!current) return false;
    const attempts = current.attempts + 1;
    const state = isRetryableSemanticError(code) && attempts < SEMANTIC_MAX_ATTEMPTS ? "pending" : "failed";
    const result = this.sql.prepare("UPDATE semantic_indexes SET state = ?, attempts = attempts + 1, error_code = ?, " +
      "lease_token = NULL, lease_until = NULL, updated_at = ? WHERE document_id = ? AND state = 'indexing' AND lease_token = ? " +
      "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 " +
      "AND json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') = ? " +
      "AND (SELECT revision FROM app_settings WHERE key = 'semantic_settings') = ? AND " + SEMANTIC_SOURCE_CURRENT)
      .run(state, code, now(), id, token, model, settingsRevision, id, sourceRevision, extractionId, extractionId);
    if (result.changes === 1 && code !== "SEMANTIC_EMPTY_CONTENT") this.recordSemanticFailure(code);
    return result.changes === 1;
  }

  semanticVectorPage(cursor: number, limit: number, model: string, formatVersion: string, ids?: string[]): { items: SemanticVectorEntry[]; total: number; nextCursor: string | null } {
    const filter = ids ? " AND document_id IN (SELECT value FROM json_each(?))" : "";
    const values = [model, formatVersion, ...(ids ? [JSON.stringify(ids)] : [])];
    const total = Number((this.sql.prepare("SELECT COUNT(*) AS count FROM semantic_indexes WHERE state = 'ready' AND model = ? AND format_version = ?" + filter)
      .get(...values) as { count: number }).count);
    const rows = this.sql.prepare("SELECT document_id AS id, source_hash AS sourceHash, model, format_version AS formatVersion, vector_json AS vectorJson " +
      "FROM semantic_indexes WHERE state = 'ready' AND model = ? AND format_version = ?" + filter + " ORDER BY document_id LIMIT ? OFFSET ?")
      .all(...values, limit, cursor) as Array<{ id: string; sourceHash: string; model: string; formatVersion: string; vectorJson: string }>;
    const next = cursor + rows.length;
    return {
      items: rows.map((row) => ({ id: row.id, sourceHash: row.sourceHash, model: row.model, formatVersion: row.formatVersion, vector: JSON.parse(row.vectorJson) as number[] })),
      total, nextCursor: next < total ? String(next) : null,
    };
  }

  getDesktopTheme(): string {
    const row = this.sql.prepare("SELECT value FROM app_settings WHERE key = 'desktop-theme'").get() as { value: string } | undefined;
    return row?.value === '"paper-ink"' ? "paper-ink" : "default";
  }

  setDesktopTheme(theme: string): string {
    this.sql.prepare(`INSERT INTO app_settings(key, value, revision, updated_at) VALUES ('desktop-theme', ?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, revision = app_settings.revision + 1, updated_at = excluded.updated_at`).run(JSON.stringify(theme), now());
    return this.getDesktopTheme();
  }

  getAppearance(): AppearanceSettings {
    const row = this.sql.prepare("SELECT value FROM app_settings WHERE key = 'appearance'")
      .get() as { value: string } | undefined;
    return { immersiveMode: row ? JSON.parse(row.value).immersiveMode === true : false };
  }

  setAppearance(settings: AppearanceSettings): AppearanceSettings {
    this.sql.prepare(
      `INSERT INTO app_settings(key, value, revision, updated_at) VALUES ('appearance', ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, revision = app_settings.revision + 1, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(settings), now());
    return this.getAppearance();
  }

  getRecentFilters(): { filters: RecentFilter[]; revision: number } {
    const row = this.sql
      .prepare("SELECT value, revision FROM app_settings WHERE key = 'recent-filters'")
      .get() as { value: string; revision: number } | undefined;
    return row ? { filters: JSON.parse(row.value) as RecentFilter[], revision: row.revision } : { filters: [], revision: 0 };
  }

  setRecentFilters(filters: RecentFilter[], expectedRevision: number) {
    const timestamp = now();
    const result = expectedRevision === 0
      ? this.sql.prepare(
        `INSERT OR IGNORE INTO app_settings(key, value, revision, updated_at)
         VALUES ('recent-filters', ?, 1, ?)`,
      ).run(JSON.stringify(filters), timestamp)
      : this.sql.prepare(
        `UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ?
         WHERE key = 'recent-filters' AND revision = ?`,
      ).run(JSON.stringify(filters), timestamp, expectedRevision);
    return result.changes === 1 ? { kind: "updated" as const, state: this.getRecentFilters() } : { kind: "conflict" as const };
  }

  getOnboarding(): OnboardingState {
    const row = this.sql
      .prepare("SELECT value, revision FROM app_settings WHERE key = 'onboarding'")
      .get() as { value: string; revision: number } | undefined;
    if (!row) return { completed: false, revision: 0 };
    const value: unknown = JSON.parse(row.value);
    if (!value || typeof value !== "object" || typeof (value as { completed?: unknown }).completed !== "boolean") {
      throw new Error("Stored onboarding state is invalid");
    }
    return { completed: (value as { completed: boolean }).completed, revision: row.revision };
  }

  setOnboarding(completed: boolean, expectedRevision: number) {
    const timestamp = now();
    const value = JSON.stringify({ completed });
    const result = expectedRevision === 0
      ? this.sql.prepare(
        `INSERT OR IGNORE INTO app_settings(key, value, revision, updated_at)
         VALUES ('onboarding', ?, 1, ?)`,
      ).run(value, timestamp)
      : this.sql.prepare(
        `UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ?
         WHERE key = 'onboarding' AND revision = ?`,
      ).run(value, timestamp, expectedRevision);
    return result.changes === 1
      ? { kind: "updated" as const, state: this.getOnboarding() }
      : { kind: "conflict" as const, state: this.getOnboarding() };
  }

  private storedBrowserExtensionPairings() {
    const row = this.sql.prepare("SELECT value FROM app_settings WHERE key = 'browser-extension-pairings'")
      .get() as { value: string } | undefined;
    return row ? parseBrowserExtensionPairings(row.value) : [];
  }

  private writeBrowserExtensionPairings(pairings: StoredBrowserExtensionPairing[]) {
    this.sql.prepare(
      `INSERT INTO app_settings(key, value, revision, updated_at)
       VALUES ('browser-extension-pairings', ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
         revision = app_settings.revision + 1, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(pairings), now());
  }

  listBrowserExtensionPairings(): BrowserExtensionPairing[] {
    return this.storedBrowserExtensionPairings().map(({ tokenHash: _tokenHash, ...pairing }) => pairing);
  }

  addBrowserExtensionPairing(browser: BrowserExtensionKind, tokenHash: string) {
    return transaction(this.sql, () => {
      const pairings = this.storedBrowserExtensionPairings();
      if (pairings.length >= 20) return null;
      const pairing = { id: randomUUID(), browser, createdAt: now(), tokenHash };
      this.writeBrowserExtensionPairings([...pairings, pairing]);
      return { id: pairing.id, browser: pairing.browser, createdAt: pairing.createdAt };
    });
  }

  hasBrowserExtensionTokenHash(tokenHash: string) {
    const candidate = Buffer.from(tokenHash, "hex");
    return this.storedBrowserExtensionPairings().some((pairing) => {
      const stored = Buffer.from(pairing.tokenHash, "hex");
      return stored.length === candidate.length && timingSafeEqual(stored, candidate);
    });
  }

  revokeBrowserExtensionPairing(id: string) {
    return transaction(this.sql, () => {
      const pairings = this.storedBrowserExtensionPairings();
      const remaining = pairings.filter((pairing) => pairing.id !== id);
      if (remaining.length === pairings.length) return false;
      this.writeBrowserExtensionPairings(remaining);
      return true;
    });
  }

  clearBrowserExtensionPairings() {
    this.sql.prepare("DELETE FROM app_settings WHERE key = 'browser-extension-pairings'").run();
  }

  getLlmSettings(apiKeyConfigured = false): LlmSettings {
    const row = this.sql
      .prepare("SELECT value, revision FROM app_settings WHERE key = 'llm'")
      .get() as { value: string; revision: number } | undefined;
    return {
      ...(row ? parseLlmSettings(row.value) : defaultLlmSettings),
      revision: row?.revision ?? 0,
      apiKeyConfigured,
    };
  }

  setLlmSettings(settings: StoredLlmSettings, expectedRevision: number, apiKeyConfigured = false) {
    const timestamp = now();
    const value = JSON.stringify(settings);
    const result = expectedRevision === 0
      ? this.sql.prepare(
        `INSERT OR IGNORE INTO app_settings(key, value, revision, updated_at)
         VALUES ('llm', ?, 1, ?)`,
      ).run(value, timestamp)
      : this.sql.prepare(
        `UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ?
         WHERE key = 'llm' AND revision = ?`,
      ).run(value, timestamp, expectedRevision);
    return result.changes === 1
      ? { kind: "updated" as const, settings: this.getLlmSettings(apiKeyConfigured) }
      : { kind: "conflict" as const, settings: this.getLlmSettings(apiKeyConfigured) };
  }

  disableLlm(expectedRevision: number, deleteResults: boolean, apiKeyConfigured = false) {
    return transaction(this.sql, () => {
      const current = this.getLlmSettings(apiKeyConfigured);
      const result = this.setLlmSettings({
        enabled: false,
        target: current.target,
        remote: current.remote,
        local: current.local,
      }, expectedRevision, apiKeyConfigured);
      if (result.kind === "conflict") return result;
      const deletedResults = deleteResults ? this.deleteAllDerivedResults() : 0;
      return { ...result, deletedResults };
    });
  }

  private toBackupRecord(row: BackupRecordRow): BackupRecord {
    return {
      id: row.id,
      directoryName: row.directory_name,
      reason: row.reason,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      verifiedAt: row.verified_at,
      totalBytes: row.total_bytes,
      schemaVersion: row.schema_version,
      errorCode: row.error_code,
      errorMessage: row.error_message,
    };
  }

  upsertBackupRecord(record: BackupRecord) {
    if (record.directoryName !== null) assertBackupDirectoryName(record.directoryName);
    this.sql
      .prepare(
        `INSERT INTO backup_records(
           id, directory_name, reason, status, created_at, finished_at, verified_at,
           total_bytes, schema_version, error_code, error_message
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           directory_name = excluded.directory_name,
           reason = excluded.reason,
           status = excluded.status,
           created_at = excluded.created_at,
           finished_at = excluded.finished_at,
           verified_at = excluded.verified_at,
           total_bytes = excluded.total_bytes,
           schema_version = excluded.schema_version,
           error_code = excluded.error_code,
           error_message = excluded.error_message`,
      )
      .run(
        record.id,
        record.directoryName,
        record.reason,
        record.status,
        record.createdAt,
        record.finishedAt,
        record.verifiedAt,
        record.totalBytes,
        record.schemaVersion,
        record.errorCode,
        record.errorMessage,
      );
    return this.getBackupRecord(record.id)!;
  }

  getBackupRecord(id: string) {
    const row = this.sql.prepare("SELECT * FROM backup_records WHERE id = ?").get(id) as
      | BackupRecordRow
      | undefined;
    return row ? this.toBackupRecord(row) : null;
  }

  getBackupRecordByDirectoryName(directoryName: string) {
    assertBackupDirectoryName(directoryName);
    const row = this.sql
      .prepare("SELECT * FROM backup_records WHERE directory_name = ?")
      .get(directoryName) as BackupRecordRow | undefined;
    return row ? this.toBackupRecord(row) : null;
  }

  listBackupRecords() {
    return (
      this.sql.prepare("SELECT * FROM backup_records ORDER BY created_at DESC, id DESC").all() as unknown as BackupRecordRow[]
    ).map((row) => this.toBackupRecord(row));
  }

  deleteBackupRecord(id: string) {
    return this.sql.prepare("DELETE FROM backup_records WHERE id = ?").run(id).changes === 1;
  }

  hasAutomaticBackupForDay(dayStart: string, nextDayStart: string) {
    if (!dayStart || dayStart >= nextDayStart) throw new RangeError("Backup day range is invalid");
    return Boolean(
      this.sql
        .prepare(
          `SELECT 1 AS found FROM backup_records
           WHERE reason = 'automatic' AND status = 'verified'
             AND created_at >= ? AND created_at < ? LIMIT 1`,
        )
        .get(dayStart, nextDayStart),
    );
  }

  listExpiredAutomaticBackups(retentionCount = this.getBackupSettings().automaticRetentionCount) {
    assertRetentionCount(retentionCount);
    const rows = this.sql
      .prepare(
        `SELECT * FROM backup_records
         WHERE reason = 'automatic' AND status = 'verified' AND directory_name IS NOT NULL
         ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?`,
      )
      .all(retentionCount) as unknown as BackupRecordRow[];
    return rows.reverse().map((row) => this.toBackupRecord(row));
  }

  deleteAutomaticBackupRecord(id: string, retentionCount = this.getBackupSettings().automaticRetentionCount) {
    if (!this.listExpiredAutomaticBackups(retentionCount).some((record) => record.id === id)) return false;
    return (
      this.sql
        .prepare("DELETE FROM backup_records WHERE id = ? AND reason = 'automatic' AND status = 'verified'")
        .run(id).changes === 1
    );
  }

  getBackupSettings(): BackupSettings {
    const row = this.sql.prepare("SELECT automatic_retention_count FROM backup_settings WHERE id = 1").get() as
      | { automatic_retention_count: number }
      | undefined;
    if (!row) throw new Error("Backup settings are missing");
    return { automaticRetentionCount: row.automatic_retention_count };
  }

  setAutomaticRetentionCount(count: number) {
    assertRetentionCount(count);
    this.sql.prepare("UPDATE backup_settings SET automatic_retention_count = ? WHERE id = 1").run(count);
    return this.getBackupSettings();
  }

  getAssetSettings(): AssetSettings {
    const row = this.sql
      .prepare(
        `SELECT max_asset_bytes, max_assets_per_document, max_document_asset_bytes, concurrency
         FROM asset_settings WHERE id = 1`,
      )
      .get() as
      | {
          max_asset_bytes: number;
          max_assets_per_document: number;
          max_document_asset_bytes: number;
          concurrency: number;
        }
      | undefined;
    if (!row) throw new Error("Asset settings are missing");
    return {
      maxAssetBytes: row.max_asset_bytes,
      maxAssetsPerDocument: row.max_assets_per_document,
      maxDocumentAssetBytes: row.max_document_asset_bytes,
      concurrency: row.concurrency,
    };
  }

  getDatabaseHealth(): DatabaseHealth {
    const integrityCheck = (
      this.sql.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>
    ).map(({ integrity_check }) => integrity_check);
    const foreignKeyViolations = (
      this.sql.prepare("PRAGMA foreign_key_check").all() as Array<{
        table: string;
        rowid: number | null;
        parent: string;
        fkid: number;
      }>
    ).map((row) => ({
      table: row.table,
      rowId: row.rowid,
      parent: row.parent,
      foreignKeyId: row.fkid,
    }));
    const referencedSnapshotPaths = (
      this.sql
        .prepare(
          `SELECT DISTINCT snapshot_path AS path FROM captures
           WHERE snapshot_path IS NOT NULL ORDER BY snapshot_path`,
        )
        .all() as Array<{ path: string }>
    ).map(({ path }) => path);
    const referencedAssetPaths = (
      this.sql
        .prepare(
          `SELECT DISTINCT 'assets/' || a.hash AS path
           FROM assets a JOIN document_assets da ON da.asset_hash = a.hash
           WHERE da.status = 'ready'
           UNION SELECT DISTINCT 'assets/' || hash AS path FROM paper_files
           UNION SELECT DISTINCT 'assets/' || cover_hash AS path FROM home_presentations WHERE cover_hash IS NOT NULL
           ORDER BY path`,
        )
        .all() as Array<{ path: string }>
    ).map(({ path }) => path);
    const pendingFileDeletions = (
      this.sql.prepare("SELECT * FROM file_deletions ORDER BY created_at, path").all() as Array<{
        path: string;
        attempts: number;
        last_error: string | null;
        created_at: string;
        updated_at: string;
      }>
    ).map((row) => ({
      path: row.path,
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    const recentErrors = (
      this.sql
        .prepare(
          `SELECT source, code, message, occurred_at FROM (
             SELECT 'capture' AS source, error_code AS code, error_message AS message,
                    COALESCE(finished_at, started_at) AS occurred_at
             FROM captures WHERE error_message IS NOT NULL
             UNION ALL
             SELECT 'asset', error_code, error_message, updated_at
             FROM document_assets WHERE error_message IS NOT NULL
             UNION ALL
             SELECT 'backup', error_code, error_message, COALESCE(finished_at, created_at)
             FROM backup_records WHERE error_message IS NOT NULL
             UNION ALL
             SELECT 'file-deletion', 'FILE_DELETE_FAILED', last_error, updated_at
             FROM file_deletions WHERE last_error IS NOT NULL
           ) ORDER BY occurred_at DESC LIMIT 20`,
        )
        .all() as Array<{
        source: DatabaseHealth["recentErrors"][number]["source"];
        code: string | null;
        message: string;
        occurred_at: string;
      }>
    ).map((row) => ({
      source: row.source,
      code: row.code,
      message: row.message,
      occurredAt: row.occurred_at,
    }));
    return {
      integrityCheck,
      foreignKeyViolations,
      referencedSnapshotPaths,
      referencedAssetPaths,
      pendingFileDeletions,
      recentErrors,
    };
  }

  getSchemaVersion() {
    const row = this.sql.prepare("SELECT max(version) AS version FROM schema_migrations").get() as {
      version: number | null;
    };
    return row.version;
  }

  private tagsFor(documentId: string) {
    return (
      this.sql
        .prepare(
          `SELECT t.name FROM tags t
           JOIN document_tags dt ON dt.tag_id = t.id
           WHERE dt.document_id = ? ORDER BY lower(t.name), t.name`,
        )
        .all(documentId) as Array<{ name: string }>
    ).map(({ name }) => name);
  }

  private collectionsFor(documentId: string): DocumentCollection[] {
    return (
      this.sql
        .prepare(
          `SELECT c.id, c.name FROM collections c
           JOIN document_collections dc ON dc.collection_id = c.id
           WHERE dc.document_id = ? ORDER BY lower(c.name), c.name`,
        )
        .all(documentId) as Array<{ id: string; name: string }>
    ).map(({ id, name }) => ({ id, name }));
  }

  private toCollection(row: CollectionRow): KnowledgeCollection {
    return {
      id: row.id,
      name: row.name,
      documentCount: Number(row.document_count),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toFolder(row: FolderRow): KnowledgeFolder {
    return {
      id: row.id,
      name: row.name,
      documentCount: Number(row.document_count),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toDocument(row: DocumentRow): KnowledgeDocument {
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      sourceUrl: row.source_url,
      finalUrl: row.final_url,
      canonicalUrl: row.canonical_url,
      author: row.author,
      publishedAt: row.published_at,
      markdown: row.markdown,
      status: row.status,
      warning: row.warning,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      captureMode: row.capture_mode,
      tags: this.tagsFor(row.id),
      collections: this.collectionsFor(row.id),
      folderId: row.folder_id,
      favorite: Boolean(row.favorite),
      archivedAt: row.archived_at,
      revision: row.revision,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sourceNote: row.source_note,
    };
  }

  private toSummary(row: DocumentRow): DocumentSummary {
    const {
      publishedAt: _publishedAt,
      markdown: _markdown,
      captureMode: _captureMode,
      sourceNote: _sourceNote,
      ...summary
    } = this.toDocument(row);
    return summary;
  }

  private toCaptureHistory(row: CaptureRow): CaptureHistoryItem {
    let snapshotStored: CaptureHistoryItem["snapshotStored"] = "none";
    if (row.snapshot_path) {
      try {
        snapshotStored = lstatSync(this.snapshotPath(row.snapshot_path)).isFile() ? "available" : "missing";
      } catch {
        snapshotStored = "missing";
      }
    }
    return {
      id: row.id,
      documentId: row.document_id,
      status: row.status,
      mode: row.mode,
      requestUrl: row.request_url,
      finalUrl: row.final_url,
      httpStatus: row.http_status,
      snapshotStored,
      extractorVersion: row.extractor_version,
      warning: row.warning,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: durationMs(row.started_at, row.finished_at),
    };
  }

  getDocument(id: string) {
    const row = this.sql.prepare("SELECT * FROM documents WHERE id = ?").get(id) as
      | DocumentRow
      | undefined;
    return row ? this.toDocument(row) : null;
  }

  private toPaperSummary(row: PaperRow): PaperSummary {
    return {
      id: row.id,
      kind: "paper",
      title: row.title,
      sourceUrl: row.paper_source_url || row.source_url,
      author: row.author,
      status: row.paper_status,
      errorCode: row.paper_error_code,
      errorMessage: row.paper_error_message,
      folderId: row.folder_id,
      favorite: Boolean(row.favorite),
      archivedAt: row.archived_at,
      revision: row.revision,
      deletedAt: row.deleted_at,
      pageCount: row.page_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toPaperPage(row: PaperPageRow): PaperPage {
    return {
      paperId: row.paper_id,
      extractionId: row.extraction_id,
      pageNumber: row.page_number,
      originalBlocks: JSON.parse(row.original_json) as PaperBlock[],
      translationBlocks: JSON.parse(row.translation_json) as PaperBlock[],
      revision: row.revision,
      documentRevision: row.document_revision,
    };
  }

  private paperRow(id: string) {
    return this.sql.prepare(
      `SELECT d.id, d.kind, d.source_url, d.title, d.author, d.folder_id, d.favorite,
              d.archived_at, d.revision, d.deleted_at, d.created_at, d.updated_at,
              p.source_kind, p.source_url AS paper_source_url, p.original_file_name,
              p.source_hash, p.page_count, p.status AS paper_status, p.extraction_id,
              e.error_code AS paper_error_code, e.error_message AS paper_error_message
       FROM documents d JOIN papers p ON p.id = d.id
       LEFT JOIN paper_extractions e ON e.id = p.extraction_id
       WHERE d.id = ? AND d.kind = 'paper'`,
    ).get(id) as PaperRow | undefined;
  }

  getPaper(id: string): PaperDocument | null {
    const row = this.paperRow(id);
    if (!row) return null;
    const pages = row.extraction_id
      ? (this.sql.prepare(
        `SELECT pp.paper_id, pp.extraction_id, pp.page_number, pp.original_json, pp.translation_json, pp.revision,
                d.revision AS document_revision
         FROM paper_pages pp JOIN documents d ON d.id = pp.paper_id
         WHERE pp.paper_id = ? AND pp.extraction_id = ? ORDER BY pp.page_number`,
      ).all(id, row.extraction_id) as unknown as PaperPageRow[]).map((page) => this.toPaperPage(page))
      : [];
    return {
      ...this.toPaperSummary(row),
      sourceKind: row.source_kind,
      originalFileName: row.original_file_name,
      sourceHash: row.source_hash,
      extractionId: row.extraction_id,
      pages,
    };
  }

  getPaperPage(id: string, pageNumber: number): PaperPage | null {
    const row = this.paperRow(id);
    if (!row?.extraction_id) return null;
    const page = this.sql.prepare(
      `SELECT pp.paper_id, pp.extraction_id, pp.page_number, pp.original_json, pp.translation_json, pp.revision,
              d.revision AS document_revision
       FROM paper_pages pp JOIN documents d ON d.id = pp.paper_id
       WHERE pp.paper_id = ? AND pp.extraction_id = ? AND pp.page_number = ?`,
    ).get(id, row.extraction_id, pageNumber) as PaperPageRow | undefined;
    return page ? this.toPaperPage(page) : null;
  }

  savePaperFile(hash: string, content: Buffer) {
    if (!/^[a-f0-9]{64}$/u.test(hash) || createHash("sha256").update(content).digest("hex") !== hash) {
      throw new Error("Paper PDF checksum does not match its content");
    }
    const path = this.assetFilePath(hash);
    try {
      statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      writeFileSync(path, content, { mode: 0o600, flag: "wx" });
      syncDirectory(this.assetsDir);
    }
    this.sql.prepare(
      "INSERT INTO paper_files(hash, mime, bytes, created_at) VALUES (?, 'application/pdf', ?, ?) ON CONFLICT(hash) DO NOTHING",
    ).run(hash, content.byteLength, now());
  }

  paperFilePath(id: string) {
    const row = this.paperRow(id);
    if (!row) return null;
    return this.assetFilePath(row.source_hash);
  }

  createPaper(input: {
    sourceKind: "url" | "pdf";
    sourceUrl: string | null;
    originalFileName: string | null;
    hash: string;
    content: Buffer;
  }) {
    return transaction(this.sql, () => {
      if (input.sourceUrl) {
        const existing = this.sql.prepare(
          "SELECT id FROM papers WHERE source_url = ? AND id IN (SELECT id FROM documents WHERE deleted_at IS NULL)",
        ).get(input.sourceUrl) as { id: string } | undefined;
        if (existing) return { created: false as const, duplicate: this.getPaper(existing.id)! };
      }
      this.savePaperFile(input.hash, input.content);
      const id = randomUUID();
      const timestamp = now();
      const sourceUrl = input.sourceUrl || `zhiye://paper/${id}`;
      this.sql.prepare(
        `INSERT INTO documents(
           id, kind, source_url, title, markdown, status, revision, created_at, updated_at
         ) VALUES (?, 'paper', ?, ?, '', 'queued', 1, ?, ?)`,
      ).run(id, sourceUrl, input.originalFileName || "待提取论文", timestamp, timestamp);
      this.sql.prepare(
        `INSERT INTO papers(
           id, source_kind, source_url, original_file_name, source_hash, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(id, input.sourceKind, input.sourceUrl, input.originalFileName, input.hash, timestamp, timestamp);
      return { created: true as const, paper: this.getPaper(id)! };
    });
  }

  createPaperExtraction(id: string, contentMode: "pdf" | "image", pageCount: number | null) {
    return transaction(this.sql, () => {
      const paper = this.paperRow(id);
      if (!paper) return { kind: "missing" as const };
      const taskId = randomUUID();
      const timestamp = now();
      this.invalidateSemanticIndex(id);
      this.sql.prepare(
        `INSERT INTO paper_extractions(id, paper_id, status, content_mode, source_hash, page_count, created_at)
         VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
      ).run(taskId, id, contentMode, paper.source_hash, pageCount, timestamp);
      this.sql.prepare(
        "UPDATE papers SET status = 'extracting', extraction_id = ?, updated_at = ? WHERE id = ?",
      ).run(taskId, timestamp, id);
      this.sql.prepare(
        "UPDATE documents SET status = 'extracting', error_code = NULL, error_message = NULL, revision = revision + 1, updated_at = ? WHERE id = ?",
      ).run(timestamp, id);
      return { kind: "created" as const, task: this.getPaperExtraction(taskId)! };
    });
  }

  // Reuses an interrupted image extraction so the pages that already succeeded
  // are not paid for again. A failed task with no completed page is discarded
  // instead: nothing about it is worth carrying forward.
  latestPaperExtraction(id: string): { id: string; status: PaperExtractionTask["status"]; contentMode: "pdf" | "image" | null; completedPages: number; model: string | null; endpointId: string | null; promptVersion: string | null } | null {
    const paper = this.paperRow(id);
    if (!paper) return null;
    const row = this.sql.prepare(
      "SELECT id, status, content_mode, completed_pages, model, endpoint_id, prompt_version FROM paper_extractions WHERE paper_id = ? AND source_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(id, paper.source_hash) as { id: string; status: PaperExtractionTask["status"]; content_mode: string | null; completed_pages: number; model: string | null; endpoint_id: string | null; prompt_version: string | null } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      contentMode: row.content_mode === "image" ? "image" : row.content_mode === "pdf" ? "pdf" : null,
      completedPages: row.completed_pages,
      model: row.model,
      endpointId: row.endpoint_id,
      promptVersion: row.prompt_version,
    };
  }

  resumePaperExtraction(id: string) {
    return transaction(this.sql, () => {
      const task = this.sql.prepare("SELECT paper_id FROM paper_extractions WHERE id = ?").get(id) as { paper_id: string } | undefined;
      if (!task) return { kind: "missing" as const };
      const timestamp = now();
      this.sql.prepare(
        "UPDATE paper_extractions SET status = 'running', error_code = NULL, error_message = NULL, finished_at = NULL WHERE id = ? AND status IN ('running', 'failed')",
      ).run(id);
      this.sql.prepare("UPDATE papers SET status = 'extracting', extraction_id = ?, updated_at = ? WHERE id = ?").run(id, timestamp, task.paper_id);
      this.sql.prepare(
        "UPDATE documents SET status = 'extracting', error_code = NULL, error_message = NULL, revision = revision + 1, updated_at = ? WHERE id = ?",
      ).run(timestamp, task.paper_id);
      return { kind: "resumed" as const, task: this.getPaperExtraction(id)! };
    });
  }

  setPaperPageCount(id: string, pageCount: number) {
    this.sql.prepare("UPDATE papers SET page_count = ?, updated_at = ? WHERE id = ?").run(pageCount, now(), id);
  }

  paperPageImages(id: string): number[] {
    const paper = this.paperRow(id);
    if (!paper) return [];
    const root = join(this.dataDir, "paper-pages", paper.source_hash);
    let entries: string[];
    try { entries = readdirSync(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return entries
      .map((name) => (/^([0-9]{4})\.jpg$/u.exec(name) ?? [])[1])
      .filter((value): value is string => Boolean(value))
      .map((value) => Number.parseInt(value, 10))
      .filter((page) => Number.isSafeInteger(page) && page >= 1)
      .sort((left, right) => left - right);
  }

  paperPageImagePath(id: string, page: number): string | null {
    if (!Number.isSafeInteger(page) || page < 1 || page > PAPER_MAX_PAGES) return null;
    const paper = this.paperRow(id);
    if (!paper) return null;
    return join(this.dataDir, "paper-pages", paper.source_hash, `${String(page).padStart(4, "0")}.jpg`);
  }

  savePaperPageImage(id: string, page: number, content: Buffer) {
    const path = this.paperPageImagePath(id, page);
    if (!path) return false;
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { mode: 0o600 });
    return true;
  }

  deletePaperPageImages(hash: string) {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Asset hash is invalid");
    rmSync(join(this.dataDir, "paper-pages", hash), { recursive: true, force: true });
  }

  // Appends one batch of pages and advances the task. Completion is decided
  // here rather than by the caller so a batch that happens to be the last one
  // cannot leave the task running.
  appendPaperPages(id: string, pages: Array<{ pageNumber: number; originalBlocks: PaperBlock[]; translationBlocks: PaperBlock[] }>, title: string | null, author: string | null) {
    return transaction(this.sql, () => {
      const task = this.sql.prepare("SELECT * FROM paper_extractions WHERE id = ?").get(id) as PaperExtractionRow | undefined;
      if (!task) return { kind: "missing" as const };
      const timestamp = now();
      const insert = this.sql.prepare(
        `INSERT INTO paper_pages(
           paper_id, extraction_id, page_number, original_json, translation_json, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(extraction_id, page_number) DO UPDATE SET
           original_json = excluded.original_json, translation_json = excluded.translation_json,
           revision = revision + 1, updated_at = excluded.updated_at`,
      );
      for (const page of pages) {
        insert.run(task.paper_id, id, page.pageNumber, JSON.stringify(page.originalBlocks), JSON.stringify(page.translationBlocks), timestamp, timestamp);
      }
      this.invalidateSemanticIndex(task.paper_id);
      const pageCount = this.sql.prepare("SELECT page_count AS pageCount FROM papers WHERE id = ?").get(task.paper_id) as { pageCount: number | null } | undefined;
      const target = pageCount?.pageCount ?? null;
      const completedPages = this.sql.prepare("SELECT COUNT(*) AS done FROM paper_pages WHERE extraction_id = ?").get(id) as { done: number };
      this.sql.prepare("UPDATE paper_extractions SET completed_pages = ?, page_count = COALESCE(?, page_count) WHERE id = ? AND status = 'running'")
        .run(completedPages.done, target, id);
      if (title) {
        this.sql.prepare("UPDATE documents SET title = ?, author = COALESCE(?, author), updated_at = ? WHERE id = ?").run(title, author, timestamp, task.paper_id);
      }
      if (target === null || completedPages.done < target) return { kind: "progress" as const, completedPages: completedPages.done, pageCount: target };
      this.sql.prepare(
        `UPDATE paper_extractions SET status = 'succeeded', page_count = ?, completed_pages = ?, finished_at = ?, error_code = NULL, error_message = NULL WHERE id = ? AND status = 'running'`,
      ).run(target, target, timestamp, id);
      this.sql.prepare("UPDATE papers SET status = 'ready', page_count = ?, updated_at = ? WHERE id = ?").run(target, timestamp, task.paper_id);
      this.sql.prepare(
        "UPDATE documents SET status = 'ready', error_code = NULL, error_message = NULL, revision = revision + 1, updated_at = ? WHERE id = ?",
      ).run(timestamp, task.paper_id);
      return { kind: "completed" as const, paper: this.getPaper(task.paper_id)! };
    });
  }

  getPaperExtraction(id: string): PaperExtractionTask | null {
    const row = this.sql.prepare("SELECT * FROM paper_extractions WHERE id = ?").get(id) as PaperExtractionRow | undefined;
    return row ? {
      id: row.id,
      paperId: row.paper_id,
      status: row.status,
      contentMode: row.content_mode === "image" ? "image" : row.content_mode === "pdf" ? "pdf" : null,
      pageCount: row.page_count,
      completedPages: row.completed_pages,
      error: row.error_code ? { code: row.error_code, message: row.error_message || "论文处理失败" } : null,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    } : null;
  }

  startPaperExtraction(id: string) {
    return this.sql.prepare("UPDATE paper_extractions SET status = 'running' WHERE id = ? AND status = 'queued'").run(id).changes === 1;
  }

  setPaperExtractionMeta(id: string, model: string, endpointId: string, promptVersion: string) {
    this.sql.prepare("UPDATE paper_extractions SET model = ?, endpoint_id = ?, prompt_version = ? WHERE id = ?")
      .run(model, endpointId, promptVersion, id);
  }

  updatePaperExtractionProgress(id: string, completedPages: number, pageCount: number | null) {
    this.sql.prepare("UPDATE paper_extractions SET completed_pages = ?, page_count = COALESCE(?, page_count) WHERE id = ? AND status = 'running'")
      .run(completedPages, pageCount, id);
  }

  completePaperExtraction(id: string, pages: Array<{ pageNumber: number; originalBlocks: PaperBlock[]; translationBlocks: PaperBlock[] }>, title?: string, author?: string | null) {
    return transaction(this.sql, () => {
      const task = this.sql.prepare("SELECT * FROM paper_extractions WHERE id = ?").get(id) as PaperExtractionRow | undefined;
      if (!task) return { kind: "missing" as const };
      const timestamp = now();
      this.sql.prepare("DELETE FROM paper_pages WHERE extraction_id = ?").run(id);
      const insert = this.sql.prepare(
        `INSERT INTO paper_pages(
           paper_id, extraction_id, page_number, original_json, translation_json, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      );
      for (const page of pages) {
        insert.run(task.paper_id, id, page.pageNumber, JSON.stringify(page.originalBlocks), JSON.stringify(page.translationBlocks), timestamp, timestamp);
      }
      this.invalidateSemanticIndex(task.paper_id);
      this.sql.prepare(
        `UPDATE paper_extractions SET status = 'succeeded', page_count = ?, completed_pages = ?, finished_at = ?, error_code = NULL, error_message = NULL WHERE id = ?`,
      ).run(pages.length, pages.length, timestamp, id);
      this.sql.prepare(
        `UPDATE papers SET status = 'ready', page_count = ?, updated_at = ? WHERE id = ?`,
      ).run(pages.length, timestamp, task.paper_id);
      this.sql.prepare(
        `UPDATE documents SET title = COALESCE(NULLIF(?, ''), title), author = ?, status = 'ready', error_code = NULL,
         error_message = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`,
      ).run(title || "", author ?? null, timestamp, task.paper_id);
      return { kind: "completed" as const, paper: this.getPaper(task.paper_id)! };
    });
  }

  // The endpoint refused the document as a whole. The task keeps its failure so
  // the reader can report why, but it is now committed to page images, so the
  // retry after rendering does not repeat a request that already failed.
  switchPaperExtractionToImages(id: string, code: string, message: string) {
    return transaction(this.sql, () => {
      const task = this.sql.prepare("SELECT paper_id FROM paper_extractions WHERE id = ?").get(id) as { paper_id: string } | undefined;
      if (!task) return { kind: "missing" as const };
      const timestamp = now();
      this.sql.prepare(
        "UPDATE paper_extractions SET status = 'failed', content_mode = 'image', error_code = ?, error_message = ?, finished_at = ? WHERE id = ?",
      ).run(code, message, timestamp, id);
      this.sql.prepare("UPDATE papers SET status = 'failed', updated_at = ? WHERE id = ?").run(timestamp, task.paper_id);
      this.sql.prepare(
        "UPDATE documents SET status = 'failed', error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      ).run(code, message, timestamp, task.paper_id);
      return { kind: "failed" as const };
    });
  }

  failPaperExtraction(id: string, code: string, message: string) {
    return transaction(this.sql, () => {
      const task = this.sql.prepare("SELECT paper_id FROM paper_extractions WHERE id = ?").get(id) as { paper_id: string } | undefined;
      if (!task) return { kind: "missing" as const };
      const timestamp = now();
      this.sql.prepare(
        "UPDATE paper_extractions SET status = 'failed', error_code = ?, error_message = ?, finished_at = ? WHERE id = ?",
      ).run(code, message, timestamp, id);
      this.sql.prepare(
        "UPDATE papers SET status = 'failed', updated_at = ? WHERE id = ?",
      ).run(timestamp, task.paper_id);
      this.sql.prepare(
        "UPDATE documents SET status = 'failed', error_code = ?, error_message = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
      ).run(code, message, timestamp, task.paper_id);
      return { kind: "failed" as const };
    });
  }

  updatePaperPage(id: string, pageNumber: number, revision: number, translationBlocks: PaperBlock[]) {
    return transaction(this.sql, () => {
      const page = this.getPaperPage(id, pageNumber);
      if (!page) return { kind: "missing" as const };
      if (page.revision !== revision) return { kind: "conflict" as const, page };
      const timestamp = now();
      this.sql.prepare(
        `UPDATE paper_pages SET translation_json = ?, revision = revision + 1, updated_at = ?
         WHERE paper_id = ? AND extraction_id = ? AND page_number = ? AND revision = ?`,
      ).run(JSON.stringify(translationBlocks), timestamp, id, page.extractionId, pageNumber, revision);
      this.sql.prepare("UPDATE documents SET revision = revision + 1, updated_at = ? WHERE id = ?").run(timestamp, id);
      return { kind: "saved" as const, page: this.getPaperPage(id, pageNumber)! };
    });
  }

  private toDerivedResult(row: DerivedResultRow, currentInputHash: string): DerivedResult {
    return {
      id: row.id,
      documentId: row.document_id,
      type: row.type,
      model: row.model,
      endpointId: row.endpoint_id,
      promptVersion: row.prompt_version,
      targetLanguage: derivedTargetLanguage(row.type, row.prompt_version),
      inputHash: row.input_hash,
      output: row.output,
      durationMs: row.duration_ms,
      usage: parseDerivedUsage(row.usage_json),
      sourceChars: row.source_chars,
      sentChars: row.sent_chars,
      truncated: Boolean(row.truncated),
      pinned: Boolean(row.pinned),
      stale: row.input_hash !== currentInputHash,
      createdAt: row.created_at,
    };
  }

  saveDerivedResult(input: SaveDerivedResultInput) {
    const value = normalizedDerivedResult(input);
    return transaction(this.sql, () => {
      const document = this.sql.prepare("SELECT title, markdown, deleted_at FROM documents WHERE id = ?").get(value.documentId) as
        | { title: string; markdown: string; deleted_at: string | null }
        | undefined;
      if (!document) return { kind: "missing" as const };
      if (document.deleted_at) return { kind: "deleted" as const };
      const currentInputHash = derivedInputHash(document.title, document.markdown);
      if (value.inputHash !== currentInputHash) {
        return { kind: "source_changed" as const, currentInputHash };
      }
      const id = randomUUID();
      const createdAt = now();
      const inserted = this.sql.prepare(
        `INSERT OR IGNORE INTO derived_results(
           id, document_id, type, model, endpoint_id, prompt_version, input_hash,
           output, duration_ms, usage_json, source_chars, sent_chars, truncated, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        value.documentId,
        value.type,
        value.model,
        value.endpointId,
        value.promptVersion,
        value.inputHash,
        value.output,
        value.durationMs,
        value.usageJson,
        value.sourceChars,
        value.sentChars,
        Number(value.truncated),
        createdAt,
      );
      const row = (inserted.changes
        ? this.sql.prepare("SELECT * FROM derived_results WHERE id = ?").get(id)
        : this.sql.prepare(
          `SELECT * FROM derived_results
           WHERE document_id = ? AND type = ? AND model = ? AND endpoint_id = ?
             AND prompt_version = ? AND input_hash = ?`,
        ).get(
          value.documentId,
          value.type,
          value.model,
          value.endpointId,
          value.promptVersion,
          value.inputHash,
        )) as unknown as DerivedResultRow;
      return {
        kind: "saved" as const,
        created: inserted.changes === 1,
        result: this.toDerivedResult(row, currentInputHash),
      };
    });
  }

  findDerivedResult(
    documentId: string,
    type: DerivedResultType,
    model: string,
    endpointId: string,
    promptVersion: string,
    inputHash: string,
  ) {
    const row = this.sql.prepare(
      `SELECT * FROM derived_results
       WHERE document_id = ? AND type = ? AND model = ? AND endpoint_id = ?
         AND prompt_version = ? AND input_hash = ?`,
    ).get(documentId, type, model, endpointId, promptVersion, inputHash) as unknown as DerivedResultRow | undefined;
    return row ? this.toDerivedResult(row, inputHash) : null;
  }

  listDerivedResults(documentId: string, page = 1) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
      throw new RangeError("Derived result page must be an integer from 1 to 1000000");
    }
    const document = this.sql.prepare("SELECT title, markdown FROM documents WHERE id = ?").get(documentId) as
      | { title: string; markdown: string }
      | undefined;
    if (!document) return null;
    const currentInputHash = derivedInputHash(document.title, document.markdown);
    const total = Number((
      this.sql.prepare("SELECT count(*) AS total FROM derived_results WHERE document_id = ?").get(documentId) as
        { total: number }
    ).total);
    const items = (
      this.sql.prepare(
        `SELECT * FROM derived_results WHERE document_id = ?
         ORDER BY pinned DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ).all(documentId, PAGE_SIZE, (page - 1) * PAGE_SIZE) as unknown as DerivedResultRow[]
    ).map((row) => this.toDerivedResult(row, currentInputHash));
    return { items, page, pageSize: PAGE_SIZE, total } satisfies DerivedResultListResponse;
  }

  pinDerivedResult(documentId: string, resultId: string, pinned: boolean) {
    return transaction(this.sql, () => {
      const document = this.sql.prepare("SELECT title, markdown FROM documents WHERE id = ?").get(documentId) as
        | { title: string; markdown: string }
        | undefined;
      if (!document) return { kind: "missing" as const };
      const target = this.sql.prepare(
        "SELECT * FROM derived_results WHERE id = ? AND document_id = ?",
      ).get(resultId, documentId) as unknown as DerivedResultRow | undefined;
      if (!target) return { kind: "result_missing" as const };
      if (pinned && (target.type !== "summary" || target.prompt_version.startsWith("custom-v1-"))) return { kind: "not_summary" as const };
      if (pinned) {
        this.sql.prepare(
          "UPDATE derived_results SET pinned = 0 WHERE document_id = ? AND type = 'summary' AND pinned = 1",
        ).run(documentId);
      }
      this.sql.prepare("UPDATE derived_results SET pinned = ? WHERE id = ?").run(Number(pinned), resultId);
      const result = this.sql.prepare("SELECT * FROM derived_results WHERE id = ?").get(resultId) as unknown as DerivedResultRow;
      return {
        kind: "updated" as const,
        result: this.toDerivedResult(result, derivedInputHash(document.title, document.markdown)),
      };
    });
  }

  deleteDerivedResult(documentId: string, resultId: string) {
    if (!this.sql.prepare("SELECT 1 FROM documents WHERE id = ?").get(documentId)) {
      return { kind: "missing" as const };
    }
    const deleted = this.sql.prepare(
      "DELETE FROM derived_results WHERE id = ? AND document_id = ?",
    ).run(resultId, documentId);
    return deleted.changes === 1 ? { kind: "deleted" as const } : { kind: "result_missing" as const };
  }

  deleteAllDerivedResults() {
    return Number(this.sql.prepare("DELETE FROM derived_results").run().changes);
  }

  *documentsForPortableExport(documentIds?: string[]) {
    if (!documentIds) {
      const rows = this.sql.prepare("SELECT * FROM documents WHERE kind = 'article' AND deleted_at IS NULL ORDER BY created_at, id")
        .iterate() as unknown as Iterable<DocumentRow>;
      for (const row of rows) yield this.toDocument(row);
      return;
    }
    if (!documentIds.length) return;
    const select = this.sql.prepare("SELECT * FROM documents WHERE kind = 'article' AND id = ? AND deleted_at IS NULL");
    for (const id of documentIds) {
      const row = select.get(id) as unknown as DocumentRow | undefined;
      if (row) yield this.toDocument(row);
    }
  }

  private toDocumentAsset(row: DocumentAssetRow): DocumentAsset {
    return {
      documentId: row.document_id,
      sourceUrl: row.source_url,
      status: row.status,
      assetHash: row.asset_hash,
      mimeType: row.mime,
      byteSize: row.bytes,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  prepareDocumentAssets(documentId: string, sourceUrls: string[]) {
    return transaction(this.sql, () => {
      if (!this.sql.prepare("SELECT 1 FROM documents WHERE id = ?").get(documentId)) return false;
      const timestamp = now();
      for (const sourceUrl of new Set(sourceUrls)) {
        this.sql
          .prepare(
            `INSERT INTO document_assets(
               document_id, source_url, status, created_at, updated_at
             ) VALUES (?, ?, 'queued', ?, ?)
             ON CONFLICT(document_id, source_url) DO UPDATE SET
               status = 'queued', asset_hash = NULL, error_code = NULL, error_message = NULL,
               updated_at = excluded.updated_at
             WHERE document_assets.status = 'failed'`,
          )
          .run(documentId, sourceUrl, timestamp, timestamp);
      }
      return true;
    });
  }

  listDocumentAssets(documentId: string): DocumentAsset[] | null {
    if (!this.sql.prepare("SELECT 1 FROM documents WHERE id = ?").get(documentId)) return null;
    const rows = this.sql
      .prepare(
        `SELECT da.*, a.mime, a.bytes
         FROM document_assets da LEFT JOIN assets a ON a.hash = da.asset_hash
         WHERE da.document_id = ? ORDER BY da.created_at, da.source_url`,
      )
      .all(documentId) as unknown as DocumentAssetRow[];
    return rows.map((row) => this.toDocumentAsset(row));
  }

  editorImageBudget(documentId: string, hash: string) {
    return this.sql.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(a.bytes), 0) AS bytes,
      COALESCE(MAX(da.asset_hash = ?), 0) AS duplicate
      FROM document_assets da JOIN assets a ON a.hash = da.asset_hash
      WHERE da.document_id = ? AND da.source_url = 'zhiye://asset/' || da.asset_hash AND da.status = 'ready'`)
      .get(hash, documentId) as { count: number; bytes: number; duplicate: number };
  }

  attachEditorImage(documentId: string, hash: string, bytes: number) {
    return transaction(this.sql, () => {
      const available = this.sql.prepare(
        "SELECT 1 FROM documents WHERE id = ? AND status = 'ready' AND deleted_at IS NULL",
      ).get(documentId);
      if (!available) return false;
      const timestamp = now();
      this.sql.prepare(
        "INSERT INTO assets(hash, mime, bytes, created_at) VALUES (?, 'image/png', ?, ?) ON CONFLICT(hash) DO NOTHING",
      ).run(hash, bytes, timestamp);
      const existing = this.getAsset(hash);
      if (existing?.mimeType !== "image/png" || existing.byteSize !== bytes) {
        throw new Error("Stored asset metadata does not match its content hash");
      }
      this.sql.prepare(`INSERT INTO document_assets(document_id, source_url, status, asset_hash, created_at, updated_at)
        VALUES (?, ?, 'ready', ?, ?, ?) ON CONFLICT(document_id, source_url) DO NOTHING`)
        .run(documentId, `zhiye://asset/${hash}`, hash, timestamp, timestamp);
      return true;
    });
  }

  markAssetFetching(documentId: string, sourceUrl: string) {
    return (
      this.sql
        .prepare(
          `UPDATE document_assets
           SET status = 'fetching', asset_hash = NULL, error_code = NULL,
               error_message = NULL, updated_at = ?
           WHERE document_id = ? AND source_url = ? AND status = 'queued'`,
        )
        .run(now(), documentId, sourceUrl).changes === 1
    );
  }

  completeAsset(
    documentId: string,
    sourceUrl: string,
    hash: string,
    mime: AssetMimeType,
    bytes: number,
  ) {
    return transaction(this.sql, () => {
      const mapping = this.sql
        .prepare(
          `SELECT 1 AS found FROM document_assets
           WHERE document_id = ? AND source_url = ? AND status = 'fetching'`,
        )
        .get(documentId, sourceUrl);
      if (!mapping) return false;
      const timestamp = now();
      this.sql
        .prepare(
          `INSERT INTO assets(hash, mime, bytes, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(hash) DO NOTHING`,
        )
        .run(hash, mime, bytes, timestamp);
      const existing = this.sql.prepare("SELECT mime, bytes FROM assets WHERE hash = ?").get(hash) as {
        mime: string;
        bytes: number;
      };
      if (existing.mime !== mime || existing.bytes !== bytes) {
        throw new Error("Stored asset metadata does not match its content hash");
      }
      const result = this.sql
        .prepare(
          `UPDATE document_assets
           SET status = 'ready', asset_hash = ?, error_code = NULL, error_message = NULL,
               updated_at = ?
           WHERE document_id = ? AND source_url = ? AND status = 'fetching'`,
        )
        .run(hash, timestamp, documentId, sourceUrl);
      return result.changes === 1;
    });
  }

  failAsset(documentId: string, sourceUrl: string, code: string, message: string) {
    return (
      this.sql
        .prepare(
          `UPDATE document_assets
           SET status = 'failed', asset_hash = NULL, error_code = ?, error_message = ?, updated_at = ?
           WHERE document_id = ? AND source_url = ? AND status IN ('queued', 'fetching')`,
        )
        .run(code.slice(0, 100), message.slice(0, 2000), now(), documentId, sourceUrl).changes === 1
    );
  }

  getAsset(hash: string) {
    if (!/^[a-f0-9]{64}$/u.test(hash)) return null;
    const row = this.sql.prepare("SELECT hash, mime, bytes, created_at FROM assets WHERE hash = ?").get(hash) as
      | { hash: string; mime: AssetMimeType; bytes: number; created_at: string }
      | undefined;
    return row
      ? { hash: row.hash, mimeType: row.mime, byteSize: row.bytes, createdAt: row.created_at }
      : null;
  }

  assetFilePath(hash: string) {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Asset hash is invalid");
    return this.storagePath(`assets/${hash}`);
  }

  listCaptureHistory(documentId: string): CaptureHistoryItem[] | null {
    if (!this.sql.prepare("SELECT 1 FROM documents WHERE id = ?").get(documentId)) return null;
    return (
      this.sql
        .prepare("SELECT * FROM captures WHERE document_id = ? ORDER BY started_at DESC, id DESC")
        .all(documentId) as unknown as CaptureRow[]
    ).map((row) => this.toCaptureHistory(row));
  }

  getCaptureSnapshotSource(documentId: string, captureId: string) {
    const row = this.sql
      .prepare(
        `SELECT c.snapshot_path, COALESCE(c.final_url, c.request_url, d.source_url) AS source_url
         FROM captures c JOIN documents d ON d.id = c.document_id
         WHERE c.id = ? AND c.document_id = ?`,
      )
      .get(captureId, documentId) as { snapshot_path: string | null; source_url: string } | undefined;
    if (!row) return { kind: "missing" as const };
    if (!row.snapshot_path) return { kind: "snapshot_missing" as const };
    try {
      return {
        kind: "ready" as const,
        path: this.snapshotPath(row.snapshot_path),
        sourceUrl: row.source_url,
      };
    } catch {
      return { kind: "snapshot_invalid" as const };
    }
  }

  private getDocumentDraftRow(id: string) {
    return this.sql
      .prepare("SELECT * FROM document_drafts WHERE document_id = ?")
      .get(id) as DocumentDraftRow | undefined;
  }

  private toDocumentDraft(row: DocumentDraftRow): DocumentDraft {
    return {
      documentId: row.document_id,
      draftRevision: row.draft_revision,
      baseRevision: row.base_revision,
      title: row.title,
      markdown: row.markdown,
      tags: JSON.parse(row.tags_json) as string[],
      updatedAt: row.updated_at,
    };
  }

  getDocumentDraft(id: string): DocumentDraft | null {
    const row = this.getDocumentDraftRow(id);
    return row && !row.deleted ? this.toDocumentDraft(row) : null;
  }

  saveDocumentDraft(
    id: string,
    expectedDraftRevision: number | null,
    baseRevision: number,
    title: string,
    markdown: string,
    tags: string[],
  ) {
    // ponytail: one draft per document; add session keys only when multi-window editing is supported.
    return transaction(this.sql, () => {
      if (!this.getDocument(id)) return { kind: "missing" as const };
      const current = this.getDocumentDraftRow(id);
      const active = current && !current.deleted ? this.toDocumentDraft(current) : null;
      if (
        (!current || current.deleted)
          ? expectedDraftRevision !== null
          : expectedDraftRevision !== current.draft_revision
      ) {
        return { kind: "conflict" as const, draft: active };
      }

      const updatedAt = now();
      if (current) {
        this.sql
          .prepare(
            `UPDATE document_drafts
             SET draft_revision = draft_revision + 1, base_revision = ?, title = ?, markdown = ?,
                 tags_json = ?, deleted = 0, updated_at = ?
             WHERE document_id = ?`,
          )
          .run(baseRevision, title, markdown, JSON.stringify(tags), updatedAt, id);
      } else {
        this.sql
          .prepare(
            `INSERT INTO document_drafts(
               document_id, draft_revision, base_revision, title, markdown, tags_json, updated_at
             ) VALUES (?, 1, ?, ?, ?, ?, ?)`,
          )
          .run(id, baseRevision, title, markdown, JSON.stringify(tags), updatedAt);
      }
      return { kind: "saved" as const, draft: this.getDocumentDraft(id)! };
    });
  }

  deleteDocumentDraft(id: string, draftRevision: number) {
    return transaction(this.sql, () => {
      const current = this.getDocumentDraft(id);
      if (!current) return { kind: "missing" as const };
      if (current.draftRevision !== draftRevision) {
        return { kind: "conflict" as const, draft: current };
      }
      this.sql
        .prepare(
          `UPDATE document_drafts
           SET draft_revision = draft_revision + 1, deleted = 1, updated_at = ?
           WHERE document_id = ? AND draft_revision = ? AND deleted = 0`,
        )
        .run(now(), id, draftRevision);
      return { kind: "deleted" as const };
    });
  }

  createOrGetDocument(sourceUrl: string, force = false) {
    return transaction(this.sql, () => {
      const existing = this.sql.prepare("SELECT * FROM documents WHERE source_url = ?").get(sourceUrl) as
        | DocumentRow
        | undefined;
      if (existing) {
        return { document: this.toDocument(existing), created: false, duplicateKind: "source" as const };
      }
      const resolved = this.sql
        .prepare(
          `SELECT * FROM documents
           WHERE final_url = ? OR canonical_url = ?
           ORDER BY deleted_at IS NOT NULL, updated_at DESC LIMIT 1`,
        )
        .get(sourceUrl, sourceUrl) as DocumentRow | undefined;
      if (resolved && !force) {
        return { document: this.toDocument(resolved), created: false, duplicateKind: "resolved" as const };
      }

      const id = randomUUID();
      const timestamp = now();
      const title = new URL(sourceUrl).hostname;
      this.sql
        .prepare(
          `INSERT INTO documents(
             id, source_url, title, status, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', ?, ?)`,
        )
        .run(id, sourceUrl, title, timestamp, timestamp);
      this.sql
        .prepare(
          `INSERT INTO capture_jobs(document_id, status, available_at, created_at, updated_at)
           VALUES (?, 'queued', ?, ?, ?)`,
        )
        .run(id, timestamp, timestamp, timestamp);
      return {
        document: this.getDocument(id)!,
        created: true,
        duplicateKind: resolved ? "resolved" as const : null,
      };
    });
  }

  createArticle(title: string): KnowledgeDocument;
  createArticle(title: string, folderId: string | null): KnowledgeDocument | null;
  createArticle(title: string, folderId: string | null = null) {
    return transaction(this.sql, () => {
      if (folderId !== null && !this.getFolder(folderId)) return null;
      const id = randomUUID();
      const timestamp = now();
      this.sql.prepare(
        `INSERT INTO documents(
           id, source_url, title, markdown, status, title_edited, markdown_edited, source_note, created_at, updated_at, folder_id
         ) VALUES (?, ?, ?, '', 'ready', 1, 1, '织页新建文章', ?, ?, ?)`,
      ).run(id, `zhiye://article/${id}`, title, timestamp, timestamp, folderId);
      const document = this.getDocument(id)!;
      this.recordRevision(document);
      return document;
    });
  }

  createBrowserExtensionClip(input: {
    sourceUrl: string;
    title: string;
    author: string | null;
    publishedAt: string | null;
    markdown: string;
  }) {
    return transaction(this.sql, () => {
      const id = randomUUID();
      const timestamp = now();
      this.sql.prepare(
        `INSERT INTO documents(
           id, source_url, final_url, canonical_url, title, author, published_at, markdown, status,
           title_edited, markdown_edited, author_edited, published_at_edited, source_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, 1, 1, 1, '浏览器扩展剪藏', ?, ?)`,
      ).run(
        id, `${input.sourceUrl}#zhiye-clip-${id.slice(0, 8)}`, input.sourceUrl, input.sourceUrl,
        input.title, input.author, input.publishedAt, input.markdown, timestamp, timestamp,
      );
      const document = this.getDocument(id)!;
      this.recordRevision(document);
      return document;
    });
  }

  createImportBatch(
    kind: ImportKind,
    items: PreparedImportItem[],
    options: { stagingPath?: string; assetCount?: number } = {},
  ): ImportPreview {
    this.cleanupExpiredImports();
    return transaction(this.sql, () => {
      const id = randomUUID();
      const createdAt = now();
      if (options.stagingPath) this.importStagingPath(options.stagingPath);
      this.sql.prepare(
        "INSERT INTO import_batches(id, kind, staging_path, asset_count, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id, kind, options.stagingPath ?? null, options.assetCount ?? 0, createdAt);
      const insert = this.sql.prepare(
        `INSERT INTO import_items(
           id, batch_id, item_index, label, source_url, preview_status, existing_document_id,
           expected_revision, warnings_json, error, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const seen = new Set<string>();
      items.forEach((item, index) => {
        const existing = item.sourceUrl
          ? this.sql.prepare(
            `SELECT id, revision FROM documents
             WHERE source_url = ? OR final_url = ? OR canonical_url = ?
             ORDER BY source_url = ? DESC, deleted_at IS NOT NULL, updated_at DESC LIMIT 1`,
          ).get(item.sourceUrl, item.sourceUrl, item.sourceUrl, item.sourceUrl) as { id: string; revision: number } | undefined
          : undefined;
        const repeated = item.sourceUrl ? seen.has(item.sourceUrl) : false;
        if (item.sourceUrl) seen.add(item.sourceUrl);
        const previewStatus = item.error ? "invalid" : existing || repeated ? "duplicate" : "valid";
        insert.run(
          randomUUID(), id, index, item.label, item.sourceUrl, previewStatus, existing?.id ?? null,
          existing?.revision ?? null, JSON.stringify(item.warnings), item.error, JSON.stringify(item.payload),
        );
      });
      return this.getImportPreview(id)!;
    });
  }

  getImportPreview(id: string): ImportPreview | null {
    const batch = this.sql.prepare("SELECT * FROM import_batches WHERE id = ?").get(id) as ImportBatchRow | undefined;
    if (!batch) return null;
    const rows = this.sql.prepare("SELECT * FROM import_items WHERE batch_id = ? ORDER BY item_index").all(id) as unknown as ImportItemRow[];
    const items = rows.map((row) => ({
      id: row.id,
      index: row.item_index,
      label: row.label,
      sourceUrl: row.source_url,
      status: row.preview_status,
      existingDocumentId: row.existing_document_id,
      warnings: JSON.parse(row.warnings_json) as string[],
      error: row.error,
    }));
    return {
      id: batch.id,
      kind: batch.kind,
      status: "preview",
      createdAt: batch.created_at,
      counts: {
        total: items.length,
        valid: items.filter(({ status }) => status === "valid").length,
        duplicate: items.filter(({ status }) => status === "duplicate").length,
        invalid: items.filter(({ status }) => status === "invalid").length,
        ...(batch.kind === "bundle" ? { assets: batch.asset_count } : {}),
      },
      items,
    };
  }

  private importCollections(names: string[], timestamp: string) {
    const ids: string[] = [];
    for (const name of names) {
      let row = this.sql.prepare("SELECT id FROM collections WHERE name = ? COLLATE NOCASE").get(name) as { id: string } | undefined;
      if (!row) {
        row = { id: randomUUID() };
        this.sql.prepare("INSERT INTO collections(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
          .run(row.id, name, timestamp, timestamp);
      }
      ids.push(row.id);
    }
    return ids;
  }

  private importFolder(name: string | null, timestamp: string) {
    if (name === null) return null;
    let row = this.sql.prepare("SELECT id FROM folders WHERE name = ? COLLATE NOCASE").get(name) as
      | { id: string }
      | undefined;
    if (!row) {
      row = { id: randomUUID() };
      this.sql.prepare("INSERT INTO folders(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(row.id, name, timestamp, timestamp);
    }
    return row.id;
  }

  private replaceImportedAssets(
    documentId: string,
    assets: NonNullable<Extract<ImportPayload, { type: "markdown" }>["assets"]>,
    timestamp: string,
  ) {
    this.sql.prepare("DELETE FROM document_assets WHERE document_id = ?").run(documentId);
    for (const asset of assets) {
      this.sql.prepare(
        "INSERT INTO assets(hash, mime, bytes, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING",
      ).run(asset.sha256, asset.mimeType, asset.byteSize, timestamp);
      const stored = this.sql.prepare("SELECT mime, bytes FROM assets WHERE hash = ?").get(asset.sha256) as {
        mime: string; bytes: number;
      };
      if (stored.mime !== asset.mimeType || stored.bytes !== asset.byteSize) throw new Error("Imported asset metadata conflicts");
      this.sql.prepare(
        `INSERT INTO document_assets(
           document_id, source_url, status, asset_hash, created_at, updated_at
         ) VALUES (?, ?, 'ready', ?, ?, ?)`,
      ).run(documentId, asset.sourceUrl, asset.sha256, timestamp, timestamp);
    }
  }

  private insertImportedMarkdown(itemId: string, payload: Extract<ImportPayload, { type: "markdown" }>, copy: boolean) {
    const id = randomUUID();
    const timestamp = now();
    const sourceUrl = payload.sourceUrl
      ? copy ? `${payload.sourceUrl}#zhiye-copy-${id.slice(0, 8)}` : payload.sourceUrl
      : `zhiye://import/${itemId}`;
    const createdAt = payload.capturedAt ? new Date(payload.capturedAt).toISOString() : timestamp;
    const folderId = this.importFolder(payload.folder ?? null, timestamp);
    this.sql.prepare(
      `INSERT INTO documents(
         id, source_url, final_url, canonical_url, title, author, published_at, markdown, status,
         title_edited, markdown_edited, author_edited, published_at_edited, favorite, archived_at,
         source_note, folder_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, 1, 1, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, sourceUrl, payload.finalUrl, payload.canonicalUrl, payload.title, payload.author,
      payload.publishedAt, payload.markdown, Number(payload.favorite), payload.archivedAt,
      payload.sourceNote, folderId, createdAt, timestamp,
    );
    this.replaceTags(id, payload.tags);
    this.replaceCollections(id, this.importCollections(payload.collections, timestamp));
    if (payload.assets) this.replaceImportedAssets(id, payload.assets, timestamp);
    this.recordRevision(this.getDocument(id)!);
    return id;
  }

  private insertImportedUrl(itemId: string, url: string, copy: boolean) {
    const id = randomUUID();
    const timestamp = now();
    const sourceUrl = copy ? `${url}#zhiye-copy-${id.slice(0, 8)}` : url;
    this.sql.prepare(
      "INSERT INTO documents(id, source_url, title, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)",
    ).run(id, sourceUrl, new URL(url).hostname, timestamp, timestamp);
    this.sql.prepare(
      "INSERT INTO capture_jobs(document_id, status, available_at, created_at, updated_at) VALUES (?, 'queued', ?, ?, ?)",
    ).run(id, timestamp, timestamp, timestamp);
    return id;
  }

  applyImportBatch(id: string, strategy: ImportStrategy): ImportApplyResult | null {
    return transaction(this.sql, () => {
      const batch = this.sql.prepare("SELECT * FROM import_batches WHERE id = ?").get(id) as ImportBatchRow | undefined;
      if (!batch) return null;
      const rows = this.sql.prepare("SELECT * FROM import_items WHERE batch_id = ? ORDER BY item_index").all(id) as unknown as ImportItemRow[];
      if (batch.status === "applied") return this.importApplyResult(batch, rows);
      const updateResult = this.sql.prepare(
        "UPDATE import_items SET result_status = ?, result_document_id = ?, result_error = ? WHERE id = ?",
      );
      for (const row of rows) {
        this.sql.exec("SAVEPOINT import_item");
        try {
        const payload = JSON.parse(row.payload_json) as ImportPayload;
        let status: NonNullable<ImportItemRow["result_status"]>;
        let documentId: string | null = null;
        let error: string | null = null;
        if (row.preview_status === "invalid") {
          status = "failed";
          error = row.error ?? "Invalid import item";
        } else if (row.preview_status === "duplicate" && strategy === "skip") {
          status = "skipped";
          documentId = row.existing_document_id;
        } else if (row.preview_status === "duplicate" && strategy === "update") {
          const current = row.existing_document_id ? this.getDocument(row.existing_document_id) : null;
          if (!current || current.revision !== row.expected_revision || current.deletedAt) {
            status = "conflict";
            documentId = current?.id ?? null;
            error = "The source document changed after preview";
          } else if (
            this.sql.prepare(
              "SELECT 1 AS found FROM capture_jobs WHERE document_id = ? AND status IN ('queued', 'running')",
            ).get(current.id)
          ) {
            status = "conflict";
            documentId = current.id;
            error = "The source document already has an active capture";
          } else if (payload.type === "url") {
            const timestamp = now();
            this.sql.prepare(
              `UPDATE documents SET status = 'queued', warning = NULL, error_code = NULL, error_message = NULL,
                 revision = revision + 1, updated_at = ? WHERE id = ?`,
            ).run(timestamp, current.id);
            this.sql.prepare(
              "INSERT INTO capture_jobs(document_id, status, available_at, created_at, updated_at) VALUES (?, 'queued', ?, ?, ?)",
            ).run(current.id, timestamp, timestamp, timestamp);
            status = "updated";
            documentId = current.id;
          } else {
            const timestamp = now();
            const folderId = payload.folder === undefined ? undefined : this.importFolder(payload.folder, timestamp);
            this.sql.prepare(
              `UPDATE documents SET final_url = ?, canonical_url = ?, title = ?, author = ?, published_at = ?,
                 markdown = ?, status = 'ready', warning = NULL, error_code = NULL, error_message = NULL,
                 title_edited = 1, markdown_edited = 1, author_edited = 1, published_at_edited = 1,
                 favorite = ?, archived_at = ?, source_note = ?${folderId === undefined ? "" : ", folder_id = ?"},
                 revision = revision + 1, updated_at = ? WHERE id = ?`,
            ).run(
              payload.finalUrl, payload.canonicalUrl, payload.title, payload.author, payload.publishedAt,
              payload.markdown, Number(payload.favorite), payload.archivedAt, payload.sourceNote,
              ...(folderId === undefined ? [] : [folderId]), timestamp, current.id,
            );
            this.replaceTags(current.id, payload.tags);
            this.replaceCollections(current.id, this.importCollections(payload.collections, timestamp));
            if (payload.assets) this.replaceImportedAssets(current.id, payload.assets, timestamp);
            this.invalidateSemanticIndex(current.id);
            this.recordRevision(this.getDocument(current.id)!);
            status = "updated";
            documentId = current.id;
          }
        } else {
          const copy = row.preview_status === "duplicate" && strategy === "copy";
          documentId = payload.type === "url"
            ? this.insertImportedUrl(row.id, payload.url!, copy)
            : this.insertImportedMarkdown(row.id, payload, copy);
          status = "created";
        }
        if (documentId && (status === "created" || status === "updated") && payload.type === "markdown" && payload.home) {
          const oldIds = new Set(payload.home.presentations.map(p=>p.documentId));
          const home = parseHomeSnapshot(payload.home, oldIds);
          if (home.presentations.length !== 1) throw new Error("Imported home presentation must belong to one document");
          const importedDocumentId = documentId;
          home.presentations = home.presentations.map(p=>({...p, documentId: importedDocumentId}));
          this.sql.prepare("DELETE FROM home_presentations WHERE document_id=?").run(documentId);
          for (const statement of homeRestoreStatements(home)) this.sql.prepare(statement.sql).run(...statement.values as never[]);
          this.sql.prepare("INSERT INTO home_settings(id,revision) VALUES(1,2) ON CONFLICT(id) DO UPDATE SET revision=home_settings.revision+1").run();
        }
        updateResult.run(status, documentId, error, row.id);
          this.sql.exec("RELEASE import_item");
        } catch (cause) {
          this.sql.exec("ROLLBACK TO import_item");
          this.sql.exec("RELEASE import_item");
          updateResult.run(
            "failed",
            null,
            cause instanceof Error ? cause.message.slice(0, 1_000) : "Import item failed",
            row.id,
          );
        }
      }
      this.sql.prepare("UPDATE import_batches SET status = 'applied', strategy = ?, applied_at = ? WHERE id = ?")
        .run(strategy, now(), id);
      const applied = this.sql.prepare("SELECT * FROM import_batches WHERE id = ?").get(id) as unknown as ImportBatchRow;
      const appliedRows = this.sql.prepare("SELECT * FROM import_items WHERE batch_id = ? ORDER BY item_index").all(id) as unknown as ImportItemRow[];
      // Still inside transaction(this.sql): a reading-data failure rolls back documents and import status together.
      this.importReadingData(appliedRows, id, strategy);
      return this.importApplyResult(applied, appliedRows);
    });
  }

  private importReadingData(rows: ImportItemRow[], batchId: string, strategy: ImportStrategy) {
    const entries = rows.flatMap((row) => {
      const payload = JSON.parse(row.payload_json) as ImportPayload;
      return payload.type === "markdown" && payload.readingData ? [{ row, data: payload.readingData, studyData: payload.studyData }] : [];
    });
    const stagedStudy = readPortableStudyData(this.getImportBundleStaging(batchId)), payloadStudy = entries.find((entry) => entry.studyData)?.studyData;
    if (stagedStudy && payloadStudy && JSON.stringify(stagedStudy) !== JSON.stringify(payloadStudy)) throw new Error("研究暂存数据在预检后发生变化，请重新导入。");
    const rawStudy = stagedStudy ?? payloadStudy ?? null;
    if (!entries.length && !rawStudy) return;
    const snapshot = parseReadingSnapshot({ annotations: entries.flatMap(({ data }) => data.annotations), connections: entries.flatMap(({ data }) => data.connections) }, new Set(entries.map(({ data }) => data.documentId)));
    const studyData = rawStudy ? parseStudySnapshot(rawStudy, new Set(entries.map(({ data }) => data.documentId)), snapshot) : null;
    const destinations = new Map(entries.filter(({ row }) => row.result_document_id && ["created", "updated", "skipped"].includes(row.result_status ?? "")).map(({ row, data }) => [data.documentId, row.result_document_id!]));
    const changed = new Set(entries.filter(({ row }) => row.result_status === "created" || row.result_status === "updated").map(({ data }) => data.documentId));
    const stableId = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    for (const entry of snapshot.annotations) {
      const documentId = destinations.get(entry.documentId);
      if (!documentId || !changed.has(entry.documentId)) continue;
      const doc = this.getDocument(documentId);
      if (!doc || doc.deletedAt) throw new Error("Imported reading document is unavailable");
      const existing = this.sql.prepare("SELECT document_id AS documentId FROM reading_annotations WHERE id=?").get(entry.id);
      const id = !existing || existing.documentId === documentId ? entry.id : stableId(entry.id, documentId);
      this.sql.prepare(insertAnnotationSql.replace("INSERT INTO", "INSERT OR IGNORE INTO")).run(...annotationValues({ ...entry, id, documentId, sourceRevision: doc.revision }));
    }
    for (const entry of snapshot.connections) {
      const first = destinations.get(entry.sourceId), second = destinations.get(entry.targetId);
      if (!changed.has(entry.sourceId) && !changed.has(entry.targetId)) continue;
      if (!first || !second || first === second) throw new Error("关联资料导入失败或被合并，请修正冲突后重试此批次。");
      const [sourceId, targetId] = [first, second].sort();
      if ([sourceId, targetId].some((id) => { const doc = this.getDocument(id); return !doc || doc.deletedAt; })) throw new Error("关联资料已进入回收站，请重新预检后导入。");
      const existing = this.sql.prepare("SELECT source_id AS sourceId, target_id AS targetId FROM document_connections WHERE id=?").get(entry.id);
      const id = !existing || (existing.sourceId === sourceId && existing.targetId === targetId) ? entry.id : stableId(entry.id, sourceId, targetId);
      this.sql.prepare(insertConnectionSql.replace("INSERT INTO", "INSERT OR IGNORE INTO")).run(...connectionValues({ ...entry, id, sourceId, targetId }));
    }
    if (studyData) {
      const annotations = new Map<string, string>(), connections = new Map<string, string>();
      for (const entry of snapshot.annotations) {
        const documentId = destinations.get(entry.documentId); if (!documentId) continue;
        const existing = this.sql.prepare("SELECT document_id AS documentId FROM reading_annotations WHERE id=?").get(entry.id);
        const id = !existing || existing.documentId === documentId ? entry.id : stableId(entry.id, documentId);
        if (this.sql.prepare("SELECT 1 FROM reading_annotations WHERE id=? AND document_id=?").get(id, documentId)) annotations.set(entry.id, id);
      }
      for (const entry of snapshot.connections) {
        const first = destinations.get(entry.sourceId), second = destinations.get(entry.targetId); if (!first || !second) continue;
        const [sourceId, targetId] = [first, second].sort();
        const row = this.sql.prepare("SELECT id FROM document_connections WHERE source_id=? AND target_id=?").get(sourceId, targetId);
        if (row) connections.set(entry.id, String(row.id));
      }
      applyPortableStudyData(this.sql, studyData, snapshot, { documents: destinations, annotations, connections, strategy, batchId });
    }
  }

  private importApplyResult(batch: ImportBatchRow, rows: ImportItemRow[]): ImportApplyResult {
    const items = rows.map((row) => ({
      id: row.id,
      index: row.item_index,
      status: row.result_status!,
      documentId: row.result_document_id,
      error: row.result_error,
    }));
    return {
      id: batch.id,
      status: "applied",
      strategy: batch.strategy!,
      counts: {
        created: items.filter(({ status }) => status === "created").length,
        updated: items.filter(({ status }) => status === "updated").length,
        skipped: items.filter(({ status }) => status === "skipped").length,
        conflicts: items.filter(({ status }) => status === "conflict").length,
        failed: items.filter(({ status }) => status === "failed").length,
      },
      items,
    };
  }

  deleteImportBatch(id: string) {
    const row = this.sql.prepare("SELECT staging_path FROM import_batches WHERE id = ?")
      .get(id) as { staging_path: string | null } | undefined;
    if (!row) return false;
    if (row.staging_path) this.removeImportStaging(row.staging_path);
    return this.sql.prepare("DELETE FROM import_batches WHERE id = ?").run(id).changes === 1;
  }

  getImportBundleStaging(id: string) {
    const row = this.sql.prepare(
      "SELECT staging_path FROM import_batches WHERE id = ? AND kind = 'bundle'",
    ).get(id) as { staging_path: string | null } | undefined;
    return row?.staging_path ? this.importStagingPath(row.staging_path) : null;
  }

  findDuplicateDocument(id: string): DocumentSummary | null {
    const target = this.getDocument(id);
    if (!target) return null;
    const urls = [...new Set([target.sourceUrl, target.finalUrl, target.canonicalUrl].filter(
      (url): url is string => Boolean(url),
    ))];
    const placeholders = urls.map(() => "?").join(", ");
    const rows = this.sql
      .prepare(
        `SELECT * FROM documents d
         WHERE d.id <> ? AND (
           d.source_url IN (${placeholders}) OR
           d.final_url IN (${placeholders}) OR
           d.canonical_url IN (${placeholders})
         )`,
      )
      .all(id, ...urls, ...urls, ...urls) as unknown as DocumentRow[];
    rows.sort((left, right) => {
      const sourceDifference = Number(!urls.includes(left.source_url)) - Number(!urls.includes(right.source_url));
      if (sourceDifference) return sourceDifference;
      const trashDifference = Number(left.deleted_at !== null) - Number(right.deleted_at !== null);
      return trashDifference || right.updated_at.localeCompare(left.updated_at);
    });
    return rows[0] ? this.toSummary(rows[0]) : null;
  }

  listDocuments(filters: ListFilters = {}): DocumentListResponse {
    const page = Math.max(1, Math.trunc(filters.page ?? 1));
    const where: string[] = [];
    const params: Array<string | number> = [];
    let from = "FROM documents d";
    const contextTerms = filters.q?.trim() ? JSON.stringify(searchTerms(filters.q)) : null;

    where.push(filters.trash === "only" ? "d.deleted_at IS NOT NULL" : "d.deleted_at IS NULL");

    if (filters.q?.trim()) {
      const scope = filters.scope ?? "all";
      const sourceFields = ["d.source_url", "COALESCE(d.final_url, '')", "COALESCE(d.canonical_url, '')", "COALESCE(d.author, '')", "d.source_note"];
      const fields = scope === "title" ? ["d.title"] : scope === "body" ? ["d.markdown"] :
        scope === "source" ? sourceFields : ["d.title", "d.markdown", ...sourceFields];
      // Use the existing trigram index only as a necessary-condition prefilter.
      // The literal predicates below remain authoritative (short words, punctuation,
      // case and terms in different paper blocks must keep their existing meaning).
      // Source/all searches include fields absent from this index, so keep their scan.
      const indexedTerms = searchTerms(filters.q).flatMap((term) => term.includes("\0") ? [] :
        term.match(/[a-zA-Z0-9\u3400-\u9fff]{3,}/gu) ?? []);
      // Probe one trigram, not a long phrase with expensive positional joins.
      // Common terms fall back to the original scan after a bounded probe;
      // materializing a full-library posting list can be slower than scanning.
      const candidate = indexedTerms.sort((left, right) => right.length - left.length)[0]?.slice(0, 3);
      if (candidate && (scope === "title" || scope === "body")) {
        const column = scope === "title" ? "title" : "markdown";
        const candidates = this.sql.prepare("SELECT rowid FROM documents_fts WHERE documents_fts MATCH ? LIMIT 257")
          .all(`${column} : "${candidate}"`);
        if (candidates.length <= 256) {
          where.push(`d.rowid IN (SELECT value FROM json_each(?)${
            scope === "body" ? " UNION SELECT paper_document.rowid FROM papers p JOIN documents paper_document ON paper_document.id = p.id" : ""
          })`);
          params.push(JSON.stringify(candidates.map((row) => row.rowid)));
        }
      }
      params.push(JSON.stringify(searchTerms(filters.q).map((term) => filters.caseSensitive ? term : `%${escapeLike(term)}%`)));
      const match = (field: string) => filters.caseSensitive
        ? `instr(${field}, search_term.value) > 0` : `${field} LIKE search_term.value ESCAPE '\\'`;
      const alternatives = fields.map(match);
      if (scope === "all" || scope === "source") {
        alternatives.push(`(d.kind = 'paper' AND EXISTS (SELECT 1 FROM papers p WHERE p.id = d.id AND ${match("p.source_url")}))`);
      }
      if (scope === "all" || scope === "body") {
        alternatives.push(`(d.kind = 'paper' AND EXISTS (SELECT 1 FROM paper_pages pp JOIN papers p ON p.id = pp.paper_id AND p.extraction_id = pp.extraction_id WHERE pp.paper_id = d.id AND (${paperTextMatch(match)})))`);
      }
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) search_term WHERE NOT (${alternatives.join(" OR ")}))`);
    }
    if (filters.tag?.trim()) {
      where.push(
        `EXISTS (
          SELECT 1 FROM document_tags dt JOIN tags t ON t.id = dt.tag_id
          WHERE dt.document_id = d.id AND t.name = ? COLLATE NOCASE
        )`,
      );
      params.push(filters.tag.trim());
    }
    if (filters.collectionId) {
      where.push(
        `EXISTS (
          SELECT 1 FROM document_collections dc
          WHERE dc.document_id = d.id AND dc.collection_id = ?
        )`,
      );
      params.push(filters.collectionId);
    }
    if (filters.folderId) {
      where.push("d.folder_id = ?");
      params.push(filters.folderId);
    }
    if (filters.unfiled !== undefined) {
      where.push(filters.unfiled ? "d.folder_id IS NULL" : "d.folder_id IS NOT NULL");
    }
    if (filters.kind) {
      where.push("d.kind = ?");
      params.push(filters.kind);
    }
    if (filters.status) {
      where.push("d.status = ?");
      params.push(filters.status);
    }
    if (filters.favorite !== undefined) {
      where.push("d.favorite = ?");
      params.push(Number(filters.favorite));
    }
    if (filters.archived !== undefined) {
      where.push(filters.archived ? "d.archived_at IS NOT NULL" : "d.archived_at IS NULL");
    }
    if (filters.unorganized !== undefined) {
      const hasOrganization = `(EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id) OR
        EXISTS (SELECT 1 FROM document_collections dc WHERE dc.document_id = d.id))`;
      where.push(filters.unorganized ? `NOT ${hasOrganization}` : hasOrganization);
    }
    if (filters.from) {
      where.push("d.updated_at >= ?");
      params.push(filters.from);
    }
    if (filters.to) {
      where.push("d.updated_at < ?");
      params.push(filters.to);
    }
    if (filters.captureMode) {
      where.push("d.capture_mode = ?");
      params.push(filters.captureMode);
    }

    const condition = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    const order = filters.sort === "created"
      ? "d.created_at DESC, d.id"
      : filters.sort === "title"
        ? "d.title COLLATE NOCASE, d.id"
        : "d.updated_at DESC, d.id";
    const totalRow = this.sql
      .prepare(`SELECT count(*) AS total ${from}${condition}`)
      .get(...params) as { total: number };
    const rows = this.sql
      .prepare(
        `SELECT d.id, d.kind, d.source_url, d.final_url, d.canonical_url, d.title, d.author,
                ${filters.q?.trim() ? "COALESCE((SELECT p.source_url FROM papers p WHERE p.id = d.id), '')" : "''"} AS paper_source_url,
                NULL AS published_at, ${contextTerms ? searchExcerptSql("d.markdown", Boolean(filters.caseSensitive)) : "''"} AS markdown, d.status, d.warning,
                d.error_code, d.error_message, NULL AS capture_mode,
                d.favorite, d.archived_at, ${contextTerms ? searchExcerptSql("d.source_note", Boolean(filters.caseSensitive)) : "''"} AS source_note, d.folder_id,
                d.revision, d.deleted_at, d.created_at, d.updated_at
         ${from}${condition} ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
      .all(...(contextTerms ? [contextTerms, contextTerms] : []), ...params, PAGE_SIZE, (page - 1) * PAGE_SIZE) as unknown as Array<DocumentRow & { paper_source_url: string }>;

    return {
      items: rows.map((row) => {
        const item = this.toSummary(row);
        if (filters.q?.trim()) {
          const scope = filters.scope ?? "all";
          const sources = [row.paper_source_url, row.source_url, row.final_url || "", row.canonical_url || "", row.author || "", row.source_note];
          const texts = scope === "title" ? [row.title] : scope === "body" ? [row.markdown] :
            scope === "source" ? sources : [row.markdown, row.title, ...sources];
          if (row.kind === "paper" && (scope === "all" || scope === "body")) {
            const match = (field: string) => filters.caseSensitive
              ? `instr(${field}, search_term.value) > 0` : `${field} LIKE search_term.value ESCAPE '\\'`;
            const terms = searchTerms(filters.q).map((term) => filters.caseSensitive ? term : `%${escapeLike(term)}%`);
            const pages = this.sql.prepare(`SELECT ${searchExcerptSql(paperPageTextSql("original"), Boolean(filters.caseSensitive))} AS originalText, ${searchExcerptSql(paperPageTextSql("translation"), Boolean(filters.caseSensitive))} AS translationText FROM paper_pages pp
              JOIN papers p ON p.id = pp.paper_id AND p.extraction_id = pp.extraction_id
              WHERE pp.paper_id = ? AND EXISTS (SELECT 1 FROM json_each(?) search_term WHERE (${paperTextMatch(match)}))
              ORDER BY pp.page_number LIMIT 5`).all(contextTerms!, contextTerms!, row.id, JSON.stringify(terms)) as unknown as Array<{ originalText: string; translationText: string }>;
            texts.unshift(...pages.flatMap((page) => [page.originalText, page.translationText]));
          }
          item.searchMatches = searchMatches(texts, filters.q, filters.caseSensitive);
        }
        return item;
      }),
      page,
      pageSize: PAGE_SIZE,
      total: Number(totalRow.total),
    };
  }

  listKnowledgeMap(input: { cursor: number; limit: number; q?: string; kind?: "article" | "paper"; folderId?: string; favorite?: boolean; includeArchived?: boolean }) {
    const where = ["d.deleted_at IS NULL"];
    const values: Array<string | number> = [];
    if (!input.includeArchived) where.push("d.archived_at IS NULL");
    if (input.q) { where.push("d.title LIKE ? ESCAPE '\\'"); values.push(`%${escapeLike(input.q)}%`); }
    if (input.kind) { where.push("d.kind = ?"); values.push(input.kind); }
    if (input.folderId) { where.push("d.folder_id = ?"); values.push(input.folderId); }
    if (input.favorite !== undefined) { where.push("d.favorite = ?"); values.push(Number(input.favorite)); }
    const condition = where.join(" AND ");
    const total = Number((this.sql.prepare(`SELECT COUNT(*) AS total FROM documents d WHERE ${condition}`).get(...values) as { total: number }).total);
    const rows = this.sql.prepare(`SELECT d.id, d.kind, d.title, d.folder_id AS folderId, f.name AS folderName,
      d.status, d.favorite, d.archived_at AS archivedAt, d.updated_at AS updatedAt, p.page_count AS pageCount,
      CASE WHEN json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1
        THEN COALESCE(si.state, 'pending') ELSE 'unavailable' END AS semanticState,
      CASE WHEN json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 AND si.state = 'ready'
        THEN si.source_hash ELSE NULL END AS semanticSourceHash,
      CASE WHEN json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 AND si.state = 'ready'
        THEN si.model ELSE NULL END AS semanticModel,
      CASE WHEN json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.enabled') = 1 AND si.state = 'ready'
        THEN si.format_version ELSE NULL END AS semanticFormatVersion
      FROM documents d LEFT JOIN folders f ON f.id = d.folder_id LEFT JOIN papers p ON p.id = d.id
      LEFT JOIN semantic_indexes si ON si.document_id = d.id AND si.model = json_extract((SELECT value FROM app_settings WHERE key = 'semantic_settings'), '$.model') AND si.format_version = ?
      WHERE ${condition} ORDER BY d.title COLLATE NOCASE, d.id LIMIT ? OFFSET ?`)
      .all(SEMANTIC_FORMAT_VERSION, ...values, input.limit, input.cursor) as Array<{
        id: string; kind: "article" | "paper"; title: string; folderId: string | null; folderName: string | null;
        status: CaptureStatus; favorite: number; archivedAt: string | null; updatedAt: string; pageCount: number | null;
        semanticState: KnowledgeMapNode["semanticState"]; semanticSourceHash: string | null;
        semanticModel: string | null; semanticFormatVersion: string | null;
      }>;
    const end = input.cursor + rows.length;
    return {
      items: rows.map((row) => ({ ...row, favorite: Boolean(row.favorite) })),
      folders: this.listFolders().map(({ id, name }) => ({ id, name })),
      total,
      nextCursor: end < total ? String(end) : null,
    };
  }

  listTags(trash?: "only") {
    return (
      this.sql
        .prepare(
          `SELECT t.name FROM tags t
           JOIN document_tags dt ON dt.tag_id = t.id
           JOIN documents d ON d.id = dt.document_id
           WHERE ${trash === "only" ? "d.deleted_at IS NOT NULL" : "d.deleted_at IS NULL"}
           GROUP BY t.id ORDER BY lower(t.name), t.name`,
        )
        .all() as Array<{ name: string }>
    ).map(({ name }) => name);
  }

  listManagedTags(): KnowledgeTag[] {
    return (
      this.sql
        .prepare(
          `SELECT t.name, count(dt.document_id) AS document_count
           FROM tags t
           LEFT JOIN document_tags dt ON dt.tag_id = t.id
           GROUP BY t.id
           ORDER BY lower(t.name), t.name`,
        )
        .all() as unknown as TagRow[]
    ).map(({ name, document_count }) => ({ name, documentCount: Number(document_count) }));
  }

  private getManagedTag(name: string): KnowledgeTag | null {
    const row = this.sql
      .prepare(
        `SELECT t.name, count(dt.document_id) AS document_count
         FROM tags t
         LEFT JOIN document_tags dt ON dt.tag_id = t.id
         WHERE t.name = ? COLLATE NOCASE
         GROUP BY t.id`,
      )
      .get(name) as TagRow | undefined;
    return row ? { name: row.name, documentCount: Number(row.document_count) } : null;
  }

  private documentIdsForTag(name: string) {
    return (
      this.sql
        .prepare(
          `SELECT dt.document_id AS id
           FROM document_tags dt JOIN tags t ON t.id = dt.tag_id
           WHERE t.name = ? COLLATE NOCASE ORDER BY dt.document_id`,
        )
        .all(name) as Array<{ id: string }>
    ).map(({ id }) => id);
  }

  private touchDocuments(documentIds: string[], timestamp: string, recordTags = false) {
    if (!documentIds.length) return;
    const placeholders = documentIds.map(() => "?").join(", ");
    this.sql
      .prepare(`UPDATE documents SET revision = revision + 1, updated_at = ? WHERE id IN (${placeholders})`)
      .run(timestamp, ...documentIds);
    if (recordTags) {
      for (const id of documentIds) this.recordRevision(this.getDocument(id)!);
    }
  }

  renameTag(name: string, newName: string) {
    return transaction(this.sql, () => {
      const current = this.getManagedTag(name);
      if (!current) return { kind: "missing" as const };
      const duplicate = this.sql
        .prepare("SELECT 1 FROM tags WHERE name = ? COLLATE NOCASE AND name <> ? COLLATE NOCASE")
        .get(newName, current.name);
      if (duplicate) return { kind: "duplicate" as const, tag: this.getManagedTag(newName)! };
      const documentIds = this.documentIdsForTag(current.name);
      this.sql.prepare("UPDATE tags SET name = ? WHERE name = ? COLLATE NOCASE").run(newName, current.name);
      this.touchDocuments(documentIds, now(), true);
      return {
        kind: "renamed" as const,
        response: { tag: this.getManagedTag(newName), affectedDocuments: documentIds.length } satisfies TagMutationResponse,
      };
    });
  }

  mergeTag(name: string, targetName: string) {
    return transaction(this.sql, () => {
      const source = this.getManagedTag(name);
      const target = this.getManagedTag(targetName);
      if (!source || !target) return { kind: "missing" as const };
      if (source.name.toLocaleLowerCase() === target.name.toLocaleLowerCase()) return { kind: "same" as const };
      const documentIds = this.documentIdsForTag(source.name);
      this.sql
        .prepare(
          `INSERT OR IGNORE INTO document_tags(document_id, tag_id)
           SELECT dt.document_id, target.id
           FROM document_tags dt JOIN tags source ON source.id = dt.tag_id
           JOIN tags target ON target.name = ? COLLATE NOCASE
           WHERE source.name = ? COLLATE NOCASE`,
        )
        .run(target.name, source.name);
      this.sql.prepare("DELETE FROM tags WHERE name = ? COLLATE NOCASE").run(source.name);
      this.touchDocuments(documentIds, now(), true);
      return {
        kind: "merged" as const,
        response: { tag: this.getManagedTag(target.name), affectedDocuments: documentIds.length } satisfies TagMutationResponse,
      };
    });
  }

  deleteTag(name: string) {
    return transaction(this.sql, () => {
      const current = this.getManagedTag(name);
      if (!current) return { kind: "missing" as const };
      const documentIds = this.documentIdsForTag(current.name);
      this.sql.prepare("DELETE FROM tags WHERE name = ? COLLATE NOCASE").run(current.name);
      this.touchDocuments(documentIds, now(), true);
      return {
        kind: "deleted" as const,
        response: { tag: null, affectedDocuments: documentIds.length } satisfies TagMutationResponse,
      };
    });
  }

  listFolders(): KnowledgeFolder[] {
    return (
      this.sql
        .prepare(
          `SELECT f.id, f.name,
                  count(CASE WHEN d.id IS NOT NULL AND d.deleted_at IS NULL THEN 1 END) AS document_count,
                  f.created_at, f.updated_at
           FROM folders f
           LEFT JOIN documents d ON d.folder_id = f.id
           GROUP BY f.id
           ORDER BY lower(f.name), f.name`,
        )
        .all() as unknown as FolderRow[]
    ).map((row) => this.toFolder(row));
  }

  getFolder(id: string): KnowledgeFolder | null {
    const row = this.sql
      .prepare(
        `SELECT f.id, f.name,
                count(CASE WHEN d.id IS NOT NULL AND d.deleted_at IS NULL THEN 1 END) AS document_count,
                f.created_at, f.updated_at
         FROM folders f
         LEFT JOIN documents d ON d.folder_id = f.id
         WHERE f.id = ? GROUP BY f.id`,
      )
      .get(id) as FolderRow | undefined;
    return row ? this.toFolder(row) : null;
  }

  createFolder(name: string) {
    return transaction(this.sql, () => {
      const existing = this.sql.prepare("SELECT id FROM folders WHERE name = ? COLLATE NOCASE").get(name) as
        | { id: string }
        | undefined;
      if (existing) return { kind: "duplicate" as const, folder: this.getFolder(existing.id)! };
      const id = randomUUID();
      const timestamp = now();
      this.sql.prepare("INSERT INTO folders(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(id, name, timestamp, timestamp);
      return { kind: "created" as const, folder: this.getFolder(id)! };
    });
  }

  renameFolder(id: string, name: string) {
    return transaction(this.sql, () => {
      const current = this.getFolder(id);
      if (!current) return { kind: "missing" as const };
      const duplicate = this.sql.prepare("SELECT id FROM folders WHERE name = ? COLLATE NOCASE AND id <> ?")
        .get(name, id) as { id: string } | undefined;
      if (duplicate) return { kind: "duplicate" as const, folder: this.getFolder(duplicate.id)! };
      this.sql.prepare("UPDATE folders SET name = ?, updated_at = ? WHERE id = ?").run(name, now(), id);
      return { kind: "renamed" as const, folder: this.getFolder(id)! };
    });
  }

  deleteFolder(id: string) {
    return transaction(this.sql, () => {
      if (!this.getFolder(id)) return { kind: "missing" as const };
      const affectedDocuments = Number(this.sql.prepare(
        "UPDATE documents SET folder_id = NULL, revision = revision + 1, updated_at = ? WHERE folder_id = ?",
      ).run(now(), id).changes);
      this.sql.prepare("DELETE FROM folders WHERE id = ?").run(id);
      return { kind: "deleted" as const, affectedDocuments };
    });
  }

  listCollections(): KnowledgeCollection[] {
    return (
      this.sql
        .prepare(
          `SELECT c.id, c.name, count(dc.document_id) AS document_count,
                  c.created_at, c.updated_at
           FROM collections c
           LEFT JOIN document_collections dc ON dc.collection_id = c.id
           GROUP BY c.id
           ORDER BY lower(c.name), c.name`,
        )
        .all() as unknown as CollectionRow[]
    ).map((row) => this.toCollection(row));
  }

  getCollection(id: string): KnowledgeCollection | null {
    const row = this.sql
      .prepare(
        `SELECT c.id, c.name, count(dc.document_id) AS document_count,
                c.created_at, c.updated_at
         FROM collections c
         LEFT JOIN document_collections dc ON dc.collection_id = c.id
         WHERE c.id = ? GROUP BY c.id`,
      )
      .get(id) as CollectionRow | undefined;
    return row ? this.toCollection(row) : null;
  }

  createCollection(name: string) {
    return transaction(this.sql, () => {
      const existing = this.sql
        .prepare("SELECT id FROM collections WHERE name = ? COLLATE NOCASE")
        .get(name) as { id: string } | undefined;
      if (existing) return { kind: "duplicate" as const, collection: this.getCollection(existing.id)! };
      const id = randomUUID();
      const timestamp = now();
      this.sql
        .prepare("INSERT INTO collections(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(id, name, timestamp, timestamp);
      return { kind: "created" as const, collection: this.getCollection(id)! };
    });
  }

  renameCollection(id: string, name: string) {
    return transaction(this.sql, () => {
      const current = this.getCollection(id);
      if (!current) return { kind: "missing" as const };
      const duplicate = this.sql
        .prepare("SELECT id FROM collections WHERE name = ? COLLATE NOCASE AND id <> ?")
        .get(name, id) as { id: string } | undefined;
      if (duplicate) return { kind: "duplicate" as const, collection: this.getCollection(duplicate.id)! };
      this.sql.prepare("UPDATE collections SET name = ?, updated_at = ? WHERE id = ?").run(name, now(), id);
      return { kind: "renamed" as const, collection: this.getCollection(id)! };
    });
  }

  deleteCollection(id: string) {
    return transaction(this.sql, () => {
      const current = this.getCollection(id);
      if (!current) return { kind: "missing" as const };
      const documentIds = (
        this.sql
          .prepare("SELECT document_id AS id FROM document_collections WHERE collection_id = ? ORDER BY document_id")
          .all(id) as Array<{ id: string }>
      ).map(({ id: documentId }) => documentId);
      this.touchDocuments(documentIds, now());
      this.sql.prepare("DELETE FROM collections WHERE id = ?").run(id);
      return { kind: "deleted" as const, affectedDocuments: documentIds.length };
    });
  }

  mergeCollection(id: string, targetId: string) {
    return transaction(this.sql, () => {
      const source = this.getCollection(id);
      const target = this.getCollection(targetId);
      if (!source || !target) return { kind: "missing" as const };
      if (source.id === target.id) return { kind: "same" as const };
      const documentIds = (
        this.sql
          .prepare("SELECT document_id AS id FROM document_collections WHERE collection_id = ? ORDER BY document_id")
          .all(id) as Array<{ id: string }>
      ).map(({ id: documentId }) => documentId);
      this.sql
        .prepare(
          `INSERT OR IGNORE INTO document_collections(document_id, collection_id)
           SELECT document_id, ? FROM document_collections WHERE collection_id = ?`,
        )
        .run(targetId, id);
      this.sql.prepare("DELETE FROM collections WHERE id = ?").run(id);
      this.touchDocuments(documentIds, now());
      return {
        kind: "merged" as const,
        collection: this.getCollection(targetId)!,
        affectedDocuments: documentIds.length,
      };
    });
  }

  batchDocuments(targets: Array<{ id: string; revision: number }>, action: BatchDocumentAction, value?: string) {
    return transaction(this.sql, () => {
      const documentIds = targets.map(({ id }) => id);
      const documents = documentIds.map((id) => this.getDocument(id));
      const missing = documentIds.filter((_, index) => !documents[index]);
      if (missing.length) return { kind: "missing" as const, documentIds: missing };
      const current = documents as KnowledgeDocument[];
      const conflicts = current
        .filter((document, index) => document.revision !== targets[index]!.revision)
        .map(({ id }) => id);
      if (conflicts.length) return { kind: "conflict" as const, documentIds: conflicts };
      const expectsDeleted = action === "restore";
      const invalidState = current
        .filter((document) => expectsDeleted ? !document.deletedAt : Boolean(document.deletedAt))
        .map(({ id }) => id);
      if (invalidState.length) return { kind: "invalid_state" as const, documentIds: invalidState };

      if ((action === "add-tag" || action === "remove-tag") && !value) {
        return { kind: "invalid_tag" as const };
      }
      if (action === "add-collection" || action === "remove-collection") {
        if (!value || !this.getCollection(value)) return { kind: "invalid_collection" as const };
      }

      const storedTag = action === "add-tag" || action === "remove-tag" ? this.getManagedTag(value!) : null;
      let changedIds: string[];
      if (action === "add-tag") {
        changedIds = current
          .filter((document) => !storedTag || !document.tags.includes(storedTag.name))
          .map(({ id }) => id);
        const overLimit = current
          .filter((document) => changedIds.includes(document.id) && document.tags.length >= 50)
          .map(({ id }) => id);
        if (overLimit.length) return { kind: "tag_limit" as const, documentIds: overLimit };
      } else if (action === "remove-tag") {
        changedIds = storedTag
          ? current.filter((document) => document.tags.includes(storedTag.name)).map(({ id }) => id)
          : [];
      } else if (action === "add-collection") {
        changedIds = current.filter((document) => !document.collections.some(({ id }) => id === value)).map(({ id }) => id);
        const overLimit = current
          .filter((document) => changedIds.includes(document.id) && document.collections.length >= 100)
          .map(({ id }) => id);
        if (overLimit.length) return { kind: "collection_limit" as const, documentIds: overLimit };
      } else if (action === "remove-collection") {
        changedIds = current.filter((document) => document.collections.some(({ id }) => id === value)).map(({ id }) => id);
      } else if (action === "archive") {
        changedIds = current.filter((document) => !document.archivedAt).map(({ id }) => id);
      } else if (action === "unarchive") {
        changedIds = current.filter((document) => Boolean(document.archivedAt)).map(({ id }) => id);
      } else {
        changedIds = [...documentIds];
      }

      const timestamp = now();
      if (changedIds.length) {
        const placeholders = changedIds.map(() => "?").join(", ");
        if (action === "add-tag") {
          this.sql.prepare("INSERT INTO tags(name) VALUES (?) ON CONFLICT(name) DO NOTHING").run(value!);
          const tag = this.sql.prepare("SELECT id FROM tags WHERE name = ? COLLATE NOCASE").get(value!) as { id: number };
          const insert = this.sql.prepare("INSERT INTO document_tags(document_id, tag_id) VALUES (?, ?)");
          for (const id of changedIds) insert.run(id, tag.id);
        } else if (action === "remove-tag") {
          this.sql
            .prepare(
              `DELETE FROM document_tags WHERE document_id IN (${placeholders}) AND tag_id IN (
                 SELECT id FROM tags WHERE name = ? COLLATE NOCASE
               )`,
            )
            .run(...changedIds, value!);
          this.sql.prepare("DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM document_tags WHERE tag_id = tags.id)").run();
        } else if (action === "add-collection") {
          const insert = this.sql.prepare("INSERT INTO document_collections(document_id, collection_id) VALUES (?, ?)");
          for (const id of changedIds) insert.run(id, value!);
        } else if (action === "remove-collection") {
          this.sql
            .prepare(`DELETE FROM document_collections WHERE document_id IN (${placeholders}) AND collection_id = ?`)
            .run(...changedIds, value!);
        } else if (action === "archive") {
          this.sql.prepare(`UPDATE documents SET archived_at = ? WHERE id IN (${placeholders})`).run(timestamp, ...changedIds);
        } else if (action === "unarchive") {
          this.sql.prepare(`UPDATE documents SET archived_at = NULL WHERE id IN (${placeholders})`).run(...changedIds);
        } else if (action === "trash") {
          this.sql.prepare(`UPDATE documents SET deleted_at = ? WHERE id IN (${placeholders})`).run(timestamp, ...changedIds);
          for (const id of changedIds) this.invalidateSemanticIndex(id);
        } else if (action === "restore") {
          this.sql.prepare(`UPDATE documents SET deleted_at = NULL WHERE id IN (${placeholders})`).run(...changedIds);
        }
        this.touchDocuments(changedIds, timestamp, action === "add-tag" || action === "remove-tag");
      }
      const changed = new Set(changedIds);
      return {
        kind: "updated" as const,
        response: {
          affectedDocuments: changedIds.length,
          results: documentIds.map((id) => ({
            id,
            changed: changed.has(id),
            revision: this.getDocument(id)!.revision,
          })),
        } satisfies BatchDocumentsResponse,
      };
    });
  }

  updateDocument(id: string, revision: number, patch: DocumentPatch, recordHistory = true) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.deletedAt) return { kind: "deleted" as const, document: current };
      if (current.revision !== revision) return { kind: "conflict" as const, document: current };

      const timestamp = now();
      const assignments = ["revision = revision + 1", "updated_at = ?"];
      const values: Array<string | number | null> = [timestamp];
      if (patch.title !== undefined) {
        assignments.push("title = ?", "title_edited = 1");
        values.push(patch.title);
      }
      if (patch.markdown !== undefined) {
        assignments.push("markdown = ?", "markdown_edited = 1");
        values.push(patch.markdown);
      }
      if (patch.author !== undefined) {
        assignments.push("author = ?", "author_edited = 1");
        values.push(patch.author);
      }
      if (patch.publishedAt !== undefined) {
        assignments.push("published_at = ?", "published_at_edited = 1");
        values.push(patch.publishedAt);
      }
      if (patch.sourceNote !== undefined) {
        assignments.push("source_note = ?");
        values.push(patch.sourceNote);
      }
      if (patch.favorite !== undefined) {
        assignments.push("favorite = ?");
        values.push(Number(patch.favorite));
      }
      if (patch.archived !== undefined) {
        assignments.push("archived_at = ?");
        values.push(patch.archived ? timestamp : null);
      }
      if (patch.folderId !== undefined) {
        if (patch.folderId !== null && !this.getFolder(patch.folderId)) {
          return { kind: "invalid_folder" as const, document: current };
        }
        assignments.push("folder_id = ?");
        values.push(patch.folderId);
      }
      if (patch.collectionIds !== undefined) {
        const missingCollectionIds = this.missingCollectionIds(patch.collectionIds);
        if (missingCollectionIds.length) {
          return { kind: "invalid_collections" as const, missingCollectionIds, document: current };
        }
      }
      this.sql
        .prepare(`UPDATE documents SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values, id);

      if (patch.tags !== undefined) this.replaceTags(id, patch.tags);
      if (patch.collectionIds !== undefined) this.replaceCollections(id, patch.collectionIds);
      if (patch.title !== undefined && patch.markdown !== undefined && patch.tags !== undefined) {
        this.sql
          .prepare(
            `UPDATE document_drafts
             SET draft_revision = draft_revision + 1, deleted = 1, updated_at = ?
             WHERE document_id = ? AND title = ? AND markdown = ? AND tags_json = ? AND deleted = 0`,
          )
          .run(timestamp, id, patch.title, patch.markdown, JSON.stringify(patch.tags));
      }
      const document = this.getDocument(id)!;
      if (patch.title !== undefined || patch.markdown !== undefined) this.invalidateSemanticIndex(id);
      if (recordHistory && (document.title !== current.title || document.markdown !== current.markdown ||
        JSON.stringify(document.tags) !== JSON.stringify(current.tags))) {
        this.recordRevision(document);
      }
      return { kind: "updated" as const, document };
    });
  }

  private replaceTags(documentId: string, tags: string[]) {
    this.sql.prepare("DELETE FROM document_tags WHERE document_id = ?").run(documentId);
    for (const name of tags) {
      this.sql.prepare("INSERT INTO tags(name) VALUES (?) ON CONFLICT(name) DO NOTHING").run(name);
      const tag = this.sql.prepare("SELECT id FROM tags WHERE name = ? COLLATE NOCASE").get(name) as {
        id: number;
      };
      this.sql.prepare("INSERT INTO document_tags(document_id, tag_id) VALUES (?, ?)").run(documentId, tag.id);
    }
    this.sql.prepare("DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM document_tags WHERE tag_id = tags.id)").run();
  }

  private missingCollectionIds(collectionIds: string[]) {
    if (!collectionIds.length) return [];
    const placeholders = collectionIds.map(() => "?").join(", ");
    const found = new Set(
      (
        this.sql.prepare(`SELECT id FROM collections WHERE id IN (${placeholders})`).all(...collectionIds) as Array<{
          id: string;
        }>
      ).map(({ id }) => id),
    );
    return collectionIds.filter((id) => !found.has(id));
  }

  private replaceCollections(documentId: string, collectionIds: string[]) {
    this.sql.prepare("DELETE FROM document_collections WHERE document_id = ?").run(documentId);
    const insert = this.sql.prepare(
      "INSERT INTO document_collections(document_id, collection_id) VALUES (?, ?)",
    );
    for (const collectionId of collectionIds) insert.run(documentId, collectionId);
  }

  private recordRevision(document: KnowledgeDocument, ifMissing = false) {
    this.sql
      .prepare(
        `INSERT INTO document_revisions(document_id, revision, title, markdown, tags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ${ifMissing ? "ON CONFLICT(document_id, revision) DO NOTHING" : ""}`,
      )
      .run(
        document.id,
        document.revision,
        document.title,
        document.markdown,
        JSON.stringify(document.tags),
        document.updatedAt,
      );
  }

  listDocumentHistory(id: string, before: number | null) {
    if (!this.sql.prepare("SELECT 1 FROM documents WHERE id = ? AND deleted_at IS NULL AND kind = 'article'").get(id)) return null;
    const rows = this.sql.prepare(`SELECT revision, title, substr(markdown, 1, 360) AS preview, created_at AS createdAt
      FROM document_revisions WHERE document_id = ? ${before === null ? "" : "AND revision < ?"}
      ORDER BY revision DESC LIMIT ?`).all(id, ...(before === null ? [] : [before]), DOCUMENT_HISTORY_PAGE_SIZE + 1) as unknown as HistoryEntry[];
    return historyPage(rows);
  }

  getDocumentRevision(id: string, revision: number): DocumentRevision | null {
    const row = this.sql.prepare(`SELECT r.revision, r.title, r.markdown, r.tags_json, r.created_at AS createdAt
      FROM document_revisions r JOIN documents d ON d.id = r.document_id
      WHERE r.document_id = ? AND r.revision = ? AND d.deleted_at IS NULL AND d.kind = 'article'`)
      .get(id, revision) as (Omit<DocumentRevision, "tags"> & { tags_json: string }) | undefined;
    if (!row) return null;
    const { tags_json, ...version } = row;
    return { ...version, tags: JSON.parse(tags_json) };
  }

  listDocumentRevisions(id: string): DocumentRevision[] | null {
    if (!this.getDocument(id)) return null;
    return (
      this.sql
        .prepare(
          `SELECT revision, title, markdown, tags_json, created_at
           FROM document_revisions WHERE document_id = ? ORDER BY revision DESC`,
        )
        .all(id) as Array<{
        revision: number;
        title: string;
        markdown: string;
        tags_json: string;
        created_at: string;
      }>
    ).map((row) => ({
      revision: row.revision,
      title: row.title,
      markdown: row.markdown,
      tags: JSON.parse(row.tags_json) as string[],
      createdAt: row.created_at,
    }));
  }

  restoreDocumentRevision(id: string, targetRevision: number, currentRevision: number) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.deletedAt) return { kind: "deleted" as const, document: current };
      if (current.revision !== currentRevision) return { kind: "conflict" as const, document: current };
      const target = this.sql
        .prepare(
          `SELECT title, markdown, tags_json FROM document_revisions
           WHERE document_id = ? AND revision = ?`,
        )
        .get(id, targetRevision) as { title: string; markdown: string; tags_json: string } | undefined;
      if (!target) return { kind: "revision_missing" as const };

      const timestamp = now();
      this.sql
        .prepare(
          `UPDATE documents SET title = ?, markdown = ?, title_edited = 1, markdown_edited = 1,
             revision = revision + 1, updated_at = ? WHERE id = ?`,
        )
        .run(target.title, target.markdown, timestamp, id);
      this.invalidateSemanticIndex(id);
      this.replaceTags(id, JSON.parse(target.tags_json) as string[]);
      const document = this.getDocument(id)!;
      this.recordRevision(current, true);
      this.recordRevision(document);
      return { kind: "restored" as const, document };
    });
  }

  softDeleteDocument(id: string, revision: number) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.revision !== revision) return { kind: "conflict" as const, document: current };
      if (current.deletedAt) return { kind: "already_deleted" as const, document: current };
      const timestamp = now();
      this.sql
        .prepare("UPDATE documents SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(timestamp, timestamp, id);
      this.invalidateSemanticIndex(id);
      return { kind: "deleted" as const, document: this.getDocument(id)! };
    });
  }

  restoreDocument(id: string, revision: number) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.revision !== revision) return { kind: "conflict" as const, document: current };
      if (!current.deletedAt) return { kind: "not_deleted" as const, document: current };
      const timestamp = now();
      this.sql
        .prepare("UPDATE documents SET deleted_at = NULL, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(timestamp, id);
      return { kind: "restored" as const, document: this.getDocument(id)! };
    });
  }

  permanentlyDeleteDocument(id: string, revision: number, draftRevision: number | null) {
    const result = transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (!current.deletedAt) return { kind: "not_deleted" as const, document: current };
      if (current.revision !== revision) return { kind: "conflict" as const, document: current };
      const draft = this.getDocumentDraft(id);
      if (draft && draft.draftRevision !== draftRevision) {
        return { kind: "draft_exists" as const, document: current };
      }
      const active = this.sql
        .prepare(
          `SELECT 1 AS found FROM capture_jobs
           WHERE document_id = ? AND status = 'running'
           UNION ALL
           SELECT 1 FROM document_assets
           WHERE document_id = ? AND status IN ('queued', 'fetching')
           LIMIT 1`,
        )
        .get(id, id) as { found: number } | undefined;
      if (active) return { kind: "capture_running" as const, document: current };

      const snapshotPaths = (
        this.sql
          .prepare(
            `SELECT DISTINCT c.snapshot_path FROM captures c
             WHERE c.document_id = ? AND c.snapshot_path IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM captures other
                 WHERE other.snapshot_path = c.snapshot_path AND other.document_id <> c.document_id
               )`,
          )
          .all(id) as Array<{ snapshot_path: string }>
      ).map(({ snapshot_path }) => snapshot_path);
      const assetHashes = (
        this.sql
          .prepare(
            `SELECT DISTINCT da.asset_hash AS hash FROM document_assets da
             WHERE da.document_id = ? AND da.asset_hash IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM home_covers h WHERE h.hash=da.asset_hash)
               AND NOT EXISTS (
                 SELECT 1 FROM document_assets other
                 WHERE other.asset_hash = da.asset_hash AND other.document_id <> da.document_id
               )`,
          )
          .all(id) as Array<{ hash: string }>
      ).map(({ hash }) => hash);
      const paperFileHashes = current.kind === "paper"
        ? (this.sql.prepare(`SELECT p.source_hash AS hash FROM papers p
             WHERE p.id = ? AND NOT EXISTS (
               SELECT 1 FROM papers other WHERE other.source_hash = p.source_hash AND other.id <> p.id
             )`).all(id) as Array<{ hash: string }>).map(({ hash }) => hash)
        : [];
      const relativePaths = [...snapshotPaths, ...assetHashes.map((hash) => `assets/${hash}`), ...paperFileHashes.map((hash) => `assets/${hash}`)];
      try {
        for (const relativePath of relativePaths) {
          const path = this.storagePath(relativePath);
          try {
            if (!lstatSync(path).isFile()) throw new Error("Stored path is not a file");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      } catch {
        return { kind: "snapshot_failed" as const };
      }

      const timestamp = now();
      for (const path of relativePaths) {
        this.sql
          .prepare(
            `INSERT INTO file_deletions(path, created_at, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(path) DO NOTHING`,
          )
          .run(path, timestamp, timestamp);
      }
      this.sql.prepare("DELETE FROM documents WHERE id = ?").run(id);
      for (const hash of assetHashes) {
        this.sql
          .prepare("DELETE FROM assets WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM document_assets WHERE asset_hash = ?)")
          .run(hash, hash);
      }
      for (const hash of paperFileHashes) {
        this.sql.prepare("DELETE FROM paper_files WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM papers WHERE source_hash = ?)").run(hash, hash);
      }
      this.sql.prepare("DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM document_tags WHERE tag_id = tags.id)").run();
      return { kind: "deleted" as const, removedPaperHashes: paperFileHashes };
    });
    if (result.kind === "deleted") {
      this.processPendingFileDeletions();
      // Page images are removed only after the deletion has committed: rolling
      // the transaction back must not leave a surviving paper without them.
      for (const hash of result.removedPaperHashes) this.deletePaperPageImages(hash);
    }
    return result;
  }

  private storagePath(relativePath: string) {
    const snapshot = /^snapshots\/([a-zA-Z0-9-]+\.html\.gz)$/u.exec(relativePath);
    if (snapshot) {
      const root = resolve(this.snapshotsDir);
      if (!lstatSync(root).isDirectory()) throw new Error("Stored path is outside storage");
      return join(root, snapshot[1]);
    }
    const asset = /^assets\/([a-f0-9]{64})$/u.exec(relativePath);
    if (asset) {
      const root = resolve(this.assetsDir);
      if (!lstatSync(root).isDirectory()) throw new Error("Stored path is outside storage");
      return join(root, asset[1]);
    }
    throw new Error("Stored path is outside storage");
  }

  private snapshotPath(relativePath: string) {
    if (!relativePath.startsWith("snapshots/")) throw new Error("Snapshot path is outside storage");
    return this.storagePath(relativePath);
  }

  queueSnapshotDeletions(paths: string[]) {
    for (const path of paths) this.snapshotPath(path);
    return this.queueFileDeletions(paths);
  }

  queueFileDeletions(paths: string[]) {
    return transaction(this.sql, () => {
      const timestamp = now();
      const queued: string[] = [];
      const referenced: string[] = [];
      for (const path of new Set(paths)) {
        this.storagePath(path);
        const assetHash = /^assets\/([a-f0-9]{64})$/u.exec(path)?.[1];
        // shortcut: retain registered covers, including pending uploads; add leased GC only with backup retention support.
        const inUse = assetHash
          ? this.sql.prepare("SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM document_assets WHERE asset_hash = ?) OR EXISTS (SELECT 1 FROM paper_files WHERE hash = ?) OR EXISTS (SELECT 1 FROM home_covers WHERE hash = ?)").get(assetHash, assetHash, assetHash)
          : this.sql.prepare("SELECT 1 AS found FROM captures WHERE snapshot_path = ? LIMIT 1").get(path);
        if (inUse) {
          referenced.push(path);
          continue;
        }
        if (assetHash) {
          this.sql.prepare("DELETE FROM assets WHERE hash = ?").run(assetHash);
          this.sql.prepare("DELETE FROM paper_files WHERE hash = ?").run(assetHash);
        }
        const result = this.sql
          .prepare(
            `INSERT INTO file_deletions(path, created_at, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(path) DO NOTHING`,
          )
          .run(path, timestamp, timestamp);
        if (result.changes === 1) queued.push(path);
      }
      return { queued, referenced };
    });
  }

  cleanupUnreferencedAssets() {
    const paths = readdirSync(this.assetsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^[a-f0-9]{64}$/u.test(entry.name))
      .map((entry) => `assets/${entry.name}`);
    const result = this.queueFileDeletions(paths);
    this.processPendingFileDeletions();
    return result;
  }

  processPendingFileDeletions() {
    const rows = this.sql.prepare("SELECT path FROM file_deletions ORDER BY created_at").all() as Array<{
      path: string;
    }>;
    for (const row of rows) {
      try {
        const path = this.storagePath(row.path);
        const hash = /^assets\/([a-f0-9]{64})$/u.exec(row.path)?.[1];
        if (hash && this.sql.prepare("SELECT 1 WHERE EXISTS(SELECT 1 FROM document_assets WHERE asset_hash=?) OR EXISTS(SELECT 1 FROM paper_files WHERE hash=?) OR EXISTS(SELECT 1 FROM home_covers WHERE hash=?)").get(hash,hash,hash)) {
          this.sql.prepare("DELETE FROM file_deletions WHERE path=?").run(row.path);
          continue;
        }
        try {
          if (!lstatSync(path).isFile()) throw new Error("Stored path is not a file");
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.sql.prepare("DELETE FROM file_deletions WHERE path = ?").run(row.path);
      } catch (error) {
        this.sql
          .prepare(
            `UPDATE file_deletions SET attempts = attempts + 1, last_error = ?, updated_at = ?
             WHERE path = ?`,
          )
          .run(error instanceof Error ? error.message.slice(0, 1000) : "File deletion failed", now(), row.path);
      }
    }
  }

  retryDocument(id: string) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.deletedAt) return { kind: "deleted" as const, document: current };
      if (current.status !== "failed") return { kind: "not_failed" as const, document: current };
      const timestamp = now();
      this.sql
        .prepare(
          `UPDATE documents
           SET status = 'queued', warning = NULL, error_code = NULL, error_message = NULL,
               revision = revision + 1, updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, id);
      this.sql
        .prepare(
          `INSERT INTO capture_jobs(document_id, status, available_at, created_at, updated_at)
           VALUES (?, 'queued', ?, ?, ?)`,
        )
        .run(id, timestamp, timestamp, timestamp);
      return { kind: "queued" as const, document: this.getDocument(id)! };
    });
  }

  convertFailedDocumentToManual(id: string, revision: number) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      if (current.deletedAt) return { kind: "deleted" as const, document: current };
      if (current.revision !== revision) return { kind: "conflict" as const, document: current };
      if (current.status !== "failed") return { kind: "not_failed" as const, document: current };
      const timestamp = now();
      this.sql.prepare(
        `UPDATE documents
         SET status = 'ready', warning = '自动抓取受限；正文由用户手动摘录',
             error_code = NULL, error_message = NULL, capture_mode = NULL,
             revision = revision + 1, updated_at = ? WHERE id = ?`,
      ).run(timestamp, id);
      const document = this.getDocument(id)!;
      this.recordRevision(document);
      return { kind: "converted" as const, document };
    });
  }

  cancelQueuedCapture(id: string) {
    return transaction(this.sql, () => {
      const current = this.getDocument(id);
      if (!current) return { kind: "missing" as const };
      const timestamp = now();
      const cancelled = this.sql
        .prepare(
          `UPDATE capture_jobs
           SET status = 'failed', last_error = 'Capture cancelled by user', updated_at = ?
           WHERE document_id = ? AND status = 'queued'`,
        )
        .run(timestamp, id);
      if (cancelled.changes !== 1) return { kind: "not_queued" as const, document: current };
      this.sql
        .prepare(
          `UPDATE documents
           SET status = 'failed', warning = NULL, error_code = 'CAPTURE_CANCELLED',
               error_message = 'Capture cancelled by user', revision = revision + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(timestamp, id);
      return { kind: "cancelled" as const, document: this.getDocument(id)! };
    });
  }

  getCaptureQueueCounts() {
    const row = this.sql
      .prepare(
        `SELECT
           sum(CASE WHEN j.status = 'running' THEN 1 ELSE 0 END) AS active,
           sum(CASE WHEN j.status = 'queued' AND d.deleted_at IS NULL THEN 1 ELSE 0 END) AS queued
         FROM capture_jobs j JOIN documents d ON d.id = j.document_id`,
      )
      .get() as { active: number | null; queued: number | null };
    return { active: Number(row.active ?? 0), queued: Number(row.queued ?? 0) };
  }

  claimNextCapture(): CaptureJob | null {
    return transaction(this.sql, () => {
      const timestamp = now();
      const row = this.sql
        .prepare(
          `SELECT j.id, j.document_id, d.source_url
           FROM capture_jobs j JOIN documents d ON d.id = j.document_id
           WHERE j.status = 'queued' AND j.available_at <= ? AND d.deleted_at IS NULL
           ORDER BY j.id LIMIT 1`,
        )
        .get(timestamp) as { id: number; document_id: string; source_url: string } | undefined;
      if (!row) return null;

      const captureId = randomUUID();
      this.sql
        .prepare(
          `UPDATE capture_jobs
           SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, row.id);
      this.sql
        .prepare("UPDATE documents SET status = 'fetching', updated_at = ? WHERE id = ?")
        .run(timestamp, row.document_id);
      this.sql
        .prepare(
          `INSERT INTO captures(id, document_id, job_id, request_url, status, started_at)
           VALUES (?, ?, ?, ?, 'fetching', ?)`,
        )
        .run(captureId, row.document_id, row.id, row.source_url, timestamp);
      return {
        id: row.id,
        captureId,
        documentId: row.document_id,
        url: row.source_url,
      };
    });
  }

  markExtracting(job: CaptureJob, mode: CaptureMode, httpStatus: number | null) {
    const timestamp = now();
    transaction(this.sql, () => {
      this.sql
        .prepare("UPDATE documents SET status = 'extracting', updated_at = ? WHERE id = ?")
        .run(timestamp, job.documentId);
      this.sql
        .prepare("UPDATE captures SET status = 'extracting', mode = ?, http_status = ? WHERE id = ?")
        .run(mode, httpStatus, job.captureId);
    });
  }

  planCaptureSnapshot(job: CaptureJob, snapshotPath: string) {
    this.snapshotPath(snapshotPath);
    const result = this.sql
      .prepare("UPDATE captures SET snapshot_path = ? WHERE id = ? AND document_id = ? AND job_id = ?")
      .run(snapshotPath, job.captureId, job.documentId, job.id);
    if (result.changes !== 1) throw new Error("Capture is no longer active");
  }

  completeCapture(job: CaptureJob, result: CaptureResult, snapshotPath: string | null) {
    const timestamp = now();
    transaction(this.sql, () => {
      this.sql
        .prepare(
          `UPDATE documents SET
             final_url = ?,
             canonical_url = ?,
             title = CASE WHEN title_edited = 0 THEN ? ELSE title END,
             author = CASE WHEN author_edited = 0 THEN ? ELSE author END,
             published_at = CASE WHEN published_at_edited = 0 THEN ? ELSE published_at END,
             markdown = CASE WHEN markdown_edited = 0 THEN ? ELSE markdown END,
             status = 'ready', warning = ?, error_code = NULL, error_message = NULL,
             capture_mode = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          result.finalUrl,
          result.canonicalUrl,
          result.title,
          result.author,
          result.publishedAt,
          result.markdown,
          result.warning,
          result.mode,
          timestamp,
          job.documentId,
        );
      this.invalidateSemanticIndex(job.documentId);
      this.sql
        .prepare(
          `UPDATE captures SET status = 'ready', mode = ?, http_status = ?, snapshot_path = ?,
             final_url = ?, extracted_title = ?, extracted_author = ?,
             extracted_published_at = ?, extracted_canonical_url = ?, extracted_markdown = ?,
             extractor_version = ?, warning = ?, finished_at = ? WHERE id = ?`,
        )
        .run(
          result.mode,
          result.httpStatus,
          snapshotPath,
          result.finalUrl,
          result.title,
          result.author,
          result.publishedAt,
          result.canonicalUrl,
          result.markdown,
          result.extractorVersion ?? null,
          result.warning,
          timestamp,
          job.captureId,
        );
      this.sql
        .prepare("UPDATE capture_jobs SET status = 'done', updated_at = ? WHERE id = ?")
        .run(timestamp, job.id);
      this.recordRevision(this.getDocument(job.documentId)!);
    });
    return this.getDocument(job.documentId)!;
  }

  failCapture(job: CaptureJob, code: CaptureErrorCode, message: string) {
    const timestamp = now();
    transaction(this.sql, () => {
      this.sql
        .prepare(
          `UPDATE documents SET status = 'failed', error_code = ?, error_message = ?,
             warning = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`,
        )
        .run(code, message, timestamp, job.documentId);
      this.sql
        .prepare(
          `UPDATE captures SET status = 'failed', error_code = ?, error_message = ?,
             finished_at = ? WHERE id = ?`,
        )
        .run(code, message, timestamp, job.captureId);
      this.sql
        .prepare("UPDATE capture_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run(message, timestamp, job.id);
    });
    return this.getDocument(job.documentId)!;
  }

  hasPendingCaptures() {
    const row = this.sql
      .prepare(
        `SELECT 1 AS found FROM capture_jobs j JOIN documents d ON d.id = j.document_id
         WHERE j.status IN ('queued', 'running') AND d.deleted_at IS NULL LIMIT 1`,
      )
      .get() as { found: number } | undefined;
    return Boolean(row);
  }

}

export function openDatabase(dataDir: string) {
  return new KnowledgeDatabase(dataDir);
}
