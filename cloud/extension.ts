import { CLOUD_DOCUMENT_HISTORY_LIMIT } from "../shared/document-history";
import { SEMANTIC_FORMAT_VERSION } from "../shared/semantic";
import { escapeLike, paperPageTextSql, paperTextMatch, searchExcerptSql, searchMatches, searchTerms } from "../shared/search";

export interface D1Result<T = unknown> {
  results: T[];
  meta: { changes?: number };
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
  run<T = unknown>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(sql: string): D1Statement;
  batch?(statements: D1Statement[]): Promise<D1Result[]>;
}

export type BrowserKind = "chrome" | "firefox";

export class CloudHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly document?: unknown) {
    super(message);
  }
}

const encoder = new TextEncoder();
export const MAX_CLOUD_ROW_TEXT_BYTES = 1_900_000;
export const unsafeControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export async function jsonObject(request: Request, maxBytes = 2 * 1024 * 1024 + 16_384) {
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new CloudHttpError(415, "JSON_REQUIRED", "Content-Type must be application/json");
  }
  const declared = request.headers.get("Content-Length");
  if (declared && (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)) {
    throw new CloudHttpError(413, "REQUEST_TOO_LARGE", "JSON body is too large");
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new CloudHttpError(413, "REQUEST_TOO_LARGE", "JSON body is too large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value as Record<string, unknown>;
  } catch {
    throw new CloudHttpError(400, "INVALID_JSON", "Request body must be a JSON object");
  }
}

export function extensionOrigin(request: Request): { browser: BrowserKind; origin: string } {
  const origin = request.headers.get("Origin") || "";
  if (/^chrome-extension:\/\/[a-p]{32}$/u.test(origin)) return { browser: "chrome", origin };
  if (/^moz-extension:\/\/[0-9a-f-]{36}$/iu.test(origin)) return { browser: "firefox", origin };
  throw new CloudHttpError(403, "EXTENSION_ORIGIN_REJECTED", "Browser extension origin required");
}

export function extensionCors(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Zhiye-LLM-Key",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
}

