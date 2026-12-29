import { editorImageFixture } from "./editor-image-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { unzipSync, zipSync, strToU8 } from "fflate";

import { handleRequest, type CloudEnv } from "../cloud/worker.js";
import {
  CloudHttpError,
  epochGuardedDatabase,
  recoverExpiredRestore,
  updateDocument,
  type D1Database,
  type D1Result,
  type D1Statement,
} from "../cloud/extension.js";
import { completePaper, completePaperImages, handleAiApi } from "../cloud/ai.js";
import { PaperBatchError, paperBatchInstruction, runPaperBatches } from "../shared/paper.js";
import { handleClipRequest } from "../cloud/clip.js";
import { createCapture, handleCaptureQueue } from "../cloud/capture.js";
import type { DerivedPreview } from "../shared/types.js";
import { CLOUD_REFERENCE_BACKUP_MIME } from "../shared/cloud-backup-format.js";

const rows = new Map<string, { value: string; revision: number }>([
  ["data_epoch", { value: "cloud-test", revision: 0 }],
  ["onboarding", { value: '{"completed":true}', revision: 2 }],
  ["recent_filters", { value: "[]", revision: 3 }],
  ["llm_settings", { value: '{"enabled":false,"target":"remote","remote":{"endpointUrl":"https://api.openai.com/v1/chat/completions","model":""},"local":{"endpointUrl":"","model":"","trusted":false}}', revision: 0 }],
]);
let preparedSql: string[] = [];
let lastBackup = "";

class SqliteD1Statement implements D1Statement {
  constructor(
    private readonly database: DatabaseSync,
    readonly sql: string,
    private readonly values: unknown[] = [],
    private readonly shouldFail?: (sql: string) => boolean,
  ) {}

  bind(...values: unknown[]) {
    return new SqliteD1Statement(this.database, this.sql, values, this.shouldFail);
  }

  async first<T>() {
    return (this.database.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null;
  }

  async all<T>() {
    return { results: this.database.prepare(this.sql).all(...this.values as never[]) as T[], meta: { changes: 0 } };
  }

  async run<T>() {
    if (this.shouldFail?.(this.sql)) throw new Error("injected D1 failure");
    const result = this.database.prepare(this.sql).run(...this.values as never[]);
    return { results: [] as T[], meta: { changes: Number(result.changes) } };
  }

  async execute(): Promise<D1Result> {
    return /^\s*(?:SELECT|PRAGMA|WITH)\b/iu.test(this.sql) ? await this.all() : await this.run();
  }
}

class SqliteD1Database implements D1Database {
  failBatchOn: RegExp | null = null;

  constructor(readonly sqlite: DatabaseSync) {}

  prepare(sql: string) {
    return new SqliteD1Statement(this.sqlite, sql, [], (candidate) => Boolean(this.failBatchOn?.test(candidate)));
  }

  async batch(statements: D1Statement[]) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results: D1Result[] = [];
      for (const statement of statements) results.push(await (statement as SqliteD1Statement).execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

function migratedCloudDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (let version = 1; version <= 20; version += 1) {
    sqlite.exec(readFileSync(new URL(`../cloud/migrations/${String(version).padStart(4, "0")}_${[
      "cloud_core", "browser_extension", "cloud_ai", "cloud_backups", "cloud_capture", "cloud_folders", "cloud_trash", "cloud_favorites",
      "cloud_papers", "cloud_paper_content_mode",
      "semantic_indexes", "cloud_imports", "reading_data", "study_workflows", "semantic_ann", "tweet_videos", "home_bookshelf", "home_cover_skin", "document_history", "collaboration",
    ][version - 1]}.sql`, import.meta.url), "utf8"));
  }
  return new SqliteD1Database(sqlite);
}

test("reading data cloud API and v7 backup preserve notes, links and rollback failed restores", async () => {
  const { env, db, bucket } = sqliteEnvironment();
  const stamp = "2026-10-25T00:00:00.000Z";
  for (const id of ["reader-a", "reader-b"]) db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES (?,? ,?,'selected words','ready','',1,?,?)").run(id, `https://example.com/${id}`, id, stamp, stamp);
  const headers = () => ({ "Content-Type": "application/json", "X-Zhiye-Data-Epoch": String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value) });
  const call = (path: string, body: unknown) => handleRequest(new Request(`https://app.example.com${path}`, { method: "POST", headers: headers(), body: JSON.stringify(body) }), env);
  try {
    const anchor = { quote: "selected words", prefix: "", suffix: "", source: "preview" };
    assert.equal((await call("/api/reader-tools/documents/reader-a/annotations", { anchor })).status, 400);
    assert.equal((await call("/api/reader-tools/documents/reader-a/annotations", { revision: 2, anchor })).status, 409);
    const noteResponse = await call("/api/reader-tools/documents/reader-a/annotations", { revision: 1, anchor, note: "my evidence" });
    assert.equal(noteResponse.status, 200, await noteResponse.clone().text());
    assert.equal((await call("/api/reader-tools/documents/reader-a/connections", { revision: 1, targetId: "reader-b", note: "supports" })).status, 200);
    const backwards = await handleRequest(new Request("https://app.example.com/api/reader-tools/documents/reader-b/data?projection=connections"), env);
    assert.equal((await backwards.json() as { connections: Array<{ peer: { id: string } }> }).connections[0]?.peer.id, "reader-a");
    const created = await call("/api/data-safety/backups", {}); assert.equal(created.status, 201, await created.clone().text());
    const backupId = (await created.json() as { id: string }).id;
    const archive = JSON.parse(new TextDecoder().decode(bucket.objects.get(`backups/${backupId}.zhiye-cloud-backup`)!.bytes));
    assert.equal(archive.version, 7); assert.equal(archive.readingData.annotations.length, 1); assert.equal(archive.readingData.connections.length, 1);
    db.sqlite.exec("UPDATE reading_annotations SET note='latest note'");
    db.failBatchOn = /INSERT INTO reading_annotations/u;
    const failed = await call(`/api/data-safety/backups/${backupId}/restore`, {}); assert.equal(failed.status, 500);
    assert.equal(db.sqlite.prepare("SELECT note FROM reading_annotations").get()?.note, "latest note");
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM document_connections").get()?.n, 1);
    db.failBatchOn = null;
    const restored = await call(`/api/data-safety/backups/${backupId}/restore`, {}); assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal(db.sqlite.prepare("SELECT note FROM reading_annotations").get()?.note, "my evidence");
    assert.deepEqual(db.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    const invalid = { ...archive, readingData: { ...archive.readingData, connections: [{ ...archive.readingData.connections[0], targetId: "missing" }] } };
    const rejected = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", { method: "POST", headers: { ...headers(), "Content-Type": "application/vnd.zhiye.cloud-backup+json" }, body: JSON.stringify(invalid) }), env);
    assert.equal(rejected.status, 400); assert.equal(db.sqlite.prepare("SELECT note FROM reading_annotations").get()?.note, "my evidence");
  } finally { db.sqlite.close(); }
});

test("cloud v8 research backups restore atomically and old backups clear standalone research data", async () => {
  const {env,db,bucket}=sqliteEnvironment(),stamp="2026-10-26T00:00:00.000Z";
  db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES ('research','https://example.com/research','Research','Research evidence','ready','',1,?,?)").run(stamp,stamp);
  const headers=()=>({"Content-Type":"application/json","X-Zhiye-Data-Epoch":String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value)});
  const post=(path:string,data:unknown,method="POST")=>handleRequest(new Request(`https://app.example.com${path}`,{method,headers:headers(),body:JSON.stringify(data)}),env);
  try {
    const old=await post("/api/data-safety/backups",{});assert.equal(old.status,201);const oldId=(await old.json() as {id:string}).id;
    const created=await post("/api/study/topics",{name:"Research topic"});assert.equal(created.status,200,await created.clone().text());let topic=await created.json() as {id:string;revision:number};
    const updated=await post(`/api/study/topics/${topic.id}`,{revision:topic.revision,documentId:"research",note:"Original research note"},"PATCH");assert.equal(updated.status,200,await updated.clone().text());topic=await updated.json() as typeof topic;
    const p=await post("/api/study/documents/research/progress",{documentRevision:1,revision:0,fraction:.6,anchor:null,read:false},"PUT");assert.equal(p.status,200,await p.clone().text());
    await post("/api/study/topics",{name:"Standalone research note"});
    const backup=await post("/api/data-safety/backups",{});assert.equal(backup.status,201,await backup.clone().text());const id=(await backup.json() as {id:string}).id;
    const archive=JSON.parse(new TextDecoder().decode(bucket.objects.get(`backups/${id}.zhiye-cloud-backup`)!.bytes));assert.equal(archive.version,8);assert.equal(archive.studyData.tables.study_topics.length,2);
    db.sqlite.exec("UPDATE study_topics SET note='Newer note';UPDATE study_progress SET fraction=.9");
    db.failBatchOn=/INSERT INTO study_progress/u;const failed=await post(`/api/data-safety/backups/${id}/restore`,{});assert.equal(failed.status,500);assert.equal(db.sqlite.prepare("SELECT note FROM study_topics WHERE id=?").get(topic.id)?.note,"Newer note");assert.equal(db.sqlite.prepare("SELECT fraction FROM study_progress").get()?.fraction,.9);
    db.failBatchOn=null;const restored=await post(`/api/data-safety/backups/${id}/restore`,{});assert.equal(restored.status,200,await restored.clone().text());assert.equal(db.sqlite.prepare("SELECT note FROM study_topics WHERE id=?").get(topic.id)?.note,"Original research note");assert.equal(db.sqlite.prepare("SELECT fraction FROM study_progress").get()?.fraction,.6);
    const legacy=await post(`/api/data-safety/backups/${oldId}/restore`,{});assert.equal(legacy.status,200,await legacy.clone().text());assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM study_topics").get()?.n,0);assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM study_progress").get()?.n,0);assert.deepEqual(db.sqlite.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {db.sqlite.close();}
});

test("selection translation cloud streams only selected text and stops when settings change", async () => {
  const { env, db } = sqliteEnvironment();
  const stamp = "2026-10-25T00:00:00.000Z";
  db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES ('reader','https://example.com/reader','Secret title','whole-document-secret','ready','',1,?,?)").run(stamp, stamp);
  db.sqlite.prepare("UPDATE app_settings SET value=?, revision=1 WHERE key='llm_settings'").run(JSON.stringify({ enabled: true, target: "remote", remote: { endpointUrl: "https://api.openai.com/v1/chat/completions", model: "test" }, local: { endpointUrl: "", model: "", trusted: false } }));
  const originalFetch = globalThis.fetch;
  let sent = "", cancelled = false;
  const key = "test-key-for-selection";
  globalThis.fetch = async (_url, init) => {
    sent = String(init?.body); assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${key}`);
    let timer: ReturnType<typeof setTimeout>;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(80) } }] })}\n\n`));
        timer = setTimeout(() => { db.sqlite.exec("UPDATE app_settings SET revision=2 WHERE key='llm_settings'"); controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "must-not-arrive" } }] })}\n\ndata: [DONE]\n\n`)); }, 800);
      }, cancel() { clearTimeout(timer); cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const response = await handleRequest(new Request("https://app.example.com/api/reader-tools/documents/reader/translate", { method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1", "X-Zhiye-LLM-Key": key }, body: JSON.stringify({ text: "selected words", language: "zh-CN", revision: 1, settingsRevision: 1 }) }), env);
    const output = await response.text();
    assert.equal(response.status, 200, output); assert.ok(output.includes('"delta"')); assert.ok(output.includes("LLM_SETTINGS_CONFLICT")); assert.ok(!output.includes('"done"')); assert.ok(!output.includes("must-not-arrive")); assert.equal(cancelled, true);
    assert.ok(sent.includes("selected words")); assert.ok(!sent.includes("whole-document-secret")); assert.ok(!sent.includes("Secret title"));
  } finally { globalThis.fetch = originalFetch; db.sqlite.close(); }
});

function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  return {
    objects,
    async put(key: string, value: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagDoesNotMatch: string } }) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, {
        bytes: typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : value instanceof ReadableStream ? new Uint8Array(await new Response(value).arrayBuffer()) : new Uint8Array(value),
        contentType: options?.httpMetadata?.contentType,
      });
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const object = objects.get(key);
      if (!object) return null;
      const value = options?.range ? object.bytes.subarray(options.range.offset, options.range.offset + options.range.length) : object.bytes;
      const response = new Response(value);
      return {
        body: response.body!, size: value.byteLength, httpEtag: `"${key}"`,
        httpMetadata: object.contentType ? { contentType: object.contentType } : undefined,
        async arrayBuffer() { return await response.arrayBuffer(); },
      };
    },
    async head(key: string) {
      const object = objects.get(key);
      return object ? { size: object.bytes.byteLength, httpMetadata: object.contentType ? { contentType: object.contentType } : undefined } : null;
    },
    async delete(key: string | string[]) {
      for (const value of Array.isArray(key) ? key : [key]) objects.delete(value);
    },
    async list(options?: { prefix?: string; cursor?: string }) {
      const prefix = options?.prefix ?? "";
      return {
        objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}

function environment(): CloudEnv {
  return {
    ASSETS: { fetch: async () => new Response("<main>cloud</main>", { headers: { "Content-Type": "text/html" } }) },
    BACKUPS: {
      async put(_key: string, value: string | ArrayBuffer | Uint8Array) {
        lastBackup = typeof value === "string" ? value : new TextDecoder().decode(value instanceof Uint8Array ? value : new Uint8Array(value));
        return {};
      },
      async get() { return null; },
      async head() { return null; },
      async delete() {},
    },
    IMAGES: memoryBucket(),
    CAPTURE_QUEUE: { async send() {} },
    BROWSER: { async quickAction() { return new Response('{"success":true,"result":"# captured"}'); } },
    DB: {
      prepare(sql: string) {
        preparedSql.push(sql);
        let key = sql.includes("data_epoch") ? "data_epoch" : sql.includes("llm_settings") ? "llm_settings" : "";
        const statement = {
          sql,
          bind(value: unknown) {
            key = String(value);
            return statement;
          },
          async first<T>() {
            return (rows.get(key) ?? null) as T | null;
          },
          async all<T>() {
            return { results: [] as T[], meta: { changes: 0 } };
          },
          async run<T>() {
            return { results: [] as T[], meta: { changes: 1 } };
          },
        };
        return statement;
      },
      async batch(statements) {
        return statements.map((statement) => ({
          results: (statement as unknown as { sql: string }).sql.includes("llm_settings") ? [rows.get("llm_settings")!] : [],
          meta: { changes: 0 },
        }));
      },
    },
  };
}

function sqliteEnvironment(db = migratedCloudDatabase(), bucket = memoryBucket(), imagesBucket = memoryBucket()) {
  const env: CloudEnv = {
    ASSETS: { fetch: async () => new Response("<main>cloud</main>", { headers: { "Content-Type": "text/html" } }) },
    BACKUPS: bucket,
    IMAGES: imagesBucket,
    CAPTURE_QUEUE: { async send() {} },
    BROWSER: { async quickAction() { return new Response('{"success":true,"result":"# captured"}'); } },
    DB: db,
  };
  return { env, db, bucket, imagesBucket };
}

test("cloud editor images validate before R2 writes and remain available by content hash", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  try {
    const stamp = "2026-12-20T00:00:00.000Z";
    db.sqlite.prepare(`INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at)
      VALUES ('image-doc','zhiye://article/image-doc','note','','ready','',1,?,?)`).run(stamp, stamp);
    const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
    const send = (body: Uint8Array<ArrayBuffer>, headers = {}, id = "image-doc") =>
      handleRequest(new Request(`https://app.example.com/api/documents/${id}/assets`, { method: "POST", body,
        headers: { Origin: "https://app.example.com", "Content-Type": "image/png", "X-Zhiye-Data-Epoch": epoch, ...headers } }), env);
    const valid = Uint8Array.from(editorImageFixture());
    assert.equal((await send(valid, { Origin: "https://other.example" })).status, 403);
    assert.equal((await send(valid, { "X-Zhiye-Data-Epoch": "old" })).status, 409);
    assert.equal((await send(valid, {}, "missing")).status, 404);
    assert.equal((await send(Uint8Array.of(0, 1))).status, 422);
    assert.equal(imagesBucket.objects.size, 0);
    const result = await send(valid);
    assert.equal(result.status, 201, await result.clone().text());
    const { hash } = await result.json() as { hash: string };
    assert.equal((await send(valid)).status, 201);
    assert.equal(imagesBucket.objects.size, 1);
    const image = await handleRequest(new Request(`https://app.example.com/api/assets/${hash}`), env);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("Content-Type"), "image/png");
    assert.equal(image.headers.get("X-Content-Type-Options"), "nosniff");
    assert.match(image.headers.get("Cache-Control") ?? "", /^private/);
    const bytes = Buffer.from(await image.arrayBuffer());
    assert.equal(bytes.includes(Buffer.from("Author")), false);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
  } finally { db.sqlite.close(); }
});

test("cloud core serves the existing empty-library startup contract", async () => {
  const health = await handleRequest(new Request("https://app.example.com/health"), environment());
  assert.deepEqual(await health.json(), { ok: true, mode: "cloud-core" });

  const expected = new Map<string, unknown>([
    ["/api/settings/onboarding", { completed: true, revision: 2 }],
    ["/api/data-safety", {
      mode: "ready", maintenance: false, recoveryError: null, backups: [], settings: { automaticRetentionCount: 7 },
      health: {
        database: { integrityCheck: ["ok"], foreignKeyViolations: [], referencedSnapshotPaths: [], referencedAssetPaths: [], pendingFileDeletions: [], recentErrors: [] },
        missingSnapshots: [], orphanSnapshots: [], unsafeSnapshotEntries: [], missingAssets: [], orphanAssets: [], unsafeAssetEntries: [], storageBytes: 0, recentBackup: null,
      },
    }],
    ["/api/settings/recent-filters", { filters: [], revision: 3 }],
    ["/api/capture-queue", { paused: false, active: 0, queued: 0 }],
    ["/api/folders", []],
    ["/api/collections", []],
    ["/api/documents?sort=updated&page=1", { items: [], page: 1, pageSize: 30, total: 0 }],
    ["/api/tags", []],
    ["/api/settings/llm", { enabled: false, target: "remote", remote: { endpointUrl: "https://api.openai.com/v1/chat/completions", model: "" }, local: { endpointUrl: "", model: "", trusted: false }, revision: 0, apiKeyConfigured: false }],
  ]);

  for (const [path, body] of expected) {
    const response = await handleRequest(new Request(`https://app.example.com${path}`), environment());
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("X-Zhiye-Data-Epoch"), "cloud-test", path);
    assert.deepEqual(await response.json(), body, path);
  }

  const pending = await handleRequest(new Request("https://app.example.com/api/collections", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-test" }, body: "{}",
  }), environment());
  assert.equal(pending.status, 501);
  assert.equal((await pending.json() as { error: { code: string } }).error.code, "CLOUD_FEATURE_PENDING");

  const pairingCode = await handleRequest(new Request("https://app.example.com/api/settings/browser-extension/pairing-code", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: "{}",
  }), environment());
  assert.equal(pairingCode.status, 201);
  assert.match((await pairingCode.json() as { code: string }).code, /^[A-Z2-9]{10}$/u);

  const backup = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: "{}",
  }), environment());
  assert.equal(backup.status, 201);
  assert.equal((await backup.json() as { status: string }).status, "verified");
  const backupArchive = JSON.parse(lastBackup) as { format: string; version: number; folders: unknown[] };
  assert.deepEqual({ format: backupArchive.format, version: backupArchive.version, folders: backupArchive.folders }, {
    format: "zhiye-cloud-backup", version: 5, folders: [],
  });

  const deleted = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/invalid", {
    method: "DELETE", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-test" }, body: "{}",
  }), environment());
  assert.equal(deleted.status, 404);

  preparedSql = [];
  const scopedSearch = await handleRequest(
    new Request("https://app.example.com/api/documents?q=needle&scope=body&page=1"), environment(),
  );
  assert.equal(scopedSearch.status, 200);
  assert.ok(preparedSql.some((sql) => sql.includes("markdown LIKE search_term.value") && !sql.includes("title LIKE search_term.value")));
  const invalidRange = await handleRequest(
    new Request("https://app.example.com/api/documents?from=2026-08-20&to=2026-08-10&page=1"), environment(),
  );
  assert.equal(invalidRange.status, 400);
  assert.equal((await invalidRange.json() as { error: { code: string } }).error.code, "INVALID_DATE_RANGE");
  const invalidFolderFilter = await handleRequest(
    new Request("https://app.example.com/api/documents?folderId=folder-1&unfiled=true"), environment(),
  );
  assert.equal(invalidFolderFilter.status, 400);
  assert.equal((await invalidFolderFilter.json() as { error: { code: string } }).error.code, "INVALID_FILTER");
  preparedSql = [];
  const filed = await handleRequest(new Request("https://app.example.com/api/documents?unfiled=false"), environment());
  assert.equal(filed.status, 200);
  assert.ok(preparedSql.some((sql) => sql.includes("cloud_documents") && sql.includes("folder_id IS NOT NULL")));
  assert.ok(preparedSql.some((sql) => sql.includes("cloud_capture_jobs") && sql.includes("folder_id IS NOT NULL")));

  preparedSql = [];
  const papersOnly = await handleRequest(new Request("https://app.example.com/api/documents?kind=paper&page=1"), environment());
  assert.equal(papersOnly.status, 200);
  assert.ok(preparedSql.some((sql) => sql.includes("kind = ?")));
  // Pending captures are articles, so a paper view must not merge them in.
  assert.ok(!preparedSql.some((sql) => sql.includes("cloud_capture_jobs")));
  // An article view is the mirror image: the local service lists a queued
  // capture as an article-kind document, so the cloud has to merge it too.
  preparedSql = [];
  const articlesOnly = await handleRequest(new Request("https://app.example.com/api/documents?kind=article&page=1"), environment());
  assert.equal(articlesOnly.status, 200);
  assert.ok(preparedSql.some((sql) => sql.includes("cloud_capture_jobs")));
  const invalidKind = await handleRequest(new Request("https://app.example.com/api/documents?kind=book"), environment());
  assert.equal(invalidKind.status, 400);
  assert.equal((await invalidKind.json() as { error: { code: string } }).error.code, "INVALID_FILTER");

  const asset = await handleRequest(new Request("https://app.example.com/"), environment());
  assert.equal(asset.headers.get("X-Frame-Options"), "DENY");
});

