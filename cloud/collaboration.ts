import { ChangeSet, Text } from "@codemirror/state";
import { CLOUD_DOCUMENT_HISTORY_LIMIT } from "../shared/document-history";
import { COLLAB_MAX_BATCH, COLLAB_MAX_DELTA_BYTES, COLLAB_MAX_PEERS, COLLAB_PRESENCE_MS, COLLAB_LEASE_MS, COLLAB_RETAIN_UPDATES, type CollabStart, type CollabSync } from "../shared/collaboration";
import { CloudHttpError, epochGuardedDatabase, jsonObject, MAX_CLOUD_ROW_TEXT_BYTES, unsafeControl, type D1Database } from "./extension";
import { collaborationActor, collaborationConfigured, type CollaborationEnv } from "./collaboration-access";

type Room = { generation: string; version: number; revision: number; markdown: string; expiresAt: number };
type Participant = { clientID: string; label: string; anchor: number | null; head: number | null; cursorVersion: number | null; expiresAt: number; actor: string };
type StoredUpdate = { version: number; clientID: string; delta: string };
const encoder = new TextEncoder();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const safeInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const validUUID = (s: unknown): s is string => typeof s === "string" && uuid.test(s);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (status: number, code: string, message: string): never => { throw new CloudHttpError(status, code, message); };
const assertFields = (obj: Record<string, unknown>, fields: string[]) => {
  if (Object.keys(obj).some(key => !fields.includes(key))) fail(400, "COLLAB_INVALID", "Unknown collaboration field");
};
const documentPath = /^\/api\/documents\/([^/]+)\/collaboration\/(join|sync|leave)$/u;

async function room(db: D1Database, doc: string, epoch: string) {
  return await db.prepare(`SELECT r.generation,r.version,r.revision,d.markdown,r.expires_at AS expiresAt
    FROM cloud_collab_rooms r JOIN cloud_documents d ON d.id=r.document_id
    WHERE r.document_id=? AND r.epoch=? AND r.expires_at>? AND d.revision=r.revision AND d.deleted_at IS NULL AND d.kind='article' AND d.status='ready'`)
    .bind(doc, epoch, Date.now()).first<Room>();
}

// Start from the current committed revision, atomically excluding ordinary writers.
async function join(db: D1Database, doc: string, epoch: string, actor: string, body: Record<string, unknown>): Promise<CollabStart> {
  assertFields(body, ["clientID"]);
  if (!validUUID(body.clientID)) return fail(400, "COLLAB_INVALID", "Valid client identifier required");
  const clientID = body.clientID;
  const now = Date.now(), proposed = crypto.randomUUID();
  await db.batch!([
    db.prepare("DELETE FROM cloud_collab_rooms WHERE expires_at<=? OR epoch<>?").bind(now, epoch),
    db.prepare("DELETE FROM cloud_collab_participants WHERE expires_at<=?").bind(now),
    db.prepare(`INSERT INTO cloud_collab_rooms(document_id,generation,epoch,revision,expires_at)
      SELECT id,?,?,revision,? FROM cloud_documents WHERE id=? AND deleted_at IS NULL AND kind='article' AND status='ready' AND length(CAST(markdown AS BLOB))<=? AND instr(markdown,char(13))=0
      ON CONFLICT(document_id) DO NOTHING`).bind(proposed, epoch, now + COLLAB_LEASE_MS, doc, MAX_CLOUD_ROW_TEXT_BYTES),
    db.prepare(`INSERT INTO cloud_collab_participants(generation,client_id,actor,label,expires_at)
      SELECT r.generation,?,?,?,? FROM cloud_collab_rooms r WHERE r.document_id=? AND r.epoch=? AND r.expires_at>?
      AND (SELECT count(*) FROM cloud_collab_participants p WHERE p.generation=r.generation AND p.expires_at>?)<?
      ON CONFLICT(generation,client_id) DO NOTHING`).bind(clientID, actor, "协作者 " + clientID.slice(0, 6), now + COLLAB_PRESENCE_MS, doc, epoch, now, now, COLLAB_MAX_PEERS),
  ]);
  const current = await room(db, doc, epoch);
  if (!current) return fail(404, "COLLAB_DOCUMENT_UNAVAILABLE", "Editable Markdown article unavailable or non-LF line endings");
  const peer = await participant(db, current.generation, clientID);
  if (!peer) return fail(409, "COLLAB_ROOM_FULL", "Too many collaborators");
  if (peer.actor !== actor) return fail(403, "COLLAB_FORBIDDEN", "Session does not belong to this identity");
  // Rejoining a client after a lost join response is safe: the caller has not
  // started editing before obtaining its initial snapshot.
  await db.batch!([
    db.prepare("UPDATE cloud_collab_participants SET expires_at=? WHERE generation=? AND client_id=? AND actor=?")
      .bind(now + COLLAB_PRESENCE_MS, current.generation, clientID, actor),
    db.prepare("UPDATE cloud_collab_rooms SET expires_at=? WHERE generation=? AND expires_at>?").bind(now+COLLAB_LEASE_MS,current.generation,now),
  ]);
  return { generation: current.generation, clientID, label: peer.label, version: current.version, revision: current.revision, markdown: current.markdown };
}