function randomBase64Url(size: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

async function sha256(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function equalHex(left: string, right: string) {
  if (left.length !== right.length) return false;
  let different = 0;
  for (let index = 0; index < left.length; index += 1) different |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return different === 0;
}

function changes(result: D1Result) {
  return result.meta.changes ?? 0;
}

const epochGuardSql = `SELECT CASE
  WHEN EXISTS (SELECT 1 FROM app_settings WHERE key = 'data_epoch' AND value = ?) THEN 1
  ELSE json('invalid epoch')
END AS guarded`;

async function rethrowEpochError(db: D1Database, expectedEpoch: string, cause: unknown): Promise<never> {
  const current = await db.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").first<{ value: string }>();
  if (current?.value !== expectedEpoch) {
    throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud data changed; reload before writing");
  }
  throw cause;
}

export function epochGuardedDatabase(db: D1Database, expectedEpoch: string): D1Database {
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  const originals = new WeakMap<object, D1Statement>();
  const guardedBatch = async (statements: D1Statement[]) => {
    try {
      const result = await db.batch!([
        db.prepare(epochGuardSql).bind(expectedEpoch),
        ...statements.map((statement) => originals.get(statement as object) ?? statement),
      ]);
      return result.slice(1);
    } catch (cause) {
      return await rethrowEpochError(db, expectedEpoch, cause);
    }
  };
  const wrap = (statement: D1Statement): D1Statement => {
    const wrapped: D1Statement = {
      bind(...values) { return wrap(statement.bind(...values)); },
      first<T>() { return statement.first<T>(); },
      all<T>() { return statement.all<T>(); },
      async run<T>() { return (await guardedBatch([statement]))[0] as D1Result<T>; },
    };
    originals.set(wrapped as object, statement);
    return wrapped;
  };
  return {
    prepare(sql) { return wrap(db.prepare(sql)); },
    batch: guardedBatch,
  };
}

export async function recoverExpiredRestore(db: D1Database, epoch: string) {
  const reservation = /^restore:(\d+):/u.exec(epoch);
  if (!reservation || Number(reservation[1]) > Date.now()) return epoch;
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  const fresh = `cloud-${crypto.randomUUID()}`;
  const timestamp = new Date().toISOString();
  const [, released] = await db.batch([
    db.prepare(`UPDATE cloud_capture_jobs SET status = 'failed', error_code = 'RESTORE_INTERRUPTED',
      revision = revision + 1, updated_at = ? WHERE status IN ('queued', 'fetching')
      AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'data_epoch' AND value = ?)`).bind(timestamp, epoch),
    db.prepare(
      "UPDATE app_settings SET value = ?, revision = revision + 1, updated_at = ? WHERE key = 'data_epoch' AND value = ?",
    ).bind(fresh, timestamp, epoch),
  ]);
  if ((released?.meta.changes ?? 0) === 1) return fresh;
  return (await db.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").first<{ value: string }>())?.value ?? null;
}

function folderName(body: Record<string, unknown>) {
  if (Object.keys(body).some((key) => key !== "name") || typeof body.name !== "string") {
    throw new CloudHttpError(400, "INVALID_FOLDER_NAME", "name must be the only field and contain 1 to 100 characters");
  }
  const name = body.name.normalize("NFKC").trim();
  if (!name || name.length > 100 || unsafeControl.test(name)) {
    throw new CloudHttpError(400, "INVALID_FOLDER_NAME", "name must contain 1 to 100 safe characters");
  }
  return name;
}

export function folderIdValue(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || !value || value.length > 200 || value !== value.trim() || unsafeControl.test(value)) {
    throw new CloudHttpError(400, "INVALID_FOLDER_ID", "folderId must be null or a valid folder identifier");
  }
  return value;
}

export const FOLDER_PIN_SETTING_PREFIX = "folder_pin:";

interface FolderRow {
  id: string;
  pinned: 0 | 1 | null;
  name: string;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}

const folderColumns = `f.id, f.name,
  (SELECT CASE value WHEN 'true' THEN 1 ELSE 0 END FROM app_settings
    WHERE key = 'folder_pin:' || f.id) AS pinned,
  ((SELECT COUNT(*) FROM cloud_documents d WHERE d.folder_id = f.id AND d.deleted_at IS NULL) +
   (SELECT COUNT(*) FROM cloud_capture_jobs j WHERE j.folder_id = f.id
      AND j.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM cloud_documents d WHERE d.id = j.id))) AS documentCount,
  f.created_at AS createdAt, f.updated_at AS updatedAt`;

async function getFolder(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT ${folderColumns} FROM cloud_folders f WHERE f.id = ?`).bind(id).first<FolderRow>();
  return row && { ...row, pinned: row.pinned === null ? null : row.pinned === 1 };
}

export async function listFolders(db: D1Database) {
  const rows = await db.prepare(`SELECT ${folderColumns} FROM cloud_folders f ORDER BY f.name COLLATE NOCASE, f.id`).all<FolderRow>();
  return rows.results.map(row => ({ ...row, pinned: row.pinned === null ? null : row.pinned === 1 }));
}

export async function listKnowledgeMap(db: D1Database, url: URL) {
  const allowed = new Set(["cursor", "limit", "q", "kind", "folderId", "favorite"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
      throw new CloudHttpError(400, "INVALID_FILTER", "Knowledge map filters must be known and appear once");
    }
  }
  const cursorValue = url.searchParams.get("cursor") ?? "0";
  const limitValue = url.searchParams.get("limit") ?? "250";
  if (!/^(?:0|[1-9]\d*)$/u.test(cursorValue) || Number(cursorValue) > 1_000_000 || !/^[1-9]\d*$/u.test(limitValue) || Number(limitValue) > 500) {
    throw new CloudHttpError(400, "INVALID_PAGE", "Knowledge map cursor or limit is invalid");
  }
  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length > 200) throw new CloudHttpError(400, "INVALID_QUERY", "Knowledge map title query is too long");
  const kind = url.searchParams.get("kind");
  if (kind !== null && kind !== "article" && kind !== "paper") throw new CloudHttpError(400, "INVALID_FILTER", "kind must be article or paper");
  const folderId = url.searchParams.has("folderId") ? folderIdValue(url.searchParams.get("folderId")) : null;
  const favoriteValue = url.searchParams.get("favorite");
  if (favoriteValue !== null && favoriteValue !== "true" && favoriteValue !== "false") throw new CloudHttpError(400, "INVALID_FILTER", "favorite must be true or false");
  const documentWhere = ["d.deleted_at IS NULL"];
  const jobWhere = ["j.deleted_at IS NULL", "NOT EXISTS (SELECT 1 FROM cloud_documents existing WHERE existing.id = j.id)"];
  const documentValues: unknown[] = [];
  const jobValues: unknown[] = [];
  if (query) {
    const pattern = "%" + query.replace(/[\\%_]/gu, "\\$&") + "%";
    documentWhere.push("d.title LIKE ? ESCAPE '\\'");
    jobWhere.push("j.url LIKE ? ESCAPE '\\'");
    documentValues.push(pattern);
    jobValues.push(pattern);
  }
  if (kind) {
    documentWhere.push("d.kind = ?");
    documentValues.push(kind);
    if (kind === "paper") jobWhere.push("0");
  }
  if (folderId) {
    documentWhere.push("d.folder_id = ?");
    jobWhere.push("j.folder_id = ?");
    documentValues.push(folderId);
    jobValues.push(folderId);
  }
  if (favoriteValue !== null) {
    documentWhere.push("d.favorite = ?");
    documentValues.push(favoriteValue === "true" ? 1 : 0);
    if (favoriteValue === "true") jobWhere.push("0");
  }
  const documentCondition = documentWhere.join(" AND ");
  const jobCondition = jobWhere.join(" AND ");
  const semanticState = "CASE WHEN json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.enabled')=1 " +
    "THEN COALESCE(si.state,'pending') ELSE 'unavailable' END AS semanticState";
  const semanticSourceHash = "CASE WHEN json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.enabled')=1 " +
    "AND si.state='ready' THEN si.source_hash ELSE NULL END AS semanticSourceHash";
  const semanticModel = "CASE WHEN json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.enabled')=1 " +
    "AND si.state='ready' THEN si.model ELSE NULL END AS semanticModel";
  const semanticFormatVersion = "CASE WHEN json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.enabled')=1 " +
    "AND si.state='ready' THEN si.format_version ELSE NULL END AS semanticFormatVersion";
  const union = "SELECT d.id, d.kind, d.title, d.folder_id AS folderId, f.name AS folderName, " +
    "COALESCE(p.status, d.status) AS status, d.favorite, d.updated_at AS updatedAt, p.page_count AS pageCount, " + semanticState + ", " + semanticSourceHash + ", " + semanticModel + ", " + semanticFormatVersion +
    " FROM cloud_documents d LEFT JOIN cloud_folders f ON f.id = d.folder_id LEFT JOIN cloud_papers p ON p.id = d.id " +
    "LEFT JOIN cloud_semantic_indexes si ON si.document_id=d.id " +
    "AND si.model=json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.model') " +
    "AND si.format_version='" + SEMANTIC_FORMAT_VERSION + "' " +
    "WHERE " + documentCondition + " UNION ALL " +
    "SELECT j.id, 'article' AS kind, j.url AS title, j.folder_id AS folderId, f.name AS folderName, " +
    "j.status, 0 AS favorite, j.updated_at AS updatedAt, NULL AS pageCount, " +
    "CASE WHEN json_extract((SELECT value FROM app_settings WHERE key='semantic_settings'),'$.enabled')=1 THEN 'pending' ELSE 'unavailable' END AS semanticState, " +
    "NULL AS semanticSourceHash, NULL AS semanticModel, NULL AS semanticFormatVersion " +
    "FROM cloud_capture_jobs j LEFT JOIN cloud_folders f ON f.id = j.folder_id WHERE " + jobCondition;
  const values = [...documentValues, ...jobValues];
  const count = await db.prepare("SELECT COUNT(*) AS total FROM (" + union + ") map").bind(...values).first<{ total: number }>();
  const rows = await db.prepare("SELECT * FROM (" + union + ") map ORDER BY title COLLATE NOCASE, id LIMIT ? OFFSET ?")
    .bind(...values, Number(limitValue), Number(cursorValue)).all<Record<string, unknown>>();
  const total = Number(count?.total ?? 0);
  const next = Number(cursorValue) + rows.results.length;
  return {
    items: rows.results.map((row) => ({
      id: String(row.id), kind: row.kind as "article" | "paper", title: String(row.title),
      folderId: row.folderId ? String(row.folderId) : null, folderName: row.folderName ? String(row.folderName) : null,
      status: row.status as "ready" | "queued" | "fetching" | "extracting" | "failed", favorite: Boolean(row.favorite), archivedAt: null,
      updatedAt: String(row.updatedAt), pageCount: row.pageCount == null ? null : Number(row.pageCount),
      semanticState: row.semanticState as "unavailable" | "pending" | "indexing" | "ready" | "failed",
      semanticSourceHash: row.semanticSourceHash == null ? null : String(row.semanticSourceHash),
      semanticModel: row.semanticModel == null ? null : String(row.semanticModel),
      semanticFormatVersion: row.semanticFormatVersion == null ? null : String(row.semanticFormatVersion),
    })),
    folders: (await listFolders(db)).map(({ id, name }) => ({ id, name })),
    total, nextCursor: next < total ? String(next) : null,
  };
}

export async function createFolder(db: D1Database, body: Record<string, unknown>) {
  const name = folderName(body);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const result = await db.prepare(`INSERT INTO cloud_folders(id, name, created_at, updated_at)
    SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM cloud_folders WHERE name = ? COLLATE NOCASE)`)
    .bind(id, name, now, now, name).run();
  if (changes(result) !== 1) throw new CloudHttpError(409, "FOLDER_NAME_CONFLICT", "A folder with this name already exists");
  return { id, name, documentCount: 0, createdAt: now, updatedAt: now, pinned: null };
}

export async function updateFolder(db: D1Database, id: string, body: Record<string, unknown>) {
  folderIdValue(id);
  if (Object.hasOwn(body, "pinned") || Object.hasOwn(body, "legacy")) {
    // Separate column-equivalent preference writes: no read/modify/write of
    // the shared list, no interference with renames or document revisions.
    if (Object.keys(body).some(key => key !== "pinned" && key !== "legacy") ||
      typeof body.pinned !== "boolean" || (Object.hasOwn(body, "legacy") && (body.legacy !== true || body.pinned !== true))) {
      throw new CloudHttpError(400, "INVALID_FOLDER_PIN", "pinned must be boolean; legacy import may only set a previously unset pin");
    }
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO app_settings(key, value, updated_at)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM cloud_folders WHERE id = ?)
      ON CONFLICT(key) ${body.legacy === true ? "DO NOTHING" : "DO UPDATE SET value = excluded.value, revision = app_settings.revision + 1, updated_at = excluded.updated_at"}`)
      .bind(FOLDER_PIN_SETTING_PREFIX + id, JSON.stringify(body.pinned), now, id).run();
    const folder = await getFolder(db, id);
    if (!folder) throw new CloudHttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
    return folder;
  }
  const name = folderName(body);
  const now = new Date().toISOString();
  const result = await db.prepare(`UPDATE cloud_folders SET name = ?, updated_at = ?
    WHERE id = ? AND NOT EXISTS (
      SELECT 1 FROM cloud_folders WHERE name = ? COLLATE NOCASE AND id <> ?
    )`).bind(name, now, id, name, id).run();
  if (changes(result) !== 1) {
    if (!await getFolder(db, id)) throw new CloudHttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
    throw new CloudHttpError(409, "FOLDER_NAME_CONFLICT", "A folder with this name already exists");
  }
  return await getFolder(db, id);
}