test("cloud knowledge map cursor covers more than the library page and includes paper metadata", async () => {
  const { env, db } = sqliteEnvironment();
  const createdAt = "2026-09-14T00:00:00.000Z";
  const folderId = "00000000-0000-4000-8000-000000000001";
  db.sqlite.prepare("INSERT INTO cloud_folders(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run(folderId, "研究", createdAt, createdAt);
  const insert = db.sqlite.prepare("INSERT INTO cloud_documents(id, source_url, title, markdown, status, source_note, revision, created_at, updated_at, folder_id, kind) VALUES (?, ?, ?, '', 'ready', 'test', 1, ?, ?, ?, ?)");
  for (let index = 0; index < 30; index += 1) {
    const title = "文章 " + String(index).padStart(2, "0");
    insert.run("map-article-" + index, "https://example.com/map-" + index, title, createdAt, createdAt, null, "article");
  }
  const hash = "a".repeat(64);
  db.sqlite.prepare("INSERT INTO cloud_paper_files(hash, mime, bytes, r2_key, created_at) VALUES (?, 'application/pdf', 5, ?, ?)")
    .run(hash, "paper/" + hash, createdAt);
  insert.run("map-paper", "zhiye://paper/map-paper", "论文", createdAt, createdAt, folderId, "paper");
  db.sqlite.prepare("INSERT INTO cloud_papers(id, source_kind, source_url, original_file_name, source_hash, page_count, status, created_at, updated_at) VALUES (?, 'pdf', NULL, 'map.pdf', ?, NULL, 'queued', ?, ?)")
    .run("map-paper", hash, createdAt, createdAt);
  const insertJob = db.sqlite.prepare("INSERT INTO cloud_capture_jobs(id, url, status, error_code, created_at, updated_at, folder_id, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 1)");
  insertJob.run("map-pending", "https://example.com/pending", "queued", null, createdAt, createdAt, null);
  insertJob.run("map-failed", "https://example.com/failed", "failed", "BROWSER_FAILED", createdAt, createdAt, folderId);
  db.sqlite.prepare("UPDATE cloud_documents SET favorite = 1 WHERE id = ?").run("map-article-0");

  const firstResponse = await handleRequest(new Request("https://app.example.com/api/knowledge-map?cursor=0&limit=30"), env);
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as { items: Array<{ id: string; kind: string; status: string }>; total: number; nextCursor: string | null };
  assert.equal(first.items.length, 30);
  assert.equal(first.total, 33);
  assert.equal(first.nextCursor, "30");
  const secondResponse = await handleRequest(new Request("https://app.example.com/api/knowledge-map?cursor=30&limit=30"), env);
  const second = await secondResponse.json() as { items: Array<{ id: string; kind: string; folderName: string | null; status: string }>; nextCursor: string | null };
  const nodes = [...first.items, ...second.items];
  assert.equal(nodes.find(({ id }) => id === "map-pending")?.status, "queued");
  assert.equal(nodes.find(({ id }) => id === "map-failed")?.status, "failed");
  assert.deepEqual(second.items.filter(({ kind }) => kind === "paper").map(({ id, folderName, status }) => ({ id, folderName, status })), [
    { id: "map-paper", folderName: "研究", status: "queued" },
  ]);
  assert.equal(second.nextCursor, null);
  const papers = await handleRequest(new Request("https://app.example.com/api/knowledge-map?kind=paper"), env);
  assert.equal((await papers.json() as { total: number }).total, 1);
  const articles = await handleRequest(new Request("https://app.example.com/api/knowledge-map?kind=article"), env);
  assert.equal((await articles.json() as { total: number }).total, 32);
  const folderFilter = await handleRequest(new Request("https://app.example.com/api/knowledge-map?folderId=" + folderId), env);
  assert.deepEqual(((await folderFilter.json()) as { items: Array<{ id: string }> }).items.map(({ id }) => id).sort(), ["map-failed", "map-paper"]);
  const favorites = await handleRequest(new Request("https://app.example.com/api/knowledge-map?favorite=true"), env);
  assert.deepEqual(((await favorites.json()) as { items: Array<{ id: string }> }).items.map(({ id }) => id), ["map-article-0"]);
  const nonFavorites = await handleRequest(new Request("https://app.example.com/api/knowledge-map?favorite=false"), env);
  assert.equal((await nonFavorites.json() as { total: number }).total, 32);
  const captureSearch = await handleRequest(new Request("https://app.example.com/api/knowledge-map?q=pending"), env);
  assert.equal(((await captureSearch.json()) as { items: Array<{ id: string }> }).items[0]?.id, "map-pending");
  const invalid = await handleRequest(new Request("https://app.example.com/api/knowledge-map?cursor=nope"), env);
  assert.equal(invalid.status, 400);
});

test("cloud semantic indexing is opt-in, keeps keys out of D1, resumes batches, and invalidates changed text", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const apiKey = "semantic-page-secret";
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": apiKey };
  const inputs: string[][] = [];
  const authorizations: string[] = [];
  let disconnectProbe: AbortController | null = null;
  let probeSignalAbortedAfterDisconnect: boolean | null = null;
  let disconnectStep: AbortController | null = null;
  let stepSignalAbortedAfterDisconnect: boolean | null = null;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.siliconflow.cn/v1/embeddings");
    assert.equal(init?.redirect, "manual");
    authorizations.push(new Headers(init?.headers).get("Authorization") || "");
    const request = JSON.parse(String(init?.body)) as { input: string[] };
    const providerSignal = init?.signal as AbortSignal | null | undefined;
    if (request.input[0] === "织页知识地图连接测试" && disconnectProbe) {
      disconnectProbe.abort();
      disconnectProbe = null;
      probeSignalAbortedAfterDisconnect = providerSignal?.aborted ?? null;
    } else if (disconnectStep) {
      disconnectStep.abort();
      disconnectStep = null;
      stepSignalAbortedAfterDisconnect = providerSignal?.aborted ?? null;
    }
    inputs.push(request.input);
    return new Response(JSON.stringify({ data: request.input.map((_, index) => ({ index, embedding: [0.6, 0.8] })) }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const initialSettings = await initial.json() as { enabled: boolean; model: string; revision: number };
    assert.deepEqual({ enabled: initialSettings.enabled, model: initialSettings.model }, { enabled: false, model: "BAAI/bge-m3" });
    const denied = await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: initialSettings.revision }),
    }), env);
    assert.equal(denied.status, 409);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, "SEMANTIC_KEY_MISSING");

    const enabled = await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: initialSettings.revision }),
    }), env);
    assert.equal(enabled.status, 200);
    const invalidProbe = await handleRequest(new Request("https://app.example.com/api/semantic/test", {
      method: "POST", headers, body: JSON.stringify({ model: "" }),
    }), env);
    assert.equal(invalidProbe.status, 400);
    assert.equal((await invalidProbe.json() as { error: { code: string } }).error.code, "INVALID_SEMANTIC_REQUEST");
    const probeController = new AbortController();
    disconnectProbe = probeController;
    const tested = await handleRequest(new Request("https://app.example.com/api/semantic/test", {
      method: "POST", headers, body: JSON.stringify({ model: "BAAI/bge-m3" }), signal: probeController.signal,
    }), env);
    assert.deepEqual(await tested.json(), { ok: true, model: "BAAI/bge-m3", dimension: 2 });
    assert.equal(probeSignalAbortedAfterDisconnect, false);

    const created = await handleRequest(new Request("https://app.example.com/api/documents", {
      method: "POST", headers, body: JSON.stringify({ title: "跨语言检索" }),
    }), env);
    const document = (await created.json() as { document: { id: string; revision: number } }).document;
    const markdown = "# 跨语言检索\n\n" + "研究🙂".repeat(3_200);
    const updated = await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "跨语言检索", markdown, revision: document.revision }),
    }), env);
    assert.equal(updated.status, 200);
    const estimate = await handleRequest(new Request("https://app.example.com/api/settings/semantic?estimate=true"), env);
    assert.equal((await estimate.json() as { estimatedPendingChunks: number }).estimatedPendingChunks, 8);
    const step = (signal?: AbortSignal) => handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
      method: "POST", headers, body: "{}", ...(signal ? { signal } : {}),
    }), env);
    const disconnectedSignal = new AbortController();
    let leaseCheckReached = false;
    const originalDb = env.DB;
    const wrapLeaseStatement = (statement: D1Statement): D1Statement => ({
      bind(...values) { return wrapLeaseStatement(statement.bind(...values)); },
      async first<T>() {
        const result = await statement.first<T>();
        leaseCheckReached = true;
        disconnectedSignal.abort();
        return result;
      },
      all<T>() { return statement.all<T>(); },
      run<T>() { return statement.run<T>(); },
    });
    env.DB = {
      prepare(sql) {
        const statement = originalDb.prepare(sql);
        return sql.includes("SELECT 1 FROM cloud_semantic_indexes si JOIN cloud_documents d")
          ? wrapLeaseStatement(statement)
          : statement;
      },
      batch: originalDb.batch!.bind(originalDb),
    };
    const callsBeforeDisconnect = inputs.length;
    let cancelled: Response;
    try { cancelled = await step(disconnectedSignal.signal); }
    finally { env.DB = originalDb; }
    const cancelledBody = await cancelled.json() as { status?: string; error?: { code?: string } };
    assert.equal(leaseCheckReached, true);
    assert.equal(cancelled.status, 500, JSON.stringify(cancelledBody));
    assert.equal(inputs.length, callsBeforeDisconnect);
    assert.equal((db.sqlite.prepare("SELECT lease_token AS leaseToken FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { leaseToken: string | null }).leaseToken, null);
    const stepController = new AbortController();
    disconnectStep = stepController;
    const first = await step(stepController.signal);
    assert.equal((await first.json() as { status: string }).status, "progress");
    assert.equal(stepSignalAbortedAfterDisconnect, false);
    assert.equal(inputs.at(-1)?.length, 4);
    assert.equal((db.sqlite.prepare("SELECT chunk_done FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { chunk_done: number }).chunk_done, 4);
    db.failBatchOn = /INSERT INTO cloud_semantic_ann/u;
    const annFailed = await step(); assert.equal(annFailed.status, 502); db.failBatchOn = null;
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_semantic_ann").get()?.n, 0);
    assert.notEqual(db.sqlite.prepare("SELECT state FROM cloud_semantic_indexes WHERE document_id=?").get(document.id)?.state, "ready");
    const retryAnn = await handleRequest(new Request("https://app.example.com/api/semantic/retry", { method: "POST", headers, body: "{}" }), env);
    assert.equal((await retryAnn.json() as { affectedDocuments: number }).affectedDocuments, 1);
    const second = await step();
    assert.equal((await second.json() as { status: string }).status, "completed");
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_semantic_ann").get()?.n, 1);
    assert.equal(inputs.at(-1)?.length, 4);
    assert.equal((db.sqlite.prepare("SELECT chunk_total, chunk_done FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { chunk_total: number; chunk_done: number }).chunk_done, 8);
    assert.ok(inputs.slice(1).flat().every((text) => text.startsWith("跨语言检索\n\n")));
    assert.ok(authorizations.every((value) => value === "Bearer " + apiKey));
    assert.equal(JSON.stringify(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='semantic_settings'").get()).includes(apiKey), false);
    const vectors = await handleRequest(new Request("https://app.example.com/api/knowledge-map/vectors"), env);
    const vectorBody = await vectors.json() as { items: Array<{ id: string; vector: number[]; formatVersion: string; sourceHash: string; model: string }> };
    assert.deepEqual(vectorBody.items.map(({ id, vector }) => ({ id, vector })), [{ id: document.id, vector: [0.6, 0.8] }]);
    assert.equal(vectorBody.items[0]?.formatVersion, "semantic-text-v1");
    const readyMap = await handleRequest(new Request("https://app.example.com/api/knowledge-map"), env);
    const readyNode = ((await readyMap.json() as { items: Array<{ id: string; semanticState: string; semanticSourceHash: string | null; semanticModel: string | null; semanticFormatVersion: string | null }> }).items.find(({ id }) => id === document.id));
    assert.deepEqual(readyNode && {
      state: readyNode.semanticState, sourceHash: readyNode.semanticSourceHash, model: readyNode.semanticModel, formatVersion: readyNode.semanticFormatVersion,
    }, { state: "ready", sourceHash: vectorBody.items[0]?.sourceHash, model: "BAAI/bge-m3", formatVersion: "semantic-text-v1" });
    const filteredVectors = await handleRequest(new Request("https://app.example.com/api/knowledge-map/vectors?ids=" +
      encodeURIComponent(JSON.stringify(["missing-id", document.id]))), env);
    assert.deepEqual((await filteredVectors.json() as { items: Array<{ id: string }> }).items.map(({ id }) => id), [document.id]);
    const staleSettings = await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: false, model: "stale-model", revision: initialSettings.revision }),
    }), env);
    assert.equal(staleSettings.status, 409);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 1);
    db.failBatchOn = /DELETE FROM cloud_semantic_indexes/u;
    const failedEdit = await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "回滚内容", markdown, revision: 2 }),
    }), env);
    assert.equal(failedEdit.status, 500);
    const afterFailedEdit = db.sqlite.prepare("SELECT title,deleted_at AS deletedAt FROM cloud_documents WHERE id=?")
      .get(document.id) as { title: string; deletedAt: string | null };
    assert.equal(afterFailedEdit.title, "跨语言检索");
    assert.equal(afterFailedEdit.deletedAt, null);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 1);
    const failedTrash = await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "DELETE", headers, body: JSON.stringify({ revision: 2 }),
    }), env);
    assert.equal(failedTrash.status, 500);
    db.failBatchOn = null;
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 1);
    assert.equal((db.sqlite.prepare("SELECT deleted_at AS deletedAt FROM cloud_documents WHERE id=?").get(document.id) as { deletedAt: string | null }).deletedAt, null);
    db.sqlite.prepare("UPDATE app_settings SET value=?,revision=revision+1 WHERE key='semantic_settings'")
      .run(JSON.stringify({ enabled: true, model: "another-model" }));
    const staleModelMap = await handleRequest(new Request("https://app.example.com/api/knowledge-map"), env);
    assert.equal(((await staleModelMap.json() as { items: Array<{ id: string; semanticState: string }> }).items.find(({ id }) => id === document.id))?.semanticState, "pending");

    const changed = await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "新标题", markdown, revision: 2 }),
    }), env);
    assert.equal(changed.status, 200);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud temporary embedding errors back off before retrying", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": "retry-key" };
  let providerCalls = 0;
  let failOnce = true;
  globalThis.fetch = async () => {
    providerCalls += 1;
    if (failOnce) { failOnce = false; return new Response("{}", { status: 429 }); }
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
  };
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const settings = await initial.json() as { revision: number };
    await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: settings.revision }),
    }), env);
    const created = await handleRequest(new Request("https://app.example.com/api/documents", {
      method: "POST", headers, body: JSON.stringify({ title: "Backoff" }),
    }), env);
    const document = (await created.json() as { document: { id: string; revision: number } }).document;
    await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "Backoff", markdown: "A short body.", revision: document.revision }),
    }), env);
    const step = () => handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
      method: "POST", headers, body: "{}",
    }), env);
    const failed = await step();
    assert.equal(failed.status, 429);
    const index = db.sqlite.prepare("SELECT state, attempts FROM cloud_semantic_indexes WHERE document_id=?")
      .get(document.id) as { state: string; attempts: number };
    assert.deepEqual({ state: index.state, attempts: index.attempts }, { state: "pending", attempts: 1 });
    assert.equal((await (await step()).json() as { status: string }).status, "idle");
    assert.equal(providerCalls, 1);
    db.sqlite.prepare("UPDATE cloud_semantic_indexes SET updated_at=? WHERE document_id=?")
      .run(new Date(Date.now() - 61_000).toISOString(), document.id);
    assert.equal((await (await step()).json() as { status: string }).status, "completed");
    assert.equal(providerCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("empty cloud articles do not pause semantic indexing", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": "empty-key" };
  globalThis.fetch = async () => { throw new Error("empty articles must not call the provider"); };
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const settings = await initial.json() as { revision: number };
    await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: settings.revision }),
    }), env);
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const created = await handleRequest(new Request("https://app.example.com/api/documents", {
        method: "POST", headers, body: JSON.stringify({ title: "Blank " + index }),
      }), env);
      ids.push((await created.json() as { document: { id: string } }).document.id);
    }
    for (const id of ids) {
      const result = await handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
        method: "POST", headers, body: "{}",
      }), env);
      assert.deepEqual(await result.json().then((value) => {
        const body = value as { status: string; errorCode: string | null };
        return { status: body.status, errorCode: body.errorCode };
      }), { status: "failed", errorCode: "SEMANTIC_EMPTY_CONTENT" });
    }
    const current = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const currentSettings = await current.json() as { enabled: boolean; consecutiveFailures: number; failedDocuments: number };
    assert.equal(currentSettings.enabled, true);
    assert.equal(currentSettings.consecutiveFailures, 0);
    assert.equal(currentSettings.failedDocuments, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud semantic indexing pauses after three consecutive provider errors", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": "circuit-breaker-key" };
  globalThis.fetch = async () => new Response("{}", { status: 429 });
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const settings = await initial.json() as { revision: number };
    await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: settings.revision }),
    }), env);
    for (let index = 0; index < 3; index += 1) {
      const created = await handleRequest(new Request("https://app.example.com/api/documents", {
        method: "POST", headers, body: JSON.stringify({ title: "Rate limited " + index }),
      }), env);
      const document = (await created.json() as { document: { id: string; revision: number } }).document;
      await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
        method: "PATCH", headers, body: JSON.stringify({ title: "Rate limited " + index, markdown: "Body text.", revision: document.revision }),
      }), env);
      const step = await handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
        method: "POST", headers, body: "{}",
      }), env);
      assert.equal(step.status, 429);
    }
    const current = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const finalSettings = await current.json() as { enabled: boolean; consecutiveFailures: number };
    assert.equal(finalSettings.enabled, false);
    assert.equal(finalSettings.consecutiveFailures, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a stale cloud model change cannot clear the cache after a concurrent pause", async () => {
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const apiKey = "concurrent-settings-key";
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": apiKey };
  const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
  const initialSettings = await initial.json() as { revision: number };
  await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
    method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: initialSettings.revision }),
  }), env);
  const created = await handleRequest(new Request("https://app.example.com/api/documents", {
    method: "POST", headers, body: JSON.stringify({ title: "Concurrent pause" }),
  }), env);
  const document = (await created.json() as { document: { id: string } }).document;
  db.sqlite.prepare("INSERT INTO cloud_semantic_indexes(document_id,source_hash,model,format_version,state,chunk_total,chunk_done,vector_json,updated_at) " +
    "VALUES (?,?,?,?,'ready',1,1,'[1,0]',?)")
    .run(document.id, "a".repeat(64), "BAAI/bge-m3", "semantic-text-v1", new Date().toISOString());

  const originalBatch = db.batch.bind(db);
  let pauseBeforeBatch = true;
  db.batch = async (statements) => {
    if (pauseBeforeBatch) {
      pauseBeforeBatch = false;
      db.sqlite.prepare("UPDATE app_settings SET value=?,revision=revision+1 WHERE key='semantic_settings'")
        .run(JSON.stringify({ enabled: false, model: "BAAI/bge-m3" }));
    }
    return await originalBatch(statements);
  };
  try {
    const stale = await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: false, model: "new-model", revision: initialSettings.revision + 1 }),
    }), env);
    assert.equal(stale.status, 409);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 1);
    assert.deepEqual(JSON.parse((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='semantic_settings'").get() as { value: string }).value), {
      enabled: false, model: "BAAI/bge-m3",
    });
  } finally {
    db.batch = originalBatch;
  }
});

test("a cloud source edited during segmentation cannot claim or publish an old vector", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": "revision-key" };
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error("stale content must be rejected before the provider call");
  };
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const settings = await initial.json() as { revision: number };
    await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: settings.revision }),
    }), env);
    const created = await handleRequest(new Request("https://app.example.com/api/documents", {
      method: "POST", headers, body: JSON.stringify({ title: "Source before edit" }),
    }), env);
    const document = (await created.json() as { document: { id: string; revision: number } }).document;
    await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "Source before edit", markdown: "Original body.", revision: document.revision }),
    }), env);

    const originalBatch = db.batch.bind(db);
    let editBeforeClaim = true;
    db.batch = async (statements) => {
      if (editBeforeClaim) {
        editBeforeClaim = false;
        db.sqlite.prepare("UPDATE cloud_documents SET title='Source after edit', markdown='Replacement body.', revision=revision+1 WHERE id=?")
          .run(document.id);
      }
      return await originalBatch(statements);
    };
    const step = await handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
      method: "POST", headers, body: "{}",
    }), env);
    db.batch = originalBatch;
    assert.equal((await step.json() as { status: string }).status, "busy");
    assert.equal(providerCalls, 0);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { count: number }).count, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a pause while reading cached chunks stops before a provider request", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-Embedding-Key": "pause-key" };
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error("paused indexing must not call the provider");
  };
  const originalPrepare = db.prepare.bind(db);
  let paused = false;
  const wrapChunkRead = (statement: D1Statement): D1Statement => ({
    bind(...values: unknown[]) { return wrapChunkRead(statement.bind(...values)); },
    first<T>() { return statement.first<T>(); },
    async all<T>() {
      const result = await statement.all<T>();
      if (!paused) {
        paused = true;
        db.sqlite.prepare("UPDATE app_settings SET value=json_set(value,'$.enabled',json('false')),revision=revision+1 WHERE key='semantic_settings'").run();
      }
      return result;
    },
    run<T>() { return statement.run<T>(); },
  });
  db.prepare = (sql: string) => sql.includes("SELECT chunk_index AS chunkIndex FROM cloud_semantic_chunks")
    ? wrapChunkRead(originalPrepare(sql))
    : originalPrepare(sql);
  try {
    const initial = await handleRequest(new Request("https://app.example.com/api/settings/semantic"), env);
    const settings = await initial.json() as { revision: number };
    await handleRequest(new Request("https://app.example.com/api/settings/semantic", {
      method: "PUT", headers, body: JSON.stringify({ enabled: true, model: "BAAI/bge-m3", revision: settings.revision }),
    }), env);
    const created = await handleRequest(new Request("https://app.example.com/api/documents", {
      method: "POST", headers, body: JSON.stringify({ title: "Pause before dispatch" }),
    }), env);
    const document = (await created.json() as { document: { id: string; revision: number } }).document;
    await handleRequest(new Request("https://app.example.com/api/documents/" + document.id, {
      method: "PATCH", headers, body: JSON.stringify({ title: "Pause before dispatch", markdown: "Content to index.", revision: document.revision }),
    }), env);
    const result = await handleRequest(new Request("https://app.example.com/api/semantic/index-step", {
      method: "POST", headers, body: "{}",
    }), env);
    assert.equal((await result.json() as { status: string }).status, "idle");
    assert.equal(providerCalls, 0);
    assert.equal((db.sqlite.prepare("SELECT lease_token AS leaseToken FROM cloud_semantic_indexes WHERE document_id=?").get(document.id) as { leaseToken: string | null }).leaseToken, null);
  } finally {
    db.prepare = originalPrepare;
    globalThis.fetch = originalFetch;
  }
});

