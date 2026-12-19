import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { READER_SELECTION_MAX_CHARS, type ReaderSelection } from "../../../shared/reader-tools";
import { Button, IconButton, Textarea } from "../../components/ui/Controls";
import { useToast } from "../../components/ui/Feedback";
import { Modal } from "../../components/ui/Modal";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";
import { readerTools } from "../../reader-tools/runtime";

type Props = {
  selection: ReaderSelection | null;
  title: string;
  tools: ReturnType<typeof readerTools.getSnapshot>["tools"];
  dismiss: () => void;
  notify: (message: string) => void;
  save: (selection: ReaderSelection, note?: string) => Promise<void>;
};

function placeToolbar(bar: HTMLElement, selection: ReaderSelection) {
  const gap = 10, inset = 8;
  const { width, height } = bar.getBoundingClientRect();
  const editor = selection.anchor.source === "editor";
  const native = window.getSelection();
  const range = !editor && native?.rangeCount && !native.isCollapsed ? native.getRangeAt(0) : null;
  const rect = range?.getBoundingClientRect() ?? selection.rect;
  const pane = native?.anchorNode?.parentElement?.closest(".preview-pane, .cm-scroller, .paper-reader-pdf-scroll, .paper-reader-translation-scroll")?.getBoundingClientRect();
  const above = rect.top - height - gap;
  const below = rect.top + rect.height + gap;
  const topEdge = Math.max(0, pane?.top ?? 0) + inset;
  const bottomEdge = Math.min(innerHeight, pane?.bottom ?? innerHeight) - inset;
  // CodeMirror already puts its formatting controls above the selected text.
  const fitsBelow = below + height <= bottomEdge;
  const onTop = above >= topEdge && (!editor || !fitsBelow);
  const top = Math.max(topEdge, Math.min(onTop ? above : below, bottomEdge - height));
  // The bounding box of a multiline selection may include white space on either end.
  const lines = Array.from(range?.getClientRects() ?? []).filter(line => line.width > 0 && line.height > 0);
  const line = (onTop ? lines[0] : lines.at(-1)) ?? rect;
  const target = line.left + line.width / 2;
  const fitsPane = pane && pane.width >= width + 2 * inset;
  const leftEdge = fitsPane ? Math.max(inset, pane.left + inset) : inset;
  const rightEdge = Math.min(document.documentElement.clientWidth, fitsPane ? pane.right : Infinity) - inset;
  const left = Math.max(leftEdge, Math.min(target - width / 2, rightEdge - width));
  bar.style.left = left + "px";
  bar.style.top = top + "px";
  bar.style.setProperty("--pointer-x", Math.max(15, Math.min(width - 15, target - left)) + "px");
  bar.dataset.side = onTop ? "above" : "below";
  bar.toggleAttribute("data-near-top", top < innerHeight / 2);
}