export async function deleteFolder(db: D1Database, id: string, body: Record<string, unknown>) {
  folderIdValue(id);
  if (Object.keys(body).length) throw new CloudHttpError(400, "INVALID_FOLDER_DELETE", "Folder deletion accepts no options");
  if (!await getFolder(db, id)) throw new CloudHttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch API is unavailable");
  const now = new Date().toISOString();
  const [documents, jobs, deleted] = await db.batch([
    db.prepare("UPDATE cloud_documents SET folder_id = NULL, revision = revision + 1, updated_at = ? WHERE folder_id = ?").bind(now, id),
    db.prepare("UPDATE cloud_capture_jobs SET folder_id = NULL, revision = revision + 1, updated_at = ? WHERE folder_id = ?").bind(now, id),
    db.prepare("DELETE FROM cloud_folders WHERE id = ?").bind(id),
    db.prepare("DELETE FROM app_settings WHERE key = ?").bind(FOLDER_PIN_SETTING_PREFIX + id),
  ]);
  if (changes(deleted) !== 1) throw new CloudHttpError(404, "FOLDER_NOT_FOUND", "Folder not found");
  return { deleted: true as const, affectedDocuments: changes(documents) + changes(jobs) };
}

export function documentFolderFilter(url: URL) {
  const folderValues = url.searchParams.getAll("folderId");
  const unfiledValues = url.searchParams.getAll("unfiled");
  if (folderValues.length > 1 || unfiledValues.length > 1 || (folderValues.length && unfiledValues.length) ||
    (unfiledValues.length === 1 && unfiledValues[0] !== "true" && unfiledValues[0] !== "false")) {
    throw new CloudHttpError(400, "INVALID_FILTER", "folderId and unfiled must be valid and cannot be combined");
  }
  return {
    folderId: folderValues.length ? folderIdValue(folderValues[0]) : null,
    unfiled: unfiledValues.length ? unfiledValues[0] === "true" : null,
  };
}

