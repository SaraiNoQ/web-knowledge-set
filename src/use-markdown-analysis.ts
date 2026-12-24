import { useEffect, useState } from "react";
import type { MarkdownTree, OutlineHeading } from "./markdown-outline";

export interface MarkdownAnalysis { tree: MarkdownTree; headings: OutlineHeading[] }
const superseded = Symbol("superseded");
type Result = MarkdownAnalysis | null | typeof superseded;
const CACHE_MAX_CHARS = 250_000;
interface Pending { id: number; source: string; resolve: (result: Result) => void }
let worker: Worker | undefined;
let sequence = 0;
let active: Pending | undefined;
let queued: Pending | undefined;
let timer: number | undefined;
let cached: { source: string; data: MarkdownAnalysis } | undefined;
let shared: { source: string; result: Promise<Result> } | undefined;

function reset() {
  worker?.terminate(); worker = undefined;
  window.clearTimeout(timer);
  active?.resolve(null); active = undefined;
  queued?.resolve(null); queued = undefined;
}
function send() {
  if (active || !queued) return;
  active = queued; queued = undefined;
  try {
    if (!worker) {
      worker = new Worker(new URL("./markdown-outline.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = reset;
      worker.onmessageerror = reset;
      worker.onmessage = (event: MessageEvent<{ id: number; document?: MarkdownAnalysis }>) => {
        if (!active || active.id !== event.data.id) return;
        window.clearTimeout(timer);
        const data = event.data.document;
        if (data && active.source.length <= CACHE_MAX_CHARS) cached = { source: active.source, data };
        active.resolve(data ?? null);
        active = undefined;
        send();
      };
    }
    worker.postMessage({ id: active.id, markdown: active.source });
    timer = window.setTimeout(reset, 8_000);
  } catch { reset(); }
}
function analyze(source: string): Promise<Result> {
  if (cached?.source === source) return Promise.resolve(cached.data);
  if (shared?.source === source) return shared.result;
  const result = new Promise<Result>(resolve => {
    queued?.resolve(superseded);
    queued = { id: ++sequence, source, resolve };
    send();
  });
  const record = { source, result };
  shared = record;
  void result.then(() => { if (shared === record) shared = undefined; });
  return result;
}

// undefined = pending, null = compatible synchronous fallback.
// A cancellation or late worker reply cannot install stale source positions.
export function useMarkdownAnalysis(source: string, enabled = true): MarkdownAnalysis | null | undefined {
  const [last, setLast] = useState<{ source: string; data: MarkdownAnalysis | null }>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void analyze(source).then(data => { if (current && data !== superseded) setLast({ source, data }); });
    return () => { current = false; };
  }, [source, enabled]);
  if (!enabled) return null;
  if (cached?.source === source) return cached.data;
  return last?.source === source ? last.data : undefined;
}