async function participant(db: D1Database, gen: string, id: string) {
  return db.prepare(`SELECT client_id AS clientID,label,anchor,head,cursor_version AS cursorVersion,expires_at AS expiresAt,actor
    FROM cloud_collab_participants WHERE generation=? AND client_id=?`).bind(gen,id).first<Participant>();
}
async function authorizedRoom(db: D1Database, id: string, epoch: string, actor: string, generation: string, clientID: string) {
  const current = await room(db, id, epoch);
  if (!current || current.generation !== generation) return fail(409, "COLLAB_SESSION_EXPIRED", "Room expired or document changed");
  const peer = await participant(db, generation, clientID);
  if (!peer || peer.actor !== actor) return fail(403, "COLLAB_FORBIDDEN", "Session does not belong to this identity");
  if (peer.expiresAt <= Date.now()) return fail(409, "COLLAB_SESSION_EXPIRED", "Session has expired");
  return current;
}
function parseUpdates(payload: unknown) {
  if (!Array.isArray(payload) || payload.length > COLLAB_MAX_BATCH) return fail(400, "COLLAB_INVALID", "Too many changes");
  return payload.map(value => {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || encoder.encode(serialized).byteLength > COLLAB_MAX_DELTA_BYTES) return fail(400, "COLLAB_INVALID", "Change is too large");
    // Validate JSON shape before CodeMirror deserialisation to prevent large
    // numeric allocations and malformed/eccentric change encodings.
    if (!Array.isArray(value) || value.length > 8192 || value.some(part => {
      if (safeInt(part)) return part > MAX_CLOUD_ROW_TEXT_BYTES;
      return !Array.isArray(part) || !safeInt(part[0]) || part[0] > MAX_CLOUD_ROW_TEXT_BYTES ||
        part.length > 8192 || part.slice(1).some(line => typeof line !== "string" || line.includes("\n") || unsafeControl.test(line));
    })) return fail(400, "COLLAB_INVALID", "Invalid change data");
    try { return ChangeSet.fromJSON(value); }
    catch { return fail(400, "COLLAB_INVALID", "Invalid change data"); }
  });
}
function cursor(value: unknown) {
  if (value === null) return null;
  if (!object(value) || Object.keys(value).length !== 2 || !safeInt(value.anchor) || !safeInt(value.head)) return fail(400, "COLLAB_INVALID", "Invalid selection");
  return { anchor: value.anchor, head: value.head };
}

async function pull(db: D1Database, current: Room, from: number, clientID: string): Promise<CollabSync> {
  if (from > current.version || current.version - from > COLLAB_RETAIN_UPDATES) return fail(409, "COLLAB_HISTORY_EXPIRED", "Change history expired; preserve local copy before restarting");
  const rows = (await db.prepare(`SELECT version, client_id AS clientID, delta FROM cloud_collab_updates
    WHERE generation=? AND version>? AND version<=? ORDER BY version LIMIT ?`)
    .bind(current.generation, from, current.version, 8).all<StoredUpdate>()).results;
  if (rows.some((r,i) => r.version !== from+i+1) || (current.version > from && !rows.length)) return fail(409, "COLLAB_HISTORY_EXPIRED", "Missing collaboration changes");
  const last = rows.at(-1)?.version ?? from;
  const participants = (await db.prepare(`SELECT client_id AS clientID,label,anchor,head,cursor_version AS cursorVersion
    FROM cloud_collab_participants WHERE generation=? AND expires_at>? AND client_id<>? ORDER BY client_id LIMIT ?`)
    .bind(current.generation, Date.now(), clientID, COLLAB_MAX_PEERS).all<Participant>()).results;
  return { version: last, revision: current.revision,
    updates: rows.map(row => ({ clientID: row.clientID, changes: JSON.parse(row.delta) as unknown })),
    peers: participants.map(p => ({ clientID: p.clientID, label: p.label, cursor: p.cursorVersion === last && p.anchor !== null && p.head !== null ? { anchor: p.anchor, head: p.head } : null })),
  };
}