export function documentTrashFilter(url: URL) {
  const values = url.searchParams.getAll("trash");
  if (values.length > 1 || (values.length === 1 && values[0] !== "only")) {
    throw new CloudHttpError(400, "INVALID_TRASH_FILTER", "trash must be omitted or equal only");
  }
  return values[0] === "only";
}

export async function createPairingCode(db: D1Database) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const code = [...bytes].map((byte) => alphabet[byte & 31]).join("");
  const expiresAt = Date.now() + 5 * 60_000;
  await db.prepare(
    `INSERT INTO browser_extension_pairing_code(singleton, code_hash, expires_at, failures)
     VALUES (1, ?, ?, 0)
     ON CONFLICT(singleton) DO UPDATE SET code_hash = excluded.code_hash,
       expires_at = excluded.expires_at, failures = 0`,
  ).bind(await sha256(code), expiresAt).run();
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

export async function listPairings(db: D1Database) {
  const result = await db.prepare(
    "SELECT id, browser, created_at AS createdAt FROM browser_extension_pairings ORDER BY created_at DESC",
  ).all<{ id: string; browser: BrowserKind; createdAt: string }>();
  return result.results;
}

export async function revokePairing(db: D1Database, id: string) {
  return changes(await db.prepare("DELETE FROM browser_extension_pairings WHERE id = ?").bind(id).run()) === 1;
}

export async function exchangePairing(db: D1Database, body: Record<string, unknown>, browser: BrowserKind) {
  if (Object.keys(body).some((key) => key !== "code" && key !== "browser") || body.browser !== browser ||
    typeof body.code !== "string" || !/^[A-Z2-9]{10}$/u.test(body.code)) {
    throw new CloudHttpError(400, "INVALID_PAIRING_REQUEST", "A valid pairing code and browser are required");
  }
  const row = await db.prepare(
    "SELECT code_hash AS codeHash, expires_at AS expiresAt, failures FROM browser_extension_pairing_code WHERE singleton = 1",
  ).first<{ codeHash: string; expiresAt: number; failures: number }>();
  const candidateHash = await sha256(body.code);
  const now = Date.now();
  if (!row || row.expiresAt <= now || row.failures >= 5 || !equalHex(row.codeHash, candidateHash)) {
    if (row) {
      await db.prepare(
        `UPDATE browser_extension_pairing_code SET failures = failures + 1
         WHERE singleton = 1 AND code_hash = ? AND expires_at > ? AND failures < 5`,
      ).bind(row.codeHash, now).run();
    }
    throw new CloudHttpError(401, "PAIRING_CODE_REJECTED", "Pairing code is invalid or expired");
  }
  const consumed = await db.prepare(
    `DELETE FROM browser_extension_pairing_code
     WHERE singleton = 1 AND code_hash = ? AND expires_at > ? AND failures < 5`,
  ).bind(candidateHash, now).run();
  if (changes(consumed) !== 1) {
    throw new CloudHttpError(401, "PAIRING_CODE_REJECTED", "Pairing code is invalid or expired");
  }

  const token = randomBase64Url(32);
  const pairing = { id: crypto.randomUUID(), browser, createdAt: new Date().toISOString() };
  const inserted = await db.prepare(
    `INSERT INTO browser_extension_pairings(id, browser, token_hash, created_at)
     SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM browser_extension_pairings) < 20`,
  ).bind(pairing.id, browser, await sha256(token), pairing.createdAt).run();
  if (changes(inserted) !== 1) throw new CloudHttpError(409, "PAIRING_LIMIT", "Pairing limit reached");
  return { token, pairing };
}

