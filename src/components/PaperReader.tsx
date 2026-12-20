import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { PaperBlock, PaperDocument, PaperPage } from "../../shared/types";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadPaperFontSize, savePaperFontSize, PAPER_FONT_SIZES } from "../reading-preferences";
import { paperTranslationMarkdown } from "../paper-translation";
import { api } from "../api";
import { runPaperExtraction, type PaperExtractionProgress } from "../paper-extraction";
import { Button, Select, Textarea } from "./ui/Controls";

import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

function labelForBlock(type: PaperBlock["type"]) {
  return ({ heading: "标题", paragraph: "段落", formula: "公式", table: "表格", figure: "图表", caption: "图注", reference: "参考文献" } as const)[type];
}

function paperFailureMessage(paper: PaperDocument) {
  switch (paper.errorCode) {
    case "PAPER_PAGE_IMAGES_REQUIRED":
      return "模型需要逐页图片，请点击重新处理。";
    case "PAPER_MODEL_NO_VISION":
      return "模型不支持 PDF 或图片。请在智能设置中更换支持图片的模型。";
    case "PAPER_PAGE_COUNT_REQUIRED":
      return "尚未获取页数，请点击重新处理。";
    case "PAPER_PAGE_OVERFLOW":
      return paper.errorMessage || "单页内容超过回答上限，无法继续处理。";
    case "PAPER_RESPONSE_TRUNCATED":
      return "整篇论文超过回答上限。重新处理会改用逐页图片。";
    case "PAPER_PDF_UNSUPPORTED":
      return "服务不接受整份 PDF。重新处理会改用逐页图片。";
    case "LLM_PROTOCOL_REJECTED":
    case "LLM_HTTP_ERROR":
      return "服务不接受 PDF 文件。请更换支持 PDF 的模型或服务。";
    default:
      return paper.errorMessage || "返回的分页内容有误，请重新处理。";
  }
}

function progressText(progress: PaperExtractionProgress) {
  const total = progress.total ? ` ${progress.done}/${progress.total}` : "";
  switch (progress.stage) {
    case "rendering": return `正在准备页面${total}，随后逐页发送`;
    case "extracting": return `正在生成译文${total}，分批保存`;
    default: return "正在确认论文发送方式…";
  }
}


const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.2;
// Both panes share the width the reader can give them, and neither is useful at
// a sliver of it.
const SPLIT_MIN = 0.2;
const SPLIT_MAX = 0.8;
// Mobile Safari silently drops a canvas above roughly this many backing pixels.
const MAX_CANVAS_PIXELS = 16_000_000;

function clampZoom(value: number) {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value * 10) / 10));
}

function PaperZoom({ zoom, onZoom }: { zoom: number; onZoom: (value: number) => void }) {
  return (
    <span className="paper-reader-zoom" role="group" aria-label="页面缩放">
      <Button type="button" onClick={() => onZoom(clampZoom(zoom - ZOOM_STEP))} disabled={zoom <= ZOOM_MIN} aria-label="缩小">-</Button>
      <span aria-live="polite">{Math.round(zoom * 100)}%</span>
      <Button type="button" onClick={() => onZoom(clampZoom(zoom + ZOOM_STEP))} disabled={zoom >= ZOOM_MAX} aria-label="放大">+</Button>
      <Button type="button" className="paper-reader-zoom-reset" onClick={() => onZoom(1)} disabled={zoom === 1} aria-label="重置大小">重置</Button>
    </span>
  );
}