async function sync(db: D1Database, doc: string, epoch: string, actor: string, body: Record<string, unknown>) {
  assertFields(body, ["generation", "clientID", "version", "updates", "cursor"]);
  if (!validUUID(body.generation) || !validUUID(body.clientID) || !safeInt(body.version)) return fail(400, "COLLAB_INVALID", "Invalid session/version");
  const {generation, clientID, version} = body;
  const updates = parseUpdates(body.updates);
  const selection = cursor(body.cursor);
  let current = await authorizedRoom(db, doc, epoch, actor, generation, clientID);
  const now = Date.now();
  // Refresh session only if it is still valid, and before returning changes.
  // Use a CAS guard inside the content transaction too, below.
  await db.batch!([
    db.prepare("UPDATE cloud_collab_participants SET expires_at=?, cursor_version=NULL, anchor=NULL, head=NULL WHERE generation=? AND client_id=? AND actor=? AND expires_at>?")
      .bind(now + COLLAB_PRESENCE_MS, generation, clientID, actor, now),
    db.prepare("UPDATE cloud_collab_rooms SET expires_at=? WHERE generation=? AND expires_at>? AND EXISTS(SELECT 1 FROM cloud_collab_participants WHERE generation=? AND client_id=? AND actor=? AND expires_at>?)")
      .bind(now + COLLAB_LEASE_MS, generation, now, generation, clientID, actor, now),
  ]);
  current = await authorizedRoom(db, doc, epoch, actor, generation, clientID);
  if (version !== current.version) return pull(db, current, version, clientID);
  let text = Text.of(current.markdown.split("\n"));
  for (const change of updates) {
    if (encoder.encode(JSON.stringify(change.toJSON())).byteLength > COLLAB_MAX_DELTA_BYTES) return fail(400, "COLLAB_INVALID", "Normalized change is too large");
    if (change.length !== text.length || change.newLength > MAX_CLOUD_ROW_TEXT_BYTES) return fail(400, "COLLAB_INVALID", "Invalid change length");
    text = change.apply(text);
  }
  const markdown = text.toString();
  if (encoder.encode(markdown).byteLength > MAX_CLOUD_ROW_TEXT_BYTES || unsafeControl.test(markdown)) return fail(400, "COLLAB_INVALID", "Document exceeds storage limits");
  if (selection && (selection.anchor > text.length || selection.head > text.length)) return fail(400, "COLLAB_INVALID", "Selection outside document");

  if (updates.length) {
    const nextVersion = version + updates.length, nextRevision = current.revision + 1;
    const stamp = new Date(now).toISOString();
    // D1 batch transactions are all-or-nothing. Guard generation + document
    // revision + lease + participant before opening the database trigger's
    // write barrier. No normal writer can interleave in that transaction.
    const cas = db.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM cloud_collab_rooms r JOIN cloud_documents d ON d.id=r.document_id
      JOIN cloud_collab_participants p ON p.generation=r.generation
      WHERE r.generation=? AND r.document_id=? AND r.epoch=? AND r.version=? AND r.revision=? AND r.expires_at>? AND r.writing=0
      AND d.revision=r.revision AND d.deleted_at IS NULL AND p.client_id=? AND p.actor=? AND p.expires_at>?) THEN 1 ELSE json('collab compare-and-swap failed') END`)
      .bind(generation, doc, epoch, version, current.revision, now, clientID, actor, now);
    try {
      await db.batch!([
        cas,
        db.prepare("UPDATE cloud_collab_rooms SET writing=1 WHERE generation=?").bind(generation),
        // Always keep bounded canonical checkpoints for collaborative content.
        db.prepare(`INSERT INTO cloud_document_revisions(document_id,revision,title,markdown,created_at)
          SELECT id,revision,title,markdown,updated_at FROM cloud_documents WHERE id=? AND revision=? ON CONFLICT(document_id,revision) DO NOTHING`).bind(doc,current.revision),
        db.prepare("UPDATE cloud_documents SET markdown=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?")
          .bind(markdown, stamp, doc,current.revision),
        db.prepare(`INSERT INTO cloud_document_revisions(document_id,revision,title,markdown,created_at)
          SELECT id,revision,title,markdown,updated_at FROM cloud_documents WHERE id=? AND revision=? ON CONFLICT(document_id,revision) DO NOTHING`).bind(doc,nextRevision),
        db.prepare(`DELETE FROM cloud_document_revisions WHERE document_id=? AND revision<(SELECT revision FROM cloud_document_revisions WHERE document_id=? ORDER BY revision DESC LIMIT 1 OFFSET ?)`).bind(doc,doc,CLOUD_DOCUMENT_HISTORY_LIMIT-1),
        db.prepare("DELETE FROM cloud_semantic_indexes WHERE document_id=?").bind(doc),
        ...updates.map((change,i) => db.prepare("INSERT INTO cloud_collab_updates(generation,version,client_id,delta) VALUES (?,?,?,?)")
          .bind(generation,version+i+1,clientID,JSON.stringify(change.toJSON()))),
        db.prepare("DELETE FROM cloud_collab_updates WHERE generation=? AND version<=?").bind(generation,nextVersion-COLLAB_RETAIN_UPDATES),
        db.prepare("UPDATE cloud_collab_rooms SET version=?,revision=?,writing=0 WHERE generation=?").bind(nextVersion,nextRevision,generation),
      ]);
    } catch (cause) {
      const latest = await authorizedRoom(db,doc,epoch,actor,generation,clientID);
      if (latest.version !== version) return pull(db,latest,version,clientID);
      throw cause;
    }
    current = await authorizedRoom(db,doc,epoch,actor,generation,clientID);
  }
  // Cursor coordinates are supplied in the post-change document. A racing
  // commit makes them stale, so only publish while the matching version exists.
  const expected = version + updates.length;
  if (selection) await db.prepare(`UPDATE cloud_collab_participants SET cursor_version=?,anchor=?,head=?
    WHERE generation=? AND client_id=? AND actor=? AND EXISTS(SELECT 1 FROM cloud_collab_rooms WHERE generation=? AND version=?)`)
    .bind(expected,selection.anchor,selection.head,generation,clientID,actor,generation,expected).run();
  return pull(db,current,version,clientID);
}

async function leave(db: D1Database, doc: string, epoch: string, actor: string, body: Record<string, unknown>) {
  assertFields(body, ["generation","clientID"]);
  if (!validUUID(body.generation) || !validUUID(body.clientID)) return fail(400, "COLLAB_INVALID", "Invalid session");
  await db.batch!([
    db.prepare(`DELETE FROM cloud_collab_participants WHERE generation=? AND client_id=? AND actor=? AND EXISTS(
      SELECT 1 FROM cloud_collab_rooms WHERE generation=? AND document_id=? AND epoch=?)`)
      .bind(body.generation,body.clientID,actor,body.generation,doc,epoch),
    db.prepare(`DELETE FROM cloud_collab_rooms WHERE generation=? AND document_id=? AND epoch=? AND NOT EXISTS(
      SELECT 1 FROM cloud_collab_participants WHERE generation=? AND expires_at>?)`)
      .bind(body.generation,doc,epoch,body.generation,Date.now()),
  ]);
  return { left: true };
}

export async function handleCollaboration(request: Request, db: D1Database, url: URL, epoch: string, env: CollaborationEnv) {
  if (url.pathname === "/api/settings/collaboration" && request.method === "GET") {
    if (!collaborationConfigured(env)) return { enabled: false };
    await collaborationActor(request,env);
    return { enabled: true };
  }
  const route = documentPath.exec(url.pathname);
  if (!route) return null;
  const actor = await collaborationActor(request,env);
  if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED", "POST required");
  if (request.headers.get("Origin") !== url.origin) return fail(403, "COLLAB_FORBIDDEN", "Same-origin request required");
  if (request.headers.get("X-Zhiye-Data-Epoch") !== epoch) return fail(409, "STALE_DATA_EPOCH", "Library changed");
  let doc: string;
  try { doc = decodeURIComponent(route[1]); } catch { return fail(400, "COLLAB_INVALID", "Invalid document identifier"); }
  if (!doc || doc.length > 200 || unsafeControl.test(doc)) return fail(400, "COLLAB_INVALID", "Invalid document identifier");
  const body = await jsonObject(request, 256 * 1024);
  const guarded = epochGuardedDatabase(db,epoch);
  if (route[2] === "join") return join(guarded,doc,epoch,actor,body);
  if (route[2] === "sync") return sync(guarded,doc,epoch,actor,body);
  return leave(guarded,doc,epoch,actor,body);
}