export function clipInput(body: Record<string, unknown>) {
  const allowed = new Set(["sourceUrl", "title", "author", "publishedAt", "markdown"]);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    throw new CloudHttpError(400, "INVALID_EXTENSION_CLIP", "Extension clip contains an unknown field");
  }
  if (typeof body.sourceUrl !== "string" || body.sourceUrl.length > 8_192) {
    throw new CloudHttpError(400, "INVALID_URL", "A valid HTTP or HTTPS URL is required");
  }
  let sourceUrl: string;
  try {
    const url = new URL(body.sourceUrl.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) throw new Error("invalid");
    url.hash = "";
    sourceUrl = url.toString();
  } catch {
    throw new CloudHttpError(400, "INVALID_URL", "A valid HTTP or HTTPS URL is required");
  }
  if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 1_000) {
    throw new CloudHttpError(400, "INVALID_TITLE", "title must be non-empty and under 1000 characters");
  }
  if (typeof body.markdown !== "string" || !body.markdown.trim()) {
    throw new CloudHttpError(400, "INVALID_MARKDOWN", "markdown must be non-empty");
  }
  if (encoder.encode(body.markdown).byteLength > MAX_CLOUD_ROW_TEXT_BYTES) {
    throw new CloudHttpError(413, "MARKDOWN_TOO_LARGE", "markdown exceeds the D1 row budget");
  }
  if (unsafeControl.test(body.title) || unsafeControl.test(body.markdown)) {
    throw new CloudHttpError(400, "INVALID_CONTROL_CHARACTER", "clip text contains a control character");
  }
  const author = body.author === undefined || body.author === null ? null : body.author;
  if (author !== null && (typeof author !== "string" || !author.trim() || author.length > 1_000 || unsafeControl.test(author))) {
    throw new CloudHttpError(400, "INVALID_AUTHOR", "author must be null or a short non-empty string");
  }
  const publishedAt = body.publishedAt === undefined || body.publishedAt === null ? null : body.publishedAt;
  if (publishedAt !== null && (typeof publishedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(publishedAt) ||
    new Date(`${publishedAt}T00:00:00.000Z`).toISOString().slice(0, 10) !== publishedAt)) {
    throw new CloudHttpError(400, "INVALID_PUBLISHED_AT", "publishedAt must be a real YYYY-MM-DD date");
  }
  return { sourceUrl, title: body.title.trim(), author: author?.trim() ?? null, publishedAt, markdown: body.markdown };
}

/**
 * Resolves the pairing token on a clipper request. Callers verify before doing
 * any work that costs money, such as an AI request.
 */
export async function verifiedExtensionToken(db: D1Database, request: Request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.get("Authorization") || "");
  if (!match) throw new CloudHttpError(401, "EXTENSION_UNAUTHORIZED", "Extension token required");
  const tokenHash = await sha256(match[1]);
  const pairing = await db.prepare("SELECT id FROM browser_extension_pairings WHERE token_hash = ?")
    .bind(tokenHash).first<{ id: string }>();
  if (!pairing) throw new CloudHttpError(401, "EXTENSION_UNAUTHORIZED", "Extension token is invalid or revoked");
  return tokenHash;
}

/** Requires a token hash from {@link verifiedExtensionToken}. */
export async function createClip(db: D1Database, tokenHash: string, input: ReturnType<typeof clipInput>) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const inserted = await db.prepare(
    `INSERT INTO cloud_documents(
       id, source_url, final_url, canonical_url, title, author, published_at, markdown,
       status, source_note, revision, created_at, updated_at
     ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'ready', '浏览器扩展剪藏', 1, ?, ?
       WHERE EXISTS (SELECT 1 FROM browser_extension_pairings WHERE token_hash = ?)`,
  ).bind(
    id, input.sourceUrl, input.sourceUrl, input.sourceUrl, input.title, input.author,
    input.publishedAt, input.markdown, now, now, tokenHash,
  ).run();
  if (changes(inserted) !== 1) throw new CloudHttpError(401, "EXTENSION_UNAUTHORIZED", "Extension token was revoked before save");
  return { documentId: id };
}

