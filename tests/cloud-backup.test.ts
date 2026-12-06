import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { zipSync } from "fflate";

import { verifyBackup } from "../server/backup.js";
import { importCloudJsonBackup, importCloudZipBackup, pullCloudBackup } from "../server/cloud-backup.js";
import { CLOUD_REFERENCE_BACKUP_MIME } from "../shared/cloud-backup-format.js";
import { CURRENT_SCHEMA_VERSION, openDatabase } from "../server/db.js";

function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zhiye-cloud-import-")));
  const dataDir = join(root, "data");
  const backupRoot = join(root, "backups");
  const db = openDatabase(dataDir);
  return { root, dataDir, backupRoot, db };
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

const uuid = () => crypto.randomUUID();

function cloudArchive() {
  const folderId = uuid();
  const documentId = uuid();
  const resultId = uuid();
  const timestamp = "2026-08-24T00:00:00.000Z";
  return {
    format: "zhiye-cloud-backup",
    version: 4,
    createdAt: timestamp,
    folders: [
      { id: folderId, name: "Cloud folder", created_at: timestamp, updated_at: timestamp },
    ],
    documents: [
      {
        id: documentId,
        source_url: "https://example.com/cloud-doc",
        final_url: "https://example.com/cloud-doc",
        canonical_url: null,
        title: "Cloud title",
        author: null,
        published_at: null,
        markdown: "# Cloud body",
        status: "ready",
        source_note: "Imported from cloud",
        folder_id: folderId,
        revision: 1,
        created_at: timestamp,
        updated_at: timestamp,
        deleted_at: null,
        favorite: 1,
      },
    ],
    derivedResults: [
      {
        id: resultId,
        document_id: documentId,
        type: "summary",
        target_language: null,
        model: "claude",
        endpoint_id: "endpoint-1",
        prompt_version: "summary-v1",
        input_hash: sha256("title:" + "markdown:"),
        output: "A short summary.",
        duration_ms: 250,
        usage_json: null,
        source_chars: 20,
        sent_chars: 20,
        truncated: 0,
        pinned: 0,
        source_revision: 1,
        created_at: timestamp,
      },
    ],
    llmSettings: {
      value: JSON.stringify({
        enabled: false,
        target: "remote",
        remote: { endpointUrl: "https://example.com/llm", model: "claude" },
        local: { endpointUrl: "http://localhost:11434", model: "llama", trusted: false },
      }),
      revision: 1,
    },
  };
}