test("cloud folders create, rename, move documents and jobs, then delete to unfiled", async () => {
  const { env, db } = sqliteEnvironment();
  const now = "2026-08-18T00:00:00.000Z";
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, 'ready', '', 1, ?, ?, NULL)`)
    .run("document-1", "https://example.com/document", "Document", "# Document", now, now);
  db.sqlite.prepare(`INSERT INTO cloud_capture_jobs(
    id, url, status, error_code, created_at, updated_at, folder_id, revision
  ) VALUES (?, ?, 'queued', NULL, ?, ?, NULL, 1)`)
    .run("job-1", "https://example.com/job", now, now);
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1" };
  const createdResponse = await handleRequest(new Request("https://app.example.com/api/folders", {
    method: "POST", headers, body: JSON.stringify({ name: "Research" }),
  }), env);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as { id: string };
  const renamedResponse = await handleRequest(new Request(`https://app.example.com/api/folders/${created.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ name: "Reading" }),
  }), env);
  assert.equal(renamedResponse.status, 200);
  assert.equal((await renamedResponse.json() as { name: string }).name, "Reading");
  for (const id of ["document-1", "job-1"]) {
    const moved = await handleRequest(new Request(`https://app.example.com/api/documents/${id}`, {
      method: "PATCH", headers, body: JSON.stringify({ revision: 1, folderId: created.id }),
    }), env);
    assert.equal(moved.status, 200);
    assert.equal((await moved.json() as { folderId: string }).folderId, created.id);
  }
  const folders = await handleRequest(new Request("https://app.example.com/api/folders"), env);
  assert.equal((await folders.json() as Array<{ documentCount: number }>)[0]?.documentCount, 2);
  const deleted = await handleRequest(new Request(`https://app.example.com/api/folders/${created.id}`, {
    method: "DELETE", headers, body: "{}",
  }), env);
  assert.deepEqual(await deleted.json(), { deleted: true, affectedDocuments: 2 });
  const document = db.sqlite.prepare("SELECT folder_id, revision FROM cloud_documents WHERE id = 'document-1'").get() as
    { folder_id: string | null; revision: number };
  const job = db.sqlite.prepare("SELECT folder_id, revision FROM cloud_capture_jobs WHERE id = 'job-1'").get() as
    { folder_id: string | null; revision: number };
  assert.deepEqual({ ...document }, { folder_id: null, revision: 3 });
  assert.deepEqual({ ...job }, { folder_id: null, revision: 3 });
});


// Preferences use the existing shared library rather than a browser-wide list.
// Explicit false is retained as a tombstone against stale browser migration.
test("cloud folder pin decisions synchronize independently, migrate once, and survive matching archive restore", async () => {
  const { env, db } = sqliteEnvironment();
  const headers = () => ({ "Content-Type": "application/json", "X-Zhiye-Data-Epoch": String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value) });
  const call = (path: string, method = "GET", body?: unknown, epoch?: string) =>
    handleRequest(new Request(`https://app.example.com${path}`, {
      method, headers: { ...headers(), ...(epoch === undefined ? {} : { "X-Zhiye-Data-Epoch": epoch }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
  const folder = async (name: string) => {
    const response = await call("/api/folders", "POST", { name });
    assert.equal(response.status, 201);
    const result = await response.json() as { id: string; pinned: boolean | null; updatedAt: string };
    assert.equal(result.pinned, null);
    return result;
  };
  const a = await folder("A");
  const b = await folder("B");
  const patch = async (id: string, payload: unknown, epoch?: string) => call(`/api/folders/${id}`, "PATCH", payload, epoch);
  const listed = async () => (await (await call("/api/folders")).json() as Array<{ id: string; pinned: boolean | null; name: string; updatedAt: string }>);
  assert.deepEqual((await listed()).map(row => row.pinned), [null, null]);
  assert.equal((await patch(a.id, { pinned: true, legacy: true })).status, 200);
  assert.equal((await patch(b.id, { pinned: true })).status, 200);
  assert.deepEqual((await listed()).map(row => row.pinned), [true, true]);
  assert.equal((await listed())[0]?.updatedAt, a.updatedAt);
  assert.equal((await patch(a.id, { name: "A renamed" })).status, 200);
  assert.equal((await listed())[0]?.pinned, true);
  assert.equal((await patch(a.id, { pinned: false })).status, 200);
  const replay = await patch(a.id, { pinned: true, legacy: true });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { pinned: boolean }).pinned, false);
  assert.equal((await patch(a.id, { pinned: "true" })).status, 400);
  assert.equal((await patch(a.id, { pinned: true, name: "overwrite" })).status, 400);
  assert.equal((await patch(a.id, { pinned: false, legacy: true })).status, 400);
  assert.equal((await patch(a.id, { pinned: true }, "stale-epoch")).status, 409);
  assert.equal((await patch("missing-folder", { pinned: true })).status, 404);
  assert.equal(db.sqlite.prepare("SELECT 1 FROM app_settings WHERE key = 'folder_pin:missing-folder'").get(), undefined);
  const backup = await call("/api/data-safety/backups", "POST", {});
  assert.equal(backup.status, 201, await backup.clone().text());
  const backupId = (await backup.json() as { id: string }).id;
  const extra = await folder("C");
  assert.equal((await patch(extra.id, { pinned: true })).status, 200);
  assert.equal((await call(`/api/folders/${b.id}`, "DELETE", {})).status, 200);
  assert.equal(db.sqlite.prepare("SELECT 1 FROM app_settings WHERE key = ?").get("folder_pin:" + b.id), undefined);
  assert.equal((await call(`/api/data-safety/backups/${backupId}/restore`, "POST", {})).status, 200);
  assert.deepEqual((await listed()).map(row => [row.id, row.name, row.pinned]), [[a.id, "A renamed", false], [b.id, "B", false]]);
  assert.equal(db.sqlite.prepare("SELECT 1 FROM app_settings WHERE key = ?").get("folder_pin:" + extra.id), undefined);
  // Recreated from backup IDs are explicitly initialized unpinned; old browsers
  // cannot revive stale pins on a restored folder.
  assert.equal((await patch(b.id, { pinned: true, legacy: true })).status, 200);
  assert.equal((await listed())[1]?.pinned, false);
  db.sqlite.close();
});

test("cloud creates a ready blank article in the top level", async () => {
  const { env } = sqliteEnvironment();
  const response = await handleRequest(new Request("https://app.example.com/api/documents", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1" },
    body: JSON.stringify({ title: "未命名文章" }),
  }), env);
  assert.equal(response.status, 201);
  const article = (await response.json() as { document: { status: string; folderId: string | null; sourceUrl: string } }).document;
  assert.equal(article.status, "ready");
  assert.equal(article.folderId, null);
  assert.match(article.sourceUrl, /^zhiye:\/\/article\//u);
});

test("cloud preserves the UTF-8 PDF filename in the document title and paper metadata", async () => {
  const { env, db } = sqliteEnvironment();
  const pdf = Buffer.from("%PDF-1.7\nUTF-8 filename\n");
  const name = "论文 100% 📖.pdf";
  const response = await handleRequest(new Request("https://app.example.com/api/papers/upload", {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "paper.pdf", "X-Filename-UTF8": encodeURIComponent(name), "X-Zhiye-Data-Epoch": "cloud-test" },
    body: pdf,
  }), env);
  assert.equal(response.status, 201);
  const { paper } = await response.json() as { paper: { id: string; originalFileName: string } };
  assert.equal(paper.originalFileName, name);
  assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get(paper.id) as { title: string }).title, name);
});

test("cloud stores paper PDFs as a separate paper item", async () => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  const pdf = Buffer.from("%PDF-1.7\ncloud paper\n", "ascii");
  const response = await handleRequest(new Request("https://app.example.com/api/papers/upload", {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "cloud-paper.pdf", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: pdf,
  }), env);
  assert.equal(response.status, 201);
  const body = await response.json() as { paper: { id: string; kind: string; sourceKind: string; originalFileName: string; sourceHash: string } };
  assert.deepEqual({ kind: body.paper.kind, sourceKind: body.paper.sourceKind, originalFileName: body.paper.originalFileName }, { kind: "paper", sourceKind: "pdf", originalFileName: "cloud-paper.pdf" });
  assert.equal((await imagesBucket.head(`paper/${body.paper.sourceHash}`))?.size, pdf.length);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_papers").get() as { count: number }).count, 1);
  const failedExtractionId = "paper-error-task";
  const failedAt = new Date().toISOString();
  db.sqlite.prepare(`INSERT INTO cloud_paper_extractions(
    id, paper_id, status, source_hash, error_code, error_message, created_at, finished_at
  ) VALUES (?, ?, 'failed', ?, ?, ?, ?, ?)`).run(
    failedExtractionId, body.paper.id, body.paper.sourceHash, "PAPER_PDF_UNSUPPORTED", "当前模型不支持论文 PDF 输入", failedAt, failedAt,
  );
  db.sqlite.prepare("UPDATE cloud_papers SET status = 'failed', extraction_id = ? WHERE id = ?").run(failedExtractionId, body.paper.id);
  const failedPaper = await handleRequest(new Request(`https://app.example.com/api/papers/${body.paper.id}`), env);
  const failedPaperBody = await failedPaper.json() as { errorCode: string; errorMessage: string };
  assert.deepEqual({ code: failedPaperBody.errorCode, message: failedPaperBody.errorMessage }, { code: "PAPER_PDF_UNSUPPORTED", message: "当前模型不支持论文 PDF 输入" });
  const backup = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value) }, body: "{}",
  }), env);
  assert.equal(backup.status, 201, await backup.clone().text());
  const backupId = (await backup.json() as { id: string }).id;
  const manifest = JSON.parse(new TextDecoder().decode(bucket.objects.get(`backups/${backupId}.zhiye-cloud-backup`)!.bytes)) as { version: number; papers: unknown[]; paperFiles: unknown[] };
  assert.equal(manifest.version, 6);
  assert.equal(manifest.papers.length, 1);
  assert.equal(manifest.paperFiles.length, 1);
});

test("cloud permanently deletes trashed papers and only removes a shared PDF last", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  const pdf = Buffer.from("%PDF-1.7\ncloud delete fixture\n", "ascii");
  const headers = { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "delete.pdf", "X-Zhiye-Data-Epoch": "cloud-test" };
  const upload = async (fileName: string) => {
    const response = await handleRequest(new Request("https://app.example.com/api/papers/upload", { method: "POST", headers: { ...headers, "X-Filename": fileName }, body: pdf }), env);
    assert.equal(response.status, 201);
    return (await response.json() as { paper: { id: string; sourceHash: string; revision: number } }).paper;
  };
  const remove = async (paper: { id: string; revision: number }) => {
    const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value;
    const trash = await handleRequest(new Request(`https://app.example.com/api/documents/${paper.id}`, {
      method: "DELETE", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: JSON.stringify({ revision: paper.revision }),
    }), env);
    assert.equal(trash.status, 200, await trash.clone().text());
    const deleted = (await trash.json() as { revision: number }).revision;
    const permanent = await handleRequest(new Request(`https://app.example.com/api/documents/${paper.id}/permanent`, {
      method: "DELETE", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: JSON.stringify({ revision: deleted, draftRevision: null }),
    }), env);
    assert.equal(permanent.status, 204, await permanent.clone().text());
  };
  const first = await upload("first.pdf");
  const second = await upload("second.pdf");
  await remove(first);
  assert.equal(await imagesBucket.head(`paper/${first.sourceHash}`) !== null, true);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_documents WHERE id = ?").get(first.id) as { count: number }).count, 0);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_papers WHERE id = ?").get(first.id) as { count: number }).count, 0);
  await remove(second);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_paper_files WHERE hash = ?").get(first.sourceHash) as { count: number }).count, 0);
  assert.equal(await imagesBucket.head(`paper/${first.sourceHash}`), null);
});

test("cloud paper calls report a rejected content part as its own failure", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "this model does not support file input" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await assert.rejects(
      () => completePaper(
        "https://api.deepseek.com/chat/completions",
        "deepseek-flash",
        "paper-secret",
        "paper",
        new Uint8Array(Buffer.from("%PDF-1.7\nfixture\n", "ascii")),
      ),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PAPER_PDF_UNSUPPORTED");
        assert.match((error as Error).message, /does not support file input/u);
        return true;
      },
    );
    await assert.rejects(
      () => completePaperImages(
        "https://api.deepseek.com/chat/completions",
        "deepseek-chat",
        "paper-secret",
        "paper",
        [{ pageNumber: 1, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) }],
        "Transcribe page 1.",
      ),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "PAPER_MODEL_NO_VISION");
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls, 2);
});

test("cloud paper extraction drives page images when the endpoint cannot take the PDF", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db, imagesBucket } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value;
  db.sqlite.prepare("UPDATE app_settings SET value = ?, revision = revision + 1 WHERE key = 'llm_settings'").run(JSON.stringify({
    enabled: true,
    target: "remote",
    remote: { endpointUrl: "https://api.deepseek.com/chat/completions", model: "deepseek-flash" },
    local: { endpointUrl: "", model: "", trusted: false },
  }));
  const pdf = Buffer.from("%PDF-1.7\ncloud paper\n", "ascii");
  const upload = await handleRequest(new Request("https://app.example.com/api/papers/upload", {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "paged.pdf", "X-Zhiye-Data-Epoch": epoch },
    body: pdf,
  }), env);
  const paper = (await upload.json() as { paper: { id: string; sourceHash: string } }).paper;
  const extractionRequest = () => new Request(`https://app.example.com/api/papers/${paper.id}/extractions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-LLM-Key": "page-scoped-key" },
    body: "{}",
  });

  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response("{}", { headers: { "Content-Type": "application/json" } }); };
  try {
    const plan = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/extraction-plan`), env);
    assert.deepEqual(await plan.json(), { contentMode: "image", pageCount: null, rendered: [] });

    // Without the page count the image path stops before spending a request.
    const early = await handleRequest(extractionRequest(), env);
    assert.equal(early.status, 409);
    assert.equal(((await early.json()) as { error: { code: string } }).error.code, "PAPER_PAGE_COUNT_REQUIRED");
    assert.equal(calls, 0);

    const renders = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/page-renders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify({ pageCount: 1 }),
    }), env);
    assert.deepEqual(await renders.json(), { pageCount: 1, rendered: [] });

    // Page images are JPEG only, and the stored key is derived from the PDF hash.
    const notJpeg = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/pages/1/image`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg", "Content-Length": "4", "X-Zhiye-Data-Epoch": epoch },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    }), env);
    assert.equal(notJpeg.status, 415);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const stored = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/pages/1/image`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg", "Content-Length": String(jpeg.length), "X-Zhiye-Data-Epoch": epoch },
      body: jpeg,
    }), env);
    assert.equal(stored.status, 200);
    assert.equal((await imagesBucket.head(`paper-pages/${paper.sourceHash}/0001.jpg`))?.size, jpeg.length);

    // The plan now knows the page, so a retry never re-renders it.
    const replanned = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/extraction-plan`), env);
    assert.deepEqual(await replanned.json(), { contentMode: "image", pageCount: 1, rendered: [1] });

    let sent: { maxTokens: number; system: string; parts: Array<{ type: string; image_url?: { url: string; detail: string } }> } | null = null;
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens: number; messages: Array<{ content: unknown }> };
      sent = {
        maxTokens: body.max_tokens,
        system: String(body.messages[0]!.content),
        parts: body.messages[1]!.content as Array<{ type: string; image_url?: { url: string; detail: string } }>,
      };
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: "stop",
          message: {
            content: JSON.stringify({
              paper: { title: "页图论文", authors: ["甲"] },
              pages: [{ pageNumber: 1, blocks: [{ id: "p1-b1", type: "paragraph", original: "From the page image.", translation: "来自页图。", assetIds: [] }] }],
            }),
          },
        }],
      }), { headers: { "Content-Type": "application/json" } });
    };

    const started = await handleRequest(extractionRequest(), env);
    assert.equal(started.status, 202);
    const task = await started.json() as { id: string; status: string; contentMode: string; pageCount: number | null };
    assert.deepEqual({ status: task.status, contentMode: task.contentMode, pageCount: task.pageCount }, { status: "running", contentMode: "image", pageCount: 1 });

    const stepRequest = (headers: Record<string, string> = {}) => new Request(`https://app.example.com/api/paper-tasks/${task.id}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch, "X-Zhiye-LLM-Key": "page-scoped-key", ...headers },
      body: "{}",
    });

    // Every batch carries the page-scoped key, so a batch without one is
    // refused instead of being sent to the provider unauthenticated.
    const noKey = await handleRequest(stepRequest({ "X-Zhiye-LLM-Key": "" }), env);
    assert.equal(noKey.status, 409);
    assert.equal(((await noKey.json()) as { error: { code: string } }).error.code, "LLM_KEY_MISSING");

    const step = await handleRequest(stepRequest(), env);
    assert.equal(step.status, 202);
    const done = await step.json() as { status: string; completedPages: number; pageCount: number; contentMode: string };
    assert.deepEqual({ status: done.status, completedPages: done.completedPages, pageCount: done.pageCount }, { status: "succeeded", completedPages: 1, pageCount: 1 });
    assert.deepEqual(sent!.parts.map((part) => part.type), ["text", "image_url"]);
    assert.equal(sent!.parts[1]!.image_url!.url, `data:image/jpeg;base64,${jpeg.toString("base64")}`);
    assert.equal(sent!.parts[1]!.image_url!.detail, "high");
    assert.match(sent!.system, /page images in ascending page order/u);
    assert.equal(sent!.maxTokens, 12_000);

    // A finished task is not advanced again: the client loop stops here.
    const again = await handleRequest(stepRequest(), env);
    assert.equal((await again.json() as { status: string }).status, "succeeded");

    const paperBody = await (await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}`), env)).json() as {
      status: string; title: string; pageCount: number; pages: Array<{ translationBlocks: Array<{ translation: string }> }>;
    };
    assert.equal(paperBody.status, "ready");
    assert.equal(paperBody.title, "页图论文");
    assert.equal(paperBody.pageCount, 1);
    assert.equal(paperBody.pages[0]!.translationBlocks[0]!.translation, "来自页图。");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud paper page updates return the server document revision", async () => {
  const { env, db } = sqliteEnvironment();
  const pdf = Buffer.from("%PDF-1.7\ncloud page revision\n", "ascii");
  const upload = await handleRequest(new Request("https://app.example.com/api/papers/upload", {
    method: "POST",
    headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "page.pdf", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: pdf,
  }), env);
  const paper = (await upload.json() as { paper: { id: string; sourceHash: string; revision: number } }).paper;
  const extractionId = `extraction-${paper.id}`;
  const now = new Date().toISOString();
  const block = JSON.stringify([{ id: "p1-b1", type: "paragraph", original: "Original", translation: "译文", assetIds: [] }]);
  db.sqlite.prepare(`INSERT INTO cloud_paper_extractions(id, paper_id, status, source_hash, page_count, completed_pages, created_at, finished_at)
    VALUES (?, ?, 'succeeded', ?, 1, 1, ?, ?)`).run(extractionId, paper.id, paper.sourceHash, now, now);
  db.sqlite.prepare("UPDATE cloud_papers SET status = 'ready', extraction_id = ?, page_count = 1 WHERE id = ?").run(extractionId, paper.id);
  db.sqlite.prepare(`INSERT INTO cloud_paper_pages(paper_id, extraction_id, page_number, original_json, translation_json, revision, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, 1, ?, ?)`).run(paper.id, extractionId, block, block, now, now);
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value;
  const response = await handleRequest(new Request(`https://app.example.com/api/papers/${paper.id}/pages/1`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
    body: JSON.stringify({ revision: 1, translationBlocks: [{ id: "p1-b1", type: "paragraph", original: "Original", translation: "更新译文", assetIds: [] }] }),
  }), env);
  assert.equal(response.status, 200, await response.clone().text());
  const page = await response.json() as { revision: number; documentRevision: number; translationBlocks: Array<{ translation: string }> };
  assert.deepEqual({ revision: page.revision, documentRevision: page.documentRevision, translation: page.translationBlocks[0]?.translation }, { revision: 2, documentRevision: paper.revision, translation: "更新译文" });
});

test("cloud favorites documents with revision guards and list filters", async () => {
  const { env } = sqliteEnvironment();
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1" };
  const created = await handleRequest(new Request("https://app.example.com/api/documents", {
    method: "POST", headers, body: JSON.stringify({ title: "Favorite" }),
  }), env);
  const document = (await created.json() as { document: { id: string; revision: number } }).document;
  const favorited = await handleRequest(new Request(`https://app.example.com/api/documents/${document.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ revision: document.revision, favorite: true }),
  }), env);
  assert.equal(favorited.status, 200);
  assert.deepEqual(
    (({ favorite, revision }) => ({ favorite, revision }))(await favorited.json() as { favorite: boolean; revision: number }),
    { favorite: true, revision: 2 },
  );
  const favorites = await handleRequest(new Request("https://app.example.com/api/documents?favorite=true&page=1"), env);
  const favoritesBody = await favorites.json() as { items: Array<{ id: string; favorite: boolean }>; total: number };
  assert.equal(favoritesBody.total, 1);
  assert.deepEqual(favoritesBody.items.map(({ id, favorite }) => ({ id, favorite })), [{ id: document.id, favorite: true }]);
  const others = await handleRequest(new Request("https://app.example.com/api/documents?favorite=false&page=1"), env);
  assert.equal((await others.json() as { total: number }).total, 0);
  const stale = await handleRequest(new Request(`https://app.example.com/api/documents/${document.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ revision: 1, favorite: false }),
  }), env);
  assert.equal(stale.status, 409);
});

