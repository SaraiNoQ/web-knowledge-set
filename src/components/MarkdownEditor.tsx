import { applyHighlight, editorHighlights } from "../editor-highlight";
import { HIGHLIGHT_COLORS, type HighlightColor } from "../markdown-highlight";
import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, undo, redo, undoDepth, redoDepth } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState, StateEffect, StateField, type Text } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  showTooltip,
  scrollPastEnd,
  type Tooltip,
} from "@codemirror/view";
import { INLINE_FORMATS, inlineFormat, inlineFormatActive, blockFormat, insertFormat, type BlockFormat, type InsertFormat } from "../markdown-commands";
import { Button, IconButton, Select } from "./ui/Controls";
import { sourceAnchorRange, type SourceAnchor } from "../../shared/reader-tools";

import { publishEditorSelection, clearEditorSelection } from "../reader-tools/selection";

import { api } from "../api";
import { prepareEditorImage } from "../editor-image";

const serializedDocs = new WeakMap<Text, string>();
function editorSource(doc: Text): string {
  const cached = serializedDocs.get(doc);
  if (cached !== undefined) return cached;
  const source = doc.toString();
  serializedDocs.set(doc, source);
  return source;
}

const setHighlightColor = StateEffect.define<HighlightColor>();
const highlightColor = StateField.define<HighlightColor>({
  create: () => "yellow",
  update: (color, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setHighlightColor)) return effect.value;
    return color;
  },
});
const markerSvg = "M7 15l8-9 4 4-8 9H7v-4Zm-3 6h16";

const showFormats = StateEffect.define<boolean>();
const formatsVisible = StateField.define<boolean>({
  create: () => false,
  update: (visible, transaction) => {
    for (const effect of transaction.effects) if (effect.is(showFormats)) return effect.value;
    return transaction.selection ? true : visible;
  },
});

const selectionFormats = showTooltip.computeN([formatsVisible, "selection", EditorState.readOnly], (state) => {
  const { from, to, empty } = state.selection.main;
  if (!state.field(formatsVisible) || empty || state.readOnly) return [];
  return [{
    pos: from, end: to, above: true, strictSide: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "markdown-selection-toolbar";
      dom.setAttribute("role", "toolbar");
      dom.setAttribute("aria-label", "选中文字格式");
      dom.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault(); event.stopPropagation();
        view.focus();
        view.dispatch({ effects: showFormats.of(false) });
      });
      for (const item of INLINE_FORMATS) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ui-button ui-button--ghost ui-button--compact ui-icon-button";
        button.setAttribute("aria-label", item.label);
        button.setAttribute("aria-pressed", String(inlineFormatActive(state, item.id)));
        button.title = item.label;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "18", height: "18", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute("d", item.icon); svg.append(path); button.append(svg);
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => inlineFormat(item.id)(view));
        dom.append(button);
      }
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "ui-button ui-button--ghost ui-button--compact ui-icon-button markdown-marker-shortcut";
      marker.setAttribute("aria-label", "添加高亮");
      marker.title = "添加高亮（⌘ / Ctrl+Shift+H）";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "18", height: "18", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", markerSvg);
      svg.append(path);
      marker.append(svg);
      marker.addEventListener("pointerdown", (event) => event.preventDefault());
      marker.addEventListener("click", () => {
        applyHighlight(view.state.field(highlightColor))(view);
        view.focus();
      });
      dom.append(marker);
      return { dom };
    },
  } satisfies Tooltip];
});

