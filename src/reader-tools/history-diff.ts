export type HistoryLine = { kind: "same" | "added" | "removed" | "snapshot"; oldLine?: number; newLine?: number; text: string };

// Bound both rendering and the LCS matrix. The fallback is an explicitly
// labelled snapshot, never a fabricated or partially computed diff.
const MAX_LINES = 2500;
const MAX_CHARS = 180_000;
const MAX_CELLS = 600_000;
const snapshot = (value: string): HistoryLine[] =>
  value.slice(0, MAX_CHARS).split("\n").slice(0, MAX_LINES).map((text, index) => ({ kind: "snapshot", text, newLine: index + 1 }));
const exceedsLimit = (value: string) => value.length > MAX_CHARS || value.split("\n", MAX_LINES + 1).length > MAX_LINES;

export function historyDiff(previous: string | null, current: string): { rows: HistoryLine[]; compared: boolean; truncated: boolean; limited: boolean } {
  const truncated = exceedsLimit(current);
  if (previous === null || truncated || exceedsLimit(previous)) return {
    rows: snapshot(current), compared: false, truncated, limited: previous !== null,
  };
  const old = previous.split("\n"), next = current.split("\n");
  let prefix = 0, suffix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  while (suffix < old.length - prefix && suffix < next.length - prefix &&
    old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  const a = old.length - prefix - suffix, b = next.length - prefix - suffix;
  if ((a + 1) * (b + 1) > MAX_CELLS) return { rows: snapshot(current), compared: false, truncated: false, limited: true };
  const width = b + 1, lengths = new Uint16Array((a + 1) * width);
  for (let i = a - 1; i >= 0; i--) for (let j = b - 1; j >= 0; j--) {
    lengths[i * width + j] = old[prefix + i] === next[prefix + j]
      ? 1 + lengths[(i + 1) * width + j + 1]
      : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
  }
  const rows: HistoryLine[] = [];
  const equal = (i: number, j: number) => rows.push({ kind: "same", text: next[j], oldLine: i + 1, newLine: j + 1 });
  for (let i = 0; i < prefix; i++) equal(i, i);
  let i = 0, j = 0;
  while (i < a || j < b) {
    if (i < a && j < b && old[prefix + i] === next[prefix + j]) { equal(prefix + i++, prefix + j++); }
    else if (i < a && (j === b || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
      rows.push({ kind: "removed", text: old[prefix + i], oldLine: prefix + i + 1 }); i++;
    } else { rows.push({ kind: "added", text: next[prefix + j], newLine: prefix + j + 1 }); j++; }
  }
  for (let k = 0; k < suffix; k++) equal(old.length - suffix + k, next.length - suffix + k);
  return { rows, compared: true, truncated: false, limited: false };
}