function PaperCanvas({ paperId, pageNumber, zoom, onZoom }: { paperId: string; pageNumber: number; zoom: number; onZoom: (value: number) => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const textTask = useRef<{ cancel: () => void } | null>(null);
  const renderChain = useRef<Promise<void>>(Promise.resolve());
  const renderTask = useRef<{ cancel: () => void } | null>(null);
  const [document_, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  const [error, setError] = useState("");

  // Load the file once per paper. Parsing it inside the render effect would
  // re-fetch and re-parse a document that can be tens of megabytes on every
  // zoom step and every page change.
  useEffect(() => {
    let cancelled = false;
    let loadingTask: { destroy?: () => Promise<void> } | null = null;
    void (async () => {
      setError("");
      setDocument(null);
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const task = pdfjs.getDocument({ url: api.paperSourceUrl(paperId), withCredentials: true });
        loadingTask = task;
        const loaded = await task.promise;
        if (!cancelled) setDocument(loaded);
      } catch (cause) {
        if (!cancelled) setError((cause as Error).message || "无法显示原始 PDF");
      }
    })();
    return () => {
      cancelled = true;
      void loadingTask?.destroy?.();
    };
  }, [paperId]);

  // The reader drags the split, which changes this pane's width; the page is
  // re-fitted to whatever the pane currently has rather than staying at the
  // size it was first drawn with.
  useEffect(() => {
    const pane = scrollRef.current;
    if (!pane) return;
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]!.contentRect.width);
      setPaneWidth((current) => (Math.abs(current - width) > 2 ? width : current));
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!document_) return;
    let cancelled = false;
    // Renders are chained rather than started in parallel: pdf.js refuses a
    // second render on a canvas that is still drawing, and the pane's width
    // observer can fire while the previous page is still being rasterised.
    const run = renderChain.current
      .then(async () => {
        if (cancelled) return;
        const page = await document_.getPage(pageNumber);
        const canvas = canvasRef.current;
        if (cancelled || !canvas) return;
        delete canvas.dataset.renderedPage;
        setError("");
        const width = paneWidth || scrollRef.current?.clientWidth || 700;
        const base = page.getViewport({ scale: 1 });
        const fit = Math.max(.5, Math.min(2, (width - 2) / base.width));
        const viewport = page.getViewport({ scale: fit * zoom });
        // Keep the backing store inside the canvas budget browsers enforce; past
        // it the render silently produces a blank page.
        const requested = window.devicePixelRatio || 1;
        const backing = Math.max(1, Math.min(requested, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))));
        canvas.width = Math.ceil(viewport.width * backing);
        canvas.height = Math.ceil(viewport.height * backing);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        const task = page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport, transform: backing === 1 ? undefined : [backing, 0, 0, backing, 0, 0] });
        renderTask.current = task;
        await task.promise;
        if (cancelled || !textRef.current) return;
        const { TextLayer } = await import("pdfjs-dist");
        if (cancelled || !textRef.current) return;
        const container = textRef.current;
        container.replaceChildren();
        container.style.setProperty("--total-scale-factor", String(viewport.scale));
        const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport });
        textTask.current = layer;
        await layer.render();
        if (!cancelled) canvas.dataset.renderedPage = String(pageNumber);
      })
      .catch((cause: unknown) => {
        // A render cancelled by the next zoom, page, or resize is expected.
        if (cancelled || (cause as { name?: string } | null)?.name === "RenderingCancelledException") return;
        setError(cause instanceof Error ? cause.message : "无法显示原始 PDF");
      });
    renderChain.current = run;
    return () => {
      cancelled = true;
      renderTask.current?.cancel();
      textTask.current?.cancel();
      textRef.current?.replaceChildren();
    };
  }, [document_, pageNumber, zoom, paneWidth]);

  return (
    <div className="paper-reader-pdf-page">
      <div className="paper-reader-page-label"><span>原文 · 第 {pageNumber} 页</span><PaperZoom zoom={zoom} onZoom={onZoom} /></div>
      <div className="paper-reader-pdf-scroll" ref={scrollRef} role="region" aria-label="原文" tabIndex={0}>
        {error && <div className="paper-reader-pdf-error" role="alert">{error}</div>}
        <div className="paper-reader-page-surface" data-reader-page={pageNumber}><canvas ref={canvasRef} aria-label={`原始 PDF 第 ${pageNumber} 页`} /><div className="paper-text-layer" ref={textRef} aria-label={`原始 PDF 第 ${pageNumber} 页文字`} /></div>
      </div>
    </div>
  );
}

