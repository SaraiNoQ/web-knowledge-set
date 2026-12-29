import { useLayoutEffect, useMemo, useRef, type RefObject, type UIEvent } from "react";
import type { MarkdownEditorHandle } from "./components/MarkdownEditor";

export type EditorMode = "edit" | "split" | "preview";
const MODE_KEY = "zhiye:editor-mode:v1";
export function normalizeEditorMode(value: unknown): EditorMode {
  return value === "edit" || value === "preview" || value === "split" ? value : "split";
}
export function loadEditorMode(): EditorMode {
  try { return normalizeEditorMode(localStorage.getItem(MODE_KEY)); } catch { return "split"; }
}
export function saveEditorMode(value: EditorMode) {
  try { localStorage.setItem(MODE_KEY, normalizeEditorMode(value)); } catch { /* Storage can be unavailable; keep the live choice. */ }
}
export function positionSource(source: string) { return source.replace(/\r\n?/gu, "\n"); }

const blockSelector = "[data-reader-from][data-reader-to]";
type Block = { element: HTMLElement; from: number; to: number };

const blockCache = new WeakMap<HTMLElement, { blocks: Block[]; observer: MutationObserver }>();
function previewBlocks(article: HTMLElement): Block[] {
  const cached = blockCache.get(article);
  if (cached && !cached.observer.takeRecords().length) return cached.blocks;
  cached?.observer.disconnect();
  const repeatsTitle = article.closest(".cloud-reader")?.querySelector(".ink-article-head[data-repeats-title]");
  const blocks = [...article.querySelectorAll<HTMLElement>(blockSelector)].flatMap(element => {
    // Paper Ink hides the duplicate first H1 because the article header shows it.
    if (repeatsTitle && element === article.firstElementChild && element.tagName === "H1") return [];
    const from = Number(element.dataset.readerFrom), to = Number(element.dataset.readerTo);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to) return [];
    return [{ element, from, to }];
  });
  const observer = new MutationObserver(() => { observer.disconnect(); blockCache.delete(article); });
  observer.observe(article, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-reader-from", "data-reader-to"] });
  blockCache.set(article, { blocks, observer });
  return blocks;
}