function HighlightPalette({ disabled, color, onChoose }: { disabled: boolean; color: HighlightColor; onChoose: (color: HighlightColor | "clear") => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = (restore = true) => { setOpen(false); if (restore) trigger.current?.focus(); };
  useLayoutEffect(() => {
    if (!open || disabled) return;
    const popup = panel.current;
    const button = trigger.current;
    if (!popup || !button) return;
    const position = () => {
      const rect = button.getBoundingClientRect(), margin = 12, gap = 8;
      const { offsetWidth: width, offsetHeight: height } = popup;
      const above = rect.bottom + gap + height > window.innerHeight - margin && rect.top > window.innerHeight - rect.bottom;
      popup.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))}px`;
      popup.style.top = `${Math.max(margin, Math.min(above ? rect.top - height - gap : rect.bottom + gap, window.innerHeight - height - margin))}px`;
    };
    position();
    popup.querySelector("button")?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !popup.contains(event.target) && !button.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open, disabled]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return <>
    <Button type="button" ref={trigger} variant="ghost" density="compact" className="markdown-tool-dropdown"
      aria-label="高亮：文字背景色" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled}
      onClick={() => open ? close() : setOpen(true)}>
      <span className={`markdown-marker-dot editor-highlight--${color}`} aria-hidden="true" />高亮<span aria-hidden="true">⌄</span>
    </Button>
    {open && !disabled && createPortal(<div id={id} ref={panel} className="markdown-highlight-palette" role="dialog" aria-label="文字背景色"
      onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) setOpen(false); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
        const directions: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -4, ArrowDown: 4 };
        const direction = directions[event.key];
        if (!direction) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        buttons[(index + direction + buttons.length) % buttons.length]?.focus();
      }}>
      <div className="markdown-palette-heading">文字背景</div>
      <div className="markdown-palette-grid">
        {(Object.entries(HIGHLIGHT_COLORS) as [HighlightColor, string][]).map(([swatch, label]) =>
          <Button key={swatch} type="button" variant="ghost" density="compact" className={`markdown-palette-color editor-highlight--${swatch}`} aria-label={label} aria-pressed={color === swatch} title={label}
            onClick={() => { close(false); onChoose(swatch); }}><span aria-hidden="true">Aa</span></Button>)}
      </div>
      <Button type="button" variant="ghost" density="compact" className="markdown-palette-clear"
        onClick={() => { close(false); onChoose("clear"); }}>清除高亮</Button>
    </div>, document.body)}
  </>;
}

interface MarkdownEditorProps {
  documentId?: string;
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  alignViewport?: boolean;
  toolbarHost?: HTMLElement | null;
  session?: MarkdownEditorSession;
  onSessionSnapshot?: (snapshot: MarkdownEditorSession) => void;
}

export interface MarkdownEditorSession {
  state: { doc: string; selection: unknown; history: unknown };
  scrollTop: number;
  scrollLeft: number;
  highlight: HighlightColor;
}

const paperTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "var(--ink)",
    fontSize: "var(--reading-font-size, 15px)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.75",
    padding: "20px 10px 42px 0",
  },
  ".cm-content": {
    caretColor: "var(--vermilion)",
    maxWidth: "820px",
    padding: "0 26px",
  },
  ".cm-line": { padding: "0 2px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--vermilion)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "rgba(187, 61, 40, .16)",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--ink-faint)",
    border: "0",
    paddingLeft: "7px",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--vermilion)",
  },
  ".cm-focused": { outline: "none" },
});

export interface MarkdownEditorHandle { snapshot: () => MarkdownEditorSession | undefined; isUploading: () => boolean; isReady: () => boolean; viewportOffset: (expectedSource: string) => number | null; revealTop: (offset: number, expectedSource: string, selectSource?: boolean) => boolean; jumpTo: (offset: number, expectedSource?: string) => void; locateAnchor: (anchor: SourceAnchor) => boolean }

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor({ value, onChange, readOnly = false, alignViewport = false, toolbarHost, documentId, session, onSessionSnapshot }, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<{ controller: AbortController; position: number } | null>(null);
  const [imageStatus, setImageStatus] = useState<{ message: string; error?: boolean }>();
  const [selectedHighlight, setSelectedHighlight] = useState<HighlightColor>(session?.highlight ?? "yellow");
  const [imageBusy, setImageBusy] = useState(false);
  const uploadImageRef = useRef<(file: File) => void>(() => undefined);

  useLayoutEffect(() => {
    uploadImageRef.current = async (file) => {
      const view = viewRef.current;
      if (!documentId || readOnly || !view || view.state.readOnly) return;
      if (uploadRef.current) {
        setImageStatus({ message: "上一张图片还在处理，本次未粘贴。请稍后重试。" });
        return;
      }
      const controller = new AbortController();
      const upload = { controller, position: view.state.selection.main.to };
      uploadRef.current = upload;
      setImageBusy(true);
      setImageStatus({ message: "正在检查并上传图片…" });
      const timeout = setTimeout(() => controller.abort(new Error("图片上传超时，请重试。")), 60_000);
      try {
        const clean = await prepareEditorImage(file, controller.signal);
        const { hash } = await api.uploadDocumentImage(documentId, clean, controller.signal);
        if (viewRef.current !== view || uploadRef.current !== upload) return;
        if (view.state.readOnly) throw new Error("编辑器暂时不可用，未插入图片。请重试。");
        if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("无效的图片上传结果。");
        const position = upload.position;
        const before = position === 0 || view.state.doc.sliceString(Math.max(0, position - 2), position) === "\n\n" ? "" : "\n\n";
        const after = position === view.state.doc.length || view.state.doc.sliceString(position, position + 2) === "\n\n" ? "" : "\n\n";
        const insert = `${before}![图片](zhiye://asset/${hash})${after}`;
        // Never replace selected text or move a cursor the user moved during upload.
        const keepCursor = !view.hasFocus || !view.state.selection.main.empty || view.state.selection.main.head !== position;
        view.dispatch({
          changes: { from: position, insert },
          ...(keepCursor ? {} : { selection: { anchor: position + insert.length }, scrollIntoView: true }),
          userEvent: "input",
        });
        setImageStatus({ message: "图片已插入，保存文档后保留。" });
      } catch (error) {
        if (viewRef.current === view && uploadRef.current === upload) {
          setImageStatus({
            message: controller.signal.aborted ? "图片上传超时，请重试。" :
              error instanceof Error ? error.message : "图片上传失败。",
            error: true,
          });
        }
      } finally {
        clearTimeout(timeout);
        if (uploadRef.current === upload) {
          uploadRef.current = null;
          setImageBusy(false);
        }
      }
    };
  }, [documentId, readOnly]);
  const snapshotRef = useRef(onSessionSnapshot);
  snapshotRef.current = onSessionSnapshot;
  const snapshot = (): MarkdownEditorSession | undefined => {
    const view = viewRef.current;
    if (!view) return;
    return { state: view.state.toJSON({ history: historyField }), scrollTop: view.scrollDOM.scrollTop, scrollLeft: view.scrollDOM.scrollLeft, highlight: view.state.field(highlightColor) };
  };
  useImperativeHandle(ref, () => ({ snapshot, isUploading: () => Boolean(uploadRef.current), isReady: () => Boolean(viewRef.current?.contentDOM.isConnected),
    viewportOffset(expectedSource) {
      const view = viewRef.current;
      if (!view || editorSource(view.state.doc) !== expectedSource) return null;
      const top = view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.clientTop;
      const block = view.lineBlockAtHeight(Math.max(0, top - view.documentTop));
      let line = view.state.doc.lineAt(block.from);
      while (!line.text.trim() && line.number < view.state.doc.lines) line = view.state.doc.line(line.number + 1);
      // When a wrapped source line is partly clipped, keep its canonical line
      // start; both panes still resolve to the same authored logical block.
      return line.from;
    },
    revealTop(offset, expectedSource, selectSource = false) {
      const view = viewRef.current;
      if (!view || editorSource(view.state.doc) !== expectedSource) return false;
      const position = Math.max(0, Math.min(offset, view.state.doc.length));
      view.dispatch({ ...(selectSource ? { selection: { anchor: position } } : {}),
        effects: EditorView.scrollIntoView(position, { y: "start", yMargin: 0 }) });
      if (selectSource) view.focus();
      return true;
    },
    jumpTo(offset, expectedSource) {
    const view = viewRef.current;
    // Deferred preview can lag behind a local edit. Never apply an old offset
    // to a newer editor document, even before React has observed the edit.
    if (!view || (expectedSource !== undefined && editorSource(view.state.doc) !== expectedSource)) return;
    const position = Math.max(0, Math.min(offset, view.state.doc.length));
    view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "start" }) });
    view.focus();
  }, locateAnchor(anchor) {
    const view = viewRef.current;
    if (!view) return false;
    const range = sourceAnchorRange(editorSource(view.state.doc), anchor);
    if (!range) return false;
    view.dispatch({ selection: { anchor: range.from, head: range.to }, effects: EditorView.scrollIntoView(range.from, { y: "center" }) });
    view.focus(); return true;
  } }), []);
  const onChangeRef = useRef(onChange);
  const readOnlyCompartment = useRef(new Compartment());
  const [tools, setTools] = useState({ active: [] as string[], undo: false, redo: false });

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (!hostRef.current) return;
    const config = {
        doc: value,
        extensions: [
          lineNumbers(),
          ...(alignViewport ? [scrollPastEnd()] : []),
          highlightActiveLineGutter(),
          drawSelection(),
          history(),
          markdown(),
          placeholder("开始记录… 支持 Markdown，可选中文字设置格式"),
          formatsVisible,
          highlightColor,
          selectionFormats,
          editorHighlights,
          EditorView.domEventHandlers({
            paste: (event, view) => {
              if (!documentId || view.state.readOnly) return false;
              const file = Array.from(event.clipboardData?.items ?? []).find(item => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile()
                ?? Array.from(event.clipboardData?.files ?? []).find(item => item.type.startsWith("image/"));
              if (!file) return false;
              event.preventDefault();
              uploadImageRef.current(file);
              return true;
            },
            focus: (_event, view) => { view.dispatch({ effects: showFormats.of(true) }); },
            blur: (event, view) => {
              if (!(event.relatedTarget instanceof Node) || !view.dom.contains(event.relatedTarget) && !(event.relatedTarget instanceof Element && event.relatedTarget.closest(".markdown-selection-toolbar"))) view.dispatch({ effects: showFormats.of(false) });
            },
          }),
          EditorView.lineWrapping,
          EditorState.tabSize.of(2),
          readOnlyCompartment.current.of(EditorState.readOnly.of(readOnly)),
          EditorView.contentAttributes.of({
            "aria-label": "Markdown 编辑器",
            "aria-multiline": "true",
            tabindex: "0",
            spellcheck: "true",
          }),
          keymap.of([
            { key: "Mod-Shift-h", run: (view) => applyHighlight(view.state.field(highlightColor))(view) },
            ...INLINE_FORMATS.map((item) => ({ key: item.key, run: inlineFormat(item.id) })),
            { key: "Escape", run: (view) => { if (!view.state.field(formatsVisible) || view.state.selection.main.empty) return false; view.dispatch({ effects: showFormats.of(false) }); return true; } },
            ...defaultKeymap, ...historyKeymap, indentWithTab,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const upload = uploadRef.current;
              if (upload) upload.position = update.changes.mapPos(upload.position, 1);
              onChangeRef.current(editorSource(update.state.doc));
            }
            if (update.docChanged || update.selectionSet) {
              const selection = update.state.selection.main;
              if (selection.empty) clearEditorSelection();
              if (!selection.empty) update.view.requestMeasure({
                read: (view) => view.coordsAtPos(view.state.selection.main.to),
                write: (bounds, view) => { const selected = view.state.selection.main; if (!selected.empty && bounds) publishEditorSelection(editorSource(view.state.doc), selected.from, selected.to, { left: bounds.left, top: bounds.top, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top }); },
              });
              const active = INLINE_FORMATS.filter((item) => inlineFormatActive(update.state, item.id)).map((item) => item.id);
              const canUndo = undoDepth(update.state) > 0, canRedo = redoDepth(update.state) > 0;
              setTools((previous) => previous.undo === canUndo && previous.redo === canRedo && previous.active.join() === active.join() ? previous : { active, undo: canUndo, redo: canRedo });
            }
          }),
          paperTheme,
        ],
      };
    // Only restore history if the snapshot exactly matches the live text.
    // Otherwise external edits would replay undo operations against a different document.
    let state = EditorState.create(config);
    if (session?.state.doc === value.replace(/\r\n?/gu, "\n")) {
      try { state = EditorState.fromJSON(session.state, config, { history: historyField }); }
      catch { /* A stale or malformed snapshot falls back to a fresh editor. */ }
    }
    const view = new EditorView({ parent: hostRef.current, state });
    viewRef.current = view;
    if (session?.state.doc === editorSource(view.state.doc)) {
      view.dispatch({ effects: setHighlightColor.of(session.highlight) });
      setTools({ active: INLINE_FORMATS.filter(item => inlineFormatActive(view.state, item.id)).map(item => item.id), undo: undoDepth(view.state) > 0, redo: redoDepth(view.state) > 0 });
      view.requestMeasure({ read: () => null, write: () => { view.scrollDOM.scrollTop = session.scrollTop; view.scrollDOM.scrollLeft = session.scrollLeft; } });
    }
    return () => {
      const saved = snapshot();
      if (saved) snapshotRef.current?.(saved);
      const upload = uploadRef.current;
      uploadRef.current = null;
      upload?.controller.abort();
      view.destroy();
      viewRef.current = null;
    };
    // CodeMirror owns its lifecycle; document changes are synchronized below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: readOnlyCompartment.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);

  // Apply external values before the browser can deliver another input event.
  // A delayed full-document replacement would reset CodeMirror's selection.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || editorSource(view.state.doc) === value) return;
    const upload = uploadRef.current;
    if (upload) {
      uploadRef.current = null;
      upload.controller.abort();
      setImageBusy(false);
      setImageStatus({ message: "文档已重新载入，已取消插入图片。请重试。", error: true });
    }
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
    });
  }, [value]);

  const run = (command: (view: EditorView) => boolean) => { if (viewRef.current && !readOnly) command(viewRef.current); };
  const runFromMenu = (command: (view: EditorView) => boolean) => {
    run(command);
    // The shared Select restores its own trigger first; return to the insertion.
    requestAnimationFrame(() => viewRef.current?.focus());
  };
  const toolbar = <div className="markdown-format-toolbar" role="toolbar" aria-label="Markdown 格式工具">
      <div className="markdown-tool-group markdown-style-tools"><Select density="compact" aria-label="段落格式" value="" disabled={readOnly} onChange={(event) => runFromMenu(blockFormat(event.target.value as BlockFormat))}>
        <option value="" disabled>段落</option><option value="paragraph">正文</option><option value="h1">一级标题</option><option value="h2">二级标题</option><option value="h3">三级标题</option>
      </Select></div>
      <div className="markdown-tool-group">
        {INLINE_FORMATS.map((item) => <IconButton key={item.id} label={item.label} title={`${item.label}（${item.key.replace("Mod-", "⌘ / Ctrl+")}）`} aria-pressed={tools.active.includes(item.id)} disabled={readOnly} onMouseDown={(event) => event.preventDefault()} onClick={() => run(inlineFormat(item.id))}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={item.icon} /></svg></IconButton>)}
      <HighlightPalette disabled={readOnly} color={selectedHighlight} onChoose={(color) => {
        if (color !== "clear") {
          setSelectedHighlight(color);
          viewRef.current?.dispatch({ effects: setHighlightColor.of(color) });
        }
        runFromMenu(applyHighlight(color));
      }} /></div>
      <div className="markdown-tool-group">
      <Select density="compact" aria-label="插入 Markdown" value="" disabled={readOnly} onChange={(event) => {
        const id = event.target.value;
        runFromMenu(["quote", "bullet", "ordered", "task"].includes(id) ? blockFormat(id as BlockFormat) : insertFormat(id as InsertFormat));
      }}><option value="" disabled>插入</option><option value="quote">引用</option><option value="bullet">项目列表</option><option value="ordered">编号列表</option><option value="task">待办清单</option><option value="codeblock">代码段落</option><option value="table">表格</option><option value="math">公式</option><option value="divider">分隔线</option></Select>
      {documentId && <>
        <input type="file" ref={picker} hidden accept="image/png,image/jpeg,image/webp"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) uploadImageRef.current(file);
          }} />
        <IconButton label="插入图片" title="插入图片，也可粘贴截图" disabled={readOnly || imageBusy}
          onMouseDown={(event) => event.preventDefault()} onClick={() => picker.current?.click()}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="1" /><path d="m21 16-5-5L5 21" />
          </svg>
        </IconButton>
      </>}</div>
      <div className="markdown-tool-group markdown-history-tools">
        <IconButton label="撤销" title="撤销（⌘ / Ctrl+Z）" disabled={readOnly || !tools.undo} onMouseDown={(event) => event.preventDefault()} onClick={() => run(undo)}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m8 4-5 5 5 5M3 9h11a6 6 0 0 1 0 12" /></svg></IconButton>
        <IconButton label="重做" title="重做（⌘ / Ctrl+Shift+Z）" disabled={readOnly || !tools.redo} onMouseDown={(event) => event.preventDefault()} onClick={() => run(redo)}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m16 4 5 5-5 5m5-5H10a6 6 0 0 0 0 12" /></svg></IconButton>
      </div>
    </div>;
  return <div className="markdown-editor">
    {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar}
    <div className="editor-image-status" role="status" aria-atomic="true" data-error={imageStatus?.error || undefined}>{imageStatus?.message}</div>
    <div className="markdown-editor-host" ref={hostRef} />
  </div>;
});