test("cloud documents and capture jobs round-trip through trash with revision guards", async () => {
  const { env, db } = sqliteEnvironment();
  let queuedMessages = 0;
  env.CAPTURE_QUEUE = { async send() { queuedMessages += 1; } };
  const now = "2026-08-18T00:00:00.000Z";
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES ('trash-document', 'https://example.com/document', NULL, NULL, 'Document', NULL, NULL, '# Document', 'ready', '', 1, ?, ?, NULL)`)
    .run(now, now);
  db.sqlite.prepare(`INSERT INTO cloud_capture_jobs(
    id, url, status, error_code, created_at, updated_at, folder_id, revision
  ) VALUES ('trash-job', 'https://example.com/job', 'queued', NULL, ?, ?, NULL, 1)`).run(now, now);
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1" };
  const mutate = (id: string, method: string, suffix = "", revision = 1) => handleRequest(new Request(
    `https://app.example.com/api/documents/${id}${suffix}`,
    { method, headers, body: JSON.stringify(suffix === "/permanent" ? { revision, draftRevision: null } : { revision }) },
  ), env);

  for (const id of ["trash-document", "trash-job"]) {
    const deleted = await mutate(id, "DELETE");
    assert.equal(deleted.status, 200);
    const body = await deleted.json() as { deletedAt: string | null; revision: number };
    assert.ok(body.deletedAt);
    assert.equal(body.revision, 2);
    const stale = await mutate(id, "DELETE");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as { error: { document: { revision: number } } }).error.document.revision, 2);
  }
  const active = await handleRequest(new Request("https://app.example.com/api/documents?page=1"), env);
  assert.deepEqual(await active.json(), { items: [], page: 1, pageSize: 30, total: 0 });
  const invalidTrash = await handleRequest(new Request("https://app.example.com/api/documents?trash=bad&page=1"), env);
  assert.equal(invalidTrash.status, 400);
  assert.equal((await invalidTrash.json() as { error: { code: string } }).error.code, "INVALID_TRASH_FILTER");
  const trash = await handleRequest(new Request("https://app.example.com/api/documents?trash=only&page=1"), env);
  const trashBody = await trash.json() as { items: Array<{ id: string }>; total: number };
  assert.deepEqual(trashBody.items.map(({ id }) => id).sort(), ["trash-document", "trash-job"]);
  assert.equal(trashBody.total, 2);
  const retryDeleted = await handleRequest(new Request("https://app.example.com/api/documents/trash-job/retry", {
    method: "POST", headers, body: "{}",
  }), env);
  assert.equal(retryDeleted.status, 409);
  assert.equal((await retryDeleted.json() as { error: { code: string } }).error.code, "DOCUMENT_DELETED");
  assert.equal(queuedMessages, 0);
  const invalidPath = await handleRequest(new Request("https://app.example.com/api/documents/%E0%A4%A/restore", {
    method: "POST", headers, body: JSON.stringify({ revision: 1 }),
  }), env);
  assert.equal(invalidPath.status, 400);
  assert.equal((await invalidPath.json() as { error: { code: string } }).error.code, "INVALID_PATH");

  for (const id of ["trash-document", "trash-job"]) {
    const restored = await mutate(id, "POST", "/restore", 2);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json() as { deletedAt: string | null; revision: number }).deletedAt, null);
    assert.equal((await mutate(id, "DELETE", "", 3)).status, 200);
    assert.equal((await mutate(id, "DELETE", "/permanent", 4)).status, 204);
  }
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_documents").get() as { count: number }).count, 0);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_capture_jobs").get() as { count: number }).count, 0);
});

test("cloud document and capture job pagination never skips mixed rows", async () => {
  const { env, db } = sqliteEnvironment();
  const base = Date.parse("2026-08-18T00:00:00.000Z");
  for (let index = 0; index < 31; index += 1) {
    const timestamp = new Date(base + index * 1_000).toISOString();
    const title = ["世界", "😀", "Alpha", "alpha"][index] ?? `Document ${index}`;
    db.sqlite.prepare(`INSERT INTO cloud_documents(
      id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
      revision, created_at, updated_at, folder_id
    ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, 'ready', '', 1, ?, ?, NULL)`)
      .run(`document-${String(index).padStart(2, "0")}`, `https://example.com/${index}`, title, `# ${index}`, timestamp, timestamp);
  }
  const jobTimestamp = new Date(base + 100_000).toISOString();
  db.sqlite.prepare(`INSERT INTO cloud_capture_jobs(
    id, url, status, error_code, created_at, updated_at, folder_id, revision
  ) VALUES ('job-latest', 'https://example.com/job', 'queued', NULL, ?, ?, NULL, 1)`).run(jobTimestamp, jobTimestamp);
  for (const sort of ["updated", "title"]) {
    const pages = await Promise.all([1, 2].map(async (page) => {
      const response = await handleRequest(new Request(`https://app.example.com/api/documents?page=${page}&sort=${sort}`), env);
      assert.equal(response.status, 200);
      return await response.json() as { items: Array<{ id: string }>; total: number };
    }));
    assert.deepEqual(pages.map(({ items }) => items.length), [30, 2]);
    assert.deepEqual(pages.map(({ total }) => total), [32, 32]);
    const ids = pages.flatMap(({ items }) => items.map(({ id }) => id));
    assert.equal(new Set(ids).size, 32);
    assert.ok(ids.includes("document-00"));
    assert.ok(ids.includes("job-latest"));
  }
});

test("cloud backup restores v4 favorites and trash, maps v1 documents to defaults, and rolls back failures", async () => {
  const { env, db, bucket } = sqliteEnvironment();
  const now = "2026-08-18T00:00:00.000Z";
  db.sqlite.prepare("INSERT INTO cloud_folders(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run("folder-v2", "Research", now, now);
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, 'ready', '', 1, ?, ?, ?)`)
    .run("document-v2", "https://example.com/v2", "V2", "# V2", now, now, "folder-v2");
  db.sqlite.prepare("UPDATE cloud_documents SET deleted_at = ? WHERE id = 'document-v2'").run(now);
  db.sqlite.prepare("UPDATE cloud_documents SET favorite = 1 WHERE id = 'document-v2'").run();
  db.sqlite.prepare("UPDATE app_settings SET value = ?, revision = revision + 1 WHERE key = 'semantic_settings'")
    .run(JSON.stringify({ enabled: true, model: "BAAI/bge-m3" }));
  db.sqlite.prepare("INSERT INTO cloud_semantic_indexes(document_id,source_hash,model,format_version,state,chunk_total,chunk_done,vector_json,updated_at) VALUES ('document-v2',?,?,?,'ready',1,1,'[1,0]',?)")
    .run("a".repeat(64), "BAAI/bge-m3", "semantic-text-v1", now);
  const epochHeader = () => ({
    "Content-Type": "application/json",
    "X-Zhiye-Data-Epoch": String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value),
  });
  const created = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  assert.equal(created.status, 201);
  const v2BackupId = (await created.json() as { id: string }).id;
  const exported = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${v2BackupId}/export.zhiye-backup`), env);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("Content-Type"), "application/vnd.zhiye.cloud-backup+zip");
  const unpacked = unzipSync(new Uint8Array(await exported.arrayBuffer()));
  assert.equal((JSON.parse(new TextDecoder().decode(unpacked["manifest.json"]!)) as { version: number }).version, 5);
  db.sqlite.exec("DELETE FROM cloud_documents; DELETE FROM cloud_folders;");
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES ('sentinel', 'https://example.com/sentinel', NULL, NULL, 'Sentinel', NULL, NULL, '# Sentinel', 'ready', '', 1, ?, ?, NULL)`)
    .run(now, now);
  const restored = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${v2BackupId}/restore`, {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  assert.equal(restored.status, 200);
  assert.equal(db.sqlite.prepare("SELECT 1 FROM app_settings WHERE key='semantic_settings'").get(), undefined);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_semantic_indexes").get() as { count: number }).count, 0);
  assert.match(restored.headers.get("X-Zhiye-Data-Epoch") || "", /^cloud-/u);
  assert.deepEqual(
    db.sqlite.prepare("SELECT id, folder_id, favorite, deleted_at FROM cloud_documents ORDER BY id").all().map((row) => ({ ...row })),
    [{ id: "document-v2", folder_id: "folder-v2", favorite: 1, deleted_at: now }],
  );
  assert.deepEqual(db.sqlite.prepare("SELECT id, name FROM cloud_folders").all().map((row) => ({ ...row })), [{ id: "folder-v2", name: "Research" }]);

  const v1Document = {
    id: "document-v1", source_url: "https://example.com/v1", final_url: null, canonical_url: null,
    title: "V1", author: null, published_at: null, markdown: "# V1", status: "ready", source_note: "",
    revision: 1, created_at: now, updated_at: now,
  };
  const imported = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { ...epochHeader(), "Content-Type": "application/vnd.zhiye.cloud-backup+json" },
    body: JSON.stringify({
      format: "zhiye-cloud-backup", version: 1, createdAt: now,
      documents: [v1Document], derivedResults: [], llmSettings: null,
    }),
  }), env);
  assert.equal(imported.status, 201);
  const v1BackupId = (await imported.json() as { id: string }).id;
  const restoredV1 = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${v1BackupId}/restore`, {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  assert.equal(restoredV1.status, 200);
  assert.deepEqual(
    db.sqlite.prepare("SELECT id, folder_id FROM cloud_documents").all().map((row) => ({ ...row })),
    [{ id: "document-v1", folder_id: null }],
  );
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_folders").get() as { count: number }).count, 0);

  const rollbackTarget = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  const rollbackId = (await rollbackTarget.json() as { id: string }).id;
  db.sqlite.prepare("UPDATE cloud_documents SET title = 'Current state'").run();
  db.failBatchOn = /^\s*INSERT INTO cloud_documents/iu;
  const failed = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${rollbackId}/restore`, {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  db.failBatchOn = null;
  assert.equal(failed.status, 500);
  assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents").get() as { title: string }).title, "Current state");

  const deletable = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: epochHeader(), body: "{}",
  }), env);
  const deletableId = (await deletable.json() as { id: string }).id;
  const originalDelete = env.BACKUPS.delete;
  env.BACKUPS.delete = async () => { throw new Error("injected R2 delete failure"); };
  const failedDelete = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${deletableId}`, {
    method: "DELETE", headers: epochHeader(), body: "{}",
  }), env);
  assert.equal(failedDelete.status, 500);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_backups WHERE id = ?").get(deletableId) as { count: number }).count, 1);
  assert.equal((db.sqlite.prepare("SELECT status, error_code FROM cloud_backups WHERE id = ?").get(deletableId) as { status: string; error_code: string }).status, "missing");
  assert.equal(bucket.objects.has(`backups/${deletableId}.zhiye-cloud-backup`), true);
  env.BACKUPS.delete = originalDelete;
  const deleted = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${deletableId}`, {
    method: "DELETE", headers: epochHeader(), body: "{}",
  }), env);
  assert.equal(deleted.status, 204);
  assert.equal(bucket.objects.has(`backups/${deletableId}.zhiye-cloud-backup`), false);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_backups WHERE id = ?").get(deletableId) as { count: number }).count, 0);
  assert.doesNotMatch(String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value), /^restore:/u);
});

