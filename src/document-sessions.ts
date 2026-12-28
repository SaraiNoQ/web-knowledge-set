// In-memory only. A cache entry belongs to a single authenticated data epoch.
// Protect pending or failed drafts from automatic LRU eviction: losing data is
// worse than temporarily exceeding the view-cache budget.
export const DEFAULT_DOCUMENT_SESSION_LIMIT = 5;
export const DOCUMENT_SESSION_LIMITS = [1, 3, 5, 10, 15, 20] as const;
const KEY = "zhiye:document-session-limit:v1";

export function normalizeDocumentSessionLimit(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20
    ? value : DEFAULT_DOCUMENT_SESSION_LIMIT;
}

export function loadDocumentSessionLimit() {
  try { const value = localStorage.getItem(KEY); return value === null ? DEFAULT_DOCUMENT_SESSION_LIMIT : normalizeDocumentSessionLimit(Number(value)); }
  catch { return DEFAULT_DOCUMENT_SESSION_LIMIT; }
}

export function saveDocumentSessionLimit(value: number) {
  try { localStorage.setItem(KEY, String(normalizeDocumentSessionLimit(value))); return true; }
  catch { return false; }
}

export class DocumentSessions<T extends { epoch: string | null }> {
  private entries = new Map<string, T>();
  constructor(private readonly protectedEntry: (entry: T, id: string) => boolean) {}

  get(id: string, epoch: string | null): T | undefined {
    const entry = this.entries.get(id);
    return entry?.epoch === epoch ? entry : undefined;
  }

  /** Visiting an entry, unlike updating its save result, refreshes recency. */
  take(id: string, epoch: string | null): T | undefined {
    const entry = this.get(id, epoch);
    if (entry) { this.entries.delete(id); }
    return entry;
  }

  put(id: string, entry: T) {
    this.entries.delete(id);
    this.entries.set(id, entry);
  }

  delete(id: string) { this.entries.delete(id); }
  clear() { this.entries.clear(); }
  keys() { return [...this.entries.keys()]; }
  values() { return [...this.entries.values()]; }

  trim(limit: number, activeId: string | null) {
    limit = normalizeDocumentSessionLimit(limit);
    // The active session consumes one slot but isn't stored in this map.
    const available = limit - (activeId ? 1 : 0);
    for (const [id, value] of this.entries) {
      if (this.entries.size <= available) break;
      if (!this.protectedEntry(value, id)) this.entries.delete(id);
    }
  }
}
