import { handleCollaboration } from "./collaboration";
import type { CollaborationEnv } from "./collaboration-access";
import { cloudHistoryPage, cloudHistoryVersion, restoreCloudHistory } from "./document-history";
import { uploadEditorImage } from "./editor-image";
import { handleHome } from "./home";
import {
  CloudHttpError,
  createArticle,
  documentListQuery,
  documentSummary,
  type DocumentSummaryRow,
  createFolder,
  permanentlyDeleteDocument,
  createPairingCode,
  deleteFolder,
  epochGuardedDatabase,
  folderIdValue,
  getDocument,
  jsonObject,
  listDocuments as listCloudDocuments,
  listFolders,
  listKnowledgeMap,
  listPairings,
  recoverExpiredRestore,
  restoreDocument,
  revokePairing,
  trashDocument,
  updateDocument,
  updateFolder,
  type D1Database,
} from "./extension";
import { documentTweetVideos, saveTweetVideoSettings, tweetVideoSettings } from "./video";
import { handleImportApi } from "./import";
import { pluginWorkerDocument } from "../shared/plugin-worker";
import { handleAiApi, translateReaderSelection } from "./ai";
import { createReadingRepository, ReadingDataError } from "../shared/reading-data";
import { ReaderInputError } from "../shared/reader-tools";
import { studyAdapter } from "../shared/study-adapter";
import { handleStudyApi } from "../shared/study-http";
import { prepareQuestion, parseStudyAnswer, QUESTION_PROMPT } from "../shared/study-analysis";
import { answerCloudQuestion, checkCloudSource } from "./study";
import { handleTitleApi } from "./title";
import { handleSemanticApi } from "./semantic";
import { deletePaperSource, handlePaperApi, paperSource, paperSourceHash } from "./paper";
import { handleAssetRequest } from "./assets";
import { handleBackupApi, type R2Bucket } from "./backup";
import {
  captureQueueStatus,
  createCapture,
  getCaptureJob,
  handleCaptureQueue,
  captureListQuery,
  listCaptureJobs,
  jobDocument,
  type CaptureJobRow,
  permanentlyDeleteCaptureJob,
  retryCapture,
  restoreCaptureJob,
  trashCaptureJob,
  updateCaptureJob,
  type CaptureEnv,
  type QueueBatch,
} from "./capture";

interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface CloudEnv extends CaptureEnv, CollaborationEnv {
  ASSETS: AssetFetcher;
  BACKUPS: R2Bucket;
  IMAGES: R2Bucket;
}

const DATA_EPOCH_HEADER = "X-Zhiye-Data-Epoch";
const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "script-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; "),
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function json(body: unknown, status = 200, epoch?: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      ...(epoch ? { [DATA_EPOCH_HEADER]: epoch } : {}),
    },
  });
}

const sortEncoder = new TextEncoder();
function sqliteNoCaseCompare(left: string, right: string) {
  const normalize = (value: string) => sortEncoder.encode(value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase()));
  const leftBytes = normalize(left);
  const rightBytes = normalize(right);
  for (let index = 0; index < Math.min(leftBytes.length, rightBytes.length); index += 1) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index]! - rightBytes[index]!;
  }
  return leftBytes.length - rightBytes.length;
}

async function setting<T>(env: CloudEnv, key: string): Promise<{ value: T; revision: number } | null> {
  const row = await env.DB.prepare("SELECT value, revision FROM app_settings WHERE key = ?")
    .bind(key)
    .first<{ value: string; revision: number }>();
  if (!row) return null;
  return { value: JSON.parse(row.value) as T, revision: row.revision };
}

async function dataEpoch(env: CloudEnv) {
  const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'data_epoch'")
    .first<{ value: string }>();
  if (!row) return null;
  return await recoverExpiredRestore(env.DB, row.value);
}