test("cloud AI probe uses a page-scoped key without echoing it", async () => {
  const secret = "cloud-page-secret";
  const originalFetch = globalThis.fetch;
  let authorization = "";
  globalThis.fetch = async (_input, init) => {
    authorization = new Headers(init?.headers).get("Authorization") || "";
    return new Response(JSON.stringify({ choices: [{ message: { content: "Connection is working." } }] }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first<T>() { return rows.get("llm_settings") as T; },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
      };
    },
  };
  try {
    const request = new Request("https://app.example.com/api/settings/llm/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": secret },
      body: JSON.stringify({ target: "remote", endpointUrl: "https://api.openai.com/v1/chat/completions", model: "probe-model" }),
    });
    const reply = await handleAiApi(request, db, new URL(request.url));
    assert.equal(reply?.status, undefined);
    assert.equal((reply?.body as { ok: boolean }).ok, true);
    assert.equal(authorization, `Bearer ${secret}`);
    assert.equal(JSON.stringify(reply).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scoped article questions use selected sources and reject changes during generation", async () => {
  const db = migratedCloudDatabase();
  const originalFetch = globalThis.fetch;
  try {
    db.sqlite.prepare("UPDATE app_settings SET value = json_set(value, '$.enabled', json('true'), '$.remote.model', 'test-model') WHERE key='llm_settings'").run();
    for (const id of ["owner", "peer", "removed"]) {
      db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES (?,?,?,?,'ready','',1,'2026','2026')").run(id, "https://example.com/"+id, id, "Evidence from "+id);
    }
    db.sqlite.exec("UPDATE cloud_documents SET deleted_at='2026' WHERE id='removed'");
    const call = (route: string, body: object) => {
      const url = new URL("https://app.example.com/api/documents/owner/" + route);
      return handleAiApi(new Request(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": "test-key" }, body: JSON.stringify(body) }), db, url);
    };
    const question = { type: "summary", revision: 1, customPrompt: "Summarize the evidence", questionScope: ["peer"] };
    const all = (await call("derived-preview", { ...question, questionScope: "all" }))!.body as DerivedPreview;
    assert.match(all.sentTexts[0]!, /Evidence from owner/);
    assert.match(all.sentTexts[0]!, /Evidence from peer/);
    assert.doesNotMatch(all.sentTexts[0]!, /Evidence from removed/);
    const preview = (await call("derived-preview", question))!.body as DerivedPreview;
    assert.deepEqual(preview.questionScope, ["peer"]);
    assert.doesNotMatch(preview.sentTexts[0]!, /Evidence from owner/);
    await assert.rejects(call("derived-preview", { ...question, questionScope: [] }));
    const start = { ...question, settingsRevision: preview.settingsRevision, inputHash: preview.inputHash, sendHash: preview.sendHash };
    let change = false;
    globalThis.fetch = async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).messages[1].content, preview.sentTexts[0]);
      if (change) db.sqlite.exec("UPDATE cloud_documents SET revision=2 WHERE id='peer'");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Reading notes" } }] });
    };
    const completedFetch = globalThis.fetch;
    const abort = new AbortController();
    globalThis.fetch = async (url, init) => {
      abort.abort();
      assert.equal(init?.signal?.aborted, true);
      return completedFetch(url, init);
    };
    const taskUrl = new URL("https://app.example.com/api/documents/owner/derived-task");
    await assert.rejects(handleAiApi(new Request(taskUrl, { method: "POST", signal: abort.signal,
      headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": "test-key" }, body: JSON.stringify(start) }), db, taskUrl), { name: "AbortError" });
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_derived_results").get()?.n, 0);
    globalThis.fetch = completedFetch;
    assert.equal((await call("derived-task", start))?.status, 201);
    change = true;
    await assert.rejects(call("derived-task", start), (error: unknown) => error instanceof CloudHttpError && error.status === 409);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_derived_results").get()?.n, 1);
  } finally { globalThis.fetch = originalFetch; db.sqlite.close(); }
});

test("cloud AI accepts a confirmed free-form analysis prompt", async () => {
  const originalFetch = globalThis.fetch;
  const settings = {
    value: JSON.stringify({ enabled: true, target: "remote", remote: { endpointUrl: "https://api.openai.com/v1/chat/completions", model: "analysis-model" }, local: { endpointUrl: "", model: "", trusted: false } }),
    revision: 3,
  };
  const document = {
    id: "custom-doc", sourceUrl: "https://example.com/", finalUrl: "https://example.com/", canonicalUrl: "https://example.com/",
    title: "Scaling", author: null, status: "ready", revision: 2, createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z", publishedAt: null, markdown: "# Evidence\n\nA claim and its assumptions.", sourceNote: "test",
  };
  const db = {
    prepare(sql: string) {
      return {
        bind() { return this; },
        async first<T>() {
          if (sql.includes("llm_settings")) return settings as T;
          if (sql.includes("cloud_documents")) return document as T;
          if (sql.includes("data_epoch")) return { value: "cloud-test" } as T;
          return null;
        },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { return { results: [] as T[], meta: { changes: 1 } }; },
      };
    },
  };
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "## Analysis\n\nThe assumption is weak." } }] }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    for (const route of ["derived-preview", "derived-task"]) {
      const retiredRequest = new Request(`https://app.example.com/api/documents/custom-doc/${route}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "summary", revision: 2, settingsRevision: 3, customPrompt: "zhiye:textfold:v2" }),
      });
      await assert.rejects(handleAiApi(retiredRequest, db, new URL(retiredRequest.url)), /generation mode has been retired/u);
    }
    assert.deepEqual(requestBody, {});

    const prompt = "Identify the weakest assumption and explain why.";
    const maximumPromptRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "summary", revision: 2, customPrompt: "界".repeat(4_000) }),
    });
    assert.equal(((await handleAiApi(maximumPromptRequest, db, new URL(maximumPromptRequest.url)))?.body as DerivedPreview).customPrompt?.length, 4_000);
    const invalidPromptRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "summary", revision: 2, customPrompt: `bad\u0085prompt` }),
    });
    await assert.rejects(handleAiApi(invalidPromptRequest, db, new URL(invalidPromptRequest.url)), /4000 characters/u);
    const invalidLanguageRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "summary", revision: 2, targetLanguage: "zh-CN" }),
    });
    await assert.rejects(handleAiApi(invalidLanguageRequest, db, new URL(invalidLanguageRequest.url)), /only for translation/u);
    const previewRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "summary", revision: 2, customPrompt: prompt }),
    });
    const preview = (await handleAiApi(previewRequest, db, new URL(previewRequest.url)))?.body as DerivedPreview;
    assert.equal(preview.customPrompt, prompt);
    assert.match(preview.promptVersion, /^cloud-custom-v1-[a-f0-9]{64}-p40000$/u);
    assert.equal(preview.coverage.sourceChars, preview.coverage.sentChars);
    const staleTaskRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-task", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": "test-key" },
      body: JSON.stringify({ type: "summary", customPrompt: `${prompt} Changed`, revision: 2, inputHash: preview.inputHash, sendHash: preview.sendHash, settingsRevision: 3 }),
    });
    await assert.rejects(handleAiApi(staleTaskRequest, db, new URL(staleTaskRequest.url)), /stale/u);
    const taskRequest = new Request("https://app.example.com/api/documents/custom-doc/derived-task", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": "test-key" },
      body: JSON.stringify({ type: "summary", customPrompt: prompt, revision: 2, inputHash: preview.inputHash, sendHash: preview.sendHash, settingsRevision: 3 }),
    });
    const result = await handleAiApi(taskRequest, db, new URL(taskRequest.url));
    assert.equal(result?.status, 201);
    const messages = requestBody.messages as Array<{ content: string }>;
    assert.match(messages[0]!.content, /weakest assumption/u);
    assert.match(messages[1]!.content, /A claim and its assumptions/u);
    const saved = (result?.body as { result: Record<string, unknown> }).result;
    assert.match(String(saved.promptVersion), /^cloud-custom-v1-/u);
    assert.equal(JSON.stringify(saved).includes(prompt), false);
    const pinRow = { ...saved, usageJson: null, pinned: 0, sourceRevision: 2 };
    let pinBatchSize = 0;
    const pinDb = {
      prepare(sql: string) {
        return {
          bind() { return this; },
          async first<T>() {
            if (sql.includes("llm_settings")) return settings as T;
            if (sql.includes("cloud_documents")) return document as T;
            if (sql.includes("cloud_derived_results")) return pinRow as T;
            return null;
          },
          async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
          async run<T>() { return { results: [] as T[], meta: { changes: 1 } }; },
        };
      },
      async batch(statements: D1Statement[]) { pinBatchSize = statements.length; pinRow.pinned = 1; return []; },
    };
    const pinRequest = new Request(`https://app.example.com/api/documents/custom-doc/derived-results/${saved.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned: true }),
    });
    await assert.rejects(handleAiApi(pinRequest, pinDb, new URL(pinRequest.url)), /Only predefined summaries/u);
    pinRow.promptVersion = "cloud-summary-v1-p40000";
    const pinPresetRequest = new Request(`https://app.example.com/api/documents/custom-doc/derived-results/${saved.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned: true }),
    });
    const pinned = await handleAiApi(pinPresetRequest, pinDb, new URL(pinPresetRequest.url));
    assert.equal(pinBatchSize, 2);
    assert.equal((pinned?.body as { pinned: boolean }).pinned, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud translation disables DeepSeek thinking and reserves a complete output budget", async () => {
  const originalFetch = globalThis.fetch;
  const settings = {
    value: JSON.stringify({ enabled: true, target: "remote", remote: { endpointUrl: "https://api.deepseek.com/chat/completions", model: "deepseek-v4-flash" }, local: { endpointUrl: "", model: "", trusted: false } }),
    revision: 4,
  };
  const document = {
    id: "translation-doc", sourceUrl: "https://example.com/", finalUrl: "https://example.com/", canonicalUrl: "https://example.com/",
    title: "Hello", author: null, status: "ready", revision: 2, createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z", publishedAt: null, markdown: "# Hello\n\nRead [the docs](https://example.com/docs).", sourceNote: "test",
  };
  const db = {
    prepare(sql: string) {
      return {
        bind() { return this; },
        async first<T>() {
          if (sql.includes("llm_settings")) return settings as T;
          if (sql.includes("cloud_documents")) return document as T;
          if (sql.includes("data_epoch")) return { value: "cloud-test" } as T;
          return null;
        },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { return { results: [] as T[], meta: { changes: 1 } }; },
      };
    },
  };
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const messages = requestBody.messages as Array<{ content: string }>;
    const pieces = JSON.parse(messages[1]!.content) as Array<{ id: string; text: string }>;
    const content = JSON.stringify(pieces.map(({ id, text }) => ({ id, text: `译${text}` })));
    return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const previewRequest = new Request("https://app.example.com/api/documents/translation-doc/derived-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "translation", revision: 2, targetLanguage: "zh-CN" }),
    });
    const preview = (await handleAiApi(previewRequest, db, new URL(previewRequest.url)))?.body as Record<string, unknown>;
    const taskRequest = new Request("https://app.example.com/api/documents/translation-doc/derived-task", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-LLM-Key": "test-key" },
      body: JSON.stringify({ type: "translation", revision: 2, targetLanguage: "zh-CN", inputHash: preview.inputHash, sendHash: preview.sendHash, settingsRevision: 4 }),
    });
    const result = await handleAiApi(taskRequest, db, new URL(taskRequest.url));
    assert.equal(result?.status, 201);
    assert.match(String((result?.body as { result: { output: string } }).result.output), /^# 译Hello/mu);
    assert.match(String((result?.body as { result: { output: string } }).result.output), /\]\(https:\/\/example\.com\/docs\)/u);
    assert.equal(requestBody.max_tokens, 16_384);
    assert.deepEqual(requestBody.thinking, { type: "disabled" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud capture resolves a public target before queueing", async () => {
  const originalFetch = globalThis.fetch;
  let queued: unknown = null;
  globalThis.fetch = async () => new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }));
  const env = environment();
  env.CAPTURE_QUEUE = { async send(value) { queued = value; } };
  try {
    const request = new Request("https://app.example.com/api/documents", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"url":"https://example.com/article"}',
    });
    const result = await createCapture(await request.json() as Record<string, unknown>, env, "cloud-test");
    assert.equal(result.created, true);
    assert.equal(result.document.status, "queued");
    assert.deepEqual(queued, { id: result.document.id, url: "https://example.com/article", epoch: "cloud-test" });
  } finally { globalThis.fetch = originalFetch; }
});

test("cloud capture publishes the document and removes its job in one D1 batch", async () => {
  const originalFetch = globalThis.fetch;
  const runtime = globalThis as typeof globalThis & { HTMLRewriter?: new () => {
    on(...args: unknown[]): unknown;
    transform(response: Response): Response;
  } };
  const originalRewriter = runtime.HTMLRewriter;
  runtime.HTMLRewriter = class {
    on() { return this; }
    transform(response: Response) { return response; }
  };
  globalThis.fetch = async (input) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return target.startsWith("https://cloudflare-dns.com/")
      ? new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }))
      : new Response("<h1>Captured</h1>", { headers: { "Content-Type": "text/html" } });
  };
  let batchSql: string[] = [];
  let acked = false;
  let jobDeleted = false;
  const env = environment();
  env.DB = {
    prepare(sql: string) {
      const statement = {
        sql,
        bind() { return statement; },
        async first<T>() {
          return (sql.includes("data_epoch") ? { value: "cloud-test" } : sql.includes("FROM cloud_capture_jobs WHERE id") ? {
            id: "job-1", url: "https://example.com/article", status: "queued", errorCode: null, folderId: null,
            revision: 1, deletedAt: jobDeleted ? "2026-08-18T00:00:00.000Z" : null,
            createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
          } : null) as T | null;
        },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() {
          assert.doesNotMatch(sql, /INSERT INTO cloud_documents|DELETE FROM cloud_capture_jobs/u);
          return { results: [] as T[], meta: { changes: 1 } };
        },
      };
      return statement;
    },
    async batch(statements) {
      batchSql = statements.map((statement) => (statement as unknown as { sql: string }).sql);
      return statements.map(() => ({ results: [], meta: { changes: 1 } }));
    },
  };
  env.BROWSER = { async quickAction() { return new Response(JSON.stringify({ success: true, result: "# Captured" })); } };
  try {
    await handleCaptureQueue({ messages: [{
      body: { id: "job-1", url: "https://example.com/article", epoch: "cloud-test" },
      ack() { acked = true; }, retry() {},
    }] }, env);
    assert.equal(acked, true);
    assert.equal(batchSql.length, 3);
    assert.match(batchSql[0]!, /data_epoch/u);
    assert.match(batchSql[1]!, /INSERT INTO cloud_documents/u);
    assert.match(batchSql[1]!, /job\.revision \+ 1/u);
    assert.match(batchSql[2]!, /DELETE FROM cloud_capture_jobs/u);
    jobDeleted = true;
    batchSql = [];
    acked = false;
    await handleCaptureQueue({ messages: [{
      body: { id: "job-1", url: "https://example.com/article", epoch: "cloud-test" },
      ack() { acked = true; }, retry() {},
    }] }, env);
    assert.equal(acked, true);
    assert.deepEqual(batchSql, []);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalRewriter) runtime.HTMLRewriter = originalRewriter;
    else delete runtime.HTMLRewriter;
  }
});

test("cloud capture consumes a publisher Markdown alternate before Browser Run", async () => {
  const originalFetch = globalThis.fetch;
  const envData = sqliteEnvironment();
  const { env, db } = envData;
  const id = "markdown-job";
  db.sqlite.prepare(`INSERT INTO cloud_capture_jobs(
    id, url, status, error_code, folder_id, revision, created_at, updated_at
  ) VALUES (?, ?, 'queued', NULL, NULL, 1, ?, ?)`)
    .run(id, "https://example.com/article", "2026-08-24T00:00:00.000Z", "2026-08-24T00:00:00.000Z");
  env.BROWSER = { async quickAction() { throw new Error("Browser Run should not be called"); } };
  let acked = false;
  globalThis.fetch = async (input) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (target.startsWith("https://cloudflare-dns.com/")) {
      return new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }));
    }
    if (target === "https://example.com/article") {
      return new Response('<link rel="alternate" type="text/markdown" href="/article.md">', { headers: { "Content-Type": "text/html" } });
    }
    if (target === "https://example.com/article.md") {
      return new Response("# Markdown source\n\nDirect publisher Markdown.", { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  try {
    await handleCaptureQueue({ messages: [{
      body: { id, url: "https://example.com/article", epoch: "cloud-1" },
      ack() { acked = true; },
      retry() { throw new Error("capture should not retry"); },
    }] }, env);
    assert.equal(acked, true);
    const document = db.sqlite.prepare("SELECT title, markdown, source_note, final_url FROM cloud_documents WHERE id = ?").get(id) as {
      title: string; markdown: string; source_note: string; final_url: string;
    };
    assert.equal(document.title, "Markdown source");
    assert.match(document.markdown, /Direct publisher Markdown/u);
    assert.equal(document.source_note, "Cloudflare Markdown");
    assert.equal(document.final_url, "https://example.com/article");
  } finally {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  }
});

test("cloud capture accepts a direct Markdown response", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  const id = "direct-markdown-job";
  db.sqlite.prepare(`INSERT INTO cloud_capture_jobs(
    id, url, status, error_code, folder_id, revision, created_at, updated_at
  ) VALUES (?, ?, 'queued', NULL, NULL, 1, ?, ?)`)
    .run(id, "https://example.com/article.md", "2026-08-24T00:00:00.000Z", "2026-08-24T00:00:00.000Z");
  env.BROWSER = { async quickAction() { throw new Error("Browser Run should not be called"); } };
  let acked = false;
  globalThis.fetch = async (input) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (target.startsWith("https://cloudflare-dns.com/")) {
      return new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }));
    }
    if (target === "https://example.com/article.md") {
      return new Response("# Direct Markdown\n\nNo Browser Run needed.", { headers: { "Content-Type": "text/markdown" } });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  try {
    await handleCaptureQueue({ messages: [{
      body: { id, url: "https://example.com/article.md", epoch: "cloud-1" },
      ack() { acked = true; },
      retry() { throw new Error("capture should not retry"); },
    }] }, env);
    assert.equal(acked, true);
    const document = db.sqlite.prepare("SELECT title, markdown, source_note FROM cloud_documents WHERE id = ?").get(id) as {
      title: string; markdown: string; source_note: string;
    };
    assert.equal(document.title, "Direct Markdown");
    assert.match(document.markdown, /No Browser Run needed/u);
    assert.equal(document.source_note, "Cloudflare Markdown");
  } finally {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  }
});

test("cloud editing increments revision and rejects a stale writer", async () => {
  let row = {
    id: "doc-1", sourceUrl: "https://example.com/", finalUrl: "https://example.com/", canonicalUrl: "https://example.com/",
    title: "Old", author: null, status: "ready" as const, folderId: null, revision: 1, createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z", publishedAt: null, markdown: "Old body", sourceNote: "clip",
  };
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) { bound = values; return statement; },
        async first<T>() { return (sql.includes("cloud_folders") ? null : row) as T | null; },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() {
          if (sql.startsWith("UPDATE cloud_documents") && bound[3] === row.id && bound[4] === row.revision) {
            row = { ...row, title: String(bound[0]), markdown: String(bound[1]), updatedAt: String(bound[2]), revision: row.revision + 1 };
            return { results: [] as T[], meta: { changes: 1 } };
          }
          return { results: [] as T[], meta: { changes: 0 } };
        },
      };
      return statement;
    },
    async batch(statements: Array<{ run<T>(): Promise<{ results: T[]; meta: { changes: number } }> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
  const updated = await updateDocument(db, row.id, { title: "New", markdown: "New body", revision: 1 });
  assert.equal(updated?.revision, 2);
  assert.equal(updated?.markdown, "New body");
  await assert.rejects(
    updateDocument(db, row.id, { title: "Stale", markdown: "Lost", revision: 1 }),
    (error: unknown) => error instanceof CloudHttpError && error.code === "DOCUMENT_CONFLICT" && error.document !== undefined,
  );
  await assert.rejects(
    updateDocument(db, row.id, { folderId: "missing-folder", revision: row.revision }),
    (error: unknown) => error instanceof CloudHttpError && error.code === "INVALID_FOLDER_ID",
  );
});

test("cloud folder movement reports revision conflicts before a missing target", async () => {
  const row = {
    id: "doc-conflict", sourceUrl: "https://example.com/", finalUrl: null, canonicalUrl: null,
    title: "Current", author: null, status: "ready" as const, folderId: null, revision: 2,
    createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
    publishedAt: null, markdown: "Current", sourceNote: "test",
  };
  const db = {
    prepare(sql: string) {
      return {
        bind() { return this; },
        async first<T>() {
          if (sql.includes("FROM cloud_folders f WHERE")) return null;
          if (sql.includes("cloud_documents")) return row as T;
          return null;
        },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
      };
    },
  };
  await assert.rejects(
    updateDocument(db, row.id, { revision: 1, folderId: "missing" }),
    (error: unknown) => error instanceof CloudHttpError && error.code === "DOCUMENT_CONFLICT" && error.document !== undefined,
  );
  await assert.rejects(
    updateDocument(db, row.id, { revision: 2, folderId: "missing" }),
    (error: unknown) => error instanceof CloudHttpError && error.code === "INVALID_FOLDER_ID",
  );
});

test("cloud writes bind their epoch check to the same D1 batch", async () => {
  let epoch = "cloud-old";
  let writes = 0;
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        sql,
        get bound() { return bound; },
        bind(...values: unknown[]) { bound = values; return statement; },
        async first<T>() { return (sql.includes("data_epoch") ? { value: epoch } : null) as T | null; },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { writes += 1; return { results: [] as T[], meta: { changes: 1 } }; },
      };
      return statement;
    },
    async batch(statements: Array<{ sql: string; bound: unknown[] }>) {
      if (statements[0]?.bound[0] !== epoch) throw new Error("invalid epoch");
      for (const statement of statements.slice(1)) {
        if (/^(?:INSERT|UPDATE|DELETE)/u.test(statement.sql.trim())) writes += 1;
      }
      return statements.map(() => ({ results: [], meta: { changes: 1 } }));
    },
  };
  const guarded = epochGuardedDatabase(db, "cloud-old");
  epoch = "cloud-new";
  await assert.rejects(
    guarded.prepare("UPDATE cloud_documents SET title = title").run(),
    (error: unknown) => error instanceof CloudHttpError && error.code === "STALE_DATA_EPOCH",
  );
  assert.equal(writes, 0);
  epoch = "cloud-old";
  await guarded.prepare("UPDATE cloud_documents SET title = title").run();
  assert.equal(writes, 1);
});

test("expired cloud restore recovery releases the epoch and fails pending capture jobs", async () => {
  let batchSql: string[] = [];
  const db = {
    prepare(sql: string) {
      const statement = {
        sql,
        bind() { return statement; },
        async first<T>() { return null as T | null; },
        async all<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
        async run<T>() { return { results: [] as T[], meta: { changes: 0 } }; },
      };
      return statement;
    },
    async batch(statements: Array<{ sql: string }>) {
      batchSql = statements.map(({ sql }) => sql);
      return statements.map((_, index) => ({ results: [], meta: { changes: index === 1 ? 1 : 2 } }));
    },
  };
  const recovered = await recoverExpiredRestore(db, `restore:${Date.now() - 1}:crashed`);
  assert.match(String(recovered), /^cloud-/u);
  assert.match(batchSql[0]!, /status IN \('queued', 'fetching'\)/u);
  assert.match(batchSql[0]!, /RESTORE_INTERRUPTED/u);
  assert.match(batchSql[1]!, /value = \?/u);
});

test("cloud backup reader accepts strict v1 through v4 archives and rejects extra fields", async () => {
  const base = { format: "zhiye-cloud-backup", createdAt: "2026-08-18T00:00:00.000Z", documents: [], derivedResults: [], llmSettings: null };
  for (const archive of [{ ...base, version: 1 }, { ...base, version: 2, folders: [] }, { ...base, version: 3, folders: [] }, { ...base, version: 4, folders: [] }]) {
    const response = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
      method: "POST",
      headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
      body: JSON.stringify(archive),
    }), environment());
    assert.equal(response.status, 201);
  }
  const folder = { id: "folder-1", name: "Research", created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z" };
  const document = {
    id: "document-1", source_url: "https://example.com/article", final_url: null, canonical_url: null,
    title: "Article", author: null, published_at: null, markdown: "# Article", status: "ready",
    source_note: "clip", folder_id: folder.id, revision: 1,
    created_at: "2026-08-18T00:00:00.000Z", updated_at: "2026-08-18T00:00:00.000Z",
  };
  const populated = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 2, folders: [folder], documents: [document] }),
  }), environment());
  assert.equal(populated.status, 201);
  const populatedV3 = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 3, folders: [folder], documents: [{ ...document, deleted_at: "2026-08-18T00:00:00.000Z" }] }),
  }), environment());
  assert.equal(populatedV3.status, 201);
  const populatedV4 = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 4, folders: [folder], documents: [{ ...document, deleted_at: null, favorite: 1 }] }),
  }), environment());
  assert.equal(populatedV4.status, 201);
  const invalid = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 2, folders: [], unexpected: true }),
  }), environment());
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json() as { error: { code: string } }).error.code, "INVALID_BACKUP_ARCHIVE");
  const invalidRow = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 2, folders: [null] }),
  }), environment());
  assert.equal(invalidRow.status, 400);
  assert.equal((await invalidRow.json() as { error: { code: string } }).error.code, "INVALID_BACKUP_ARCHIVE");
  for (const invalidDocument of [
    { ...document, folder_id: "missing" },
    { ...document, revision: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const response = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
      method: "POST",
      headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
      body: JSON.stringify({ ...base, version: 2, folders: [folder], documents: [invalidDocument] }),
    }), environment());
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "INVALID_BACKUP_ARCHIVE");
  }
  const invalidDeletedAt = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+json", "X-Zhiye-Data-Epoch": "cloud-test" },
    body: JSON.stringify({ ...base, version: 3, folders: [folder], documents: [{ ...document, deleted_at: "yesterday" }] }),
  }), environment());
  assert.equal(invalidDeletedAt.status, 400);
});

test("cloud backup export carries referenced images and import stages them back", async () => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const hash = createHash("sha256").update(png).digest("hex");
  const now = "2026-08-18T00:00:00.000Z";
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, 'ready', '', 1, ?, ?, NULL)`)
    .run("doc-img", "https://example.com/img", "Img", `# Img\n\n![pic](zhiye://asset/${hash})`, now, now);
  db.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note,
    revision, created_at, updated_at, folder_id
  ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, 'ready', '', 1, ?, ?, NULL)`)
    .run("doc-img-copy", "https://example.com/img", "Img copy", "# Img copy", now, now);
  await imagesBucket.put(hash, png, { httpMetadata: { contentType: "image/png" } });
  const epoch = String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'").get() as { value: string }).value);

  const created = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: "{}",
  }), env);
  assert.equal(created.status, 201);
  const backupId = (await created.json() as { id: string }).id;
  const stored = JSON.parse(new TextDecoder().decode(bucket.objects.get(`backups/${backupId}.zhiye-cloud-backup`)!.bytes)) as {
    documents: Array<{ source_url: string }>;
  };
  assert.equal(new Set(stored.documents.map(({ source_url }) => source_url)).size, 1);

  const exported = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${backupId}/export.zhiye-backup`), env);
  assert.equal(exported.status, 200);
  const exportedBytes = new Uint8Array(await exported.arrayBuffer());
  const unpacked = unzipSync(exportedBytes);
  const manifest = JSON.parse(new TextDecoder().decode(unpacked["manifest.json"]!)) as {
    version: number;
    assets: Array<{ hash: string; mime: string; bytes: number }>;
    documents: Array<{ source_url: string }>;
  };
  assert.equal(manifest.version, 5);
  assert.deepEqual(manifest.assets, [{ hash, mime: "image/png", bytes: png.byteLength }]);
  assert.equal(new Set(manifest.documents.map(({ source_url }) => source_url)).size, 2);
  assert.ok(manifest.documents.some(({ source_url }) => source_url.includes("#zhiye-cloud-copy-doc-img-copy")));
  assert.deepEqual(unpacked[`assets/${hash}`], png);

  // Import must stage the asset bytes back into the image store.
  imagesBucket.objects.delete(hash);
  assert.equal(imagesBucket.objects.has(hash), false);
  const imported = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST",
    headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+zip", "X-Zhiye-Data-Epoch": epoch },
    body: exportedBytes,
  }), env);
  assert.equal(imported.status, 201);
  assert.ok(imagesBucket.objects.has(hash), "import staged the referenced image back into R2");
});

function insertCapturedDocument(database: ReturnType<typeof sqliteEnvironment>["db"], id: string, title: string, markdown: string) {
  database.sqlite.prepare(`INSERT INTO cloud_documents(
    id, source_url, final_url, canonical_url, title, author, published_at, markdown, status, source_note, revision, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 'ready', '测试', 1, ?, ?)`).run(
    id, "https://x.com/i/status/1", "https://x.com/i/status/1", "https://x.com/i/status/1", title, markdown,
    "2026-09-10T00:00:00.000Z", "2026-09-10T00:00:00.000Z",
  );
}

test("cloud search applies literal AND terms and case with bounded plain excerpts", async () => {
  const { env, db } = sqliteEnvironment();
  insertCapturedDocument(db, "upper", "Agent title", `${"prefix ".repeat(70)}Agent 100% a_b \\path${" context".repeat(300)} TailOnly`);
  insertCapturedDocument(db, "lower", "Other title", "agent 100x aXb path");
  insertCapturedDocument(db, "trash", "Agent trashed", "Agent");
  db.sqlite.prepare("UPDATE cloud_documents SET deleted_at = ? WHERE id = 'trash'").run("2026-10-05T00:00:00Z");
  db.sqlite.prepare("UPDATE cloud_documents SET author = 'Manual Author' WHERE id = 'upper'").run();
  const search = async (params: Record<string, string>) => {
    const response = await handleRequest(new Request(`https://app.example.com/api/library?${new URLSearchParams(params)}`), env);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ total: number; items: Array<{ id: string; searchMatches?: string[] }> }>;
  };
  assert.equal((await search({ q: "agent", scope: "body" })).total, 2);
  assert.equal((await search({ q: "Agent", scope: "body", caseSensitive: "true" })).total, 1);
  assert.equal((await search({ q: "agent", scope: "title", caseSensitive: "true" })).total, 0);
  for (const q of ["100%", "a_b", "\\path", "Agent a_b", "TailOnly"]) {
    const result = await search({ q, scope: "body" });
    assert.deepEqual(result.items.map(({ id }) => id), ["upper"]);
    assert.ok((result.items[0]?.searchMatches?.length ?? 0) > 0);
    assert.ok(result.items[0]?.searchMatches?.every((excerpt) => excerpt.length <= 242));
    assert.ok((result.items[0]?.searchMatches?.length ?? 0) <= 5);
    assert.equal("markdown" in result.items[0]!, false);
  }
  assert.equal((await search({ q: "Manual", scope: "source" })).items[0]?.id, "upper");
  assert.equal((await search({ q: "trashed", scope: "title" })).total, 0);
  assert.equal((await search({ q: "trashed", scope: "title", trash: "only" })).total, 1);
  assert.equal((await search({})).items[0]?.searchMatches, undefined);
  assert.equal((await search({ q: Array.from({ length: 80 }, (_, index) => `w${index}`).join(" ") })).total, 0);
  const invalid = await handleRequest(new Request("https://app.example.com/api/library?q=agent&caseSensitive=invalid"), env);
  assert.equal(invalid.status, 400);
});

test("cloud paper search returns current block text and the paper source, excluding JSON metadata", async () => {
  const { env, db } = sqliteEnvironment();
  const pdf = Buffer.from("%PDF-1.7\npaper search\n");
  const upload = await handleRequest(new Request("https://app.example.com/api/papers/upload", {
    method: "POST", headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Filename": "paper.pdf", "X-Zhiye-Data-Epoch": "cloud-test" }, body: pdf,
  }), env);
  assert.equal(upload.status, 201);
  const { paper } = await upload.json() as { paper: { id: string; sourceHash: string } };
  const now = "2026-10-05T00:00:00Z";
  for (const id of ["old-paper-search", "current-paper-search"]) {
    db.sqlite.prepare(`INSERT INTO cloud_paper_extractions(id, paper_id, status, source_hash, page_count, completed_pages, created_at, finished_at)
      VALUES (?, ?, 'succeeded', ?, 8, 8, ?, ?)`).run(id, paper.id, paper.sourceHash, now, now);
  }
  db.sqlite.prepare("UPDATE cloud_papers SET status = 'ready', extraction_id = 'current-paper-search', source_url = 'https://paper-only.example/research.pdf' WHERE id = ?").run(paper.id);
  const insert = db.sqlite.prepare(`INSERT INTO cloud_paper_pages(paper_id, extraction_id, page_number, original_json, translation_json, revision, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)`);
  const block = { id: "internal-block-id", type: "paragraph", original: "Original PaperOnly context", translation: "译文独有 context", assetIds: [] };
  insert.run(paper.id, "old-paper-search", 1, JSON.stringify([{ ...block, original: "ObsoleteOnly" }]), "[]", now, now);
  for (let page = 1; page <= 8; page++) {
    insert.run(paper.id, "current-paper-search", page, JSON.stringify([{ ...block, original: `${block.original} page ${page}` }]), JSON.stringify([{ ...block, translation: `${block.translation} page ${page}` }]), now, now);
  }
  const search = async (q: string, scope = "body") => {
    const response = await handleRequest(new Request(`https://app.example.com/api/library?${new URLSearchParams({ q, scope, caseSensitive: "true" })}`), env);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ total: number; items: Array<{ id: string; searchMatches?: string[] }> }>;
  };
  for (const q of ["PaperOnly", "译文独有"]) {
    const result = await search(q);
    assert.deepEqual(result.items.map(({ id }) => id), [paper.id]);
    assert.equal(result.items[0]?.searchMatches?.length, 5);
    assert.ok(result.items[0]?.searchMatches?.every((excerpt) => excerpt.includes(q) && !excerpt.includes("assetIds")));
  }
  for (const q of ["internal-block-id", "assetIds", "paragraph", "ObsoleteOnly"]) assert.equal((await search(q)).total, 0);
  assert.ok((await search("paper-only.example", "source")).items[0]?.searchMatches?.includes("https://paper-only.example/research.pdf"));
});

function setCloudAiEnabled(database: ReturnType<typeof sqliteEnvironment>["db"], enabled: boolean) {
  database.sqlite.prepare("UPDATE app_settings SET value = ?, revision = revision + 1 WHERE key = 'llm_settings'").run(JSON.stringify({
    enabled,
    target: "remote",
    remote: { endpointUrl: "https://api.openai.com/v1/chat/completions", model: "title-model" },
    local: { endpointUrl: "", model: "", trusted: false },
  }));
}

function autoTitleRequest(id: string, headers: Record<string, string> = {}) {
  return new Request(`https://app.example.com/api/documents/${id}/auto-title`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": "cloud-1", "X-Zhiye-LLM-Key": "page-scoped-key", ...headers },
    body: JSON.stringify({ revision: 1 }),
  });
}

function titleReply(content: string) {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
    headers: { "Content-Type": "application/json" },
  });
}