export function PaperReader({ paperId, title, autoStart, readOnly: previewOnly, onClose, onRevisionChange, onDirtyChange, onCreateArticle }: { paperId: string; title?: string; autoStart?: boolean; readOnly?: boolean; onClose: () => void; onRevisionChange: (paperId: string, revision: number, status: PaperDocument["status"], title?: string) => void; onDirtyChange?: (dirty: boolean) => void; onCreateArticle: (title: string, markdown: string) => Promise<boolean> }) {
  const [paper, setPaper] = useState<PaperDocument | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [draftBlocks, setDraftBlocks] = useState<PaperBlock[]>([]);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [progress, setProgress] = useState<PaperExtractionProgress | null>(null);
  const [zoom, setZoom] = useState(1);
  const [translationFontSize, setTranslationFontSize] = useState(loadPaperFontSize);
  const [creatingArticle, setCreatingArticle] = useState(false);
  const creatingArticleRef = useRef(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [dragging, setDragging] = useState(false);
  const loadSequence = useRef(0);
  const driving = useRef(false);
  const resumed = useRef<string | null>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startRatio: number; usable: number } | null>(null);
  useEffect(() => {
    const reveal = (event: Event) => {
      const { documentId, pageNumber: requested } = (event as CustomEvent<{ documentId: string; pageNumber: number }>).detail;
      if (documentId !== paperId || !paper || editing || !Number.isSafeInteger(requested) || requested < 1 || requested > (paper.pageCount || paper.pages.length || 1)) return;
      event.preventDefault(); setPageNumber(requested);
    };
    window.addEventListener("zhiye:reveal-paper-page", reveal);
    return () => window.removeEventListener("zhiye:reveal-paper-page", reveal);
  }, [paperId, paper, editing]);

  const clampSplit = (value: number) => Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, value));

  // The move and release listeners live on the window for the duration of the
  // drag. Listening on the divider itself would lose the pointer as soon as it
  // moved faster than the divider, and pointer capture is not reliable across
  // every input source.
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      // A pointerup the page never saw — a context menu, another window taking
      // focus — would otherwise leave the divider following a button-less mouse.
      if (event.buttons === 0) {
        release();
        return;
      }
      setSplitRatio(clampSplit(drag.startRatio + (event.clientX - drag.startX) / drag.usable));
    };
    const release = () => {
      dragRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, [dragging]);

  const startSplitDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const container = columnsRef.current;
    // Below 760px the panes stack and there is nothing to divide. A second
    // pointer during a drag is ignored rather than fighting the first.
    if (!container || dragRef.current || !window.matchMedia("(min-width: 761px)").matches) return;
    const styles = window.getComputedStyle(container);
    // The split percentage resolves against the container's content box, so the
    // divider stays under the pointer without discounting its own width.
    const usable = container.clientWidth - Number.parseFloat(styles.paddingLeft) - Number.parseFloat(styles.paddingRight);
    if (usable <= 0) return;
    event.preventDefault();
    dragRef.current = { startX: event.clientX, startRatio: splitRatio, usable };
    setDragging(true);
  };

  const resizeSplit = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setSplitRatio((value) => clampSplit(value + (event.key === "ArrowLeft" ? -0.03 : 0.03)));
  };

  const load = async (signal?: AbortSignal) => {
    const sequence = ++loadSequence.current;
    try {
      const next = await api.getPaper(paperId, signal);
      if (signal?.aborted || sequence !== loadSequence.current) return;
      setPaper(next);
      onRevisionChange(paperId, next.revision, next.status, next.title);
      if (next.pages.length && pageNumber > next.pages.length) setPageNumber(next.pages.length);
      setError("");
    } catch (cause) {
      if ((cause as Error).name !== "AbortError") setError((cause as Error).message);
    }
  };

  // Everything the extraction needs beyond the saved PDF — the page images —
  // only exists in this browser, so this component drives the run and the
  // batches rather than waiting on a server-side worker.
  const drive = useCallback(async () => {
    if (driving.current) return;
    driving.current = true;
    setError("");
    try {
      await runPaperExtraction(paperId, { onProgress: setProgress });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "论文处理失败");
    } finally {
      await load();
      driving.current = false;
      setProgress(null);
    }
  }, [paperId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [paperId]);

  const readOnly = Boolean(previewOnly || paper?.deletedAt);
  useEffect(() => {
    if (readOnly || !paper || (paper.status !== "queued" && paper.status !== "extracting")) return;
    const timer = window.setInterval(() => void load(), 2_000);
    return () => window.clearInterval(timer);
  }, [paper?.status, paperId, readOnly]);

  useEffect(() => {
    if (!readOnly && autoStart && paper && paper.status === "queued") void drive();
  }, [autoStart, paper?.status, drive, readOnly]);

  // An image extraction left mid-flight by a closed tab has no driver. Only
  // resume when the plan says images: a PDF run in flight is already working.
  useEffect(() => {
    if (readOnly || !paper || paper.status !== "extracting" || driving.current || resumed.current === paper.id) return;
    resumed.current = paper.id;
    void (async () => {
      try {
        const plan = await api.planPaperExtraction(paper.id);
        if (plan.contentMode === "image") await drive();
      } catch {
        // The poller keeps showing the paper state; the user can retry.
      }
    })();
  }, [paper?.status, paper?.id, drive, readOnly]);

  const page = useMemo<PaperPage | null>(() => paper?.pages.find((item) => item.pageNumber === pageNumber) ?? null, [paper, pageNumber]);

  const translationDirty = editing && Boolean(page) && draftBlocks.some((block, index) => block.translation !== page?.translationBlocks[index]?.translation);
  useEffect(() => { onDirtyChange?.(translationDirty); }, [onDirtyChange, translationDirty]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  useEffect(() => {
    if (!page || editing) return;
    setDraftBlocks(page.translationBlocks.map((block) => ({ ...block, assetIds: [...block.assetIds] })));
  }, [page?.paperId, page?.pageNumber, page?.revision, editing]);

  const save = async () => {
    if (!page) return;
    setSaving(true);
    setError("");
    try {
      const updated = await api.updatePaperPage(paperId, page.pageNumber, page.revision, draftBlocks);
      const nextPaper = paper ? { ...paper, pages: paper.pages.map((value) => value.pageNumber === updated.pageNumber ? updated : value), revision: updated.documentRevision, updatedAt: new Date().toISOString() } : null;
      setPaper(nextPaper);
      if (nextPaper) onRevisionChange(paperId, nextPaper.revision, nextPaper.status);
      setEditing(false);
      setNotice("本页译文已保存。");
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setSaving(false); }
  };

  const createTranslationArticle = async () => {
    if (creatingArticleRef.current || editing) return;
    creatingArticleRef.current = true;
    setCreatingArticle(true);
    setError("");
    try {
      const latest = await api.getPaper(paperId);
      const markdown = paperTranslationMarkdown(latest);
      const articleTitle = `${title || latest.title || "未命名论文"}（中文对照）`;
      await onCreateArticle(articleTitle, `# ${articleTitle}\n\n${markdown}\n`);
    } catch (cause) { setError((cause as Error).message); }
    finally { creatingArticleRef.current = false; setCreatingArticle(false); }
  };

  if (error && !paper) return <section className="paper-reader paper-reader-state" aria-label="论文阅读"><Button type="button" className="paper-reader-back" onClick={onClose}>← 返回列表</Button><div role="alert"><strong>无法打开论文</strong><p>{error}</p></div></section>;
  if (!paper) return <section className="paper-reader paper-reader-state" aria-label="论文阅读"><strong>正在打开论文…</strong></section>;

  const pages = paper.pageCount || paper.pages.length || 1;
  const processing = Boolean(progress) || paper.status === "queued" || paper.status === "extracting";
  return (
    <section className="paper-reader" aria-label="论文阅读" data-paper-id={paperId}>
      {!previewOnly && <header className="paper-reader-header">
        <Button type="button" className="paper-reader-back" onClick={onClose}>← 返回列表</Button>
        <div><h1>{title || paper.title || "未命名论文"}</h1><p>{[paper.author, paper.sourceUrl.startsWith("zhiye://") ? "本地 PDF" : paper.sourceUrl].filter(Boolean).join(" · ")}</p></div>
        <div className="paper-reader-actions">{readOnly && <span className="paper-reader-type">只读</span>}{editing ? <><Button density="compact" disabled={saving} onClick={() => { setEditing(false); if (page) setDraftBlocks(page.translationBlocks); }}>取消</Button><Button density="compact" variant="primary" onClick={() => void save()} disabled={saving}>{saving ? "保存中…" : "保存本页"}</Button></> : <Button density="compact" variant="primary" onClick={() => setEditing(true)} disabled={!page || processing || readOnly || creatingArticle}>编辑译文</Button>}</div>
      </header>}

      {error && <div className="paper-reader-notice is-error" role="alert">{error}</div>}
      {notice && <div className="paper-reader-notice" role="status">{notice}<Button type="button" aria-label="关闭提示" onClick={() => setNotice("")}>×</Button></div>}

      {processing ? <div className="paper-reader-processing" role="status"><h2>{paper.status === "queued" && !progress ? "等待处理" : "正在生成中文对照"}</h2><p>{progress ? progressText(progress) : "原始 PDF 已保存；模型会按页生成原文段落、中文译文和图表说明。"}</p>{progress && progress.total > 0 && <div className="paper-reader-progress" role="progressbar" aria-label="中文对照生成进度" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}><span style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /></div>}{!readOnly && paper.status === "queued" && !progress && <Button variant="primary" onClick={() => void drive()}>开始处理</Button>}</div> : paper.status === "failed" ? <div className="paper-reader-processing is-error" role="alert"><h2>处理失败</h2><p>{paperFailureMessage(paper)}</p>{!readOnly && <Button onClick={() => void drive()}>重新处理</Button>}</div> : (
        <div className="paper-reader-body">
          <aside className="paper-reader-pages" aria-label="论文页码">{Array.from({ length: pages }, (_, index) => { const number = index + 1; return <Button key={number} type="button" className={number === pageNumber ? "is-active" : ""} aria-current={number === pageNumber ? "page" : undefined} disabled={editing} onClick={() => setPageNumber(number)}>{String(number).padStart(2, "0")}</Button>; })}</aside>
          <div className="paper-reader-stage">
            <div className="paper-reader-page-toolbar"><strong>第 {pageNumber} 页 / {pages}</strong><span>{page ? `${page.originalBlocks.length} 个原文段落 · ${page.translationBlocks.length} 个译文段落` : "本页译文尚未生成"}</span><div><label className="paper-reader-font-size">中文字号<Select density="compact" aria-label="中文字号" value={translationFontSize} onChange={(event) => { const size = Number(event.target.value); setTranslationFontSize(size); if (!savePaperFontSize(size)) setNotice("字号已生效，但未保存。刷新后会恢复上次设置。"); }}>{PAPER_FONT_SIZES.map((size) => <option key={size} value={size}>{size} px</option>)}</Select></label><Button type="button" disabled={editing || creatingArticle || readOnly} onClick={() => void createTranslationArticle()}>{creatingArticle ? "正在整理…" : "整理为文章"}</Button><span className="paper-reader-pagination"><Button type="button" onClick={() => setPageNumber((value) => Math.max(1, value - 1))} disabled={pageNumber === 1 || editing}>上一页</Button><Button type="button" onClick={() => setPageNumber((value) => Math.min(pages, value + 1))} disabled={pageNumber === pages || editing}>下一页</Button></span></div></div>
            <div
              className={`paper-reader-columns${dragging ? " is-dragging" : ""}`}
              ref={columnsRef}
              style={{ "--paper-split": `${Math.round(splitRatio * 100)}%` } as CSSProperties}
            >
              <PaperCanvas paperId={paper.id} pageNumber={pageNumber} zoom={zoom} onZoom={setZoom} />
              <div
                className="paper-reader-split"
                role="separator"
                aria-orientation="vertical"
                aria-label="调整原文与译文的宽度"
                aria-valuenow={Math.round(splitRatio * 100)}
                aria-valuemin={Math.round(SPLIT_MIN * 100)}
                aria-valuemax={Math.round(SPLIT_MAX * 100)}
                tabIndex={0}
                onPointerDown={startSplitDrag}
                onKeyDown={resizeSplit}
              />
              <article data-reader-page={pageNumber} className="paper-reader-translation" style={{ "--paper-translation-font-size": `${translationFontSize}px` } as CSSProperties}>
                <div className="paper-reader-page-label"><span>中文对照 · 第 {pageNumber} 页</span></div>
                <div className="paper-reader-translation-scroll" role="region" aria-label="译文" tabIndex={0}>{page ? <div className="paper-reader-blocks">{draftBlocks.map((block, index) => editing ? <label key={block.id} className="paper-reader-block paper-reader-block--edit"><span>{labelForBlock(block.type)} · {index + 1}</span><Textarea disabled={saving} value={block.translation} onChange={(event) => setDraftBlocks((current) => current.map((value) => value.id === block.id ? { ...value, translation: event.target.value } : value))} rows={Math.max(2, Math.min(8, Math.ceil(block.translation.length / 36)))} /></label> : <section key={block.id} data-reader-block={block.id} className="paper-reader-block"><span aria-hidden="true">{labelForBlock(block.type)}</span><p>{block.translation || "（此块暂无译文）"}</p></section>)}</div> : <p className="paper-reader-empty">本页尚未生成译文。</p>}</div>
              </article>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
