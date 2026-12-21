import { CloudHttpError, updateDocument, type D1Database } from "./extension";
import { DOCUMENT_HISTORY_PAGE_SIZE, historyBefore, historyPage, type HistoryEntry } from "../shared/document-history";
import type { DocumentRevision } from "../shared/types";

export async function cloudHistoryPage(db: D1Database, id: string, search: URLSearchParams) {
  let before: number | null;
  try { before = historyBefore(search); }
  catch { throw new CloudHttpError(400, "INVALID_HISTORY_CURSOR", "Invalid history cursor"); }
  if (!await db.prepare("SELECT 1 FROM cloud_documents WHERE id = ? AND kind = 'article' AND deleted_at IS NULL").bind(id).first()) {
    throw new CloudHttpError(404, "DOCUMENT_NOT_FOUND", "Document not found");
  }
  const { results } = await db.prepare(`SELECT revision, title, substr(markdown, 1, 360) AS preview, created_at AS createdAt
    FROM cloud_document_revisions WHERE document_id = ? ${before === null ? "" : "AND revision < ?"}
    ORDER BY revision DESC LIMIT ?`).bind(id, ...(before === null ? [] : [before]), DOCUMENT_HISTORY_PAGE_SIZE + 1).all<HistoryEntry>();
  return historyPage(results);
}

export async function cloudHistoryVersion(db: D1Database, id: string, revision: number): Promise<DocumentRevision> {
  const row = await db.prepare(`SELECT r.revision, r.title, r.markdown, r.created_at AS createdAt
    FROM cloud_document_revisions r JOIN cloud_documents d ON d.id = r.document_id
    WHERE r.document_id = ? AND r.revision = ? AND d.deleted_at IS NULL AND d.kind = 'article'`)
    .bind(id, revision).first<Omit<DocumentRevision, "tags">>();
  if (!row) throw new CloudHttpError(404, "REVISION_NOT_FOUND", "Document version not found");
  return { ...row, tags: [] };
}

export async function restoreCloudHistory(db: D1Database, id: string, revision: number, body: Record<string, unknown>) {
  if (Object.keys(body).length !== 1 || !Number.isSafeInteger(body.revision) || Number(body.revision) < 1) {
    throw new CloudHttpError(400, "INVALID_REVISION", "A positive current revision is required");
  }
  const version = await cloudHistoryVersion(db, id, revision);
  return updateDocument(db, id, { revision: body.revision, title: version.title, markdown: version.markdown, recordHistory: true }, true);
}