test("cloud auto-title replaces a captured title through the configured model", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  insertCapturedDocument(db, "tweet-doc", "Post by @MaxForAI on X", "# Post by @MaxForAI on X\n\n新模型发布了。");
  let sentPrompt = "";
  let authorization = "";
  globalThis.fetch = async (_input, init) => {
    authorization = new Headers(init?.headers).get("Authorization") || "";
    sentPrompt = (JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }).messages[1]!.content;
    return titleReply("「新模型发布」");
  };
  try {
    const response = await handleRequest(autoTitleRequest("tweet-doc"), env);
    assert.equal(response.status, 200);
    const body = await response.json() as { title: string; revision: number };
    assert.equal(body.title, "新模型发布");
    assert.equal(body.revision, 2);
    assert.equal(authorization, "Bearer page-scoped-key");
    assert.match(sentPrompt, /新模型发布了/u);
    const stored = db.sqlite.prepare("SELECT title, revision FROM cloud_documents WHERE id = ?").get("tweet-doc") as { title: string; revision: number };
    assert.equal(stored.title, "新模型发布");
    assert.equal(stored.revision, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud auto-title asks the model to redo a reply that missed the cap", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  insertCapturedDocument(db, "chatty-doc", "Post by @MaxForAI on X", "# Post by @MaxForAI on X\n\n新模型发布了。");
  const replies = ["这一篇文章主要介绍了某个模型的最新进展和相关讨论", "新模型发布"];
  const sent: Array<{ system: string; user: string }> = [];
  globalThis.fetch = async (_input, init) => {
    const messages = (JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }).messages;
    sent.push({ system: messages[0]!.content, user: messages[1]!.content });
    return titleReply(replies.shift()!);
  };
  try {
    const response = await handleRequest(autoTitleRequest("chatty-doc"), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { title: string }).title, "新模型发布");
    assert.equal(sent.length, 2);
    assert.match(sent[1]!.system, /上一次的回答不能直接用作标题/u);
    assert.match(sent[1]!.user, /这一篇文章主要介绍了某个模型的最新进展和相关讨论/u);
    assert.match(sent[1]!.user, /新模型发布了/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud auto-title stays inert while cloud AI is disabled", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  insertCapturedDocument(db, "quiet-doc", "Post by @MaxForAI on X", "# Post by @MaxForAI on X");
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return titleReply("不应出现"); };
  try {
    const response = await handleRequest(autoTitleRequest("quiet-doc"), env);
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "LLM_DISABLED");
    assert.equal(calls, 0);
    assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get("quiet-doc") as { title: string }).title, "Post by @MaxForAI on X");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function pairedClipRequest(token: string, markdown: string, llmKey?: string) {
  return new Request("https://clip.example.com/api/browser-extension/clips", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": `chrome-extension://${"a".repeat(32)}`,
      "Authorization": `Bearer ${token}`,
      ...(llmKey ? { "X-Zhiye-LLM-Key": llmKey } : {}),
    },
    body: JSON.stringify({ sourceUrl: "https://x.com/i/status/1", title: "Post by @MaxForAI on X", markdown }),
  });
}

function pairExtension(database: ReturnType<typeof sqliteEnvironment>["db"], token: string) {
  database.sqlite.prepare("INSERT INTO browser_extension_pairings(id, browser, token_hash, created_at) VALUES (?, ?, ?, ?)").run(
    "pair-1", "chrome", createHash("sha256").update(token, "utf8").digest("hex"), "2026-09-10T00:00:00.000Z",
  );
}

test("X clip caches 50 distinct CDN images within a 50 external-subrequest budget", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  const token = "A".repeat(43);
  pairExtension(db, token);
  const originalFetch = globalThis.fetch;
  let requests = 0, dns = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (++requests > 50) throw new Error("Workers external subrequest limit exceeded");
    if (url.hostname === "cloudflare-dns.com") {
      dns++;
      return Response.json({ Answer: [{ type: 1, data: "8.8.8.8" }] });
    }
    assert.equal(url.hostname, "pbs.twimg.com");
    assert.equal(init?.redirect, "manual");
    const index = Number(url.pathname.match(/image-(\d+)/u)![1]);
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, index]), { headers: { "Content-Type": "image/png" } });
  };
  try {
    const text = "# Media-heavy post\n\n" + Array.from({ length: 51 }, (_, i) => `![image-${i}](https://pbs.twimg.com/media/image-${i}?format=png&name=large)`).join("\n\n");
    const response = await handleClipRequest(pairedClipRequest(token, text), env);
    assert.equal(response.status, 201, await response.clone().text());
    const { documentId } = await response.json() as { documentId: string };
    const saved = db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(documentId) as { markdown: string };
    assert.equal(requests, 50);
    assert.equal(dns, 0);
    assert.equal(imagesBucket.objects.size, 50);
    assert.equal([...saved.markdown.matchAll(/zhiye:\/\/asset\//gu)].length, 50);
    assert.match(saved.markdown, /!\[image-49\]\(zhiye:\/\/asset\//u);
    assert.match(saved.markdown, /!\[image-50\]\(https:\/\/pbs\.twimg\.com/u);
  } finally { globalThis.fetch = originalFetch; db.sqlite.close(); }
});

test("clip auto-title uses the key the extension opted into", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  const token = "A".repeat(43);
  pairExtension(db, token);
  let authorization = "";
  globalThis.fetch = async (_input, init) => {
    authorization = new Headers(init?.headers).get("Authorization") || "";
    return titleReply("新模型发布");
  };
  try {
    const response = await handleClipRequest(pairedClipRequest(token, "# Post by @MaxForAI on X\n\n新模型发布了。", "extension-key"), env);
    assert.equal(response.status, 201);
    const { documentId, aiTitleError } = await response.json() as { documentId: string; aiTitleError: string | null };
    assert.equal(aiTitleError, null);
    assert.equal(authorization, "Bearer extension-key");
    assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get(documentId) as { title: string }).title, "新模型发布");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("clip reports a title it could not generate and keeps the captured one", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  const token = "A".repeat(43);
  pairExtension(db, token);
  globalThis.fetch = async () => titleReply("AI Weekly Roundup");
  try {
    const response = await handleClipRequest(pairedClipRequest(token, "# Post by @MaxForAI on X", "extension-key"), env);
    assert.equal(response.status, 201);
    const { documentId, aiTitleError } = await response.json() as { documentId: string; aiTitleError: string | null };
    assert.equal(aiTitleError, "TITLE_UNUSABLE");
    assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get(documentId) as { title: string }).title, "Post by @MaxForAI on X");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("clip reports an unusable AI key instead of claiming the title succeeded", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  const token = "A".repeat(43);
  pairExtension(db, token);
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return titleReply("新模型发布"); };
  try {
    const response = await handleClipRequest(pairedClipRequest(token, "# Post by @MaxForAI on X", "k".repeat(17_000)), env);
    assert.equal(response.status, 201);
    const { documentId, aiTitleError } = await response.json() as { documentId: string; aiTitleError: string | null };
    assert.equal(aiTitleError, "LLM_KEY_INVALID");
    assert.equal(calls, 0);
    assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get(documentId) as { title: string }).title, "Post by @MaxForAI on X");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("clip rejects an unpaired token before spending a provider request", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return titleReply("不应出现"); };
  try {
    const response = await handleClipRequest(pairedClipRequest("B".repeat(43), "# Post by @MaxForAI on X", "extension-key"), env);
    assert.equal(response.status, 401);
    assert.equal(calls, 0);
    assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_documents").get() as { count: number }).count, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("clip without an AI key never calls the model and keeps the captured title", async () => {
  const originalFetch = globalThis.fetch;
  const { env, db } = sqliteEnvironment();
  setCloudAiEnabled(db, true);
  const token = "A".repeat(43);
  pairExtension(db, token);
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return titleReply("不应出现"); };
  try {
    const response = await handleClipRequest(pairedClipRequest(token, "# Post by @MaxForAI on X"), env);
    assert.equal(response.status, 201);
    const { documentId } = await response.json() as { documentId: string };
    assert.equal(calls, 0);
    assert.equal((db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id = ?").get(documentId) as { title: string }).title, "Post by @MaxForAI on X");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud paper batches narrow a reply that ran out of budget before writing anything", async () => {
  const originalFetch = globalThis.fetch;
  const sent: Array<{ images: number; page: number; thinking: unknown }> = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { thinking?: unknown; messages: Array<{ content: unknown }> };
    const parts = body.messages[1]!.content as Array<{ type: string; text?: string }>;
    const instruction = String(parts[0]!.text);
    const range = /pages? (\d+)(?: to (\d+))?/u.exec(instruction)!;
    const page = Number(range[1]);
    const images = parts.filter((part) => part.type === "image_url").length;
    sent.push({ images, page, thinking: body.thinking ?? null });
    // A multi-page batch exhausts the output budget before emitting content; the
    // narrower range that the driver retries with fits.
    if (images > 1) {
      return new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "" } }] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: "stop",
        message: {
          content: JSON.stringify({
            pages: [{ pageNumber: page, blocks: [{ id: `p${page}-b1`, type: "paragraph", original: `original ${page}`, translation: `译文 ${page}`, assetIds: [] }] }],
          }),
        },
      }],
    }), { headers: { "Content-Type": "application/json" } });
  };
  try {
    const pages = [1, 2, 3, 4].map((pageNumber) => ({ pageNumber, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) }));
    const outcome = await runPaperBatches(pages, false, async (batch, first, last, includeMetadata) => {
      try {
        return await completePaperImages(
          "https://api.deepseek.com/chat/completions",
          "deepseek-flash",
          "paper-secret",
          "system",
          batch,
          paperBatchInstruction(first, last, includeMetadata),
        );
      } catch (error) {
        // The driver only narrows when the runtime reports the failure code.
        throw new PaperBatchError(
          error instanceof CloudHttpError ? error.code : "PAPER_PROCESSING_FAILED",
          error instanceof Error ? error.message : "Paper extraction failed",
        );
      }
    });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.ok && outcome.pages.map((page) => page.pageNumber), [1, 2, 3, 4]);
    assert.deepEqual(sent.map((entry) => entry.images), [4, 2, 1, 1, 2, 1, 1]);
    // DeepSeek is asked not to spend the budget on reasoning before the JSON.
    assert.deepEqual(sent.map((entry) => entry.thinking), [
      { type: "disabled" }, { type: "disabled" }, { type: "disabled" }, { type: "disabled" },
      { type: "disabled" }, { type: "disabled" }, { type: "disabled" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloud Markdown imports preview, commit idempotently, and guard conflicting updates", async () => {
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch };
  const post = (path: string, body: unknown) => handleRequest(new Request(`https://app.example.com${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  const preview = async (content: string) => {
    const response = await post("/api/imports/preview", { kind: "markdown", files: [{ path: "研究.md", content }] });
    assert.equal(response.status, 200);
    return await response.json() as import("../shared/types").ImportPreview;
  };
  const first = await preview("# 原始正文");
  assert.equal(first.counts.valid, 1);
  const apply = (id: string, strategy: string) => post(`/api/imports/${id}/apply`, { strategy });
  const created = await (await apply(first.id, "skip")).json() as import("../shared/types").ImportApplyResult;
  assert.equal(created.counts.created, 1);
  assert.deepEqual(await (await apply(first.id, "skip")).json(), created);
  assert.equal((await apply(first.id, "copy")).status, 409);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS count FROM cloud_documents").get()!.count, 1);
  const duplicate = await preview("# 新正文");
  assert.equal(duplicate.counts.duplicate, 1);
  const id = created.items[0].documentId!;
  await db.prepare("UPDATE cloud_documents SET revision=revision+1, markdown='并发编辑' WHERE id=?").bind(id).run();
  const conflict = await (await apply(duplicate.id, "update")).json() as import("../shared/types").ImportApplyResult;
  assert.equal(conflict.counts.conflicts, 1);
  assert.equal(db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(id)!.markdown, "并发编辑");
  const next = await preview("# 安全更新");
  assert.equal((await (await apply(next.id, "update")).json() as import("../shared/types").ImportApplyResult).counts.updated, 1);
  assert.equal(db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(id)!.markdown, "# 安全更新");
  const bad = await preview("\0invalid");
  assert.equal(bad.counts.invalid, 1);
  const stale = await handleRequest(new Request("https://app.example.com/api/imports/preview", { method: "POST", headers: { ...headers, "X-Zhiye-Data-Epoch": "old" }, body: '{}' }), env);
  assert.equal(stale.status, 409);
  const repeated = await (await post("/api/imports/preview", { kind: "markdown", files: [{ path: "同名.md", content: "第一份" }, { path: "同名.md", content: "第二份" }] })).json() as import("../shared/types").ImportPreview;
  assert.equal(repeated.counts.duplicate, 1);
  const deduplicated = await (await apply(repeated.id, "skip")).json() as import("../shared/types").ImportApplyResult;
  assert.equal(deduplicated.counts.created, 1);
  assert.equal(deduplicated.counts.skipped, 1);
  const invalidResponse = await post("/api/imports/preview", { kind: "markdown", files: [{ path: "bad.md", content: "正文\u0007" }, { path: `${"x".repeat(1001)}.md`, content: "超长标题" }, { path: "note.md", content: '---\nsource_note: "bad\\u0007"\n---\n正文' }, { path: "good.md", content: "有效正文" }] });
  const invalidBatch = await invalidResponse.json() as import("../shared/types").ImportPreview;
  assert.equal(invalidBatch.counts.invalid, 3);
  const mixed = await (await apply(invalidBatch.id, "skip")).json() as import("../shared/types").ImportApplyResult;
  assert.equal(mixed.counts.failed, 3); assert.equal(mixed.counts.created, 1);
  assert.deepEqual(await (await apply(invalidBatch.id, "skip")).json(), mixed);
  db.sqlite.prepare("UPDATE cloud_documents SET final_url='https://example.com/alias' WHERE id=?").run(id);
  const alias = await (await post("/api/imports/preview", { kind: "markdown", files: [{ path: "alias.md", content: '---\nsource: "https://example.com/alias"\n---\n来源别名' }] })).json() as import("../shared/types").ImportPreview;
  assert.equal(alias.items[0].existingDocumentId, id);
  assert.equal((await (await apply(alias.id, "skip")).json() as import("../shared/types").ImportApplyResult).counts.skipped, 1);
  const backupResponse = await post("/api/data-safety/backups", {});
  assert.equal(backupResponse.status, 201);
  const backup = await backupResponse.json() as { id: string };
  assert.equal((await post(`/api/data-safety/backups/${backup.id}/verify`, {})).status, 200);
  assert.equal((await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${backup.id}/export.zhiye-backup`), env)).status, 200);
  assert.equal((await post(`/api/data-safety/backups/${backup.id}/restore`, {})).status, 200);
  assert.equal(db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(id)!.markdown, "# 安全更新");

});


test("cloud Markdown imports preserve long translations within the row budget", async () => {
  const { env, db } = sqliteEnvironment();
  const epoch = (db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value;
  const headers = { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch };
  const post = (path: string, body: unknown) => handleRequest(new Request(`https://app.example.com${path}`, { method: "POST", headers, body: JSON.stringify(body) }), env);
  const preview = async (content: string, path = "研究.md") => await (await post("/api/imports/preview", { kind: "markdown", files: [{ path, content }] })).json() as import("../shared/types").ImportPreview;
  const largeContent = "中".repeat(400_000);
  const large = await preview(largeContent, "长篇中文对照.md");
  assert.equal(large.counts.valid, 1);
  const largeApplied = await (await post(`/api/imports/${large.id}/apply`, { strategy: "copy" })).json() as import("../shared/types").ImportApplyResult;
  assert.equal(largeApplied.counts.created, 1);
  assert.equal((db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(largeApplied.items[0].documentId) as { markdown: string }).markdown, largeContent);
  assert.equal((await preview("中".repeat(640_000))).counts.invalid, 1);
});


test("cloud deep mixed pagination bounds D1 result rows and preserves filters and ordering", async () => {
  const { env, db } = sqliteEnvironment();
  const date = "2026-08-18T00:00:00.000Z";
  for (let i = 0; i < 180; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const title = i % 3 === 0 ? "世界" : i % 3 === 1 ? "Alpha" : "😀";
    if (i % 2 === 0) insertCapturedDocument(db, id, title, "body");
    else db.sqlite.prepare("INSERT INTO cloud_capture_jobs(id,url,status,created_at,updated_at) VALUES(?,?,'queued',?,?)").run(id, title, date, date);
  }
  // Captures already materialized as documents must never appear twice.
  db.sqlite.prepare("INSERT INTO cloud_capture_jobs(id,url,status,created_at,updated_at) VALUES('00000000-0000-4000-8000-000000000000','duplicate','queued',?,?)").run(date, date);
  let largestResult = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const wrap = (statement: D1Statement): D1Statement => ({
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: () => statement.first(), run: () => statement.run(),
      all: async <T>() => {
        const result = await statement.all<T>();
        largestResult = Math.max(largestResult, result.results.length);
        return result;
      },
    });
    return wrap(prepare(sql)) as ReturnType<typeof prepare>;
  };
  for (const sort of ["title", "created", "updated"]) {
    const order = sort === "title" ? "lower(title) COLLATE BINARY, id" : `${sort}At DESC, id`;
    const expected = db.sqlite.prepare(`SELECT * FROM (
      SELECT id,title,created_at AS createdAt,updated_at AS updatedAt FROM cloud_documents
      UNION ALL SELECT id,url AS title,created_at AS createdAt,updated_at AS updatedAt FROM cloud_capture_jobs j
      WHERE NOT EXISTS(SELECT 1 FROM cloud_documents d WHERE d.id=j.id)
    ) ORDER BY ${order}`).all() as Array<{ id: string }>;
    const actual: string[] = [];
    for (let page = 1; page <= 6; page += 1) {
      const response = await handleRequest(new Request(`https://app.example.com/api/documents?page=${page}&sort=${sort}`), env);
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json() as { items: Array<{ id: string }>; total: number };
      assert.equal(body.total, 180);
      actual.push(...body.items.map((item) => item.id));
    }
    assert.deepEqual(actual, expected.map((item) => item.id));
  }
  assert.ok(largestResult <= 30, `D1 returned ${largestResult} rows`);
  for (const query of ["favorite=true", "tag=absent", "from=2027-01-01", "trash=only"]) {
    const response = await handleRequest(new Request(`https://app.example.com/api/documents?${query}`), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { total: number }).total, 0);
  }
  const invalid = await handleRequest(new Request("https://app.example.com/api/documents?page=9007199254740991"), env);
  assert.equal(invalid.status, 400);
});

test("cloud backup rejects oversized record counts before reading bodies", async () => {
  const { env, db, bucket } = sqliteEnvironment();
  for (let i = 0; i < 33; i += 1) insertCapturedDocument(db, `doc-${i}`, "Title", "body");
  const queries: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => { queries.push(sql); return prepare(sql); };
  const epoch = String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value);
  const response = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: "{}",
  }), env);
  assert.equal(response.status, 413);
  assert.ok(!queries.some((sql) => /SELECT.*markdown/isu.test(sql)));
  assert.equal(bucket.objects.size, 0);
  assert.equal((db.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_documents").get() as { n: number }).n, 33);
});

test("cloud ZIP budgets reject declared and actual expansion before staging writes", async () => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  const epoch = String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value);
  const manifest = strToU8(JSON.stringify({ format: "zhiye-cloud-backup", version: 1, createdAt: "2026-08-18T00:00:00.000Z", documents: [], derivedResults: [], llmSettings: null }));
  const valid = zipSync({ "manifest.json": manifest });
  const post = (bytes: Uint8Array) => handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST", headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+zip", "X-Zhiye-Data-Epoch": epoch }, body: Uint8Array.from(bytes),
  }), env);
  const declared = valid.slice();
  const view = new DataView(declared.buffer);
  for (let i = 0; i < declared.length - 4; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 97 * 1024 * 1024, true);
  }
  assert.equal((await post(declared)).status, 413);
  // Lie in both headers: streaming output must reject the size mismatch
  // immediately, without retaining the entire expanded entry.
  const expanded = zipSync({ "manifest.json": new Uint8Array(8 * 1024 * 1024 + 1) });
  const expandedView = new DataView(expanded.buffer);
  for (let i = 0; i < expanded.length - 4; i += 1) {
    const signature = expandedView.getUint32(i, true);
    if (signature === 0x04034b50) expandedView.setUint32(i + 22, 1, true);
    if (signature === 0x02014b50) expandedView.setUint32(i + 24, 1, true);
  }
  assert.equal((await post(expanded)).status, 400);
  assert.equal((await post(valid.subarray(0, valid.length - 22))).status, 400);
  assert.equal(bucket.objects.size, 0);
  assert.equal(imagesBucket.objects.size, 0);
  assert.equal(String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value), epoch);
  assert.equal((await post(valid)).status, 201);
});


test("cloud imported IDs preserve historical locale tie ordering across pages", async () => {
  const { env, db } = sqliteEnvironment();
  const date = "2026-09-10T00:00:00.000Z";
  const ids = [
    ...Array.from({ length: 40 }, (_, i) => ["a", "A", "_a", "é", "世界"][i % 5] + String(i)),
    "00000000-0000-4000-8000-00000000000g", "0000000--0000-4000-8000-000000000000",
  ];
  for (const [i, id] of ids.entries()) {
    if (i % 2 === 0) insertCapturedDocument(db, id, "same", "body");
    else db.sqlite.prepare("INSERT INTO cloud_capture_jobs(id,url,status,created_at,updated_at) VALUES(?,'same','queued',?,?)").run(id, date, date);
  }
  for (const sort of ["title", "created", "updated"]) {
    for (const page of [1, 2]) {
      // Oracle reproduces the old per-source SQL prefix followed by JS merge.
      const documents = db.sqlite.prepare("SELECT id FROM cloud_documents ORDER BY id LIMIT ?").all(page * 30) as Array<{ id: string }>;
      const jobs = db.sqlite.prepare("SELECT id FROM cloud_capture_jobs ORDER BY id LIMIT ?").all(page * 30) as Array<{ id: string }>;
      const expected = [...documents, ...jobs].sort((left, right) => left.id.localeCompare(right.id))
        .slice((page - 1) * 30, page * 30).map((row) => row.id);
      const response = await handleRequest(new Request(`https://app.example.com/api/documents?page=${page}&sort=${sort}`), env);
      assert.equal(response.status, 200);
      const body = await response.json() as { items: Array<{ id: string }> };
      assert.deepEqual(body.items.map((row) => row.id), expected);
    }
  }
});