test("desktop cloud pull stages verified images and PDFs, keeps video links and preserves local documents", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const base = cloudArchive();
  const paperId = uuid();
  const origin = "https://zhiye.sarainoq.cn";
  const files = [
    { kind: "asset", mime: "image/png", content: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
    { kind: "asset", mime: "video/mp4", content: Buffer.from("0000ftypmp42") },
    { kind: "paper", mime: "application/pdf", content: Buffer.from("%PDF-1.7\ntest") },
  ].map(({ kind, mime, content }) => {
    const hash = createHash("sha256").update(content).digest("hex");
    return { kind, hash, mime, bytes: content.byteLength, path: `/api/data-safety/resources/${kind}/${hash}`, content };
  });
  const pdf = files[2]!;
  const archive = { ...base, version: 6,
    documents: [{ ...base.documents[0]!, markdown: files.slice(0, 2).map(({ hash }) => `![media](zhiye://asset/${hash})`).join("\n") },
      { ...base.documents[0]!, id: paperId, source_url: `zhiye://paper/${paperId}`, markdown: "" }],
    assets: files.slice(0, 2).map(({ hash, bytes, mime }) => ({ hash, bytes, mime })),
    paperFiles: [{ hash: pdf.hash, mime: pdf.mime, bytes: pdf.bytes, r2_key: `paper/${pdf.hash}` }],
    papers: [{ id: paperId, source_kind: "pdf", source_url: null, original_file_name: "original.pdf", source_hash: pdf.hash,
      status: "queued", created_at: base.createdAt, updated_at: base.createdAt }],
    paperExtractions: [], paperPages: [],
  };
  const payload = { format: "zhiye-cloud-reference-backup", version: 1, origin, archive,
    resources: files.map(({ content: _content, ...file }) => file) };
  const session = "CF_Authorization=test-token; CF_Binding=bound-token";
  const requests: string[] = [];
  let tampered = true;
  const cloud: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("Cookie"), session);
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    requests.push(url.pathname);
    const headers = { "X-Zhiye-Data-Epoch": "epoch" };
    if (url.pathname === "/api/data-safety/pull") return new Response(JSON.stringify(payload), { headers: { ...headers, "Content-Type": CLOUD_REFERENCE_BACKUP_MIME } });
    const file = files.find(({ path }) => path === url.pathname)!;
    return new Response(tampered && file.kind === "paper" ? "wrong bytes" : file.content, { headers });
  };
  const local = db.createOrGetDocument("https://example.com/local-before-pull").document;
  const signal = new AbortController().signal;
  await assert.rejects(pullCloudBackup(db, backupRoot, session, signal, cloud), /checksum/u);
  assert.deepEqual(db.listBackupRecords(), []);
  tampered = false;
  const backup = await pullCloudBackup(db, backupRoot, session, signal, cloud);
  assert.equal(db.getDocument(local.id)?.id, local.id);
  assert.equal(db.getDocument(paperId), null);
  const localBackup = await verifyBackup(join(backupRoot, backup.directoryName!));
  const localFiles = files.filter(({ mime }) => mime !== "video/mp4");
  for (const file of localFiles) assert.ok(localBackup.manifest.files.some(({ path, sha256 }) => path === `assets/${file.hash}` && sha256 === file.hash));
  const staged = new DatabaseSync(join(localBackup.path, "database.sqlite3"), { readOnly: true });
  try {
    assert.equal(staged.prepare("SELECT kind FROM documents WHERE id=?").get(paperId)?.kind, "paper");
    assert.equal(staged.prepare("SELECT source_hash FROM papers WHERE id=?").get(paperId)?.source_hash, pdf.hash);
    assert.ok(String(staged.prepare("SELECT markdown FROM documents WHERE id=?").get(base.documents[0]!.id)?.markdown).includes(`${origin}${files[1]!.path}`));
  } finally { staged.close(); }
  assert.deepEqual(requests.slice(-3), ["/api/data-safety/pull", ...localFiles.map(({ path }) => path)]);
  assert.equal(existsSync(join(dataDir, "assets", pdf.hash)), false);
});

test("importCloudJsonBackup converts a cloud archive into a restorable .zhiye-backup", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const bytes = new TextEncoder().encode(JSON.stringify(cloudArchive()));
  const record = await importCloudJsonBackup(db, dataDir, backupRoot, bytes, CURRENT_SCHEMA_VERSION);

  assert.equal(record.status, "verified");
  assert.ok(record.directoryName && /^backup-/.test(record.directoryName));
  assert.equal(record.schemaVersion, CURRENT_SCHEMA_VERSION);

  const backupPath = join(backupRoot, record.directoryName!);
  const verified = await verifyBackup(backupPath);
  assert.equal(verified.manifest.format, "zhiye-backup");
  assert.equal(verified.manifest.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.ok(verified.manifest.files.some((file) => file.path === "database.sqlite3"));

  // The produced backup must contain the imported document, folder, AI result and LLM settings.
  const sql = new DatabaseSync(join(backupPath, "database.sqlite3"), { readOnly: true });
  try {
    const document = sql.prepare("SELECT id, title, source_url, favorite FROM documents").get() as {
      id: string;
      title: string;
      source_url: string;
      favorite: number;
    };
    assert.equal(document.title, "Cloud title");
    assert.equal(document.source_url, "https://example.com/cloud-doc");
    assert.equal(document.favorite, 1);

    const folder = sql.prepare("SELECT name FROM folders").get() as { name: string };
    assert.equal(folder.name, "Cloud folder");

    const result = sql.prepare("SELECT type, output FROM derived_results").get() as { type: string; output: string };
    assert.equal(result.type, "summary");
    assert.equal(result.output, "A short summary.");

    const settings = sql.prepare("SELECT value FROM app_settings WHERE key = 'llm'").get() as { value: string };
    assert.ok(JSON.parse(settings.value).local.trusted === false);
  } finally {
    sql.close();
  }
});