export interface DocumentSummaryRow {
  id: string;
  kind: "article" | "paper";
  sourceUrl: string;
  finalUrl: string | null;
  canonicalUrl: string | null;
  title: string;
  author: string | null;
  status: "ready";
  folderId: string | null;
  favorite: number;
  revision: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DocumentRow extends DocumentSummaryRow {
  publishedAt: string | null;
  markdown: string;
  sourceNote: string;
}

export function documentSummary(row: DocumentSummaryRow) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    sourceUrl: row.sourceUrl,
    finalUrl: row.finalUrl,
    canonicalUrl: row.canonicalUrl,
    author: row.author,
    status: row.status,
    warning: null,
    errorCode: null,
    errorMessage: null,
    tags: [],
    collections: [],
    folderId: row.folderId,
    favorite: Boolean(row.favorite),
    archivedAt: null,
    revision: row.revision,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const summaryColumns = `id, source_url AS sourceUrl, final_url AS finalUrl, canonical_url AS canonicalUrl,
  kind, title, author, status, folder_id AS folderId, favorite, revision, deleted_at AS deletedAt,
  created_at AS createdAt, updated_at AS updatedAt`;

export function documentListQuery(url: URL) {
  const pageValue = url.searchParams.get("page") || "1";
  if (!/^[1-9]\d*$/u.test(pageValue)) throw new CloudHttpError(400, "INVALID_PAGE", "page must be a positive integer");
  const page = Number.parseInt(pageValue, 10);
  if (!Number.isSafeInteger(page * 30)) throw new CloudHttpError(400, "INVALID_PAGE", "page exceeds the supported range");
  const query = url.searchParams.get("q")?.trim() || "";
  if (query.length > 500) throw new CloudHttpError(400, "INVALID_QUERY", "query is too long");
  const conditions: string[] = [];
  const values: unknown[] = [];
  conditions.push(documentTrashFilter(url) ? "deleted_at IS NOT NULL" : "deleted_at IS NULL");
  const kind = url.searchParams.get("kind");
  if (kind !== null) {
    if (kind !== "article" && kind !== "paper") throw new CloudHttpError(400, "INVALID_FILTER", "kind must be article or paper");
    conditions.push("kind = ?");
    values.push(kind);
  }
  const folder = documentFolderFilter(url);
  if (folder.folderId) {
    conditions.push("folder_id = ?");
    values.push(folder.folderId);
  } else if (folder.unfiled === true) {
    conditions.push("folder_id IS NULL");
  } else if (folder.unfiled === false) {
    conditions.push("folder_id IS NOT NULL");
  }
  const caseSensitiveValue = url.searchParams.get("caseSensitive");
  if (caseSensitiveValue !== null && caseSensitiveValue !== "true" && caseSensitiveValue !== "false") {
    throw new CloudHttpError(400, "INVALID_FILTER", "caseSensitive must be true or false");
  }
  const caseSensitive = caseSensitiveValue === "true";
  const scope = url.searchParams.get("scope") || "all";
  if (!["all", "title", "body", "source"].includes(scope)) throw new CloudHttpError(400, "INVALID_SCOPE", "Unknown search scope");
  if (query) {
    const sourceFields = ["source_url", "COALESCE(final_url, '')", "COALESCE(canonical_url, '')", "COALESCE(author, '')", "source_note"];
    const fields = scope === "title" ? ["title"] : scope === "body" ? ["markdown"] :
      scope === "source" ? sourceFields : ["title", "markdown", ...sourceFields];
    values.push(JSON.stringify(searchTerms(query).map((term) => caseSensitive ? term : `%${escapeLike(term)}%`)));
    const match = (field: string) => caseSensitive
      ? `instr(${field}, search_term.value) > 0` : `${field} LIKE search_term.value ESCAPE '\\'`;
    const alternatives = fields.map(match);
    if (scope === "all" || scope === "source") {
      alternatives.push(`(kind = 'paper' AND EXISTS (SELECT 1 FROM cloud_papers p WHERE p.id = cloud_documents.id AND ${match("p.source_url")}))`);
    }
    if (scope === "all" || scope === "body") {
      alternatives.push(`(kind = 'paper' AND EXISTS (SELECT 1 FROM cloud_paper_pages pp JOIN cloud_papers p ON p.id = pp.paper_id AND p.extraction_id = pp.extraction_id WHERE pp.paper_id = cloud_documents.id AND (${paperTextMatch(match)})))`);
    }
    conditions.push(`NOT EXISTS (SELECT 1 FROM json_each(?) search_term WHERE NOT (${alternatives.join(" OR ")}))`);
  }
  const favorite = url.searchParams.get("favorite");
  if (favorite !== null) {
    if (favorite !== "true" && favorite !== "false") throw new CloudHttpError(400, "INVALID_FILTER", "favorite must be true or false");
    conditions.push("favorite = ?");
    values.push(favorite === "true" ? 1 : 0);
  }
  const unsupported = (url.searchParams.get("status") && url.searchParams.get("status") !== "ready") ||
    url.searchParams.get("archived") === "true" ||
    Boolean(url.searchParams.get("tag") || url.searchParams.get("collectionId") || url.searchParams.get("captureMode"));
  if (unsupported) conditions.push("0");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  for (const [parameter, operator, suffix] of [["from", ">=", "T00:00:00.000Z"], ["to", "<=", "T23:59:59.999Z"]] as const) {
    const date = url.searchParams.get(parameter);
    if (!date) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
      throw new CloudHttpError(400, "INVALID_DATE", `${parameter} must be a real YYYY-MM-DD date`);
    }
    conditions.push(`created_at ${operator} ?`);
    values.push(`${date}${suffix}`);
  }
  if (from && to && from > to) throw new CloudHttpError(400, "INVALID_DATE_RANGE", "from must not be after to");
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const sort = url.searchParams.get("sort") === "title" ? "lower(title) COLLATE BINARY ASC, id ASC" :
    url.searchParams.get("sort") === "created" ? "created_at DESC, id ASC" : "updated_at DESC, id ASC";
  return { page, query, scope, caseSensitive, where, values, sort };
}