function lowerBound<T>(items: T[], after: (item: T) => boolean) {
  let low = 0, high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (after(items[mid]!)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// Find the authored block at the viewport top, not a document-wide percentage.
// Repeated text is unambiguous because source positions, not quotes, identify it.
function visibleMarkdownOffset(article: HTMLElement, pane: HTMLElement): number | null {
  const blocks = previewBlocks(article);
  if (!blocks.length) return null;
  const top = Math.max(pane.getBoundingClientRect().top + pane.clientTop, 0);
  const next = lowerBound(blocks, block => block.element.getBoundingClientRect().top > top + 1);
  const prior = blocks[next - 1];
  // In whitespace between blocks prefer the next visible authored block.
  return (prior && prior.element.getBoundingClientRect().bottom > top + 1 ? prior : blocks[next] ?? prior)?.from ?? null;
}
function restoreMarkdownOffset(article: HTMLElement, pane: HTMLElement, offset: number): boolean {
  const blocks = previewBlocks(article);
  if (!blocks.length) return offset === 0;
  const next = lowerBound(blocks, block => block.from > offset);
  const prior = blocks[next - 1];
  const target = prior && prior.to > offset ? prior : blocks[next] ?? prior;
  if (!target) return false;
  const delta = target.element.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientTop;
  if (Math.abs(delta) > 1) {
    const top = Math.max(0, Math.min(pane.scrollHeight - pane.clientHeight, pane.scrollTop + delta));
    pane.scrollTop = top;
  }
  return true;
}

interface Handoff { id: string; source: string; offset: number; selectSource: boolean }
interface ReaderHandoff { id: string; source: string; offset: number; atStart: boolean }

// A discarded draft can have different line positions from the saved text.
// Keep exact offsets in unchanged prefix/suffix; in the changed span prefer
// a unique exact context match, otherwise the nearest unchanged boundary.
export function mapReadingOffset(from: string, to: string, offset: number): number {
  const point = Math.max(0, Math.min(from.length, offset));
  if (from === to) return point;
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(from.length, to.length) && from[prefix] === to[prefix]) prefix++;
  while (suffix < Math.min(from.length, to.length) - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix++;
  if (point < prefix) return point;
  if (point >= from.length - suffix && suffix) return to.length - (from.length - point);
  for (const length of [160, 80, 40, 20]) {
    const start = Math.max(0, point - Math.floor(length / 2)), end = Math.min(from.length, start + length);
    const context = from.slice(start, end);
    if (context.length < 20 || !context.trim()) continue;
    const found = to.indexOf(context);
    if (found >= 0 && to.indexOf(context, found + 1) < 0) return found + point - start;
    // A line changed just before or after the viewport may leave only one
    // side's context intact. Use forward context first (the visible source).
    for (const side of [point, Math.max(0, point - length)]) {
      const snippet = from.slice(side, Math.min(from.length, side + length));
      if (snippet.length < 20 || !snippet.trim()) continue;
      const index = to.indexOf(snippet);
      if (index >= 0 && to.indexOf(snippet, index + 1) < 0) return Math.min(to.length, index + point - side);
    }
  }
  return point - prefix <= from.length - suffix - point ? prefix : to.length - suffix;
}
interface Options {
  enabled: boolean;
  documentId: string | null;
  markdown: string;
  readerMarkdown: string;
  readerPreviewAllowed: boolean;
  previewMarkdown: string;
  editing: boolean;
  mode: EditorMode;
  root: RefObject<HTMLElement | null>;
  editor: RefObject<MarkdownEditorHandle | null>;
}

function surfaces(root: HTMLElement | null) {
  const grid = root?.querySelector<HTMLElement>(".editor-grid");
  const source = grid?.querySelector<HTMLElement>(".cm-scroller");
  const pane = grid?.querySelector<HTMLElement>(":scope > .preview-pane");
  return { grid, source, pane, article: pane?.querySelector<HTMLElement>(".markdown-preview") };
}

export function useReaderEditorPosition(options: Options) {
  const { enabled, documentId, markdown, readerMarkdown, readerPreviewAllowed, previewMarkdown, editing, mode, root, editor } = options;
  const source = useMemo(() => positionSource(markdown), [markdown]);
  const readerSource = useMemo(() => positionSource(readerMarkdown), [readerMarkdown]);
  const previewSource = useMemo(() => positionSource(previewMarkdown), [previewMarkdown]);
  const live = useRef({ enabled, documentId, editing, mode, source, readerSource, previewSource });
  live.current = { enabled, documentId, editing, mode, source, readerSource, previewSource };
  const handoff = useRef<Handoff | null>(null);
  const readerHandoff = useRef<ReaderHandoff | null>(null);
  const lastPane = useRef<"source" | "preview">("source");
  const blocked = useRef(new WeakMap<HTMLElement, number>());
  const syncFrame = useRef(0);
  const suspendedUntil = useRef(0);
  const lastIntent = useRef<{ pane: HTMLElement; time: number } | null>(null);

  // Legacy LRU restore writes both panes. Suppress its delayed scroll events
  // while retaining independent caret/undo state from the cached editor.
  function suspendScroll() { suspendedUntil.current = performance.now() + 400; }

  useLayoutEffect(() => { lastPane.current = "source"; }, [documentId]);
  function captureReading() {
    readerHandoff.current = null;
    const current = live.current;
    if (!current.enabled || !current.documentId || current.readerSource !== current.source || !current.source.trim()) return;
    const pane = root.current?.querySelector<HTMLElement>(".cloud-reader");
    const article = pane?.querySelector<HTMLElement>(".markdown-preview");
    const offset = pane && article && pane.scrollTop > 1 ? visibleMarkdownOffset(article, pane) : null;
    // The header edit action should not steal focus or override a subsequent
    // title edit when the reader is already at the start.
    if (offset !== null) handoff.current = { id: current.documentId, source: current.source, offset, selectSource: true };
  }

  function captureEditing() {
    const current = live.current;
    if (!current.enabled || !current.documentId || !current.editing) return;
    if (handoff.current?.id === current.documentId && handoff.current.source === current.source) return;
    const { source: sourcePane, pane, article } = surfaces(root.current);
    const rendered = article && !article.hasAttribute("data-markdown-pending") && current.previewSource === current.source;
    const editorOffset = () => editor.current?.viewportOffset(current.source) ?? null;
    const previewOffset = () => rendered && pane ? visibleMarkdownOffset(article, pane) : null;
    const preferPreview = current.mode === "preview" || current.mode === "split" &&
      (pane?.contains(document.activeElement) || lastPane.current === "preview" && !sourcePane?.contains(document.activeElement));
    const offset = preferPreview ? previewOffset() ?? editorOffset() : editorOffset() ?? previewOffset();
    if (offset !== null) handoff.current = { id: current.documentId, source: current.source, offset, selectSource: false };
  }

  function captureReaderReturn(): ReaderHandoff | null {
    const current = live.current;
    if (!current.enabled || !current.documentId || !current.editing) return null;
    const { source: sourcePane, pane, article } = surfaces(root.current);
    // In split mode the left editor, even when its caret or the last input
    // is elsewhere, is authoritative. Preview is used only in preview-only mode.
    const visible = current.mode === "preview" ? pane : sourcePane;
    const offset = current.mode === "preview"
      ? article && pane && !article.hasAttribute("data-markdown-pending") && current.previewSource === current.source
        ? visibleMarkdownOffset(article, pane) : null
      : editor.current?.viewportOffset(current.source) ?? null;
    const pending = handoff.current;
    if (offset === null) {
      // The editor may still be opening. Retain the exact incoming handoff if
      // it belongs to this source; never reuse a different document's offset.
      return pending?.id === current.documentId && pending.source === current.source
        ? { id: pending.id, source: pending.source, offset: pending.offset, atStart: pending.offset === 0 }
        : null;
    }
    return { id: current.documentId, source: current.source, offset, atStart: (visible?.scrollTop ?? 0) <= 1 };
  }

  function restoreReaderReturn(snapshot: ReaderHandoff | null, id: string, markdown: string) {
    handoff.current = null;
    readerHandoff.current = null;
    if (!snapshot || snapshot.id !== id || live.current.documentId !== id) return false;
    const next = positionSource(markdown);
    readerHandoff.current = { id, source: next,
      offset: snapshot.atStart ? 0 : mapReadingOffset(snapshot.source, next, snapshot.offset), atStart: snapshot.atStart };
    return true;
  }

  // The reader is a different layout (especially the Paper Ink header), so
  // restore using authored Markdown coordinates rather than editor pixels.
  useLayoutEffect(() => {
    const request = readerHandoff.current;
    if (!request) return;
    if (!enabled || !documentId || request.id !== documentId || editing) { readerHandoff.current = null; return; }
    // A long article may still require the existing explicit preview opt-in.
    // Retain its request until the user opens that preview or navigates away.
    if (!readerPreviewAllowed) return;
    const area = root.current;
    if (!area) { readerHandoff.current = null; return; }
    let disposed = false, frame = 0, settled = 0;
    const deadline = performance.now() + 12_000;
    const stop = () => {
      disposed = true;
      cancelAnimationFrame(frame);
      if (readerHandoff.current === request) readerHandoff.current = null;
    };
    const restore = () => {
      if (disposed || readerHandoff.current !== request || live.current.documentId !== request.id ||
          live.current.readerSource !== request.source || live.current.editing || performance.now() > deadline) { stop(); return; }
      const pane = area.querySelector<HTMLElement>(".cloud-reader[data-web-position]");
      const article = pane?.querySelector<HTMLElement>(".markdown-preview");
      if (!pane || request.source.trim() && (!article || article.hasAttribute("data-markdown-pending"))) {
        frame = requestAnimationFrame(restore); return;
      }
      // Disarm any server reading-progress restore before moving the new pane.
      if (!settled) window.dispatchEvent(new CustomEvent("zhiye:reader-anchor", { detail: { documentId: request.id } }));
      if (request.atStart || !article) pane.scrollTop = 0;
      else restoreMarkdownOffset(article, pane, request.offset);
      if (++settled < 4) frame = requestAnimationFrame(restore); else stop();
    };
    const cancelOnInteraction = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".reader-main")) stop();
    };
    for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) area.addEventListener(type, cancelOnInteraction, true);
    frame = requestAnimationFrame(restore);
    return () => {
      disposed = true; cancelAnimationFrame(frame);
      for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) area.removeEventListener(type, cancelOnInteraction, true);
    };
  }, [enabled, documentId, editing, readerPreviewAllowed, root]);

  // Important: reading and CodeMirror mount in separate React/Suspense commits,
  // and split previews may retain a stale worker tree while parsing. Wait for
  // both current surfaces, and abort on newer text, a new article, or user input.
  useLayoutEffect(() => {
    if (!enabled || !editing || !documentId) {
      if (!editing || handoff.current?.id !== documentId) handoff.current = null;
      return;
    }
    const request = handoff.current;
    const area = root.current;
    if (!request || !area) return;
    if (request.id !== documentId) { handoff.current = null; return; }
    let disposed = false, frame = 0, applied = false, settled = 0;
    const deadline = performance.now() + 12_000;
    const stop = () => {
      disposed = true;
      cancelAnimationFrame(frame);
      if (handoff.current === request) handoff.current = null;
    };
    const restore = () => {
      if (disposed || handoff.current !== request || live.current.documentId !== request.id ||
          live.current.source !== request.source || !live.current.editing || performance.now() > deadline) { stop(); return; }
      const { grid, pane, article } = surfaces(area);
      const needsSource = mode !== "preview", needsPreview = mode !== "edit";
      if (!grid || needsSource && !editor.current?.isReady() || needsPreview && request.source.trim() &&
          (!article || article.hasAttribute("data-markdown-pending") || live.current.previewSource !== request.source)) {
        frame = requestAnimationFrame(restore); return;
      }
      suspendScroll();
      if (!applied && needsSource && !editor.current?.revealTop(request.offset, request.source, request.selectSource)) {
        frame = requestAnimationFrame(restore); return;
      }
      if (needsPreview && pane && article) restoreMarkdownOffset(article, pane, request.offset);
      applied = true;
      // A few animation frames cover asynchronous CodeMirror layout and the
      // renderer's initial paint; do not keep scanning/rewriting the document
      // after user interaction has become possible.
      if (++settled < 4) frame = requestAnimationFrame(restore); else stop();
    };
    const cancelOnInteraction = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".editor-grid")) stop();
    };
    area.addEventListener("pointerdown", cancelOnInteraction, true);
    area.addEventListener("wheel", cancelOnInteraction, { capture: true, passive: true });
    area.addEventListener("touchstart", cancelOnInteraction, { capture: true, passive: true });
    area.addEventListener("keydown", cancelOnInteraction, true);
    frame = requestAnimationFrame(restore);
    return () => {
      // Changing mode before the renderer is ready must retain the original
      // handoff for the new mode. The next effect validates its document/source.
      disposed = true; cancelAnimationFrame(frame);
      area.removeEventListener("pointerdown", cancelOnInteraction, true);
      area.removeEventListener("wheel", cancelOnInteraction, true);
      area.removeEventListener("touchstart", cancelOnInteraction, true);
      area.removeEventListener("keydown", cancelOnInteraction, true);
    };
  }, [enabled, documentId, editing, mode, root, editor]);

  // User intent wins over programmatic scrolling: a target-pane event does not
  // bounce back and move the origin pane, but actual input immediately unlocks it.
  useLayoutEffect(() => {
    const area = root.current;
    if (!area || !enabled || !editing || mode !== "split") return;
    const intent = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const pane = event.target.closest<HTMLElement>(".cm-scroller, .editor-grid > .preview-pane");
      if (!pane) return;
      blocked.current.delete(pane);
      suspendedUntil.current = 0;
      lastIntent.current = { pane, time: performance.now() };
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) area.addEventListener(type, intent, true);
    return () => {
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) area.removeEventListener(type, intent, true);
      cancelAnimationFrame(syncFrame.current);
      syncFrame.current = 0;
      blocked.current = new WeakMap();
      lastIntent.current = null;
    };
  }, [enabled, documentId, editing, mode, root]);

  function onScroll(event: UIEvent<HTMLDivElement>) {
    const target = event.target, current = live.current;
    if (!current.enabled || !current.editing || current.mode !== "split" || !(target instanceof HTMLElement) ||
        handoff.current || performance.now() < suspendedUntil.current || performance.now() < (blocked.current.get(target) ?? 0)) return;
    const { source: sourcePane, pane } = surfaces(root.current);
    if (target !== sourcePane && target !== pane) return;
    const input = lastIntent.current;
    // A browser may emit auto-scroll for focus, virtual layout, or image
    // reflow. Only a pane with recent user input may drive the other pane.
    if (input?.pane !== target || performance.now() - input.time > 1_500) return;
    const authority = target === sourcePane ? "source" : "preview";
    lastPane.current = authority;
    // Only the newest scroll event in a frame is needed. Do not change focus,
    // caret, selection or editor history for passive synchronization.
    cancelAnimationFrame(syncFrame.current);
    const id = current.documentId;
    syncFrame.current = requestAnimationFrame(() => {
      syncFrame.current = 0;
      const latest = live.current;
      if (!latest.enabled || latest.documentId !== id || !latest.editing || latest.mode !== "split" ||
          latest.previewSource !== latest.source || handoff.current) return;
      const { source: left, pane: right, article } = surfaces(root.current);
      if (!left || !right || !article || article.hasAttribute("data-markdown-pending")) return;
      if (target !== (authority === "source" ? left : right) || lastIntent.current?.pane !== target) return;
      if (authority === "source") {
        const offset = editor.current?.viewportOffset(latest.source);
        if (offset === null || offset === undefined) return;
        blocked.current.set(right, performance.now() + 400);
        restoreMarkdownOffset(article, right, offset);
      } else {
        const offset = visibleMarkdownOffset(article, right);
        if (offset === null) return;
        blocked.current.set(left, performance.now() + 400);
        editor.current?.revealTop(offset, latest.source);
      }
    });
  }
  return { captureReading, captureEditing, captureReaderReturn, restoreReaderReturn, onScroll, suspendScroll };
}

