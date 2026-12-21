export const DOCUMENT_HISTORY_PAGE_SIZE = 12;
export const CLOUD_DOCUMENT_HISTORY_LIMIT = 50;

export interface HistoryEntry {
  revision: number;
  title: string;
  preview: string;
  createdAt: string;
}
export interface HistoryPage {
  entries: HistoryEntry[];
  nextBefore: number | null;
}

export function historyBefore(search: URLSearchParams) {
  const raw = search.get("before");
  if (raw === null) return null;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("Invalid history cursor");
  }
  return value;
}

export function historyPage(rows: HistoryEntry[]): HistoryPage {
  const entries = rows.slice(0, DOCUMENT_HISTORY_PAGE_SIZE);
  return { entries, nextBefore: rows.length > entries.length ? entries.at(-1)!.revision : null };
}