function SelectionToolbar({ selection, tools, title, dismiss, notify, write, save }: Omit<Props, "selection"> & {
  selection: ReaderSelection; write: () => void;
}) {
  const toast = useToast();
  const bar = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const { quote, pageNumber } = selection.anchor;
  const query = quote.trim().replace(/\s+/gu, " ");
  const tooLong = quote.length > READER_SELECTION_MAX_CHARS;

  useLayoutEffect(() => {
    const element = bar.current!;
    const position = () => placeToolbar(element, selection);
    position();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", position);
    return () => { observer.disconnect(); window.removeEventListener("resize", position); };
  }, [selection, more]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      const element = bar.current!;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (more) switchRow(false, true);
        else dismiss();
      } else if (event.key === "Tab" && !event.shiftKey &&
        (event.target === document.body || (event.target instanceof Element && event.target.closest(".reader-main")))) {
        event.preventDefault();
        element.querySelector("button")?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [more, dismiss]);

  function switchRow(next: boolean, focus: boolean) {
    setMore(next);
    if (focus) requestAnimationFrame(() => {
      const buttons = bar.current?.querySelectorAll("button");
      if (buttons?.length) buttons[next ? 0 : buttons.length - 1].focus({ preventScroll: true });
    });
  }

  async function copy(cite = false) {
    const source = title + (pageNumber ? ` · 第 ${pageNumber} 页` : "");
    const text = cite ? `> ${quote.replace(/\r?\n/g, "\n> ")}\n>\n> ——《${source}》` : quote;
    try {
      await navigator.clipboard.writeText(text);
      notify(cite ? "引用已复制。" : "已复制。");
      dismiss();
    } catch { toast.error("无法访问剪贴板，请使用系统复制。"); }
  }

  const excerpt = async () => {
    if (busy) return;
    setBusy(true);
    try { await save(selection); dismiss(); }
    catch (cause) { toast.error((cause as Error).message); }
    finally { setBusy(false); }
  };
  const openTool = (id: string) => { dismiss(); readerTools.open(id); };
  const limitHint = tooLong ? `请将选区缩短至 ${READER_SELECTION_MAX_CHARS} 字符以内` : undefined;

  return <div ref={bar} role="toolbar" aria-label="选区操作" className="ink-selection-bar"
    onPointerDown={event => event.preventDefault()}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
        (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus({ preventScroll: true });
    }}>
    {more ? <>
      <IconButton label="返回选区操作" onClick={event => switchRow(false, event.detail === 0)}><WorkspaceIcon name="chevron" size={15} /></IconButton>
      <i aria-hidden="true" />
      <Button onClick={() => void copy(true)}><WorkspaceIcon name="quote" size={15} />复制为引用</Button>
      <Button onClick={() => { dismiss(); readerTools.search(query.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "")); }}>
        <WorkspaceIcon name="search" size={15} />{query.length > 200 ? "查找前 200 字" : "库内查找"}
      </Button>
      {Object.entries(tools).filter(([id]) => id !== "translation").map(([id, entry]) =>
        <Button key={id} onClick={() => openTool(id)}>{entry.module.selectionAction.title}</Button>)}
    </> : <>
      <Button onClick={() => void copy()}><WorkspaceIcon name="copy" size={15} />复制</Button>
      <i aria-hidden="true" />
      <Button aria-label="保存摘录" disabled={busy || tooLong} title={limitHint} onClick={excerpt}>
        <WorkspaceIcon name="bookmark" size={15} />摘录
      </Button>
      <Button aria-label="写笔记" aria-haspopup="dialog" disabled={busy || tooLong} title={limitHint} onClick={write}>
        <WorkspaceIcon name="edit" size={15} />笔记
      </Button>
      {tools.translation && <Button aria-haspopup="dialog" disabled={tooLong} title={limitHint} onClick={() => openTool("translation")}>
        <WorkspaceIcon name="languages" size={16} />翻译
      </Button>}
      <i aria-hidden="true" />
      <IconButton label="更多选区操作" onClick={event => switchRow(true, event.detail === 0)}><WorkspaceIcon name="more" size={17} /></IconButton>
    </>}
  </div>;
}

function NoteComposer({ selection, close, save }: { selection: ReaderSelection; close: () => void; save: Props["save"] }) {
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (saving || !note.trim()) return;
    setSaving(true);
    try { await save(selection, note.trim()); close(); }
    catch (cause) { setError((cause as Error).message); setSaving(false); }
  };
  return <Modal open className="ink-selection-note" title="写笔记" onClose={close} dismissible={!saving}>
    <blockquote>{selection.anchor.quote}</blockquote>
    <Textarea autoFocus aria-label="笔记" placeholder="写下你的想法…" rows={4} maxLength={4000} value={note}
      disabled={saving} onChange={event => setNote(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault(); void submit();
        }
      }} />
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="ink-note-actions">
      <Button variant="ghost" disabled={saving} onClick={close}>取消</Button>
      <Button variant="primary" aria-keyshortcuts="Meta+Enter Control+Enter" disabled={!note.trim() || saving} onClick={submit}>
        {saving ? "保存中…" : "保存笔记"}
      </Button>
    </div>
  </Modal>;
}

export function PaperSelection(props: Props) {
  const [writing, setWriting] = useState<ReaderSelection | null>(null);
  if (writing) return <NoteComposer selection={writing} save={props.save} close={() => setWriting(null)} />;
  const { selection } = props;
  return selection && <SelectionToolbar {...props} selection={selection} write={() => {
    props.dismiss();
    setWriting(selection);
  }} />;
}