async function api(request: Request, env: CloudEnv, url: URL) {
  const epoch = await dataEpoch(env);
  if (!epoch) {
    return json({ error: { code: "CLOUD_NOT_INITIALIZED", message: "Cloud database migration is required" } }, 503);
  }
  if (epoch.startsWith("restore:")) {
    return json({ error: { code: "CLOUD_MAINTENANCE", message: "Cloud restore is in progress" } }, 503);
  }
  if (url.pathname === "/api/settings/collaboration" || /\/collaboration\//u.test(url.pathname)) {
    const result = await handleCollaboration(request, env.DB, url, epoch, env);
    if (result !== null) return json(result, 200, epoch);
  }
  if(url.pathname === "/api/home" || url.pathname.startsWith("/api/home/")) {
    if(request.method!=="GET" && request.headers.get(DATA_EPOCH_HEADER)!==epoch)return json({error:{code:"STALE_DATA_EPOCH",message:"资料库已变化，请刷新。"}},409,epoch);
    const result=await handleHome(request,url,request.method==="GET"?env.DB:epochGuardedDatabase(env.DB,epoch),env.IMAGES);
    if(result instanceof Response){const headers=new Headers(result.headers);for(const [k,v] of Object.entries(SECURITY_HEADERS))headers.set(k,v);return new Response(result.body,{status:result.status,headers});}
    return json(result,200,epoch);
  }
  if (url.pathname === "/api/settings/tweet-videos") {
    if (request.method === "GET") return json(await tweetVideoSettings(env.DB), 200, epoch);
    if (request.method !== "PUT") throw new CloudHttpError(405, "METHOD_NOT_ALLOWED", "GET or PUT required");
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed" } }, 409, epoch);
    return json(await saveTweetVideoSettings(epochGuardedDatabase(env.DB, epoch), await jsonObject(request, 4096)), 200, epoch);
  }
  const tweetVideos = /^\/api\/documents\/([^/]+)\/tweet-videos$/u.exec(url.pathname);
  if (tweetVideos) {
    if (request.method !== "GET") throw new CloudHttpError(405, "METHOD_NOT_ALLOWED", "GET required");
    let id: string;
    try { id = decodeURIComponent(tweetVideos[1]); } catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    return json(await documentTweetVideos(env.DB, id), 200, epoch);
  }
  if(url.pathname.startsWith("/api/study/")) {
    if(request.method!=="GET"&&request.headers.get(DATA_EPOCH_HEADER)!==epoch)return json({error:{code:"STALE_DATA_EPOCH",message:"资料库已变化，请刷新。"}},409,epoch);
    const body=request.method==="GET"?undefined:await jsonObject(request,192*1024),database=epochGuardedDatabase(env.DB,epoch);
    if(await dataEpoch(env)!==epoch)throw new CloudHttpError(409,"STALE_DATA_EPOCH","资料库已变化。");
    const db=studyAdapter({documentsTable:"cloud_documents",all:async(sql,values)=>(await database.prepare(sql).bind(...values).all<Record<string,unknown>>()).results,run:async(sql,values)=>(await database.prepare(sql).bind(...values).run()).meta.changes??0,batch:async(statements)=>{if(!database.batch)throw new CloudHttpError(503,"CLOUD_BATCH_UNAVAILABLE","数据库暂不可用。");await database.batch(statements.map(s=>database.prepare(s.sql).bind(...s.values)));}});
    try {
      const result=await handleStudyApi(request.method,url,body,db,{source:async(url,signal)=>{if(await dataEpoch(env)!==epoch)throw new CloudHttpError(409,"STALE_DATA_EPOCH","资料库已变化。");return checkCloudSource(url,signal);},question:async(topicId,q,revision,settingsRevision,signal,scope)=>{
        const prepared=await prepareQuestion(db,topicId,q,revision,scope);await prepared.verify();
        if(!prepared.evidence.length)return {answer:"当前专题没有找到足够证据，请补充资料或缩小问题。",citations:[],refused:true};
        const text=await answerCloudQuestion(request,env.DB,prepared.payload,settingsRevision,QUESTION_PROMPT,epoch);await prepared.verify();signal.throwIfAborted();return parseStudyAnswer(text,prepared.evidence);
      }},request.signal);return json(result,200,epoch);
    } catch(error){if(error instanceof ReaderInputError)throw new CloudHttpError(400,"INVALID_STUDY_REQUEST",error.message);if(error instanceof ReadingDataError)throw new CloudHttpError(error.status,error.code,error.message);if(/malformed JSON|STUDY_CONFLICT/iu.test(String((error as Error).message)))throw new CloudHttpError(409,"REVISION_CONFLICT","记录已变化，请刷新后重试。");throw error;}
  }
  const readingData = /^\/api\/reader-tools\/documents\/([^/]+)\/(data|annotations|connections)(?:\/([^/]+))?$/u.exec(url.pathname);
  if (readingData) {
    if (request.method !== "GET" && request.headers.get(DATA_EPOCH_HEADER) !== epoch) return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed" } }, 409, epoch);
    const database = request.method === "GET" ? env.DB : epochGuardedDatabase(env.DB, epoch);
    const repository = createReadingRepository({ documentsTable: "cloud_documents", document: (id) => getDocument(database, id),
      all: async (sql, values) => (await database.prepare(sql).bind(...values).all<Record<string, unknown>>()).results,
      run: async (sql, values) => (await database.prepare(sql).bind(...values).run()).meta.changes ?? 0 });
    try {
      const id = decodeURIComponent(readingData[1]), entry = readingData[3] ? decodeURIComponent(readingData[3]) : "";
      let result: unknown;
      if (readingData[2] === "data" && request.method === "GET" && !entry) result = await repository.list(id, Number(url.searchParams.get("page") ?? 1), url.searchParams.get("projection") !== "connections");
      else {
        const body = await jsonObject(request, 64 * 1024);
        if (readingData[2] === "annotations" && request.method === "POST" && !entry) result = await repository.createAnnotation(id, body);
        else if (readingData[2] === "annotations" && request.method === "PATCH" && entry) result = await repository.updateAnnotation(id, entry, body);
        else if (readingData[2] === "annotations" && request.method === "DELETE" && entry) result = await repository.deleteAnnotation(id, entry, body);
        else if (readingData[2] === "connections" && request.method === "POST" && !entry) result = await repository.connect(id, body);
        else if (readingData[2] === "connections" && request.method === "DELETE" && entry) result = await repository.disconnect(id, entry, body);
        else throw new CloudHttpError(405, "METHOD_NOT_ALLOWED", "Unsupported reading data action");
      }
      return json(result, 200, epoch);
    } catch (cause) {
      if (cause instanceof ReaderInputError) throw new CloudHttpError(400, "INVALID_READER_TOOL_REQUEST", cause.message);
      if (cause instanceof ReadingDataError) throw new CloudHttpError(cause.status, cause.code, cause.message);
      throw cause;
    }
  }
  const selectionTranslation = /^\/api\/reader-tools\/documents\/([^/]+)\/translate$/u.exec(url.pathname);
  if (selectionTranslation && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed" } }, 409, epoch);
    const response = await translateReaderSelection(request, env.DB, decodeURIComponent(selectionTranslation[1]), epoch);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  }
  if (url.pathname.startsWith("/api/semantic/") || url.pathname.startsWith("/api/settings/semantic") || url.pathname === "/api/knowledge-map/vectors") {
    if (request.method !== "GET" && request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    const semantic = await handleSemanticApi(
      request,
      request.method === "GET" ? env.DB : epochGuardedDatabase(env.DB, epoch),
      url,
    );
    if (semantic) return json(semantic.body, semantic.status ?? 200, epoch);
  }
  if (url.pathname === "/api/knowledge-map" && request.method === "GET") {
    return json(await listKnowledgeMap(env.DB, url), 200, epoch);
  }
  if (url.pathname === "/api/settings/browser-extension/pairing-code" && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    const body = await jsonObject(request, 4_096);
    if (Object.keys(body).length) throw new CloudHttpError(400, "INVALID_PAIRING_REQUEST", "Pairing code request accepts no fields");
    return json(await createPairingCode(epochGuardedDatabase(env.DB, epoch)), 201, epoch);
  }
  if (url.pathname === "/api/settings/browser-extension/pairings" && request.method === "GET") {
    return json({ pairings: await listPairings(env.DB) }, 200, epoch);
  }
  const pairing = url.pathname.match(/^\/api\/settings\/browser-extension\/pairings\/([^/]+)$/u);
  if (pairing && request.method === "DELETE") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    const body = await jsonObject(request, 4_096);
    if (Object.keys(body).length) throw new CloudHttpError(400, "INVALID_PAIRING_DELETE", "Pairing deletion accepts no fields");
    let id: string;
    try { id = decodeURIComponent(pairing[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid pairing identifier"); }
    if (!await revokePairing(epochGuardedDatabase(env.DB, epoch), id)) throw new CloudHttpError(404, "PAIRING_NOT_FOUND", "Pairing not found");
    return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store", [DATA_EPOCH_HEADER]: epoch } });
  }
  if (url.pathname === "/api/folders" && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    return json(await createFolder(epochGuardedDatabase(env.DB, epoch), await jsonObject(request, 4_096)), 201, epoch);
  }
  const folderPath = url.pathname.match(/^\/api\/folders\/([^/]+)$/u);
  if (folderPath && (request.method === "PATCH" || request.method === "DELETE")) {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    let id: string;
    try { id = decodeURIComponent(folderPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid folder identifier"); }
    const body = await jsonObject(request, 4_096);
    const db = epochGuardedDatabase(env.DB, epoch);
    return json(request.method === "PATCH" ? await updateFolder(db, id, body) : await deleteFolder(db, id, body), 200, epoch);
  }
  const documentHistory = /^\/api\/documents\/([^/]+)\/revisions(?:\/(\d+)(\/restore)?)?$/u.exec(url.pathname);
  if (documentHistory) {
    let id: string;
    try { id = decodeURIComponent(documentHistory[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const revision = documentHistory[2] ? Number(documentHistory[2]) : null;
    if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) throw new CloudHttpError(400, "INVALID_REVISION", "Invalid history revision");
    if (request.method === "GET" && !documentHistory[3]) {
      return json(revision === null ? await cloudHistoryPage(env.DB, id, url.searchParams) : await cloudHistoryVersion(env.DB, id, revision), 200, epoch);
    }
    if (request.method === "POST" && revision !== null && documentHistory[3]) {
      if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud data changed; reload before writing");
      return json(await restoreCloudHistory(epochGuardedDatabase(env.DB, epoch), id, revision, await jsonObject(request, 4096)), 200, epoch);
    }
    throw new CloudHttpError(405, "METHOD_NOT_ALLOWED", "Unsupported document history operation");
  }
  const documentPath = url.pathname.match(/^\/api\/documents\/([^/]+)(?:\/(draft|assets|duplicate|captures))?$/u);
  if (documentPath?.[2] === "assets" && request.method === "POST") {
    let id: string;
    try { id = decodeURIComponent(documentPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const assertWritable = async () => {
      if (request.headers.get(DATA_EPOCH_HEADER) !== epoch || await dataEpoch(env) !== epoch) {
        throw new CloudHttpError(409, "STALE_DATA_EPOCH", "Cloud data changed; reload before writing");
      }
      const target = await env.DB.prepare(
        "SELECT 1 FROM cloud_documents WHERE id = ? AND deleted_at IS NULL AND status = 'ready' AND kind <> 'paper'",
      ).bind(id).first();
      if (!target) {
        throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Editable document not found");
      }
    };
    return json(await uploadEditorImage(request, env.IMAGES, assertWritable), 201, epoch);
  }
  if (documentPath && request.method === "PATCH" && !documentPath[2]) {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    let id: string;
    try { id = decodeURIComponent(documentPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const body = await jsonObject(request);
    const db = epochGuardedDatabase(env.DB, epoch);
    return json(await getDocument(env.DB, id) ? await updateDocument(db, id, body) : await updateCaptureJob(db, id, body), 200, epoch);
  }
  if (documentPath && request.method === "DELETE" && !documentPath[2]) {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    let id: string;
    try { id = decodeURIComponent(documentPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const body = await jsonObject(request, 4_096);
    const db = epochGuardedDatabase(env.DB, epoch);
    return json(await getDocument(env.DB, id) ? await trashDocument(db, id, body) : await trashCaptureJob(db, id, body), 200, epoch);
  }
  const documentRestorePath = url.pathname.match(/^\/api\/documents\/([^/]+)\/restore$/u);
  if (documentRestorePath && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    let id: string;
    try { id = decodeURIComponent(documentRestorePath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const body = await jsonObject(request, 4_096);
    const db = epochGuardedDatabase(env.DB, epoch);
    return json(await getDocument(env.DB, id) ? await restoreDocument(db, id, body) : await restoreCaptureJob(db, id, body), 200, epoch);
  }
  const documentPermanentPath = url.pathname.match(/^\/api\/documents\/([^/]+)\/permanent$/u);
  if (documentPermanentPath && request.method === "DELETE") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    let id: string;
    try { id = decodeURIComponent(documentPermanentPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    const body = await jsonObject(request, 4_096);
    const db = epochGuardedDatabase(env.DB, epoch);
    const document = await getDocument(env.DB, id);
    const paperHash = document?.kind === "paper" ? await paperSourceHash(env.DB, id) : null;
    if (document) await permanentlyDeleteDocument(db, id, body);
    else await permanentlyDeleteCaptureJob(db, id, body);
    if (paperHash) await deletePaperSource(env.DB, env.IMAGES, paperHash);
    return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, "Cache-Control": "no-store", [DATA_EPOCH_HEADER]: epoch } });
  }
  if (url.pathname === "/api/documents" && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    const body = await jsonObject(request, 8_192);
    if (Object.hasOwn(body, "title")) {
      if (Object.keys(body).some(key => key !== "title" && key !== "folderId") || typeof body.title !== "string" || !body.title.trim() || body.title.length > 1000) {
        throw new CloudHttpError(400, "INVALID_TITLE", "title must be a non-empty string under 1000 characters");
      }
      const document = await createArticle(epochGuardedDatabase(env.DB, epoch), body.title.trim(), Object.hasOwn(body, "folderId") ? folderIdValue(body.folderId) : null);
      return json({ document, created: true, duplicateKind: null }, 201, epoch);
    }
    return json(await createCapture(body, { ...env, DB: epochGuardedDatabase(env.DB, epoch) }, epoch), 201, epoch);
  }
  const paperSourcePath = /^\/api\/papers\/([^/]+)\/source\.pdf$/u.exec(url.pathname);
  if (paperSourcePath && request.method === "GET") {
    const object = await paperSource(env.IMAGES, env.DB, decodeURIComponent(paperSourcePath[1]!));
    return new Response(object.body, {
      status: 200,
      headers: { ...SECURITY_HEADERS, "Content-Type": "application/pdf", "Content-Length": String(object.size), "Cache-Control": "private, max-age=3600", [DATA_EPOCH_HEADER]: epoch },
    });
  }
  const paper = await handlePaperApi(
    request,
    request.method === "GET" ? env.DB : epochGuardedDatabase(env.DB, epoch),
    env.IMAGES,
    url,
  );
  if (paper) return json(paper.body, paper.status ?? 200, epoch);
  const retryPath = /^\/api\/documents\/([^/]+)\/retry$/u.exec(url.pathname);
  if (retryPath && request.method === "POST") {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
      return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    }
    const body = await jsonObject(request, 4_096);
    if (Object.keys(body).length) throw new CloudHttpError(400, "INVALID_CAPTURE_REQUEST", "Retry accepts an empty JSON object");
    return json(await retryCapture(
      decodeURIComponent(retryPath[1]),
      { ...env, DB: epochGuardedDatabase(env.DB, epoch) },
      epoch,
    ), 200, epoch);
  }
  if (url.pathname.startsWith("/api/imports/")) {
    if (request.headers.get(DATA_EPOCH_HEADER) !== epoch) return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
    const imported = await handleImportApi(request, epochGuardedDatabase(env.DB, epoch), url, epoch);
    if (imported) return json(imported.body, 200, epoch);
  }
  const aiPath = url.pathname.includes("/llm") || url.pathname.includes("/derived-");
  if (aiPath && request.method !== "GET" && request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
    return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
  }
  const ai = await handleAiApi(request, aiPath && request.method !== "GET" ? epochGuardedDatabase(env.DB, epoch) : env.DB, url);
  if (ai) {
    return json(ai.body, ai.status ?? 200, epoch);
  }
  const titlePath = url.pathname.endsWith("/auto-title");
  if (titlePath && request.method === "POST" && request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
    return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
  }
  const title = await handleTitleApi(request, titlePath && request.method !== "GET" ? epochGuardedDatabase(env.DB, epoch) : env.DB, url);
  if (title) {
    return json(title.body, title.status ?? 200, epoch);
  }
  const backupPath = url.pathname.startsWith("/api/data-safety");
  if (backupPath && request.method !== "GET" && request.headers.get(DATA_EPOCH_HEADER) !== epoch) {
    return json({ error: { code: "STALE_DATA_EPOCH", message: "Cloud data changed; reload before writing" } }, 409, epoch);
  }
  const restorePath = /\/restore$/u.test(url.pathname) && request.method === "POST";
  const backup = await handleBackupApi(
    request,
    backupPath && request.method !== "GET" && !restorePath ? epochGuardedDatabase(env.DB, epoch) : env.DB,
    env.BACKUPS,
    env.IMAGES,
    url,
    backupPath ? epoch : undefined,
  );
  if (backup instanceof Response) {
    const headers = new Headers(backup.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    headers.set(DATA_EPOCH_HEADER, epoch);
    return new Response(backup.body, { status: backup.status, statusText: backup.statusText, headers });
  }
  if (backup) return json(backup.body, backup.status ?? 200, backup.epoch ?? epoch);
  if (request.method !== "GET") {
    return json({ error: { code: "CLOUD_FEATURE_PENDING", message: "This cloud mutation is not migrated yet" } }, 501, epoch);
  }

  if (documentPath) {
    let id: string;
    try { id = decodeURIComponent(documentPath[1]); }
    catch { throw new CloudHttpError(400, "INVALID_PATH", "Invalid document identifier"); }
    if (documentPath[2] === "draft" || documentPath[2] === "duplicate") return json(null, 200, epoch);
    if (documentPath[2] === "assets" || documentPath[2] === "captures") return json([], 200, epoch);
    const document = await getDocument(env.DB, id) ?? await getCaptureJob(env.DB, id);
    if (!document) throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
    return json(document, 200, epoch);
  }

  switch (url.pathname) {
    case "/api/settings/onboarding": {
      const row = await setting<{ completed: boolean }>(env, "onboarding");
      return json({ completed: row?.value.completed ?? true, revision: row?.revision ?? 0 }, 200, epoch);
    }
    case "/api/settings/recent-filters": {
      const row = await setting<unknown[]>(env, "recent_filters");
      return json({ filters: row?.value ?? [], revision: row?.revision ?? 0 }, 200, epoch);
    }
    case "/api/data-safety":
      return json({ mode: "ready", maintenance: false, recoveryError: null, health: null, backups: [], settings: null }, 200, epoch);
    case "/api/capture-queue":
      return json(await captureQueueStatus(env.DB), 200, epoch);
    case "/api/folders":
      return json(await listFolders(env.DB), 200, epoch);
    case "/api/collections":
    case "/api/tags":
      return json([], 200, epoch);
    case "/api/library":
    case "/api/documents": {
      const pageValue = url.searchParams.get("page") || "1";
      if (!/^[1-9]\d*$/u.test(pageValue)) throw new CloudHttpError(400, "INVALID_PAGE", "page must be a positive integer");
      const page = Number.parseInt(pageValue, 10);
      // Pending captures are articles, and the local service lists them as
      // article-kind documents too, so only a paper view drops them.
      if (!url.searchParams.get("q") && !url.searchParams.get("status") && url.searchParams.get("kind") !== "paper") {
        const documents = documentListQuery(url);
        const jobs = captureListQuery(url);
        const sources = `SELECT id, 'document' AS source, title, created_at AS createdAt, updated_at AS updatedAt
          FROM cloud_documents ${documents.where}
          UNION ALL
          SELECT j.id, 'job' AS source, j.url AS title, j.created_at AS createdAt, j.updated_at AS updatedAt
          FROM cloud_capture_jobs j ${jobs.where}`;
        const values = [...documents.values, ...jobs.values];
        const order = url.searchParams.get("sort") === "title" ? "lower(title) COLLATE BINARY, id" :
          url.searchParams.get("sort") === "created" ? "createdAt DESC, id" : "updatedAt DESC, id";
        // Imported backups may contain arbitrary IDs. SQLite binary ordering
        // matches the historical localeCompare tie-break for canonical UUIDs,
        // but not for all imported strings; retain the old merge for those.
        // D1 limits GLOB pattern length; keep shape and character checks separate.
        const uuidPattern = [8, 4, 4, 4, 12].map((length) => "?".repeat(length)).join("-");
        const count = await env.DB.prepare(`SELECT COUNT(*) AS count,
          COALESCE(SUM(CASE WHEN id NOT GLOB ? OR length(replace(id, '-', ''))<>32 OR id GLOB '*[^0-9a-f-]*' OR length(createdAt)<>24 OR length(updatedAt)<>24 THEN 1 ELSE 0 END), 0) AS legacySort
          FROM (${sources})`).bind(uuidPattern, ...values).first<{ count: number; legacySort: number }>();
        if (count?.legacySort) {
          const [documentPage, jobPage] = await Promise.all([
            listCloudDocuments(env.DB, url, { limit: page * 30, offset: 0 }),
            listCaptureJobs(env.DB, url, { limit: page * 30, offset: 0 }),
          ]);
          type Item = { id: string; title: string; createdAt: string; updatedAt: string };
          const sort = url.searchParams.get("sort");
          const compare = sort === "title"
            ? (left: Item, right: Item) => sqliteNoCaseCompare(left.title, right.title) || left.id.localeCompare(right.id)
            : sort === "created"
              ? (left: Item, right: Item) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
              : (left: Item, right: Item) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id);
          const items = [...documentPage.items, ...jobPage.items].sort(compare).slice((page - 1) * 30, page * 30);
          return json({ ...documentPage, items, total: documentPage.total + jobPage.total }, 200, epoch);
        }
        const rows = await
          // Apply pagination before retrieving either source's summary. Only 30
          // rows cross the D1 boundary, regardless of the requested page number.
          env.DB.prepare(`WITH selected AS (SELECT * FROM (${sources}) ORDER BY ${order} LIMIT 30 OFFSET ?)
            SELECT selected.*, d.kind, d.source_url AS sourceUrl, d.final_url AS finalUrl,
              d.canonical_url AS canonicalUrl, d.author, d.favorite,
              CASE WHEN selected.source='document' THEN d.status ELSE j.status END AS status,
              CASE WHEN selected.source='document' THEN d.folder_id ELSE j.folder_id END AS folderId,
              CASE WHEN selected.source='document' THEN d.revision ELSE j.revision END AS revision,
              CASE WHEN selected.source='document' THEN d.deleted_at ELSE j.deleted_at END AS deletedAt,
              j.url, j.error_code AS errorCode
            FROM selected LEFT JOIN cloud_documents d ON selected.source='document' AND d.id=selected.id
            LEFT JOIN cloud_capture_jobs j ON selected.source='job' AND j.id=selected.id
            ORDER BY ${order.replace(/\b(title|id|createdAt|updatedAt)\b/gu, "selected.$1")}`)
            .bind(...values, (page - 1) * 30).all<DocumentSummaryRow & { source: string; url: string; errorCode: string | null }>();
        const items = rows.results.map((row) => row.source === "document" ? documentSummary(row) :
          jobDocument({ ...row, status: row.status as CaptureJobRow["status"] }));
        return json({ items, page, pageSize: 30, total: count?.count ?? 0 }, 200, epoch);
      }
      return json(await listCloudDocuments(env.DB, url), 200, epoch);
    }
    default:
      return json({ error: { code: "CLOUD_FEATURE_PENDING", message: "This cloud API is not migrated yet" } }, 501, epoch);
  }
}

export async function handleRequest(request: Request, env: CloudEnv) {
  try {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, mode: "cloud-core" });
    if (url.pathname === "/reader-plugin-worker" && (request.method === "GET" || request.method === "HEAD")) {
      const worker = pluginWorkerDocument(); return new Response(request.method === "HEAD" ? null : worker.script, { headers: worker.headers });
    }

    const assetResponse = (request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith("/api/assets/")
      ? await handleAssetRequest(env.IMAGES, url, request.headers.get("Range"), request.method === "HEAD")
      : null;
    if (assetResponse) {
      const headers = new Headers(assetResponse.headers);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      return new Response(assetResponse.body, { status: assetResponse.status, statusText: assetResponse.statusText, headers });
    }

    if (url.pathname.startsWith("/api/")) return await api(request, env, url);

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    // Permit WASM compilation only for the immutable semantic Worker bundle.
    // HTML, API responses, and all other scripts keep their original policy.
    if (asset.ok && /^\/assets\/semantic-graph-worker-[a-zA-Z0-9_-]+\.js$/u.test(url.pathname) &&
        /^(?:text|application)\/(?:javascript|ecmascript)(?:;|$)/iu.test(headers.get("Content-Type") ?? "")) {
      headers.set("Content-Security-Policy", SECURITY_HEADERS["Content-Security-Policy"]
        .replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"));
    }
    return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
  } catch (error) {
    const failure = error instanceof CloudHttpError ? error : /COLLAB_ACTIVE/u.test(String((error as Error)?.message))
      ? new CloudHttpError(409, "COLLAB_ACTIVE", "An active collaboration session protects this document")
      : new CloudHttpError(500, "INTERNAL_ERROR", "Request failed");
    return json({ error: { code: failure.code, message: failure.message, ...(failure.document ? { document: failure.document } : {}) } }, failure.status);
  }
}

export default {
  fetch: handleRequest,
  queue: (batch: QueueBatch<{ id: string; url: string; epoch: string }>, env: CloudEnv) => handleCaptureQueue(batch, env),
};