test("cloud v7 conversion retains reading records and rejects paper archives without partial import", async () => {
  const fixture = workspace();
  try {
    const original = cloudArchive(), documentId = original.documents[0]!.id, peerId = uuid(), stamp = original.createdAt;
    const [sourceId, targetId] = [documentId, peerId].sort();
    const readingData = { annotations: [{ id: uuid(), documentId, sourceRevision: 1, anchor: { quote: "Cloud body", prefix: "", suffix: "", source: "preview" }, note: "retained", translation: "译文", revision: 1, createdAt: stamp, updatedAt: stamp }], connections: [{ id: uuid(), sourceId, targetId, note: "supports", revision: 1, createdAt: stamp, updatedAt: stamp }] };
    const archive = { ...original, version: 7, assets: [], papers: [], paperExtractions: [], paperPages: [], paperFiles: [], documents: [...original.documents, { ...original.documents[0]!, id: peerId, source_url: "https://example.com/peer", final_url: null }], readingData };
    const record = await importCloudJsonBackup(fixture.db, fixture.dataDir, fixture.backupRoot, new TextEncoder().encode(JSON.stringify(archive)), CURRENT_SCHEMA_VERSION);
    const copy = new DatabaseSync(join(fixture.backupRoot, record.directoryName!, "database.sqlite3"), { readOnly: true });
    try { assert.equal(copy.prepare("SELECT note FROM reading_annotations").get()?.note, "retained"); assert.equal(copy.prepare("SELECT note FROM document_connections").get()?.note, "supports"); assert.deepEqual(copy.prepare("PRAGMA foreign_key_check").all(), []); } finally { copy.close(); }
    await assert.rejects(importCloudJsonBackup(fixture.db, fixture.dataDir, fixture.backupRoot, new TextEncoder().encode(JSON.stringify({ ...archive, papers: [{ id: documentId }] })), CURRENT_SCHEMA_VERSION), /paper archives/u);
    assert.equal(fixture.db.sql.prepare("SELECT COUNT(*) AS n FROM documents").get()?.n, 0);
  } finally { fixture.db.close(); rmSync(fixture.root, { recursive: true, force: true }); }
});

test("importCloudJsonBackup accepts a cloud default llm revision of 0", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // A cloud account that never edited LLM settings exports revision 0; the
  // local app_settings table requires revision >= 1, so the import must clamp.
  const payload = cloudArchive();
  payload.llmSettings!.revision = 0;
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const record = await importCloudJsonBackup(db, dataDir, backupRoot, bytes, CURRENT_SCHEMA_VERSION);

  assert.equal(record.status, "verified");
  const sql = new DatabaseSync(join(backupRoot, record.directoryName!, "database.sqlite3"), { readOnly: true });
  try {
    const settings = sql.prepare("SELECT revision FROM app_settings WHERE key = 'llm'").get() as { revision: number };
    assert.ok(settings.revision >= 1);
  } finally {
    sql.close();
  }
});

test("importCloudJsonBackup keeps duplicate cloud sources as separate local documents", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const payload = cloudArchive();
  payload.documents.push({ ...payload.documents[0]!, id: uuid(), title: "Cloud copy" });
  const record = await importCloudJsonBackup(
    db,
    dataDir,
    backupRoot,
    new TextEncoder().encode(JSON.stringify(payload)),
    CURRENT_SCHEMA_VERSION,
  );
  const sql = new DatabaseSync(join(backupRoot, record.directoryName!, "database.sqlite3"), { readOnly: true });
  try {
    const rows = sql.prepare("SELECT title, source_url, final_url FROM documents ORDER BY title").all() as Array<{ title: string; source_url: string; final_url: string }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.final_url, rows[1]!.final_url);
    assert.notEqual(rows[0]!.source_url, rows[1]!.source_url);
    assert.ok(rows.some(({ source_url }) => /#zhiye-cloud-copy-/u.test(source_url)));
  } finally {
    sql.close();
  }
});

test("importCloudJsonBackup rejects a malformed cloud archive", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const payload = cloudArchive();
  payload.documents[0].title = "";
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  await assert.rejects(
    importCloudJsonBackup(db, dataDir, backupRoot, bytes, CURRENT_SCHEMA_VERSION),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_BACKUP_ARCHIVE",
  );
  // No backup directory should have been recorded.
  assert.equal(db.listBackupRecords().length, 0);
  assert.equal(existsSync(backupRoot) ? readdirSync(backupRoot).length : 0, 0);
});

