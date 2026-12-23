import type { LatexEngine } from "../math-preference";

type FormulaKey = { engine: LatexEngine; source: string; display: boolean };

// Cache only successful, already-sanitized renderer results, private to this
// page. Include engine and display mode; do not retain failed computations.
export function createFormulaCache(maxEntries = 128, maxBytes = 4 * 1024 * 1024) {
  const entries = new Map<string, string>();
  const pending = new Map<string, Promise<string | null>>();
  let bytes = 0;
  const weight = (key: string, value: string) => 2 * (key.length + value.length);
  return {
    render(key: FormulaKey, produce: () => Promise<string | null>): Promise<string | null> {
      const id = JSON.stringify([key.engine, key.display, key.source]);
      const value = entries.get(id);
      if (value !== undefined) {
        entries.delete(id);
        entries.set(id, value);
        return Promise.resolve(value);
      }
      const existing = pending.get(id);
      if (existing) return existing;
      const work = Promise.resolve().then(produce).then(markup => {
        if (markup !== null && maxEntries > 0 && weight(id, markup) <= maxBytes) {
          entries.set(id, markup);
          bytes += weight(id, markup);
          for (const [oldKey, oldMarkup] of entries) {
            if (entries.size <= maxEntries && bytes <= maxBytes) break;
            entries.delete(oldKey);
            bytes -= weight(oldKey, oldMarkup);
          }
        }
        return markup;
      }).finally(() => pending.delete(id));
      pending.set(id, work);
      return work;
    },
  };
}
