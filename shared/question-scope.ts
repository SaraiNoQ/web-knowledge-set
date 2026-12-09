import { evidenceTerms } from "./related.js";

export type QuestionScope = "all" | string[];
export const MAX_SELECTED_ARTICLES = 100;

export function validQuestionScope(value: unknown): value is QuestionScope {
  return value === "all" || (Array.isArray(value) && value.length > 0 && value.length <= MAX_SELECTED_ARTICLES
    && value.every(id => typeof id === "string" && id.length > 0 && id.length <= 200)
    && new Set(value).size === value.length);
}

export interface QuestionExcerpt { id: string; title: string; revision: number; excerpt: string }

export function articleExcerptQuery(table: "documents" | "cloud_documents", scope: QuestionScope, prompt: string) {
  const all = scope === "all";
  const limit = all ? 10 : scope.length;
  const terms = JSON.stringify(evidenceTerms(prompt).slice(0, 12));
  const sql = `WITH candidates AS (
    SELECT id, (SELECT count(*) FROM json_each(?) WHERE instr(lower(title), value) OR instr(lower(markdown), value)) AS score
    FROM ${table} WHERE kind='article' AND deleted_at IS NULL AND status='ready'
    ${all ? "" : "AND id IN (SELECT value FROM json_each(?))"}
    ORDER BY score DESC, updated_at DESC, id LIMIT ?
  ) SELECT d.id, substr(d.title,1,100) AS title, d.revision,
    substr(d.markdown, max(1, coalesce((SELECT min(nullif(instr(lower(d.markdown),value),0)) FROM json_each(?)),1)-100), ?) AS excerpt
    FROM candidates c JOIN ${table} d ON d.id=c.id ORDER BY c.score DESC, d.id`;
  return { sql, values: [terms, ...(all ? [] : [JSON.stringify(scope)]), limit, terms, Math.min(2400, Math.floor(18000 / limit))] };
}

export function excerptSource(scope: QuestionScope, rows: QuestionExcerpt[]) {
  if (!rows.length || (scope !== "all" && rows.length !== scope.length)) return null;
  return { versions: rows.map(row => ({ id: row.id, revision: row.revision })), title: scope === "all" ? "所有文章 · 检索片段" : "指定文章 · 检索片段",
    markdown: JSON.stringify(rows.map(({title, excerpt}) => ({title, excerpt}))) };
}