test("cloud folder listing respects D1 GLOB limits for empty and populated folders", async () => {
  const { env, db } = sqliteEnvironment();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    // Production D1 rejects long patterns; Node SQLite and local D1 allow them.
    for (const match of sql.matchAll(/GLOB '([^']*)'/gu)) assert.ok(match[1].length <= 50);
    const statement = prepare(sql);
    if (!sql.includes("GLOB ?")) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      assert.ok(String(values[0]).length <= 50, "D1 GLOB pattern exceeds 50 bytes");
      return bind(...values);
    };
    return statement;
  };
  const folderId = "8259b772-a51c-420b-a0d1-fa143687b41e";
  const date = "2026-10-25T00:00:00.000Z";
  db.sqlite.prepare("INSERT INTO cloud_folders(id,name,created_at,updated_at) VALUES(?,?,?,?)").run(folderId, "X-blog", date, date);
  const request = () => handleRequest(new Request(`https://app.example.com/api/documents?scope=all&folderId=${folderId}&sort=updated&page=1`), env);
  const empty = await request();
  assert.equal(empty.status, 200, await empty.clone().text());
  assert.deepEqual(await empty.json(), { items: [], page: 1, pageSize: 30, total: 0 });
  const id = "00000000-0000-4000-8000-000000000001";
  insertCapturedDocument(db, id, "Article", "body");
  db.sqlite.prepare("UPDATE cloud_documents SET folder_id=? WHERE id=?").run(folderId, id);
  const jobId = "00000000-0000-4000-8000-000000000002";
  db.sqlite.prepare("INSERT INTO cloud_capture_jobs(id,url,status,created_at,updated_at,folder_id) VALUES(?,?,'queued',?,?,?)")
    .run(jobId, "https://example.com/pending", date, date, folderId);
  insertCapturedDocument(db, "00000000-0000-4000-8000-000000000003", "Outside folder", "body");
  const response = await request();
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { items: Array<{ id: string; folderId: string }>; total: number };
  assert.equal(body.total, 2);
  assert.deepEqual(body.items.map((item) => item.id).sort(), [id, jobId]);
  assert.ok(body.items.every((item) => item.folderId === folderId));
});

const videoWorkerToken = "v".repeat(43);
function installVideoWorker(db: ReturnType<typeof sqliteEnvironment>["db"]) {
  db.sqlite.prepare("INSERT INTO app_settings(key,value) VALUES('tweet_video_worker_key_hash',?)")
    .run(createHash("sha256").update(videoWorkerToken).digest("hex"));
}
function videoWorkerRequest(path: string, body?: unknown, headers: Record<string, string> = {}, method = "POST") {
  return new Request("https://clip.example.com/api/browser-extension/video-worker" + path, {
    method, headers: { Authorization: `Bearer ${videoWorkerToken}`, ...(body instanceof Uint8Array ? { "Content-Type": "video/mp4", "Content-Length": String(body.byteLength) } : body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body as unknown as BodyInit : JSON.stringify(body) }),
  });
}
async function pendingVideoJob(env: CloudEnv, db: ReturnType<typeof sqliteEnvironment>["db"], id: string) {
  const { enqueueTweetVideos } = await import("../cloud/video.js");
  insertCapturedDocument(db, id, "Tweet", "User text and ![picture](https://example.com/a.jpg)");
  const epoch = String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value);
  await enqueueTweetVideos(epochGuardedDatabase(db, epoch), id, "https://x.com/test/status/1577719286659006464", epoch);
  const response = await handleClipRequest(videoWorkerRequest("/claim"), env);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as { job: { id: string; documentId: string; epoch: string; maxBytes: number; leaseToken: string } }).job;
}
function testMp4(bytes = 32) {
  const value = new Uint8Array(bytes);
  value.set([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
  return value;
}

test("tweet video settings default to 20 MB and require epoch and revision", async () => {
  const { env, db } = sqliteEnvironment();
  const get = () => handleRequest(new Request("https://app.example.com/api/settings/tweet-videos"), env);
  const initial = await get();
  assert.deepEqual(await initial.json(), { maxBytes: 20_000_000, revision: 0 });
  const epoch = String((db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get() as { value: string }).value);
  const put = (maxBytes: number, revision: number, dataEpoch = epoch) => handleRequest(new Request("https://app.example.com/api/settings/tweet-videos", {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": dataEpoch }, body: JSON.stringify({ maxBytes, revision }),
  }), env);
  assert.equal((await put(1_000_000, 0, "wrong-epoch")).status, 409);
  assert.equal((await put(100_000_001, 0)).status, 400);
  assert.deepEqual(await (await put(30_000_000, 0)).json(), { maxBytes: 30_000_000, revision: 1 });
  assert.equal((await put(10_000_000, 0)).status, 409);
});

test("video worker has separate authentication and appends to the latest document once", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  installVideoWorker(db);
  assert.equal((await handleClipRequest(new Request("https://clip.example.com/api/browser-extension/video-worker/claim", { method: "POST" }), env)).status, 401);
  assert.equal((await handleClipRequest(videoWorkerRequest("/claim", undefined, { Origin: "https://app.example.com" }), env)).status, 403);
  const job = await pendingVideoJob(env, db, "tweet-video-preserve");
  assert.equal(job.maxBytes, 20_000_000);
  assert.deepEqual(await (await handleClipRequest(videoWorkerRequest("/claim"), env)).json(), { job: null });
  const bytes = testMp4(), hash = createHash("sha256").update(bytes).digest("hex");
  const upload = await handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/asset?index=0`, bytes, { "X-Video-Lease": job.leaseToken, "X-Video-Hash": hash }), env);
  assert.equal(upload.status, 200, await upload.clone().text());
  assert.equal((await imagesBucket.head(hash))?.httpMetadata?.contentType, "video/mp4");
  db.sqlite.prepare("UPDATE cloud_documents SET markdown='Edited text with existing picture',revision=revision+1 WHERE id=?").run(job.documentId);
  const complete = () => handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/complete`, { leaseToken: job.leaseToken, status: "ready" }), env);
  assert.equal((await complete()).status, 200);
  assert.equal((await complete()).status, 409);
  const document = db.sqlite.prepare("SELECT markdown,revision FROM cloud_documents WHERE id=?").get(job.documentId) as { markdown: string; revision: number };
  assert.equal(document.markdown, `Edited text with existing picture\n\n![推文视频 1](zhiye://asset/${hash})`);
  assert.equal(document.revision, 3);
  const status = await handleRequest(new Request(`https://app.example.com/api/documents/${job.documentId}/tweet-videos`), env);
  assert.deepEqual(await status.json(), { status: "ready", errorCode: null, maxBytes: 20_000_000 });
  // Existing backup machinery sees the portable reference and includes its MP4 bytes.
  const epoch = job.epoch;
  const backup = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", { method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: "{}" }), env);
  assert.equal(backup.status, 201, await backup.clone().text());
  const backupId = (await backup.json() as { id: string }).id;
  const exported = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${backupId}/export.zhiye-backup`), env);
  assert.equal(exported.status, 200);
  const zip = new Uint8Array(await exported.arrayBuffer());
  const unpacked = unzipSync(zip);
  const manifest = JSON.parse(new TextDecoder().decode(unpacked["manifest.json"])) as { assets: Array<{ hash: string; bytes: number; mime: string }> };
  assert.deepEqual(manifest.assets, [{ hash, bytes: bytes.byteLength, mime: "video/mp4" }]);
  assert.deepEqual(unpacked[`assets/${hash}`], bytes);
  imagesBucket.objects.delete(hash);
  const imported = await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import", {
    method: "POST", headers: { "Content-Type": "application/vnd.zhiye.cloud-backup+zip", "X-Zhiye-Data-Epoch": epoch }, body: zip,
  }), env);
  assert.equal(imported.status, 201, await imported.clone().text());
  const importedId = (await imported.json() as { id: string }).id;
  assert.deepEqual(imagesBucket.objects.get(hash), { bytes, contentType: "video/mp4" });
  const restored = await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${importedId}/restore`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: "{}",
  }), env);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal((db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(job.documentId) as { markdown: string }).markdown, document.markdown);
  assert.equal(db.sqlite.prepare("SELECT id FROM cloud_tweet_video_jobs WHERE id=?").get(job.id), undefined);
  assert.deepEqual(db.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
});

test("video worker accepts 50 ordered MP4 uploads but rejects index 50 and duplicates", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  installVideoWorker(db);
  const job = await pendingVideoJob(env, db, "tweet-video-fifty");
  const upload = async (index: number) => {
    const bytes = testMp4(); bytes[20] = index;
    const hash = createHash("sha256").update(bytes).digest("hex");
    return handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/asset?index=${index}`, bytes, { "X-Video-Lease": job.leaseToken, "X-Video-Hash": hash }), env);
  };
  assert.equal((await upload(50)).status, 400);
  for (let index = 0; index < 50; index++) assert.equal((await upload(index)).status, 200);
  assert.equal((await upload(49)).status, 409);
  assert.equal(imagesBucket.objects.size, 50);
  const result = await handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/complete`, { leaseToken: job.leaseToken, status: "ready" }), env);
  assert.equal(result.status, 200, await result.clone().text());
  const { markdown } = db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id=?").get(job.documentId) as { markdown: string };
  assert.equal([...markdown.matchAll(/!\[推文视频 \d+\]/gu)].length, 50);
  assert.match(markdown, /!\[推文视频 50\]\(zhiye:\/\/asset\//u);
  db.sqlite.close();
});

test("tweet aggregate budget and skipped videos never change text or images", async () => {
  const { env, db, imagesBucket } = sqliteEnvironment();
  installVideoWorker(db);
  const job = await pendingVideoJob(env, db, "tweet-video-budget");
  db.sqlite.prepare("UPDATE cloud_tweet_video_jobs SET max_bytes=1000000 WHERE id=?").run(job.id);
  const before = db.sqlite.prepare("SELECT markdown,revision FROM cloud_documents WHERE id=?").get(job.documentId);
  for (const [index, expected] of [[0, 200], [1, 409]]) {
    const bytes = testMp4(600_000); bytes[20] = index;
    const hash = createHash("sha256").update(bytes).digest("hex");
    const result = await handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/asset?index=${index}`, bytes, { "X-Video-Lease": job.leaseToken, "X-Video-Hash": hash }), env);
    assert.equal(result.status, expected, await result.clone().text());
  }
  const complete = await handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/complete`, { leaseToken: job.leaseToken, status: "skipped", errorCode: "VIDEO_TOO_LARGE" }), env);
  assert.equal(complete.status, 200);
  assert.deepEqual(db.sqlite.prepare("SELECT markdown,revision FROM cloud_documents WHERE id=?").get(job.documentId), before);
  assert.equal(imagesBucket.objects.size, 1);
});

test("video leases cannot write after deletion or restore and expired jobs are bounded", async () => {
  const { env, db } = sqliteEnvironment(); installVideoWorker(db);
  const job = await pendingVideoJob(env, db, "tweet-video-lease");
  db.sqlite.prepare("UPDATE cloud_tweet_video_jobs SET lease_until=0 WHERE id=?").run(job.id);
  const reclaimed = await handleClipRequest(videoWorkerRequest("/claim"), env);
  const next = (await reclaimed.json() as { job: typeof job }).job;
  assert.notEqual(next.leaseToken, job.leaseToken);
  const finish = (token: string) => handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/complete`, { leaseToken: token, status: "skipped", errorCode: "NO_PUBLIC_VIDEO" }), env);
  assert.equal((await finish(job.leaseToken)).status, 409);
  db.sqlite.prepare("UPDATE app_settings SET value='new-video-epoch' WHERE key='data_epoch'").run();
  assert.equal((await finish(next.leaseToken)).status, 409);
  db.sqlite.prepare("UPDATE app_settings SET value=? WHERE key='data_epoch'").run(job.epoch);
  db.sqlite.prepare("UPDATE cloud_documents SET deleted_at='2026-01-01' WHERE id=?").run(job.documentId);
  assert.equal((await finish(next.leaseToken)).status, 409);
  db.sqlite.prepare("DELETE FROM cloud_documents WHERE id=?").run(job.documentId);
  assert.equal(db.sqlite.prepare("SELECT id FROM cloud_tweet_video_jobs WHERE id=?").get(job.id), undefined);
});

test("video source bridge restricts hosts, tweet metadata and forwarded credentials", async () => {
  const { env, db } = sqliteEnvironment(); installVideoWorker(db);
  const job = await pendingVideoJob(env, db, "tweet-video-source");
  const original = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init); requests.push(request);
    return new Response(testMp4(), { headers: { "Content-Type": "video/mp4", "Content-Length": "32", "Set-Cookie": "do-not-forward=1" } });
  };
  const get = (source: string, headers: Record<string, string> = {}) => handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/source?url=${encodeURIComponent(source)}`, undefined, { "X-Video-Lease": job.leaseToken, ...headers }, "GET"), env);
  try {
    for (const url of ["http://video.twimg.com/a.mp4", "https://video.twimg.com.evil.test/a.mp4", "https://127.0.0.1/a.mp4", "https://video.twimg.com:8443/a.mp4", "https://video.twimg.com/a.m3u8", "https://cdn.syndication.twimg.com/tweet-result?id=1&token=x"]) assert.equal((await get(url)).status, 400);
    assert.equal(requests.length, 0);
    const result = await get("https://video.twimg.com/a.mp4?tag=1", { Range: "bytes=0-31", "Cookie": "private=1" });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("Set-Cookie"), null);
    assert.equal(requests[0].headers.get("Authorization"), null);
    assert.equal(requests[0].headers.get("Cookie"), null);
    assert.equal(requests[0].headers.get("Range"), "bytes=0-31");
    assert.equal(requests[0].headers.get("Accept-Encoding"), "identity");
    assert.equal(requests[0].redirect, "manual");
    assert.equal((await get("https://cdn.syndication.twimg.com/tweet-result?id=1577719286659006464&token=3tojuiek1l")).status, 200);
  } finally { globalThis.fetch = original; }
});

test("stored videos support bounded byte ranges and HEAD without reading the body", async () => {
  const { env, imagesBucket } = sqliteEnvironment();
  const bytes = testMp4(), hash = "f".repeat(64);
  await imagesBucket.put(hash, bytes, { httpMetadata: { contentType: "video/mp4" } });
  const request = (range?: string, method = "GET") => handleRequest(new Request(`https://app.example.com/api/assets/${hash}`, { method, headers: range ? { Range: range } : {} }), env);
  const part = await request("bytes=4-11");
  assert.equal(part.status, 206); assert.equal(part.headers.get("Content-Range"), "bytes 4-11/32");
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.subarray(4, 12));
  assert.equal((await request("bytes=100-200")).status, 416);
  assert.equal((await request("bytes=0-1,4-5")).status, 416);
  assert.equal((await request("bytes=-0")).status, 416);
  const head = await request(undefined, "HEAD");
  assert.equal(head.headers.get("Content-Length"), "32"); assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("tweet video enqueue normalizes mobile and video/photo page sources consistently", async () => {
  const { env, db } = sqliteEnvironment();
  const { enqueueTweetVideos } = await import("../cloud/video.js");
  const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
  const sources = [
    "https://mobile.twitter.com/test/status/1577719286659006464/video/1?lang=zh",
    "https://m.twitter.com/test/status/1577719286659006464/photo/1",
    "https://x.com/test/status/1577719286659006464/video/2",
    "https://x.com/i/web/status/1577719286659006464",
  ];
  for (const [index, source] of sources.entries()) {
    const id = `tweet-mobile-${index}`;
    insertCapturedDocument(db, id, "Tweet source", "Unchanged text");
    await enqueueTweetVideos(epochGuardedDatabase(db, epoch), id, source, epoch);
    assert.equal(db.sqlite.prepare("SELECT source_url FROM cloud_tweet_video_jobs WHERE document_id=?").get(id)?.source_url, "https://x.com/i/status/1577719286659006464");
  }
  installVideoWorker(db);
  const claimed = await handleClipRequest(videoWorkerRequest("/claim"), env);
  assert.equal(claimed.status, 200);
  assert.equal((await claimed.json() as { job: { sourceUrl: string } }).job.sourceUrl, "https://x.com/i/status/1577719286659006464");
});

test("cloud refuses a video backup larger than its restore budgets without changing media or text", async () => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  const hash = "e".repeat(64), bytes = testMp4();
  await imagesBucket.put(hash, bytes, { httpMetadata: { contentType: "video/mp4" } });
  const originalHead = imagesBucket.head.bind(imagesBucket);
  const originalGet = imagesBucket.get.bind(imagesBucket);
  imagesBucket.head = async key => key === hash ? { size: 100_000_000, httpMetadata: { contentType: "video/mp4" } } : await originalHead(key);
  let readVideo = false;
  imagesBucket.get = async (key, options) => { if (key === hash) readVideo = true; return await originalGet(key, options); };
  const markdown = `Saved text and image\n\n![推文视频 1](zhiye://asset/${hash})`;
  insertCapturedDocument(db, "video-backup-budget", "Big video", markdown);
  const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
  const response = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: "{}",
  }), env);
  assert.equal(response.status, 413);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "BACKUP_ARCHIVE_TOO_LARGE");
  assert.equal(readVideo, false, "reject using metadata before downloading the large media");
  assert.equal(bucket.objects.size, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_backups").get()?.n, 0);
  assert.equal(db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id='video-backup-budget'").get()?.markdown, markdown);
  assert.deepEqual(imagesBucket.objects.get(hash), { bytes, contentType: "video/mp4" });

  const light = await handleRequest(new Request("https://app.example.com/api/data-safety/backups", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch }, body: '{"media":"reference"}',
  }), env);
  assert.equal(light.status, 201, await light.clone().text());
  const record = await light.json() as { id: string; media: string; totalBytes: number };
  assert.equal(record.media, "reference");
  assert.ok(record.totalBytes < 8_192);
  const path = `https://app.example.com/api/data-safety/backups/${record.id}/export.zhiye-backup`;
  const exported = await handleRequest(new Request(path), env);
  assert.equal(exported.headers.get("Content-Type"), CLOUD_REFERENCE_BACKUP_MIME);
  assert.equal((await exported.clone().arrayBuffer()).byteLength, record.totalBytes);
  assert.deepEqual((await exported.json() as { resources: unknown[] }).resources, [
    { kind: "asset", hash, bytes: 100_000_000, mime: "video/mp4", path: `/api/data-safety/resources/asset/${hash}` },
  ]);
  assert.equal((await handleRequest(new Request(`${path}?media=complete`), env)).status, 413);
  assert.equal(readVideo, false);
});

test("cloud pull provides private media references and same-site recovery checks all resources", async (t) => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  t.after(() => db.sqlite.close());
  const origin = "https://app.example.com";
  const call = (path: string, init?: RequestInit) => handleRequest(new Request(`${origin}${path}`, init), env);
  const epoch = () => String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
  const post = (path: string, body: unknown) => call(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch() }, body: JSON.stringify(body),
  });
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const video = testMp4();
  const stored = [[image, "image/png"], [video, "video/mp4"]] as const;
  const media = await Promise.all(stored.map(async ([bytes, mime]) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    await imagesBucket.put(hash, bytes, { httpMetadata: { contentType: mime } });
    return { hash, mime, bytes };
  }));
  const pdf = new TextEncoder().encode("%PDF-1.7\nreference fixture\n");
  const paper = await call("/api/papers/upload", {
    method: "POST", headers: { "Content-Type": "application/pdf", "Content-Length": String(pdf.length), "X-Zhiye-Data-Epoch": epoch() }, body: pdf,
  });
  assert.equal(paper.status, 201);
  const { paper: { sourceHash } } = await paper.json() as { paper: { sourceHash: string } };
  insertCapturedDocument(db, "linked-article", "Linked article", media.map(({ hash }) => `![media](zhiye://asset/${hash})`).join("\n"));

  const result = await call("/api/data-safety/pull");
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal(result.headers.get("Content-Type"), CLOUD_REFERENCE_BACKUP_MIME);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.equal(result.headers.has("Access-Control-Allow-Origin"), false);
  const snapshot = await result.json() as {
    format: string; origin: string; archive: { documents: Array<{ id: string; title: string }> };
    resources: Array<{ kind: "asset" | "paper"; hash: string; mime: string; path: string; bytes: number }>;
  };
  assert.equal(snapshot.format, "zhiye-cloud-reference-backup");
  assert.equal(snapshot.origin, origin);
  assert.equal(snapshot.archive.documents.find(({ id }) => id === "linked-article")?.title, "Linked article");
  assert.equal(snapshot.resources.length, 3);
  for (const file of snapshot.resources) {
    assert.equal(file.path, `/api/data-safety/resources/${file.kind}/${file.hash}`);
    const resource = await call(file.path);
    assert.equal(resource.status, 200);
    assert.equal(resource.headers.get("Cache-Control"), "no-store");
    assert.equal(Number(resource.headers.get("Content-Length")), file.bytes);
    const contents = file.kind === "paper" ? pdf : media.find(({ hash }) => hash === file.hash)?.bytes;
    assert.deepEqual(new Uint8Array(await resource.arrayBuffer()), contents);
  }
  assert.ok(snapshot.resources.some(({ kind, hash }) => kind === "paper" && hash === sourceHash));
  const clip = await handleClipRequest(new Request("https://clip.example.com/api/data-safety/pull", { headers: { Origin: "chrome-extension://" + "a".repeat(32) } }), env);
  assert.equal(clip.status, 405);
  assert.equal(bucket.objects.size, 0, "pull is read-only and does not create a backup record");

  const imports = "/api/data-safety/backups/import";
  assert.equal((await post(imports, { ...snapshot, origin: "https://different.example.com" })).status, 409);
  const changed = structuredClone(snapshot);
  changed.resources[0]!.path = "/api/documents";
  assert.equal((await post(imports, changed)).status, 400);
  assert.equal((await post(imports, { ...snapshot, archive: { ...snapshot.archive, papers: [] } })).status, 400);
  assert.equal(bucket.objects.size, 0);
  const imported = await post(imports, snapshot);
  assert.equal(imported.status, 201, await imported.clone().text());
  const { id } = await imported.json() as { id: string };
  const restorePath = `/api/data-safety/backups/${id}/restore`;
  db.sqlite.prepare("UPDATE cloud_documents SET title='Kept when missing' WHERE id='linked-article'").run();
  await imagesBucket.delete(`paper/${sourceHash}`);
  const before = epoch();
  assert.equal((await post(imports, snapshot)).status, 409);
  const rejected = await post(restorePath, {});
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as { error: { code: string } }).error.code, "BACKUP_RESOURCE_UNAVAILABLE");
  assert.equal(epoch(), before);
  assert.equal(db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id='linked-article'").get()?.title, "Kept when missing");
  assert.equal(bucket.objects.size, 1);
  await imagesBucket.put(`paper/${sourceHash}`, pdf, { httpMetadata: { contentType: "application/pdf" } });
  const restored = await post(restorePath, {});
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.notEqual(epoch(), before);
  assert.equal(db.sqlite.prepare("SELECT title FROM cloud_documents WHERE id='linked-article'").get()?.title, "Linked article");
  assert.equal(db.sqlite.prepare("SELECT source_hash FROM cloud_papers").get()?.source_hash, sourceHash);
});