test("importCloudZipBackup converts a cloud ZIP with images into a restorable .zhiye-backup", async (t) => {
  const { root, dataDir, backupRoot, db } = workspace();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const assetHash = createHash("sha256").update(png).digest("hex");
  const archive = { ...cloudArchive(), version: 5, assets: [{ hash: assetHash, mime: "image/png", bytes: png.length }] };
  archive.documents = archive.documents.map((document) => ({
    ...document,
    markdown: `${document.markdown}\n\n![pic](zhiye://asset/${assetHash})`,
  }));
  const zipped = zipSync({
    "manifest.json": new TextEncoder().encode(JSON.stringify(archive)),
    [`assets/${assetHash}`]: png,
  });

  const record = await importCloudZipBackup(db, dataDir, backupRoot, zipped, CURRENT_SCHEMA_VERSION);
  assert.equal(record.status, "verified");

  const backupPath = join(backupRoot, record.directoryName!);
  const verified = await verifyBackup(backupPath);
  assert.equal(verified.manifest.format, "zhiye-backup");
  assert.ok(existsSync(join(backupPath, "assets", assetHash)), "the imported asset file is present in the backup");

  const sql = new DatabaseSync(join(backupPath, "database.sqlite3"), { readOnly: true });
  try {
    const mapping = sql.prepare("SELECT source_url, status, asset_hash FROM document_assets").get() as {
      source_url: string;
      status: string;
      asset_hash: string;
    };
    assert.equal(mapping.status, "ready");
    assert.equal(mapping.asset_hash, assetHash);
    assert.equal(mapping.source_url, `zhiye://asset/${assetHash}`);
    const asset = sql.prepare("SELECT mime, bytes FROM assets WHERE hash = ?").get(assetHash) as { mime: string; bytes: number };
    assert.equal(asset.mime, "image/png");
    assert.equal(asset.bytes, png.length);
  } finally {
    sql.close();
  }
});

test("cloud v9 conversion retains cover-only images and rejects missing or corrupt cover bytes",async()=>{
  const fixture=workspace();
  try {
    const { emptyStudySnapshot }=await import("../shared/study-snapshot.js");
    const base=cloudArchive(),id=base.documents[0]!.id;
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==","base64");
    const hash=createHash("sha256").update(png).digest("hex");
    const archive={...base,version:9,papers:[],paperExtractions:[],paperPages:[],paperFiles:[],readingData:{annotations:[],connections:[]},studyData:emptyStudySnapshot(),assets:[{hash,mime:"image/png",bytes:png.length}],home:{presentations:[{documentId:id,featured:true,position:1,coverHash:hash,color:"sage",shortTitle:"封面",fit:"contain"}],covers:[{hash,mime:"image/png",bytes:png.length}]}};
    const manifest=new TextEncoder().encode(JSON.stringify(archive));
    const zip=zipSync({"manifest.json":manifest,[`assets/${hash}`]:png});
    const record=await importCloudZipBackup(fixture.db,fixture.dataDir,fixture.backupRoot,zip,CURRENT_SCHEMA_VERSION);
    const backupPath=join(fixture.backupRoot,record.directoryName!);
    assert.ok(existsSync(join(backupPath,"assets",hash)));
    const copy=new DatabaseSync(join(backupPath,"database.sqlite3"),{readOnly:true});
    try {assert.equal(copy.prepare("SELECT cover_hash FROM home_presentations WHERE document_id=?").get(id)?.cover_hash,hash);assert.deepEqual(copy.prepare("PRAGMA foreign_key_check").all(),[]);}finally{copy.close();}
    await assert.rejects(importCloudZipBackup(fixture.db,fixture.dataDir,fixture.backupRoot,zipSync({"manifest.json":manifest}),CURRENT_SCHEMA_VERSION),/missing an asset/);
    await assert.rejects(importCloudZipBackup(fixture.db,fixture.dataDir,fixture.backupRoot,zipSync({"manifest.json":manifest,[`assets/${hash}`]:new Uint8Array(png.length)}),CURRENT_SCHEMA_VERSION),/checksum/);
  } finally {fixture.db.close();rmSync(fixture.root,{recursive:true,force:true});}
});