export async function listDocuments(db: D1Database, url: URL, window?: { limit: number; offset: number }) {
  const { page, query, scope, caseSensitive, where, values, sort } = documentListQuery(url);
  const count = await db.prepare(`SELECT COUNT(*) AS count FROM cloud_documents ${where}`)
    .bind(...values).first<{ count: number }>();
  const contextTerms = JSON.stringify(searchTerms(query));
  const rows = await db.prepare(
    `SELECT ${summaryColumns}${query ? `, ${searchExcerptSql("markdown", caseSensitive)} AS markdown, ${searchExcerptSql("source_note", caseSensitive)} AS sourceNote, COALESCE((SELECT p.source_url FROM cloud_papers p WHERE p.id = cloud_documents.id), '') AS paperSourceUrl` : ""} FROM cloud_documents ${where} ORDER BY ${sort} LIMIT ? OFFSET ?`,
  ).bind(...(query ? [contextTerms, contextTerms] : []), ...values, window?.limit ?? 30, window?.offset ?? (page - 1) * 30).all<DocumentSummaryRow & { markdown?: string; sourceNote?: string; paperSourceUrl?: string }>();
  const items = await Promise.all(rows.results.map(async (row) => {
    const item = documentSummary(row);
    if (!query) return item;
    const sources = [row.paperSourceUrl || "", row.sourceUrl, row.finalUrl || "", row.canonicalUrl || "", row.author || "", row.sourceNote || ""];
    const texts = scope === "title" ? [row.title] : scope === "body" ? [row.markdown || ""] :
      scope === "source" ? sources : [row.markdown || "", row.title, ...sources];
    if (row.kind === "paper" && (scope === "all" || scope === "body")) {
      const match = (field: string) => caseSensitive
        ? `instr(${field}, search_term.value) > 0` : `${field} LIKE search_term.value ESCAPE '\\'`;
      const terms = searchTerms(query).map((term) => caseSensitive ? term : `%${escapeLike(term)}%`);
      const pages = await db.prepare(`SELECT ${searchExcerptSql(paperPageTextSql("original"), caseSensitive)} AS originalText, ${searchExcerptSql(paperPageTextSql("translation"), caseSensitive)} AS translationText FROM cloud_paper_pages pp
        JOIN cloud_papers p ON p.id = pp.paper_id AND p.extraction_id = pp.extraction_id
        WHERE pp.paper_id = ? AND EXISTS (SELECT 1 FROM json_each(?) search_term WHERE (${paperTextMatch(match)}))
        ORDER BY pp.page_number LIMIT 5`).bind(contextTerms, contextTerms, row.id, JSON.stringify(terms)).all<{ originalText: string; translationText: string }>();
      texts.unshift(...pages.results.flatMap((page) => [page.originalText, page.translationText]));
    }
    return { ...item, searchMatches: searchMatches(texts, query, caseSensitive) };
  }));
  return { items, page, pageSize: 30, total: count?.count ?? 0 };
}

export async function getDocument(db: D1Database, id: string) {
  const row = await db.prepare(
    `SELECT ${summaryColumns}, published_at AS publishedAt, markdown, source_note AS sourceNote
     FROM cloud_documents WHERE id = ?`,
  )
    .bind(id).first<DocumentRow>();
  return row ? { ...documentSummary(row), publishedAt: row.publishedAt, markdown: row.markdown, captureMode: null, sourceNote: row.sourceNote } : null;
}

export async function createArticle(db: D1Database, title: string, folderId: string | null = null) {
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const result = await db.prepare(`INSERT INTO cloud_documents(
    id, source_url, title, markdown, status, source_note, revision, created_at, updated_at, folder_id
  ) SELECT ?, ?, ?, '', 'ready', '织页新建文章', 1, ?, ?, ?
    WHERE ? IS NULL OR EXISTS (SELECT 1 FROM cloud_folders WHERE id = ?)`).bind(
    id, `zhiye://article/${id}`, title, timestamp, timestamp, folderId, folderId, folderId,
  ).run();
  if (changes(result) !== 1) throw new CloudHttpError(404, "FOLDER_NOT_FOUND", "目标文件夹不存在，未创建文章。");
  return await getDocument(db, id);
}

function documentRevision(body: Record<string, unknown>, permanent = false) {
  const allowed = permanent ? ["revision", "draftRevision"] : ["revision"];
  if (Object.keys(body).some((key) => !allowed.includes(key)) ||
    typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1 ||
    (permanent && body.draftRevision !== null && body.draftRevision !== undefined)) {
    throw new CloudHttpError(400, "INVALID_DOCUMENT_UPDATE", "A positive revision is required");
  }
  return body.revision;
}

export async function trashDocument(db: D1Database, id: string, body: Record<string, unknown>) {
  const revision = documentRevision(body);
  const now = new Date().toISOString();
  if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch support is required");
  const [result] = await db.batch([
    db.prepare(`UPDATE cloud_documents SET deleted_at = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ? AND deleted_at IS NULL`).bind(now, now, id, revision),
    db.prepare("DELETE FROM cloud_semantic_indexes WHERE document_id = ? AND EXISTS (" +
      "SELECT 1 FROM cloud_documents WHERE id = ? AND revision = ? AND deleted_at = ?)").bind(id, id, revision + 1, now),
  ]);
  if (changes(result) === 1) {
    return await getDocument(db, id);
  }
  const current = await getDocument(db, id);
  if (!current) throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
  if (current.revision !== revision) throw new CloudHttpError(409, "DOCUMENT_CONFLICT", "Document was updated elsewhere", current);
  throw new CloudHttpError(409, "DOCUMENT_DELETED", "Document is already in the trash", current);
}

export async function restoreDocument(db: D1Database, id: string, body: Record<string, unknown>) {
  const revision = documentRevision(body);
  const now = new Date().toISOString();
  const result = await db.prepare(`UPDATE cloud_documents SET deleted_at = NULL, revision = revision + 1, updated_at = ?
    WHERE id = ? AND revision = ? AND deleted_at IS NOT NULL`).bind(now, id, revision).run();
  if (changes(result) === 1) return await getDocument(db, id);
  const current = await getDocument(db, id);
  if (!current) throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
  if (current.revision !== revision) throw new CloudHttpError(409, "DOCUMENT_CONFLICT", "Document was updated elsewhere", current);
  throw new CloudHttpError(409, "NOT_IN_TRASH", "Document is not in the trash", current);
}

export async function permanentlyDeleteDocument(db: D1Database, id: string, body: Record<string, unknown>) {
  const revision = documentRevision(body, true);
  const result = await db.prepare("DELETE FROM cloud_documents WHERE id = ? AND revision = ? AND deleted_at IS NOT NULL")
    .bind(id, revision).run();
  if (changes(result) === 1) return;
  const current = await getDocument(db, id);
  if (!current) throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
  if (current.revision !== revision) throw new CloudHttpError(409, "DOCUMENT_CONFLICT", "Document was updated elsewhere", current);
  throw new CloudHttpError(409, "NOT_IN_TRASH", "Document must be in the trash before permanent deletion", current);
}