test("failed video downloads retry after a delay and stop after three claims", async () => {
  const { env, db } = sqliteEnvironment(); installVideoWorker(db);
  let job = await pendingVideoJob(env, db, "tweet-video-retries");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await handleClipRequest(videoWorkerRequest(`/jobs/${job.id}/complete`, { leaseToken: job.leaseToken, status: "failed", errorCode: "VIDEO_SOURCE_UNAVAILABLE" }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: attempt < 3 ? "queued" : "failed" });
    assert.deepEqual(await (await handleClipRequest(videoWorkerRequest("/claim"), env)).json(), { job: null });
    assert.equal(db.sqlite.prepare("SELECT attempts FROM cloud_tweet_video_jobs WHERE id=?").get(job.id)?.attempts, attempt);
    if (attempt < 3) {
      const retryAt = db.sqlite.prepare("SELECT lease_until FROM cloud_tweet_video_jobs WHERE id=?").get(job.id)?.lease_until;
      assert.ok(Number(retryAt) > Math.floor(Date.now() / 1000), "retry is delayed instead of hammering the source");
      db.sqlite.prepare("UPDATE cloud_tweet_video_jobs SET lease_until=0 WHERE id=?").run(job.id);
      const next = (await (await handleClipRequest(videoWorkerRequest("/claim"), env)).json() as { job: typeof job }).job;
      assert.notEqual(next.leaseToken, job.leaseToken);
      job = next;
    }
  }
});

test("illustrated covers survive complete Web backup export, import and restore", async () => {
  const { env, db } = sqliteEnvironment();
  const stamp = "2026-10-30T00:00:00.000Z", id = "artwork";
  const path = "https://app.example.com/api/data-safety/backups";
  const post = (suffix: string, body: BodyInit = "{}", mime = "application/json") => handleRequest(new Request(path + suffix, {
    method: "POST", headers: { "Content-Type": mime,
      "X-Zhiye-Data-Epoch": String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value) },
    body,
  }), env);
  try {
    db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES (?,?,'山间来信','','ready','',1,?,?)").run(id, "https://example.com/art", stamp, stamp);
    db.sqlite.prepare("INSERT INTO home_presentations VALUES(?,1,0,NULL,'#296ab1','春日','contain','mountains')").run(id);
    const created = await post("");
    assert.equal(created.status, 201, await created.clone().text());
    const backup = await created.json() as { id: string };
    const exported = await handleRequest(new Request(path + "/" + backup.id + "/export.zhiye-backup"), env);
    assert.equal(exported.status, 200);
    const bytes = await exported.arrayBuffer();
    const manifest = JSON.parse(new TextDecoder().decode(unzipSync(new Uint8Array(bytes))["manifest.json"]));
    assert.deepEqual(manifest.homeCoverDesigns[id], { skin: "mountains", color: "#296ab1" });
    assert.equal(manifest.home.presentations[0].color, "paper");
    const imported = await post("/import",bytes,"application/vnd.zhiye.cloud-backup+zip");
    assert.equal(imported.status,201,await imported.clone().text());
    db.sqlite.exec("UPDATE home_presentations SET skin='classic', color='sage'");
    const restored = await post("/" + (await imported.json() as {id:string}).id + "/restore");
    assert.equal(restored.status,200,await restored.clone().text());
    const row = db.sqlite.prepare("SELECT * FROM home_presentations WHERE document_id=?").get(id);
    assert.equal(row?.skin, "mountains");
    assert.equal(row?.color, "#296ab1");
    assert.equal(row?.short_title, "春日");
  } finally { db.sqlite.close(); }
});

test("cloud v9 home backup restores cover-only assets and old backups clear presentation", async () => {
  const { env, db, bucket, imagesBucket } = sqliteEnvironment();
  const stamp="2026-10-30T00:00:00.000Z",id="home-cover-doc";
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==","base64");
  const hash=createHash("sha256").update(png).digest("hex");
  db.sqlite.prepare("INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at) VALUES (?,?,'封面文章','没有正文图片','ready','',1,?,?)").run(id,`https://example.com/${id}`,stamp,stamp);
  const headers=()=>({"Content-Type":"application/json","X-Zhiye-Data-Epoch":String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value)});
  const post=(path:string,body:unknown={})=>handleRequest(new Request(`https://app.example.com${path}`,{method:"POST",headers:headers(),body:JSON.stringify(body)}),env);
  try {
    const old=await post("/api/data-safety/backups");assert.equal(old.status,201);const oldId=(await old.json() as {id:string}).id;
    await imagesBucket.put(hash,png,{httpMetadata:{contentType:"image/png"}});
    db.sqlite.prepare("INSERT INTO home_covers VALUES(?,'image/png',?)").run(hash,png.length);
    db.sqlite.prepare("INSERT INTO home_presentations VALUES(?,1,0,?,'sage','封面','contain','arch')").run(id,hash);
    const created=await post("/api/data-safety/backups");assert.equal(created.status,201,await created.clone().text());const backupId=(await created.json() as {id:string}).id;
    const snapshot=JSON.parse(new TextDecoder().decode(bucket.objects.get(`backups/${backupId}.zhiye-cloud-backup`)!.bytes));
    assert.equal(snapshot.version,9);assert.equal(snapshot.home.presentations[0].coverHash,hash);assert.equal(snapshot.assets[0].hash,hash);
    const exported=await handleRequest(new Request(`https://app.example.com/api/data-safety/backups/${backupId}/export.zhiye-backup`),env);
    assert.equal(exported.status,200);
    const files=unzipSync(new Uint8Array(await exported.arrayBuffer()));
    assert.ok(files[`assets/${hash}`]);
    const wire=JSON.parse(new TextDecoder().decode(files["manifest.json"]));
    assert.equal(wire.homeCoverSkins[id],"arch");
    assert.ok(!Object.hasOwn(wire.home.presentations[0],"skin"));
    const rejectedJson=await handleRequest(new Request("https://app.example.com/api/data-safety/backups/import",{method:"POST",headers:{...headers(),"Content-Type":"application/vnd.zhiye.cloud-backup+json"},body:JSON.stringify(snapshot)}),env);
    assert.equal(rejectedJson.status,400);
    db.sqlite.exec("UPDATE home_presentations SET short_title='更新内容'");
    const epochBefore=String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
    await imagesBucket.delete(hash);
    const missing=await post(`/api/data-safety/backups/${backupId}/restore`);assert.equal(missing.status,409);
    assert.equal(db.sqlite.prepare("SELECT short_title FROM home_presentations").get()?.short_title,"更新内容");
    assert.equal(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value,epochBefore);
    await imagesBucket.put(hash,new Uint8Array(png.length),{httpMetadata:{contentType:"image/png"}});
    const corrupt=await post(`/api/data-safety/backups/${backupId}/restore`);assert.equal(corrupt.status,409);
    assert.equal(db.sqlite.prepare("SELECT short_title FROM home_presentations").get()?.short_title,"更新内容");
    assert.equal(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value,epochBefore);
    await imagesBucket.put(hash,png,{httpMetadata:{contentType:"image/png"}});
    db.failBatchOn=/INSERT INTO home_presentations/u;
    const failed=await post(`/api/data-safety/backups/${backupId}/restore`);assert.equal(failed.status,500);assert.equal(db.sqlite.prepare("SELECT short_title FROM home_presentations").get()?.short_title,"更新内容");
    db.failBatchOn=null;
    const restored=await post(`/api/data-safety/backups/${backupId}/restore`);assert.equal(restored.status,200,await restored.clone().text());
    assert.equal(db.sqlite.prepare("SELECT short_title FROM home_presentations").get()?.short_title,"封面");assert.ok(imagesBucket.objects.has(hash));
    assert.equal(db.sqlite.prepare("SELECT revision FROM home_settings WHERE id=1").get()?.revision,2);
    const legacy=await post(`/api/data-safety/backups/${oldId}/restore`);assert.equal(legacy.status,200,await legacy.clone().text());assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM home_presentations").get()?.n,0);
    assert.equal(db.sqlite.prepare("SELECT revision FROM home_settings WHERE id=1").get()?.revision,3);
  } finally { db.sqlite.close(); }
});

test("cloud article history is opt-in, atomic, paginated, and removed with the article", async () => {
  const { env, db } = sqliteEnvironment();
  try {
    const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
    const path = "/api/documents";
    const call = (resource: string, method = "GET", data?: unknown) => handleRequest(new Request("https://app.example.com" + resource, {
      method, headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: data === undefined ? undefined : JSON.stringify(data),
    }), env);
    const created = await call(path, "POST", { title: "History fixture" });
    assert.equal(created.status, 201);
    const id = (await created.json() as { document: { id: string } }).document.id;
    const article = `${path}/${id}`, history = `${article}/revisions`;
    const patch = (revision: number, markdown: string, recordHistory: boolean) => call(article, "PATCH", { revision, markdown, recordHistory });
    assert.equal((await patch(1, "Untracked old text", false)).status, 200);
    assert.deepEqual(await (await call(history)).json(), { entries: [], nextBefore: null });
    db.failBatchOn = /INSERT INTO cloud_document_revisions/u;
    assert.equal((await patch(2, "Do not store", true)).status, 500);
    db.failBatchOn = undefined;
    assert.equal((await (await call(article)).json() as { revision: number }).revision, 2);
    for (let rev = 2; rev <= 54; rev += 1) assert.equal((await patch(rev, `Body ${rev}`, true)).status, 200);
    assert.equal((await patch(55, "Body 54", true)).status, 200); // no-op text has no history entry
    assert.equal((await patch(55, "Conflict", true)).status, 409);
    const first = await (await call(history)).json() as import("../shared/document-history.js").HistoryPage;
    assert.equal(first.entries.length, 12);
    assert.deepEqual(first.entries.slice(0, 2).map(x => x.revision), [55, 54]);
    assert.equal(first.entries[0].preview, "Body 54");
    assert.equal(first.nextBefore, 44);
    assert.equal(Object.hasOwn(first.entries[0], "markdown"), false);
    const next = await (await call(`${history}?before=${first.nextBefore}`)).json() as import("../shared/document-history.js").HistoryPage;
    assert.equal(next.entries[0].revision, 43);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_document_revisions WHERE document_id = ?").get(id)?.count, 50);
    assert.equal((await call(`${history}?before=0`)).status, 400);
    assert.equal((await call(`${history}/2`)).status, 404);
    const version = await (await call(`${history}/54`)).json() as { markdown: string };
    assert.equal(version.markdown, "Body 53");
    assert.equal((await call(`${history}/54/restore`, "POST", { revision: 55 })).status, 409);
    const restored = await call(`${history}/54/restore`, "POST", { revision: 56 });
    assert.equal(restored.status, 200);
    assert.equal((await restored.json() as { markdown: string }).markdown, "Body 53");
    assert.equal((await call(article, "DELETE", { revision: 57 })).status, 200);
    assert.equal((await call(history)).status, 404);
    assert.equal((await call(`${article}/permanent`, "DELETE", { revision: 58, draftRevision: null })).status, 204);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS count FROM cloud_document_revisions WHERE document_id = ?").get(id)?.count, 0);
  } finally { db.sqlite.close(); }
});

test("cloud article is created directly in an existing folder or not created at all", async () => {
  const { env, db } = sqliteEnvironment();
  try {
    const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
    const post = (path: string, body: unknown) => handleRequest(new Request(`https://app.example.com/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Zhiye-Data-Epoch": epoch },
      body: JSON.stringify(body),
    }), env);
    const folderResponse = await post("folders", { name: "标定" });
    assert.equal(folderResponse.status, 201);
    const { id } = await folderResponse.json() as { id: string };
    assert.equal((await post("documents", { title: "未创建", folderId: "missing" })).status, 404);
    assert.equal((await post("documents", { title: "非法分组", folderId: [] })).status, 400);
    const response = await post("documents", { title: "标定记录", folderId: id });
    assert.equal(response.status, 201);
    const { document } = await response.json() as { document: { folderId: string } };
    assert.equal(document.folderId, id);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_documents").get()?.n, 1);
    assert.equal(db.sqlite.prepare("SELECT folder_id FROM cloud_documents").get()?.folder_id, id);
  } finally { db.sqlite.close(); }
});

test("Cloudflare enables Wasm compilation only on the semantic graph worker JavaScript response", async () => {
  const env = environment();
  env.ASSETS = { fetch: async (request) => {
    const path = new URL(request.url).pathname;
    return new Response("", { status: path.includes("missing") ? 404 : 200, headers: {
      "Content-Type": path === "/" || path.includes("html") ? "text/html" : "text/javascript; charset=utf-8",
    } });
  } };
  for (const [path, allowed] of [
    ["/assets/semantic-graph-worker-a1_Zb-9.js", true], ["/", false],
    ["/assets/other-worker-ab.js", false], ["/assets/semantic-graph-worker-html.js", false],
    ["/assets/semantic-graph-worker-missing.js", false], ["/semantic-graph-worker-ab.js", false],
  ] as const) {
    const response = await handleRequest(new Request("https://example.test" + path), env);
    const policy = response.headers.get("Content-Security-Policy") ?? "";
    assert.equal(policy.includes("'wasm-unsafe-eval'"), allowed, path);
    assert.ok(!policy.includes("'unsafe-eval'"), path);
    assert.match(policy, /object-src 'none'/);
  }
});

test("collaboration remains off by default, validates Access, isolates sessions, and converges concurrent CodeMirror edits", async () => {
  const { env, db } = sqliteEnvironment();
  const { SignJWT, generateKeyPair, exportJWK } = await import("jose");
  const { collab, receiveUpdates, sendableUpdates, getSyncedVersion } = await import("@codemirror/collab");
  const { EditorState, ChangeSet } = await import("@codemirror/state");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "collab-test-key", alg: "RS256", use: "sig" };
  const issuer = "https://test-collab.cloudflareaccess.com", audience = "a".repeat(64);
  const token = (sub: string, aud = audience) => new SignJWT({ email: sub + "@fixture.test" }).setProtectedHeader({ alg:"RS256",kid:jwk.kid })
    .setIssuer(issuer).setAudience(aud).setSubject(sub).setExpirationTime("1h").sign(privateKey);
  const [aToken,bToken,badAudience] = await Promise.all([token("a"),token("b"),token("a","wrong")]);
  const savedFetch = globalThis.fetch;
  let keysFetched = 0;
  globalThis.fetch = async url => {
    assert.equal(String(url),issuer+"/cdn-cgi/access/certs");
    keysFetched++;
    return new Response(JSON.stringify({ keys:[jwk] }),{headers:{"Content-Type":"application/json"}});
  };
  const stamp = "2026-12-28T00:00:00.000Z";
  db.sqlite.prepare(`INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at)
    VALUES ('collab-doc','zhiye://article/collab-doc','Collaborative','alpha beta','ready','',1,?,?)`).run(stamp,stamp);
  db.sqlite.prepare(`INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at)
    VALUES ('other-doc','zhiye://article/other-doc','Other','isolated','ready','',1,?,?)`).run(stamp,stamp);
  const clientA = crypto.randomUUID(), clientB = crypto.randomUUID();
  const path = "/api/documents/collab-doc/collaboration/";
  const epoch = String(db.sqlite.prepare("SELECT value FROM app_settings WHERE key='data_epoch'").get()?.value);
  const call = (url: string, who?: string, body?: unknown, origin = "https://app.example.com", epochHeader = epoch) => handleRequest(new Request("https://app.example.com"+url,{
    method:body === undefined?"GET":"POST",
    headers:{"Content-Type":"application/json",Origin:origin,"X-Zhiye-Data-Epoch":epochHeader,...who?{"Cf-Access-Jwt-Assertion":who}:{}},
    ...(body === undefined?{}:{body:JSON.stringify(body)}),
  }),env);
  const post = (action:string,who:string,body:unknown) => call(path+action,who,body);
  const requestOk = async (promise:Promise<Response>) => {const response=await promise;assert.equal(response.status,200,await response.clone().text());return response.json();};
  try {
    assert.deepEqual(await requestOk(call("/api/settings/collaboration")),{enabled:false});
    assert.equal((await post("join",aToken,{clientID:clientA})).status,404);
    assert.equal(keysFetched,0);
    Object.assign(env,{COLLABORATION_DEV:"true",COLLABORATION_ACCESS_ISSUER:issuer,COLLABORATION_ACCESS_AUDIENCE:audience});
    assert.equal((await call(path+"join",undefined,{clientID:clientA})).status,401);
    assert.equal((await post("join",badAudience,{clientID:clientA})).status,401);
    assert.equal((await post("join",aToken.slice(0,-12)+"invalid",{clientID:clientA})).status,401);
    assert.equal((await call(path+"join",aToken,{clientID:clientA},"https://evil.test")).status,403);
    assert.equal((await call(path+"join",aToken,{clientID:clientA},"https://app.example.com","wrong")).status,409);
    assert.equal((await call("/api/documents/missing/collaboration/join",aToken,{clientID:clientA})).status,404);
    assert.deepEqual(await requestOk(call("/api/settings/collaboration",aToken)),{enabled:true});
    const a = await requestOk(post("join",aToken,{clientID:clientA}));
    const b = await requestOk(post("join",bToken,{clientID:clientB}));
    assert.equal(a.generation,b.generation);
    assert.notEqual(a.clientID,b.clientID);
    assert.ok(!JSON.stringify(a).includes("fixture.test"));
    assert.equal((await post("join",bToken,{clientID:clientA})).status,403);
    const payload = (session:any,state:any) => ({generation:session.generation,clientID:session.clientID,version:getSyncedVersion(state),updates:sendableUpdates(state).map(x=>x.changes.toJSON()),cursor:{anchor:state.selection.main.anchor,head:state.selection.main.head}});
    let A = EditorState.create({doc:a.markdown,extensions:collab({clientID:clientA,startVersion:a.version})});
    let B = EditorState.create({doc:b.markdown,extensions:collab({clientID:clientB,startVersion:b.version})});
    A = A.update({changes:{from:5,insert:"-A"},selection:{anchor:7}}).state;
    B = B.update({changes:{from:10,insert:"-B"},selection:{anchor:12}}).state;
    // Write protection is enforced in SQLite even for an ordinary writer with
    // the exact current document revision (not a stale revision coincidence).
    const legacy = () => handleRequest(new Request("https://app.example.com/api/documents/collab-doc",{method:"PATCH",
      headers:{"Content-Type":"application/json","X-Zhiye-Data-Epoch":epoch},body:JSON.stringify({markdown:"last writer wins",revision:Number(db.sqlite.prepare("SELECT revision FROM cloud_documents WHERE id='collab-doc'").get()?.revision)})}),env);
    const locked=await legacy();assert.equal(locked.status,409,await locked.clone().text());
    assert.equal((await locked.json() as any).error.code,"COLLAB_ACTIVE");
    assert.throws(()=>db.sqlite.exec("UPDATE cloud_documents SET markdown='overwrite' WHERE id='collab-doc'"),/COLLAB_ACTIVE/);
    assert.throws(()=>db.sqlite.exec("DELETE FROM cloud_documents WHERE id='collab-doc'"),/COLLAB_ACTIVE/);
    assert.equal((await call("/api/documents/other-doc/collaboration/sync",aToken,payload(a,A))).status,409);
    assert.equal((await post("sync",bToken,payload(a,A))).status,403);
    const bodyA=payload(a,A);
    // The SQLite test adapter executes transactions synchronously per request
    // only after this point (same behavior as serialized D1 batches). Both
    // users start from version zero; B must integrate A, rebase and resend.
    const apply=(state:any,res:any)=>receiveUpdates(state,res.updates.map((op:any)=>({clientID:op.clientID,changes:ChangeSet.fromJSON(op.changes)}))).state;
    const ackA=await requestOk(post("sync",aToken,bodyA));
    A=apply(A,ackA);
    assert.equal(A.doc.toString(),"alpha-A beta");
    // Lost HTTP acknowledgement: retry original A request; no duplicate.
    const retried=await requestOk(post("sync",aToken,bodyA));
    assert.equal(retried.version,1);
    assert.equal(db.sqlite.prepare("SELECT markdown FROM cloud_documents WHERE id='collab-doc'").get()?.markdown,"alpha-A beta");
    const crossed=await requestOk(post("sync",bToken,payload(b,B)));
    B=apply(B,crossed);
    assert.equal(B.doc.toString(),"alpha-A beta-B");
    assert.equal(sendableUpdates(B).length,1);
    const ackB=await requestOk(post("sync",bToken,payload(b,B)));
    B=apply(B,ackB);
    const refreshA=await requestOk(post("sync",aToken,payload(a,A)));
    A=apply(A,refreshA);
    assert.equal(A.doc.toString(),B.doc.toString());
    assert.equal(A.doc.toString(),"alpha-A beta-B");
    assert.equal(sendableUpdates(A).length,0);
    assert.equal(sendableUpdates(B).length,0);
    assert.equal(refreshA.peers[0].clientID,clientB);
    assert.deepEqual(refreshA.peers[0].cursor,{anchor:14,head:14});
    const final=await requestOk(call("/api/documents/collab-doc"));
    assert.equal(final.markdown,A.doc.toString());
    assert.equal(final.revision,3);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_document_revisions WHERE document_id='collab-doc'").get()?.n,3);
    const invalid=await post("sync",aToken,{...payload(a,A),updates:[[-1]]});assert.equal(invalid.status,400);
    const oneLeave=await post("leave",aToken,{generation:a.generation,clientID:a.clientID});assert.equal(oneLeave.status,200);
    assert.equal((await legacy()).status,409);
    const secondLeave=await post("leave",bToken,{generation:b.generation,clientID:b.clientID});assert.equal(secondLeave.status,200);
    assert.equal((await legacy()).status,200);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_collab_rooms").get()?.n,0);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_collab_updates").get()?.n,0);
    const fresh=await requestOk(post("join",aToken,{clientID:crypto.randomUUID()}));
    db.sqlite.prepare("UPDATE cloud_collab_rooms SET expires_at=0 WHERE generation=?").run(fresh.generation);
    assert.equal((await legacy()).status,200);
    assert.equal((await post("sync",aToken,{generation:fresh.generation,clientID:fresh.clientID,version:0,updates:[],cursor:null})).status,409);
    const afterExpiry=await requestOk(post("join",aToken,{clientID:crypto.randomUUID()}));
    assert.notEqual(afterExpiry.generation,fresh.generation);
    // A restore first reserves a new epoch, then deletes/recreates documents.
    // Existing collaboration state must not block restore or survive it.
    db.sqlite.exec("UPDATE app_settings SET value='restore:9999999999999:fixture' WHERE key='data_epoch'");
    db.sqlite.exec("DELETE FROM cloud_documents WHERE id='collab-doc'");
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_collab_rooms").get()?.n,0);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM cloud_collab_participants").get()?.n,0);
    db.sqlite.exec("UPDATE app_settings SET value='cloud-restored-fixture' WHERE key='data_epoch'");
    assert.equal((await post("sync",aToken,{generation:afterExpiry.generation,clientID:afterExpiry.clientID,version:0,updates:[],cursor:null})).status,409);
  } finally { globalThis.fetch=savedFetch; db.sqlite.close(); }
});