export async function updateDocument(db: D1Database, id: string, body: Record<string, unknown>, preservePrevious = false) {
  const keys = Object.keys(body);
  const hasTitle = Object.hasOwn(body, "title");
  const hasMarkdown = Object.hasOwn(body, "markdown");
  const hasFolder = Object.hasOwn(body, "folderId");
  const hasFavorite = Object.hasOwn(body, "favorite");
  if (keys.some((key) => !["title", "markdown", "folderId", "favorite", "revision", "recordHistory"].includes(key)) ||
    typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1 ||
    (Object.hasOwn(body, "recordHistory") && typeof body.recordHistory !== "boolean") ||
    (!hasTitle && !hasMarkdown && !hasFolder && !hasFavorite) ||
    (hasFavorite && typeof body.favorite !== "boolean") ||
    (hasTitle && (typeof body.title !== "string" || !body.title.trim() || body.title.length > 1_000 || unsafeControl.test(body.title))) ||
    (hasMarkdown && (typeof body.markdown !== "string" || encoder.encode(body.markdown).byteLength > MAX_CLOUD_ROW_TEXT_BYTES || unsafeControl.test(body.markdown)))) {
    throw new CloudHttpError(400, "INVALID_DOCUMENT_UPDATE", "A positive revision and a valid content or folder change are required");
  }
  const folderId = hasFolder ? folderIdValue(body.folderId) : undefined;
  const assignments: string[] = [];
  const values: unknown[] = [];
  if (hasTitle) {
    assignments.push("title = ?");
    values.push((body.title as string).trim());
  }
  if (hasMarkdown) {
    assignments.push("markdown = ?");
    values.push(body.markdown as string);
  }
  if (hasFolder) {
    assignments.push("folder_id = ?");
    values.push(folderId);
  }
  if (hasFavorite) {
    assignments.push("favorite = ?");
    values.push(body.favorite ? 1 : 0);
  }
  const now = new Date().toISOString();
  const update = db.prepare(
    `UPDATE cloud_documents SET ${assignments.join(", ")}, revision = revision + 1, updated_at = ?
     WHERE id = ? AND revision = ? AND deleted_at IS NULL${folderId ? " AND EXISTS (SELECT 1 FROM cloud_folders WHERE id = ?)" : ""}`,
  ).bind(...values, now, id, body.revision, ...(folderId ? [folderId] : []));
  let result: D1Result;
  if (hasTitle || hasMarkdown) {
    if (!db.batch) throw new CloudHttpError(503, "CLOUD_BATCH_UNAVAILABLE", "D1 batch support is required");
    // Both snapshots share the revision guard and the same transaction as the content edit.
    const previous = body.recordHistory === true ? await getDocument(db, id) : null;
    const track = previous?.kind === "article" && previous.status === "ready" && !previous.deletedAt && previous.revision === body.revision &&
      ((hasTitle && (body.title as string).trim() !== previous.title) || (hasMarkdown && body.markdown !== previous.markdown));
    const snapshot = (revision: number, timestamp?: string) => db.prepare(`INSERT INTO cloud_document_revisions(document_id, revision, title, markdown, created_at)
      SELECT id, revision, title, markdown, updated_at FROM cloud_documents WHERE id = ? AND revision = ? AND deleted_at IS NULL
      ${timestamp ? "AND changes() = 1 AND updated_at = ?" : ""} ${folderId ? "AND EXISTS (SELECT 1 FROM cloud_folders WHERE id = ?)" : ""}
      ON CONFLICT(document_id, revision) DO NOTHING`)
      .bind(id, revision, ...(timestamp ? [timestamp] : []), ...(folderId ? [folderId] : []));
    const revision = Number(body.revision);
    const initial = track && (revision === 1 || preservePrevious);
    const results = await db.batch([
      ...(initial ? [snapshot(revision)] : []),
      update,
      ...(track ? [snapshot(revision + 1, now)] : []),
      db.prepare("DELETE FROM cloud_semantic_indexes WHERE document_id = ? AND EXISTS (" +
        "SELECT 1 FROM cloud_documents WHERE id = ? AND revision = ? AND updated_at = ? AND deleted_at IS NULL)")
        .bind(id, id, revision + 1, now),
      ...(track ? [db.prepare(`DELETE FROM cloud_document_revisions WHERE document_id = ?
        AND revision < (SELECT revision FROM cloud_document_revisions WHERE document_id = ? ORDER BY revision DESC LIMIT 1 OFFSET ?)`)
        .bind(id, id, CLOUD_DOCUMENT_HISTORY_LIMIT - 1)] : []),
    ]);
    result = results[initial ? 1 : 0]!;
  } else result = await update.run();
  if (changes(result) !== 1) {
    const current = await getDocument(db, id);
    if (!current) throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
    if (current.revision !== body.revision) {
      throw new CloudHttpError(409, "DOCUMENT_CONFLICT", "Document was updated elsewhere", current);
    }
    if (current.deletedAt) throw new CloudHttpError(409, "DOCUMENT_DELETED", "Restore the document before changing it", current);
    if (folderId && !await getFolder(db, folderId)) throw new CloudHttpError(400, "INVALID_FOLDER_ID", "folderId does not reference an existing folder");
    throw new CloudHttpError(409, "DOCUMENT_CONFLICT", "Document was updated elsewhere", current);
  }
  return await getDocument(db, id);
}
