import { loadEditorMode, saveEditorMode, useReaderEditorPosition, type EditorMode } from "./reader-editor-position";
import { useMarkdownAnalysis, type MarkdownAnalysis } from "./use-markdown-analysis";
import type { Processor } from "unified";
import { BrandMark } from "./components/BrandMark";
import { DocumentHistory } from "./reader-tools/DocumentHistory";
import { loadSidebarPreferences, saveSidebarPreferences } from "./reader-tools/sidebar-preferences";
import { useReadingHistory } from "./themes/paper-ink/useReadingHistory";
import { interfaceThemes, useInterfaceTheme } from "./themes/registry";
import { HomeShelf, type HomeViewState } from "./components/HomeShelf";
import { HomeShelfCache } from "./home-cache";
import {
  createElement,
  createContext,
  useContext,
  useDeferredValue,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { lazy, Suspense } from "react";
import { SegmentedControl } from "./components/ui/SegmentedControl";
import { FilePicker } from "./components/ui/Uploads";
import type { ChangeEvent, FormEvent, KeyboardEvent, ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkBold } from "./markdown-cjk-bold";
import { remarkHighlight } from "./markdown-highlight";
import { invoke } from "@tauri-apps/api/core";
import type {
  BatchDocumentAction,
  CaptureHistoryItem,
  CaptureQueueStatus,
  CaptureStatus,
  DocumentAsset,
  DocumentDraft,
  DocumentFilters,
  StartupStatus,
  DocumentRevision,
  DocumentSummary,
  DerivedResultType,
  ImportApplyResult,
  ImportKind,
  ImportPreview,
  ImportStrategy,
  KnowledgeCollection,
  KnowledgeDocument,
  KnowledgeFolder,
  KnowledgeTag,
  OnboardingState,
  PaperDocument,
  ReextractionPreview,
} from "../shared/types";
import { api, ApiRequestError, currentDataEpoch, DATA_SCOPE_INVALIDATED_EVENT } from "./api";
import type { DocumentPatch, TweetVideoJobState } from "./api";
import { normalizeTweetUrl } from "../shared/tweet-video";
import { CachedImage } from "./components/ImageViewer";
import { WorkspaceSettings } from "./components/WorkspaceSettings";
import { CollaborationEntry } from "./collaboration/CollaborationEntry";
import { LatexFormula } from "./components/LatexFormula";
import { DEFAULT_LATEX_PREFERENCE, loadLatexPreference, saveLatexPreference, type LatexPreference } from "./math-preference";
import { MermaidDiagram } from "./components/MermaidDiagram";
import { loadRenderMermaid, saveRenderMermaid } from "./mermaid-preference";
import { TweetVideoPlayer } from "./components/TweetVideoPlayer";
import { MarkdownUpload } from "./components/MarkdownUpload";
import { loadReadingText, loadReadingMargin, loadRestoreReadingPosition, saveReadingText, type ReadingTextSettings } from "./reading-preferences";
import { AppUpdater } from "./components/AppUpdater";
import { BrowserExtension } from "./components/BrowserExtension";
import { DataSafety } from "./components/DataSafety";
import { Diagnostics } from "./components/Diagnostics";
import { DerivedKnowledge, type DerivedMode } from "./components/DerivedKnowledge";
import { DocumentOutline } from "./components/DocumentOutline";
import { ReaderSidebar } from "./reader-tools/ReaderSidebar";
import { ReadingProgress } from "./study/ReadingProgress";
import { revealReaderAnchor } from "./reader-tools/selection";
import type { SourceAnchor } from "../shared/reader-tools";
import { useReaderContext } from "./reader-tools/useReaderContext";
import { readerTools } from "./reader-tools/runtime";
import { PaperLandscape } from "./themes/paper-ink/PaperLandscape";
import { MarkdownStyleSelect } from "./components/MarkdownStyleSelect";
import type { MarkdownEditorHandle, MarkdownEditorSession } from "./components/MarkdownEditor";
import { MarkdownSkeleton } from "./components/MarkdownSkeleton";
import { DocumentSessions, loadDocumentSessionLimit, saveDocumentSessionLimit } from "./document-sessions";
import { LibrarySearch } from "./components/LibrarySearch";
import { QuickActions } from "./components/QuickActions";
import { Onboarding } from "./components/Onboarding";
import { PaperReader } from "./components/PaperReader";
import { DocumentDirectoryRow, LibraryDirectory, type MoveDocumentTarget } from "./components/LibraryDirectory";
const MarkdownEditor = lazy(() => import("./components/MarkdownEditor").then(module => ({ default: module.MarkdownEditor })));
const KnowledgeMap = lazy(() => import("./components/KnowledgeMap"));
const StudyWorkspace = lazy(() => import("./study/StudyWorkspace").then((module) => ({default:module.StudyWorkspace})));
import { DocumentTabs, type OpenDocumentTab } from "./components/DocumentTabs";
import { ThemeToggle } from "./components/ThemeToggle";
import { WorkspaceIcon } from "./components/ui/WorkspaceIcon";
import { Button, IconButton, Select, Checkbox, Input, Textarea } from "./components/ui/Controls";
import { useDialogs, useToast } from "./components/ui/Feedback";
import { Modal } from "./components/ui/Modal";
import { userErrorFrom, userErrorMessage } from "./error-messages";
import { assetHashFromUri, markdownUrlTransform } from "./markdown-url";

declare const __APP_VERSION__: string;

// Event handlers keep their identity for memoized workspace panels while always
// using the state from the latest committed render.
function useStableCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
  const ref = useRef(callback);
  useLayoutEffect(() => { ref.current = callback; });
  return useCallback((...args: Args) => ref.current(...args), []);
}

type SaveState = "idle" | "saving" | "saved" | "error" | "conflict";
type LibraryView = "all" | "favorites" | "trash" | "paper";
type SearchScope = "all" | "title" | "body" | "source";
type SortOrder = "updated" | "created" | "title";

interface Draft {
  title: string;
  markdown: string;
  tags: string[];
}

interface DocumentSession {
  epoch: string | null;
  document: KnowledgeDocument;
  draft: Draft;
  mode: EditorMode;
  editing: boolean;
  longPreview: boolean;
  editor?: MarkdownEditorSession;
  analysis?: { source: string; data: MarkdownAnalysis | null };
  scrolls: Record<string, number>;
  conflict: KnowledgeDocument | null;
  error: string;
  phase: SaveState;
  saving?: Promise<void>;
}

const sessionPanes = [".reader-main", ".cloud-reader", ".cloud-article-body", ".editor-grid > .preview-pane"];
function captureSessionScrolls(root: HTMLElement | null): Record<string, number> {
  return Object.fromEntries(sessionPanes.flatMap(selector => {
    const pane = root?.querySelector<HTMLElement>(selector);
    return pane ? [[selector, pane.scrollTop]] : [];
  }));
}

interface SourceMetadataDraft {
  author: string;
  publishedDate: string;
  sourceNote: string;
}

interface OrganizationConflict {
  server: KnowledgeDocument;
  patch: Omit<DocumentPatch, "revision">;
  successMessage: string;
  rebase?: (server: KnowledgeDocument) => Omit<DocumentPatch, "revision">;
}

interface RemoteDraftConflict {
  remote: DocumentDraft | null;
}

interface ImportDuplicatePrompt {
  document: DocumentSummary;
  kind: "source" | "resolved";
  url: string;
}

type ExternalIntent =
  | { kind: "capture"; url: string }
  | { kind: "markdown" | "bookmarks" | "bundle"; token: string; name: string }
  | { kind: "error"; message: string };

interface ExternalTextFile {
  name: string;
  content: string;
}

interface NavigationGuard {
  generation: number;
  selectedId: string | null;
  dirty: { documentId: string; draft: Draft } | null;
  metadata: { documentId: string; draft: SourceMetadataDraft } | null;
}

const ACTIVE_STATUSES = new Set<CaptureStatus>(["queued", "fetching", "extracting"]);
const EMPTY_DOCUMENT_ASSETS: DocumentAsset[] = [];
const STATUS_LABEL: Record<CaptureStatus, string> = {
  queued: "等待收取",
  fetching: "正在读取网页…",
  extracting: "正在整理正文…",
  ready: "可以阅读",
  failed: "收取失败",
};

const IMPORT_PREVIEW_LABEL = { valid: "可导入", duplicate: "重复", invalid: "无效" } as const;
const IMPORT_RESULT_LABEL = { created: "已新增", updated: "已更新", skipped: "已跳过", conflict: "有冲突", failed: "失败" } as const;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
const MAX_MARKDOWN_FILES = 100;

function importFileLimitError(kind: ImportKind, files: File[]) {
  if (kind === "markdown" && files.length > MAX_MARKDOWN_FILES) return `最多选择 ${MAX_MARKDOWN_FILES} 个 Markdown 文件。`;
  const maxBytes = kind === "bundle" ? MAX_BUNDLE_BYTES : MAX_IMPORT_BYTES;
  if (kind !== "urls" && files.reduce((total, file) => total + file.size, 0) > maxBytes) {
    return kind === "bundle" ? "资料包不能超过 100 MiB。" : "导入文件合计不能超过 10 MiB。";
  }
  return "";
}

function acceptedImportFiles(kind: ImportKind, selected: File[]) {
  if (kind === "markdown") return selected.filter((file) => /\.(?:md|markdown)$/iu.test(file.name));
  if (kind === "bundle") return selected.filter((file) => /\.zip$/iu.test(file.name)).slice(0, 1);
  if (kind === "bookmarks") return selected.filter((file) => /\.html?$/iu.test(file.name)).slice(0, 1);
  return [];
}

function unsupportedImportFileMessage(kind: ImportKind) {
  if (kind === "bundle") return "请选择 .zip 格式的资料包。";
  if (kind === "bookmarks") return "请选择 bookmarks.html。";
  return "没有找到 Markdown 文件。";
}

function normalizeCaptureUrl(value: string) {
  const parsed = new URL(value.trim());
  if (!/^https?:$/u.test(parsed.protocol)) throw new Error("INVALID_URL");
  return parsed.href;
}

function draftOf(document: KnowledgeDocument): Draft {
  return { title: document.title, markdown: document.markdown, tags: document.tags };
}

function draftsEqual(a: Draft, b: Draft) {
  return a.title.trim() === b.title.trim() && a.markdown === b.markdown && a.tags.join("\0") === b.tags.join("\0");
}

function sourceMetadataOf(document: KnowledgeDocument): SourceMetadataDraft {
  return {
    author: document.author || "",
    publishedDate: document.publishedAt ? document.publishedAt.slice(0, 10) : "",
    sourceNote: document.sourceNote,
  };
}

function sourceMetadataEqual(a: SourceMetadataDraft, document: KnowledgeDocument) {
  const current = sourceMetadataOf(document);
  return (
    a.author.trim() === current.author.trim() &&
    a.publishedDate === current.publishedDate &&
    a.sourceNote === current.sourceNote
  );
}

function sourceMetadataPatch(value: SourceMetadataDraft, document: KnowledgeDocument) {
  const patch: Omit<DocumentPatch, "revision"> = {};
  const author = value.author.trim() || null;
  if (author !== document.author) patch.author = author;
  const currentPublishedDate = document.publishedAt ? document.publishedAt.slice(0, 10) : "";
  if (value.publishedDate !== currentPublishedDate) {
    patch.publishedAt = value.publishedDate || null;
  }
  if (value.sourceNote !== document.sourceNote) patch.sourceNote = value.sourceNote;
  return patch;
}

function formatDate(value: string) {
  try {
    return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "short", day: "numeric" }).format(
      new Date(value),
    );
  } catch {
    return value;
  }
}

function formatDateTime(value: string) {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return value;
  }
}

function sourceName(url: string) {
  try {
    const value = new URL(url);
    return value.protocol === "zhiye:" ? "本地文章" : value.hostname.replace(/^www\./, "");
  } catch {
    return "网页来源";
  }
}

function parseTags(value: string) {
  return [...new Set(value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))];
}

function Icon({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}

function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

function StatePanel({ kind, title, children }: { kind: "loading" | "empty" | "error"; title: string; children?: ReactNode }) {
  return (
    <div className={`state-panel state-${kind}`} role={kind === "error" ? "alert" : undefined}>
      <div className="state-glyph" aria-hidden="true">{kind === "loading" ? <Spinner /> : kind === "error" ? "!" : "◌"}</div>
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

function DocumentStatus({ status, favorite = false }: { status: CaptureStatus; favorite?: boolean }) {
  return <span className={`status status-${favorite && status === "ready" ? "favorite" : status}`}><i />{favorite && status === "ready" ? "已收藏" : STATUS_LABEL[status]}</span>;
}

function needsCapturePolling(document: Pick<DocumentSummary, "status" | "deletedAt">) {
  return ACTIVE_STATUSES.has(document.status) && !(document.deletedAt && document.status === "queued");
}

function resolveLink(href: string | undefined, sourceUrl: string) {
  if (!href) return undefined;
  if (href.startsWith("#") || href.startsWith("mailto:")) return href;
  try {
    const resolved = new URL(href, sourceUrl);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.href : undefined;
  } catch {
    return undefined;
  }
}

function assetSource(src: string | undefined, sourceUrl: string) {
  if (!src) return null;
  try {
    const resolved = new URL(src, sourceUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    resolved.hash = "";
    return resolved.href;
  } catch {
    return null;
  }
}

function ImagePlaceholder({ alt, children }: { alt?: string; children: string }) {
  const label = alt ? `图片“${alt}”` : "图片";
  return (
    <span className="external-image-note" role="img" aria-label={`${label}：${children}`}>
      <strong>{children}</strong>
      {alt && <small>{alt}</small>}
    </span>
  );
}

function OfflineImage({ asset, alt }: { asset?: DocumentAsset; alt?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [asset?.assetHash]);

  if (!asset) return <ImagePlaceholder alt={alt}>图片未离线保存，不会连接原站。</ImagePlaceholder>;
  if (asset.status === "queued" || asset.status === "fetching") {
    return <ImagePlaceholder alt={alt}>图片正在保存到本地。</ImagePlaceholder>;
  }
  if (asset.status === "failed") {
    return <ImagePlaceholder alt={alt}>{`图片离线保存失败：${userErrorMessage(asset.errorCode ?? "ASSET_CACHE_FAILED")}`}</ImagePlaceholder>;
  }
  if (!asset.assetHash || failed) {
    return <ImagePlaceholder alt={alt}>{failed ? "本地图片无法读取，不会回退到原站。" : "离线图片记录不完整。"}</ImagePlaceholder>;
  }
  return (
    <CachedImage key={asset.assetHash} src={api.assetUrl(asset.assetHash)} alt={alt} onError={() => setFailed(true)} />
  );
}

function CloudAssetImage({ asset, hash, alt }: { asset?: DocumentAsset; hash: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [hash]);
  if (asset) return <OfflineImage asset={asset} alt={alt} />;
  if (failed) return <ImagePlaceholder alt={alt}>图片暂不可用。</ImagePlaceholder>;
  return (
    <CachedImage key={hash} src={api.assetUrl(hash)} alt={alt} onError={() => setFailed(true)} />
  );
}

const PreviewAssets = createContext<{ sourceUrl: string; bySource: Map<string, DocumentAsset>; byHash: Map<string, DocumentAsset> } | null>(null);

function PreviewImage({ src, alt, "data-source-offset": offset }: { src?: string; alt?: string; "data-source-offset"?: number }) {
  const context = useContext(PreviewAssets)!;
  const assetHash = assetHashFromUri(src);
  if (assetHash && /^推文视频 [1-4]$/u.test(alt ?? "")) return <TweetVideoPlayer key={assetHash} hash={assetHash} label={alt!} />;
  const source = assetSource(src, context.sourceUrl);
  const image = assetHash ? <CloudAssetImage asset={context.byHash.get(assetHash)} hash={assetHash} alt={alt} />
    : source ? <OfflineImage asset={context.bySource.get(source)} alt={alt} />
    : <ImagePlaceholder alt={alt}>图片地址不可用。</ImagePlaceholder>;
  return offset === undefined ? image : <span data-source-offset={offset}>{image}</span>;
}

function PaneLabel({ children }: { children: ReactNode }) {
  return <div className="pane-label-overlay"><div className="pane-label">{children}</div></div>;
}

function markPaneScroll(event: import("react").UIEvent<HTMLDivElement>) {
  const target = event.target;
  if (!(target instanceof HTMLElement) || !target.matches(".cm-scroller, .preview-pane")) return;
  const pane = target.closest(".editor-pane, .preview-pane");
  const scrolled = target.scrollTop > 0;
  if (pane && pane.hasAttribute("data-scrolled") !== scrolled) pane.toggleAttribute("data-scrolled", scrolled);
}

const headingComponents = Object.fromEntries(["h1", "h2", "h3", "h4", "h5", "h6"].map(tag => [
  tag, ({ node, children, ...props }: { node?: { position?: { start: { offset?: number } } }; children?: ReactNode }) => {
    const first = Array.isArray(children) ? children[0] : children;
    const numbered = tag === "h2" && typeof first === "string" &&
      /^\s*(?:第[一二三四五六七八九十百零〇两\d]+[部章节篇卷]|[（(]?[一二三四五六七八九十百零〇两\d]+[）)、.．:：\s])/u.test(first);
    return createElement(tag, { ...props, "data-heading-offset": node?.position?.start.offset, "data-numbered": numbered || undefined }, children);
  },
])) as Components;

interface PreviewSourceNode {
  type: string;
  position?: { start: { offset?: number }; end?: { offset?: number } };
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: PreviewSourceNode[];
}

function previewSourcePositions({ annotateNavigation, annotateReading }: { annotateNavigation: boolean; annotateReading: boolean }) {
  // Keep a nonoverlapping sequence of rendered blocks. Lists, quotations and
  // tables contribute their paragraphs, items and rows, rather than a broad
  // container range that hides more precise block positions.
  function annotate(node: PreviewSourceNode): boolean {
    const hasBlockChildren = (node.children ?? []).map(annotate).some(Boolean);
    const from = node.position?.start.offset, to = node.position?.end?.offset;
    if (node.type !== "element" || from === undefined) return hasBlockChildren;
    if (annotateNavigation) node.properties = { ...node.properties, "data-source-offset": from };
    const isBlock = annotateReading && !hasBlockChildren && to !== undefined && to > from &&
      /^(?:h[1-6]|p|pre|li|tr|hr|blockquote)$/u.test(node.tagName ?? "");
    if (isBlock) node.properties = { ...node.properties, "data-reader-from": from, "data-reader-to": to };
    return Boolean(isBlock || hasBlockChildren);
  }
  return (node: PreviewSourceNode) => { annotate(node); };
}

const MermaidEnabled = createContext(false);
const WebSessionMode = createContext(false);
const LatexSettings = createContext(DEFAULT_LATEX_PREFERENCE);

const PreviewRenderContext = createContext<{ renderMermaid: boolean; latex: typeof DEFAULT_LATEX_PREFERENCE; sourceMarkdown: string; sourceUrl: string; onNavigateSource?: (offset: number, preview: string) => void }>({ renderMermaid: false, latex: DEFAULT_LATEX_PREFERENCE, sourceMarkdown: "", sourceUrl: "" });
const previewComponents: Components = {
    ...headingComponents,
    input: ({ node: _node, type: _type, ...props }) => <Checkbox {...props} aria-label={props.checked ? "已完成任务" : "未完成任务"} />,
    pre: function PreviewCodeBlock({ node, ...props }) {
      const { renderMermaid, latex, sourceMarkdown, onNavigateSource } = useContext(PreviewRenderContext);
      const fallback = <pre {...props} tabIndex={0} />;
      const child = node?.children.length === 1 ? node.children[0] : undefined;
      if (child?.type === "element" && child.tagName === "code" &&
          Array.isArray(child.properties.className) && child.properties.className.includes("math-display")) {
        const source = child.children.map(part => part.type === "text" ? part.value : "").join("").trimEnd();
        const position = node?.position;
        const literal = position ? sourceMarkdown.slice(position.start.offset, position.end.offset) : "$$\n" + source + "\n$$";
        return <LatexFormula source={source} literal={literal} display engine={latex.enabled ? latex.engine : null} offset={onNavigateSource ? position?.start.offset : undefined} readerFrom={typeof node?.properties["data-reader-from"] === "number" ? node.properties["data-reader-from"] : undefined} readerTo={typeof node?.properties["data-reader-to"] === "number" ? node.properties["data-reader-to"] : undefined} />;
      }
      if (!renderMermaid || child?.type !== "element" || child.tagName !== "code" ||
          !Array.isArray(child.properties.className) || !child.properties.className.includes("language-mermaid")) return fallback;
      const source = child.children.map(part => part.type === "text" ? part.value : "").join("").trimEnd();
      return source ? <MermaidDiagram source={source} fallback={fallback} offset={onNavigateSource ? node?.position?.start.offset : undefined}
        onNavigateSource={onNavigateSource ? offset => onNavigateSource(offset, sourceMarkdown) : undefined} readerFrom={typeof node?.properties["data-reader-from"] === "number" ? node.properties["data-reader-from"] : undefined} readerTo={typeof node?.properties["data-reader-to"] === "number" ? node.properties["data-reader-to"] : undefined} /> : fallback;
    },
    code: function PreviewCode({ node, ...props }) {
      const { latex, sourceMarkdown, onNavigateSource } = useContext(PreviewRenderContext);
      if (Array.isArray(node?.properties.className) && node.properties.className.includes("math-inline")) {
        const source = node.children.map(part => part.type === "text" ? part.value : "").join("");
        const position = node.position;
        const literal = position ? sourceMarkdown.slice(position.start.offset, position.end.offset) : "$" + source + "$";
        return <LatexFormula source={source} literal={literal} display={false} engine={latex.enabled ? latex.engine : null} offset={onNavigateSource ? position?.start.offset : undefined} />;
      }
      return <code {...props} />;
    },
    table: ({ node: _node, ...props }) => <table {...props} tabIndex={0} />,
    a: function PreviewLink({ node, href, children, ...props }) {
      const { sourceUrl } = useContext(PreviewRenderContext);
      if (node?.children.some((child) => child.type === "element" && child.tagName === "img")) return <span>{children}</span>;
      const safeHref = resolveLink(href, sourceUrl);
      if (!safeHref) return <span {...props}>{children}</span>;
      const external = !safeHref.startsWith("#");
      return <a {...props} href={safeHref} target={external ? "_blank" : undefined} rel={external ? "noreferrer noopener" : undefined}>{children}</a>;
    },
    img: PreviewImage,
};

const MarkdownMarkup = memo(function MarkdownMarkup({ source, annotate, readerPositions, parsed }: { source: string; annotate: boolean; readerPositions: boolean; parsed: (() => void) | null }) {
  return <ReactMarkdown urlTransform={markdownUrlTransform} rehypePlugins={annotate || readerPositions ? [[previewSourcePositions, { annotateNavigation: annotate, annotateReading: readerPositions }]] : []}
    remarkPlugins={[remarkGfm, remarkMath, remarkCjkBold, remarkHighlight, ...(parsed ? [parsed] : [])]}
    components={previewComponents}>{source}</ReactMarkdown>;
});

const MarkdownPreview = memo(function MarkdownPreview({ markdown, sourceUrl, assets = EMPTY_DOCUMENT_ASSETS, onNavigateSource, analysis }: { markdown: string; sourceUrl: string; assets?: DocumentAsset[]; analysis?: MarkdownAnalysis | null; onNavigateSource?: (offset: number, preview: string) => void }) {
  const webSessionMode = useContext(WebSessionMode);
  // CodeMirror represents every line break as one LF in its position space.
  const sourceMarkdown = useMemo(() => onNavigateSource || webSessionMode ? markdown.replace(/\r\n?/gu, "\n") : markdown, [markdown, onNavigateSource, webSessionMode]);
  const renderAnalysis = onNavigateSource ? analysis : null;
  const [recent, setRecent] = useState<{ source: string; analysis: typeof renderAnalysis }>();
  useEffect(() => { if (renderAnalysis !== undefined) setRecent({ source: sourceMarkdown, analysis: renderAnalysis }); }, [renderAnalysis, sourceMarkdown]);
  const displayAnalysis = renderAnalysis === undefined ? recent?.analysis : renderAnalysis;
  const displaySource = renderAnalysis === undefined ? recent?.source ?? sourceMarkdown : sourceMarkdown;
  const canNavigate = renderAnalysis !== undefined ? onNavigateSource : undefined;
  const parsedSource = useMemo(() => displayAnalysis ? function useParsedMarkdown(this: Processor) {
    // Keep ReactMarkdown's remark/rehype pipeline and URL sanitization. Clone so
    // its transforms cannot mutate the shared worker result or outline.
    this.parser = () => structuredClone(displayAnalysis.tree);
  } : null, [displayAnalysis]);
  const renderMermaid = useContext(MermaidEnabled);
  const latex = useContext(LatexSettings);
  const assetsBySource = useMemo(() => {
    const result = new Map<string, DocumentAsset>();
    for (const asset of assets) {
      const source = assetSource(asset.sourceUrl, sourceUrl);
      if (source) result.set(source, asset);
    }
    return result;
  }, [assets, sourceUrl]);

  const assetsByHash = useMemo(() => {
    const result = new Map<string, DocumentAsset>();
    for (const asset of assets) {
      if (asset.assetHash) result.set(asset.assetHash, asset);
    }
    return result;
  }, [assets]);

  const context = useMemo(() => ({ sourceUrl, bySource: assetsBySource, byHash: assetsByHash }), [sourceUrl, assetsBySource, assetsByHash]);
  const renderContext = useMemo(() => ({ renderMermaid, latex, sourceMarkdown: displaySource, sourceUrl, onNavigateSource: canNavigate }), [renderMermaid, latex, displaySource, sourceUrl, canNavigate]);
  return <PreviewAssets.Provider value={context}><PreviewRenderContext.Provider value={renderContext}><article className="markdown-preview" data-markdown-pending={renderAnalysis === undefined || undefined} onClick={canNavigate ? (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest("a, button, input, select, textarea, video, audio, [role=button]")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0 &&
        selection.getRangeAt(0).intersectsNode(event.currentTarget)) return;
    const source = target.closest<HTMLElement>("[data-source-offset]");
    if (!source || !event.currentTarget.contains(source)) return;
    const offset = Number(source.dataset.sourceOffset);
    if (Number.isInteger(offset) && offset >= 0 && offset <= sourceMarkdown.length) canNavigate(offset, sourceMarkdown);
  } : undefined}>
    {displayAnalysis === undefined ? webSessionMode ? <MarkdownSkeleton label="正在更新预览…" /> : <div role="status">正在更新预览…</div> : <MarkdownMarkup source={displaySource} annotate={Boolean(onNavigateSource)} readerPositions={webSessionMode} parsed={parsedSource} />}
  </article></PreviewRenderContext.Provider></PreviewAssets.Provider>;
});

function captureDuration(value: number | null) {
  if (value === null) return "未完成";
  if (value < 1000) return `${value} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

function CaptureHistoryPanel({
  document,
  blockedReason,
  onClose,
  onApply,
}: {
  document: KnowledgeDocument;
  blockedReason: string | null;
  onClose: () => void;
  onApply: (preview: ReextractionPreview, applyTitle: boolean, applyMarkdown: boolean) => Promise<void>;
}) {
  const [captures, setCaptures] = useState<CaptureHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reextracting, setReextracting] = useState("");
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState<ReextractionPreview | null>(null);
  const [applyTitle, setApplyTitle] = useState(false);
  const [applyMarkdown, setApplyMarkdown] = useState(false);
  const previewHeading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      setCaptures(await api.listCaptureHistory(document.id, signal));
    } catch (cause) {
      if ((cause as Error).name !== "AbortError") setError((cause as Error).message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [document.id, document.status]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const reextract = async (capture: CaptureHistoryItem) => {
    setReextracting(capture.id);
    setError("");
    setNotice("");
    try {
      const next = await api.reextractCapture(document.id, capture.id);
      setPreview(next);
      setApplyTitle(false);
      setApplyMarkdown(false);
      setNotice("已从本地 网页存档生成候选，尚未修改正文。");
      requestAnimationFrame(() => previewHeading.current?.focus());
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setReextracting("");
    }
  };

  const apply = async () => {
    if (!preview || (!applyTitle && !applyMarkdown)) return;
    setApplying(true);
    setError("");
    setNotice("");
    try {
      await onApply(preview, applyTitle, applyMarkdown);
      setPreview(null);
      setNotice("已确认替换，原修订仍保留在历史中。");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setApplying(false);
    }
  };

  const titleChanged = Boolean(preview && preview.before.title.trim() !== preview.after.title.trim());
  const markdownChanged = Boolean(preview && preview.before.markdown !== preview.after.markdown);

  return (
    <aside id="capture-history" className="revision-panel capture-history-panel" aria-label="收取记录">
      <header>
        <div><h3>收取记录</h3></div>
        <Button type="button" onClick={onClose} aria-label="关闭收取记录">×</Button>
      </header>

      {(error || notice) && <div className={`capture-ledger-message ${error ? "is-error" : "is-notice"}`} role={error ? "alert" : "status"}>{error || notice}</div>}

      {preview && (
        <section className="reextract-preview" aria-labelledby="reextract-title">
          <div className="reextract-head">
            <div><span className="eyebrow">LOCAL SNAPSHOT · {preview.extractorVersion}</span><h4 id="reextract-title" ref={previewHeading} tabIndex={-1}>整理预览</h4></div>
            <time dateTime={preview.createdAt}>{formatDateTime(preview.createdAt)}</time>
          </div>
          <div className="reextract-grid">
            <article><span>当前内容</span><strong>{preview.before.title || "未命名织片"}</strong><pre>{preview.before.markdown || "空白正文"}</pre></article>
            <article><span>整理结果</span><strong>{preview.after.title || "未命名织片"}</strong><pre>{preview.after.markdown || "空白正文"}</pre></article>
          </div>
          <fieldset disabled={applying || Boolean(blockedReason)}>
            <legend>只替换勾选的内容。</legend>
            <label><Checkbox checked={applyTitle} onChange={(event) => setApplyTitle(event.target.checked)} disabled={!titleChanged} />替换标题 {!titleChanged && <small>无变化</small>}</label>
            <label><Checkbox checked={applyMarkdown} onChange={(event) => setApplyMarkdown(event.target.checked)} disabled={!markdownChanged} />替换正文 {!markdownChanged && <small>无变化</small>}</label>
            <Button type="button" className="primary-button" onClick={() => void apply()} disabled={!applyTitle && !applyMarkdown}>{applying ? "采纳中…" : "确认替换"}</Button>
          </fieldset>
          {blockedReason && <p className="reextract-blocked" role="note">{blockedReason}</p>}
        </section>
      )}

      {loading ? <StatePanel kind="loading" title="正在读取收取记录…" /> : error && !captures.length ? <div className="capture-load-error"><StatePanel kind="error" title="无法读取收取记录">{error}</StatePanel><Button type="button" onClick={() => void load()}>重试</Button></div> : !captures.length ? <StatePanel kind="empty" title="暂无收取记录">网页开始读取后，每次尝试都会出现在这里。</StatePanel> : (
        <ol className="capture-ledger">
          {captures.map((capture) => {
            const source = resolveLink(capture.finalUrl || capture.requestUrl || undefined, document.sourceUrl);
            const snapshotLabel = capture.snapshotStored === "available" ? "网页存档可用" : capture.snapshotStored === "missing" ? "网页存档缺失" : "无网页存档";
            return (
              <li key={capture.id}>
                <div className="capture-ledger-main">
                  <div><DocumentStatus status={capture.status} /><time dateTime={capture.startedAt}>{formatDateTime(capture.startedAt)}</time></div>
                  <strong>{capture.mode === "browser" ? "浏览器读取" : capture.mode === "http" ? "直接读取" : "尚未读取"}</strong>
                  <p>{source ? <a href={source} target="_blank" rel="noreferrer noopener">{source}</a> : "未记录最终地址"}</p>
                  {capture.warning && <p className="capture-ledger-warning">警告 · {capture.warning}</p>}
                  {(capture.errorCode || capture.errorMessage) && <p className="capture-ledger-error">{capture.errorCode || "CAPTURE_FAILED"} · {userErrorMessage(capture.errorCode ?? "CAPTURE_FAILED")}</p>}
                </div>
                <dl><div><dt>耗时</dt><dd>{captureDuration(capture.durationMs)}</dd></div><div><dt>HTTP</dt><dd>{capture.httpStatus ?? "—"}</dd></div><div><dt>提取器</dt><dd>{capture.extractorVersion || "旧版"}</dd></div><div><dt>快照</dt><dd>{snapshotLabel}</dd></div></dl>
                <Button type="button" onClick={() => void reextract(capture)} disabled={capture.snapshotStored !== "available" || Boolean(reextracting) || applying || Boolean(document.deletedAt)} title={capture.snapshotStored !== "available" ? snapshotLabel : document.deletedAt ? "恢复文档后可重新处理" : undefined}>{reextracting === capture.id ? "提取中…" : "重新整理"}</Button>
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}

export default function App() {
  const [ready, setReady] = useState<{ mode: "local" | "cloud"; safety: StartupStatus | null } | null>(null);
  const [maintenance, setMaintenance] = useState(false);
  const [closeNotice, setCloseNotice] = useState("");
  const [closePending, setClosePending] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    setError("");
    const waitForLibrary = async () => {
      try {
        const status = await api.getStartupStatus(controller.signal);
        if (controller.signal.aborted) return;
        if (!status.maintenance) { setReady({ mode: "local", safety: status }); return; }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (!(cause instanceof ApiRequestError && cause.status === 503 && cause.code === "MAINTENANCE")) {
          setError(userErrorFrom(cause, "连接失败，请重试。"));
          return;
        }
      }
      setMaintenance(true);
      timer = window.setTimeout(() => void waitForLibrary(), 1_000);
    };
    void api.getRuntimeMode(controller.signal).then((mode) => {
      if (controller.signal.aborted) return;
      if (mode === "cloud") setReady({ mode, safety: null });
      else void waitForLibrary();
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setError(userErrorFrom(cause, "连接失败，请重试。")); });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [attempt]);
  useEffect(() => {
    if (ready) return;
    // No draft exists yet. Do not acknowledge a close while startup maintenance
    // still owns the database; the native close timeout leaves the window open.
    let active = true;
    let pending: string | null = null;
    const onClose = (event: Event) => {
      if (!error) { setCloseNotice("知识库正在启动，请完成后再次关闭窗口。"); return; }
      const attemptId = (event as CustomEvent<{ attemptId?: unknown }>).detail?.attemptId;
      if (typeof attemptId !== "string" || !/^[1-9]\d{0,19}$/u.test(attemptId)) {
        setCloseNotice("关闭请求缺少有效标识，请再次关闭窗口重试。");
        return;
      }
      if (pending) return;
      pending = attemptId;
      setClosePending(true);
      // An initialization error must not trap the user in the window. The
      // authenticated service still waits for maintenance before acknowledging.
      void api.desktopCloseReady(attemptId).catch((cause: unknown) => {
        if (active && pending === attemptId) {
          pending = null;
          setClosePending(false);
          setCloseNotice(userErrorFrom(cause, "关闭失败，请再次重试。"));
        }
      });
    };
    const onTimeout = (event: Event) => {
      if ((event as CustomEvent<{ attemptId?: unknown }>).detail?.attemptId !== pending) return;
      pending = null;
      setClosePending(false);
      setCloseNotice("关闭确认超时，请再次关闭窗口重试。");
    };
    window.addEventListener("zhiye:close-requested", onClose);
    window.addEventListener("zhiye:close-timeout", onTimeout);
    return () => { active = false; window.removeEventListener("zhiye:close-requested", onClose); window.removeEventListener("zhiye:close-timeout", onTimeout); };
  }, [ready, error]);
  if (ready) return <WorkspaceApp initialRuntime={ready.mode} initialStartup={ready.safety} initialCloseNotice={closeNotice} />;
  return <main className="onboarding-loading" aria-live="polite"><span className="brand-seal brand-seal--mark"><BrandMark size={48} /></span>{error
    ? <><p role="alert">无法打开知识库：{error}</p><Button disabled={closePending} onClick={() => setAttempt((value) => value + 1)}>重试</Button></>
    : <p>{maintenance ? "正在整理知识库，请稍候…" : "正在打开知识库…"}</p>}{closeNotice && <p role="status">{closeNotice}</p>}</main>;
}

function WorkspaceApp({ initialRuntime, initialStartup, initialCloseNotice }: { initialRuntime: "local" | "cloud"; initialStartup: StartupStatus | null; initialCloseNotice: string }) {
  const dialogs = useDialogs();
  const toast = useToast();
  useEffect(() => { if (initialCloseNotice) toast.error(initialCloseNotice); }, [initialCloseNotice, toast]);
  const [items, setItems] = useState<DocumentSummary[]>([]);
  const themeId = useInterfaceTheme();
  const { Navigation, Topbar, Brand, workspace, workspaceClass, sectionClass } = interfaceThemes[themeId];
  const paperInk = themeId === "paper-ink";
  const [inkTools, setInkTools] = useState<boolean | null>(null);
  const [inkDirectory, setInkDirectory] = useState(false);
  const [assistantDock, setAssistantDock] = useState<HTMLDivElement | null>(null);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(30);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [searchScope, setSearchScope] = useState<SearchScope>("all");
  const [tag, setTag] = useState("");
  const [collectionFilter, setCollectionFilter] = useState("");
  const [favoriteFilter, setFavoriteFilter] = useState<boolean | undefined>();
  const [sortOrder, setSortOrder] = useState<SortOrder>("updated");
  const [libraryView, setLibraryView] = useState<LibraryView>("all");
  // The "论文" view is just the library narrowed to paper knowledge, so the
  // filter is derived rather than kept in its own state that could drift.
  const kindFilter = libraryView === "paper" ? "paper" : undefined;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchAction, setBatchAction] = useState<BatchDocumentAction | "">("");
  const [batchCollectionId, setBatchCollectionId] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchNotice, setBatchNotice] = useState("");
  const [batchError, setBatchError] = useState("");
  const [portableExporting, setPortableExporting] = useState<"selected" | "all" | null>(null);
  const [portableNotice, setPortableNotice] = useState("");
  const [portableError, setPortableError] = useState("");
  const [listRefresh, setListRefresh] = useState(0);
  const [semanticRefresh, setSemanticRefresh] = useState(0);
  const [shortcutHelp, setShortcutHelp] = useState(false);
  const quickJumpRef = useRef(false);
  const [quickSearch, setQuickSearch] = useState<string | null>(null);
  const quickActionsOpen = quickSearch !== null;
  const [guideOpen, setGuideOpen] = useState(false);
  const [inTrash, setInTrash] = useState(false);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [discardPromptOpen, setDiscardPromptOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [studyOpen, setStudyOpen] = useState(false);
  const [studyDirty, setStudyDirty] = useState(false);
  const [homeDirty, setHomeDirty] = useState(false);
  const homeDirtyRef = useRef(false);
  homeDirtyRef.current = homeDirty;
  const [homeDiscardRevision, setHomeDiscardRevision] = useState(0);
  const [homeDirectoryOpen, setHomeDirectoryOpen] = useState(false);
  const homeView = useRef<HomeViewState>({ folder: "", page: 1, scroll: 0 });
  const [homeCache] = useState(() => new HomeShelfCache());
  const [homeRefresh, setHomeRefresh] = useState(0);
  const studyDirtyRef = useRef(false);
  studyDirtyRef.current = studyDirty;
  const markdownEditorRef = useRef<MarkdownEditorHandle>(null);
  const navigatePreviewSource = useCallback((offset: number, preview: string) => markdownEditorRef.current?.jumpTo(offset, preview), []);
  const [openDocuments, setOpenDocuments] = useState<OpenDocumentTab[]>([]);
  const [sessionLimit, setSessionLimit] = useState(loadDocumentSessionLimit);
  const [documentSessions] = useState(() => new DocumentSessions<DocumentSession>(entry => Boolean(entry.saving || entry.error || entry.conflict || !draftsEqual(entry.draft, draftOf(entry.document)))));
  const [sessionVersion, updateSessionVersion] = useState(0);
  const [restoredSession, setRestoredSession] = useState<{ id: string; entry: DocumentSession } | null>(null);
  const editorSessionRef = useRef<{ id: string; snapshot: MarkdownEditorSession } | null>(null);
  const activeSessionRef = useRef<DocumentSession | null>(null);
  const sessionScopeInvalidatedRef = useRef(false);
  const [scopeRecovery, setScopeRecovery] = useState<Array<{ id: string; draft: Draft }> | null>(null);
  const collaborativeRecoveryRef = useRef(new Map<string, Draft>());
  const rememberCollaborativeDraft = useCallback((id: string, title: string, markdown: string | null) => {
    if (markdown === null) collaborativeRecoveryRef.current.delete(id);
    else collaborativeRecoveryRef.current.set(id, { title, markdown, tags: [] });
  }, []);
  const navigationSwitchRef = useRef(false);
  // Regular saves initiated while a tab is active must settle before a new
  // save on that same tab; background writes for different documents are independent.
  const activeSavePromise = useRef<Promise<void> | null>(null);
  const [libraryCollapsed, setLibraryCollapsed] = useState(false);
  const [narrowWorkspace, setNarrowWorkspace] = useState(() => window.matchMedia("(max-width: 820px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 820px)");
    const update = () => setNarrowWorkspace(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const [sidebarSearch, setSidebarSearch] = useState(false);
  const [immersiveMode, setImmersiveMode] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [appearanceLoaded, setAppearanceLoaded] = useState(false);
  const [appearanceSaving, setAppearanceSaving] = useState(false);
  const immersiveToggleRef = useRef<HTMLButtonElement>(null);
  const libraryRailRef = useRef<HTMLButtonElement>(null);
  const editorGridRef = useRef<HTMLDivElement>(null);
  const [markdownToolbarHost, setMarkdownToolbarHost] = useState<HTMLDivElement | null>(null);
  const [titleEdit, setTitleEdit] = useState<{ id: string; revision: number; title: string } | null>(null);
  const [graphMode, setGraphMode] = useState(false);
  const [paperDirty, setPaperDirty] = useState(false);
  const [graphMounted, setGraphMounted] = useState(false);
  const graphReturnRef = useRef(false);
  const [showBackToTitle, setShowBackToTitle] = useState(false);
  const [currentDoc, setCurrentDoc] = useState<KnowledgeDocument | null>(null);
  const [currentPaper, setCurrentPaper] = useState<PaperDocument | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const previewDraft = useMemo(() => ({ id: selectedId, markdown: draft?.markdown ?? "" }), [selectedId, draft?.markdown]);
  const deferredPreviewDraft = useDeferredValue(previewDraft);
  const deferredDraftMarkdown = deferredPreviewDraft.id === selectedId ? deferredPreviewDraft.markdown : previewDraft.markdown;
  const [tagText, setTagText] = useState("");
  const [sourceMetadata, setSourceMetadata] = useState<SourceMetadataDraft | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [detailError, setDetailError] = useState("");
  const [assets, setAssets] = useState<DocumentAsset[]>([]);
  const [assetError, setAssetError] = useState("");
  const [mode, setMode] = useState<EditorMode>("split");
  const [initialEditorMode] = useState(loadEditorMode);
  const preferredMode = useRef<EditorMode>(initialEditorMode);
  const [longPreviewDocumentId, setLongPreviewDocumentId] = useState<string | null>(null);

  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [importNotice, setImportNotice] = useState("");
  const [importDuplicate, setImportDuplicate] = useState<ImportDuplicatePrompt | null>(null);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [bulkImportKind, setBulkImportKind] = useState<ImportKind>("urls");
  const [bulkImportText, setBulkImportText] = useState("");
  const [uploadPreparing, setUploadPreparing] = useState(false);
  const [bulkImportFiles, setBulkImportFiles] = useState<File[]>([]);
  const [bulkImportPreview, setBulkImportPreview] = useState<ImportPreview | null>(null);
  const [bulkImportResult, setBulkImportResult] = useState<ImportApplyResult | null>(null);
  const [bulkImportStrategy, setBulkImportStrategy] = useState<ImportStrategy>("skip");
  const [bulkImportBusy, setBulkImportBusy] = useState(false);
  const [bulkImportError, setBulkImportError] = useState("");
  const [bulkImportNotice, setBulkImportNotice] = useState("");
  const [bulkImportTask, setBulkImportTask] = useState<"validating" | "importing" | null>(null);
  const [paperImportOpen, setPaperImportOpen] = useState(false);
  const [paperImportMode, setPaperImportMode] = useState<"url" | "pdf">("url");
  const [paperImportUrl, setPaperImportUrl] = useState("");
  const [paperImportFile, setPaperImportFile] = useState<File | null>(null);
  const [paperImportBusy, setPaperImportBusy] = useState(false);
  const [paperImportError, setPaperImportError] = useState("");
  const [paperAutoStart, setPaperAutoStart] = useState<string | null>(null);
  const [captureQueue, setCaptureQueue] = useState<CaptureQueueStatus | null>(null);
  const capturePending = useRef(0);
  const [queueError, setQueueError] = useState("");
  const [queueUpdating, setQueueUpdating] = useState(false);
  const [savePhase, setSaveState] = useState<SaveState | "autosaving">("idle");
  const saveState = savePhase === "autosaving" ? "saving" : savePhase;
  const [editorComposing, setEditorComposing] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [draftNotice, setDraftNotice] = useState("");
  const [draftError, setDraftError] = useState("");
  const [conflict, setConflict] = useState<KnowledgeDocument | null>(null);
  const [remoteDraftConflict, setRemoteDraftConflict] = useState<RemoteDraftConflict | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [resolvedDuplicate, setResolvedDuplicate] = useState<DocumentSummary | null>(null);
  const [duplicateError, setDuplicateError] = useState("");
  const [duplicateNotice, setDuplicateNotice] = useState("");
  const [lifecycleAction, setLifecycleAction] = useState<"delete" | "restore" | "permanent" | null>(null);
  const [sidebar, setSidebar] = useState(loadSidebarPreferences);
  const [restoringRevision, setRestoringRevision] = useState<number | null>(null);
  const [captureHistoryOpen, setCaptureHistoryOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [captureApplying, setCaptureApplying] = useState(false);
  const [pendingTitleCount, setPendingTitleCount] = useState(0);
  const [closing, setClosing] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [onboarding, setOnboarding] = useState<OnboardingState | "unavailable" | null>(null);
  const [offline, setOffline] = useState(() => !navigator.onLine);
  const runtimeMode = initialRuntime;
  const [cloudEditing, setCloudEditing] = useState(false);
  const [safetyRecovery, setSafetyRecovery] = useState(false);
  const [renderMermaid, setRenderMermaid] = useState(loadRenderMermaid);
  const [latex, setLatex] = useState(loadLatexPreference);
  const changeLatex = (value: LatexPreference) => { setLatex(value); return saveLatexPreference(value); };
  const [readingText, setReadingText] = useState(() => loadReadingText(paperInk));
  const previousTheme = useRef(themeId);
  useEffect(() => {
    if (previousTheme.current === themeId) return;
    previousTheme.current = themeId;
    setReadingText(loadReadingText(paperInk));
  }, [themeId, paperInk]);
  const [restoreReadingPosition, setRestoreReadingPosition] = useState(loadRestoreReadingPosition);
  const [readingAnchorTarget, setReadingAnchorTarget] = useState<string | null>(null);
  const [readingMargin, setReadingMargin] = useState(loadReadingMargin);
  const changeMarkdownStyle = (value: ReadingTextSettings) => {
    setReadingText(value);
    if (!saveReadingText(value)) toast.error("风格已生效，但浏览器无法保存；刷新后会恢复原设置。");
  };
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const [derivedOpen, setDerivedOpen] = useState(false);
  const [derivedPreferredType, setDerivedPreferredType] = useState<DerivedMode>("summary");
  const [collections, setCollections] = useState<KnowledgeCollection[]>([]);
  const [folders, setFolders] = useState<KnowledgeFolder[]>([]);
  const [collectionsOpen, setCollectionsOpen] = useState(false);
  const [collectionsLoading, setCollectionsLoading] = useState(false);
  const [collectionName, setCollectionName] = useState("");
  const [renamingCollection, setRenamingCollection] = useState<{ id: string; name: string } | null>(null);
  const [collectionAction, setCollectionAction] = useState<string | null>(null);
  const [managedTags, setManagedTags] = useState<KnowledgeTag[]>([]);
  const [tagAction, setTagAction] = useState<string | null>(null);
  const [organizationSaving, setOrganizationSaving] = useState(false);
  const [organizationError, setOrganizationError] = useState("");
  const [organizationNotice, setOrganizationNotice] = useState("");
  const [organizationConflict, setOrganizationConflict] = useState<OrganizationConflict | null>(null);

  const selectedIdRef = useRef(selectedId);
  const draftRef = useRef(draft);
  const currentDocRef = useRef(currentDoc);
  const sourceMetadataRef = useRef(sourceMetadata);
  const persistedDraftRef = useRef<DocumentDraft | null>(null);
  const draftSaveChain = useRef<Promise<void>>(Promise.resolve());
  const draftSyncPendingRef = useRef(0);
  const saveNowRef = useRef<(automatic?: boolean) => Promise<void>>(async () => undefined);
  const autoSaveDeadlineRef = useRef<number | null>(null);
  const closeAttemptRef = useRef<string | null>(null);
  const saveInFlight = useRef(false);
  const organizationInFlight = useRef(false);
  const organizationPromiseRef = useRef<Promise<unknown> | null>(null);
  const organizationConflictRef = useRef<OrganizationConflict | null>(null);
  const discardConfirmationRef = useRef(false);
  const createArticleBusyRef = useRef(false);
  const folderArticleToEditRef = useRef<string | null>(null);
  const selectionContextRef = useRef<string | null>(null);
  const selectedDocumentRevisionsRef = useRef(new Map<string, number>());
  const listContextRef = useRef("");
  const semanticWakeRef = useRef<() => void>(() => undefined);
  const itemsContextRef = useRef("");
  const bulkImportAbortRef = useRef<AbortController | null>(null);
  const externalIntentHandlerRef = useRef<(intents: ExternalIntent[]) => Promise<void>>(async () => undefined);
  const portableExportAbortRef = useRef<AbortController | null>(null);
  const collectionsRequestRef = useRef<{ sequence: number; controller: AbortController } | null>(null);
  const collectionsRequestSequenceRef = useRef(0);
  const keptDuplicateIdsRef = useRef(new Set<string>());
  const pendingTitlesRef = useRef(new Set<string>());
  const pendingTitleAttemptsRef = useRef(new Map<string, number>());
  const navigationGenerationRef = useRef(0);
  const readerPanelRef = useRef<HTMLElement>(null);
  const readerScrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const reader = readerScrollRef.current;
    if (!reader) return;
    const update = () => reader.style.setProperty("--reader-body-height", `${reader.clientHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(reader);
    return () => observer.disconnect();
  }, [runtimeMode, onboarding, appearanceLoaded, selectedId, aiSettingsOpen, safetyOpen, diagnosticsOpen]);
  useEffect(() => {
    if (restoredSession?.id === selectedId) return;
    readerScrollRef.current?.querySelectorAll<HTMLElement>(".reader-main, .cloud-reader, .cloud-article-body").forEach((element) => { element.scrollTop = 0; });
  }, [selectedId]);
  const documentHeadRef = useRef<HTMLElement>(null);
  const sidebarSearchRef = useRef<HTMLInputElement>(null);
  const libraryListRef = useRef<HTMLDivElement>(null);
  selectedIdRef.current = selectedId;
  draftRef.current = draft;
  currentDocRef.current = currentDoc;
  sourceMetadataRef.current = sourceMetadata;
  const listContextKey = JSON.stringify([
    query, searchScope, kindFilter, tag, collectionFilter, favoriteFilter,
    sortOrder, inTrash, page,
  ]);
  listContextRef.current = listContextKey;

  const updateOrganizationConflict = useCallback((value: OrganizationConflict | null) => {
    organizationConflictRef.current = value;
    setOrganizationConflict(value);
  }, []);


  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void api.getOnboarding(controller.signal).then(setOnboarding).catch(() => {
      if (!controller.signal.aborted) setOnboarding("unavailable");
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (initialStartup?.mode === "recovery") {
      setSafetyRecovery(true);
      setSafetyOpen(true);
    }
  }, [initialStartup]);

  useEffect(() => {
    setDerivedOpen(false);
    setTitleEdit(edit => edit?.id === selectedId ? edit : null);
  }, [selectedId]);

  useEffect(() => {
    setShowBackToTitle(false);
    if (!selectedId || !currentDoc?.id) return;
    let frame = 0;
    const update = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const webReader = readerScrollRef.current?.querySelector<HTMLElement>(".cloud-reader[data-web-position]");
        setShowBackToTitle(webReader ? webReader.scrollTop > 240 : (documentHeadRef.current?.getBoundingClientRect().top ?? 1) < -240);
      });
    };
    update();
    window.addEventListener("scroll", update, { passive: true, capture: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", update, true);
    };
  }, [currentDoc?.id, selectedId, cloudEditing]);

  const longArticle = (draft?.markdown.length ?? 0) > 250_000;
  const desktopRuntime = "__TAURI_INTERNALS__" in window;
  const cloudMode = runtimeMode === "cloud" && !desktopRuntime;
  const webArticleMode = cloudMode || desktopRuntime;
  const selectionEnabled = !cloudMode && !desktopRuntime;
  const workspaceVisible = !studyOpen && !aiSettingsOpen && !safetyOpen && !diagnosticsOpen;
  const inkWorkspace = workspace === "library" && workspaceVisible && !guideOpen;
  const visits = useReadingHistory(inkWorkspace, {
    documentId: selectedId, view: libraryView, search: sidebarSearch, map: graphMode && !selectedId,
    collapsed: libraryCollapsed, fromMap: graphReturnRef.current,
  });
  const showTools = inkWorkspace ? (inkTools ?? (!narrowWorkspace && Boolean(selectedId))) : toolsOpen;
  const directoryVisible = workspaceVisible && !graphMode && !libraryCollapsed && !(narrowWorkspace && selectedId) && (!narrowWorkspace || Boolean(selectedId) || homeDirectoryOpen);
  const immersiveActive = !cloudMode && immersiveMode && !aiSettingsOpen && !safetyOpen && !diagnosticsOpen && !guideOpen;
  useEffect(() => {
    if (runtimeMode === null) return;
    if (cloudMode) {
      const syncFullscreen = () => setFullscreen(Boolean(document.fullscreenElement));
      syncFullscreen();
      document.addEventListener("fullscreenchange", syncFullscreen);
      setAppearanceLoaded(true);
      return () => document.removeEventListener("fullscreenchange", syncFullscreen);
    }
    const controller = new AbortController();
    void api.getAppearance(controller.signal).then((settings) => {
      if (!controller.signal.aborted) setImmersiveMode(settings.immersiveMode);
    }).catch(() => {
      // A display preference must never prevent opening the knowledge base.
    }).finally(() => {
      if (!controller.signal.aborted) setAppearanceLoaded(true);
    });
    return () => controller.abort();
  }, [runtimeMode, cloudMode]);

  const toggleDisplayMode = async () => {
    if (appearanceSaving || closing) return;
    if (cloudMode) {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch {
        toast.error("浏览器未能切换全屏，请使用浏览器菜单中的全屏选项。");
      }
      return;
    }
    const next = !immersiveMode;
    setImmersiveMode(next);
    setAppearanceSaving(true);
    window.requestAnimationFrame(() => immersiveToggleRef.current?.focus());
    try {
      await api.saveAppearance({ immersiveMode: next });
    } catch {
      toast.error("显示模式已切换，但未能记住选择。请稍后重新切换以保存。");
    } finally {
      setAppearanceSaving(false);
    }
  };
  useLayoutEffect(() => {
    const grid = editorGridRef.current;
    if (!grid) return;
    let frame = 0;
    let lastTop: number | undefined;
    const measure = () => {
      frame = 0;
      const top = Math.max(0, grid.getBoundingClientRect().top);
      if (top !== lastTop) { lastTop = top; grid.style.setProperty("--editor-top", `${top}px`); }
    };
    const update = () => { if (!frame) frame = window.requestAnimationFrame(measure); };
    measure();
    const observer = new ResizeObserver(update);
    if (grid.parentElement?.parentElement) observer.observe(grid.parentElement.parentElement);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, { passive: true, capture: true });
    return () => { window.cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
  }, [selectedId, Boolean(draft), cloudEditing, immersiveActive, libraryCollapsed, mode, derivedOpen, aiSettingsOpen, safetyOpen, diagnosticsOpen, guideOpen]);

  const longPreviewAllowed = !longArticle || longPreviewDocumentId === currentDoc?.id;
  useEffect(() => {
    if (!cloudMode) return;
    documentSessions.trim(sessionLimit, selectedId);
  }, [cloudMode, documentSessions, selectedId, sessionLimit, sessionVersion]);

  const rememberEditor = (id: string, snapshot: MarkdownEditorSession) => {
    if (selectedIdRef.current !== id) return;
    editorSessionRef.current = { id, snapshot };
  };

  const readerEditorPosition = useReaderEditorPosition({
    enabled: cloudMode, documentId: currentDoc?.id === selectedId ? selectedId : null,
    markdown: draft?.markdown ?? "", readerMarkdown: currentDoc?.markdown ?? "", readerPreviewAllowed: longPreviewAllowed,
    previewMarkdown: deferredDraftMarkdown, editing: cloudEditing, mode,
    root: readerScrollRef, editor: markdownEditorRef,
  });
  const changeEditorMode = (value: EditorMode) => {
    if (cloudMode) {
      if (mode !== value) readerEditorPosition.captureEditing();
      preferredMode.current = value;
      saveEditorMode(value);
    }
    if (longArticle && value !== "edit" && currentDoc) setLongPreviewDocumentId(currentDoc.id);
    setMode(value);
  };

  // Cached preview positions should win over the server's older reading progress.
  useLayoutEffect(() => {
    if (!cloudMode || !restoredSession || restoredSession.id !== selectedId || currentDoc?.id !== selectedId) return;
    const root = readerScrollRef.current;
    if (!root) return;
    let frame = 0, disposed = false;
    const restore = () => {
      if (disposed) return;
      readerEditorPosition.suspendScroll();
      for (const [selector, top] of Object.entries(restoredSession.entry.scrolls)) {
        const pane = root.querySelector<HTMLElement>(selector);
        if (pane) pane.scrollTop = top;
      }
      // Wait for split-view worker markup before applying a nonzero position.
      if (!root.querySelector("[data-markdown-pending], .markdown-skeleton")) return;
      frame = requestAnimationFrame(restore);
    };
    frame = requestAnimationFrame(restore);
    const stop = () => { disposed = true; cancelAnimationFrame(frame); };
    root.addEventListener("pointerdown", stop, { passive: true });
    root.addEventListener("wheel", stop, { passive: true });
    root.addEventListener("keydown", stop);
    const timeout = window.setTimeout(stop, 9_000);
    return () => { stop(); clearTimeout(timeout); root.removeEventListener("pointerdown", stop); root.removeEventListener("wheel", stop); root.removeEventListener("keydown", stop); };
  }, [cloudMode, currentDoc?.id, editorGridRef, restoredSession, selectedId]);


  useEffect(() => {
    const refresh = (event: Event) => {
      if (typeof (event as CustomEvent<unknown>).detail !== "string") return;
      setListRefresh((value) => value + 1);
      setHomeRefresh((value) => value + 1);
      toast.success("浏览助手已保存新织片，目录已刷新。");
    };
    window.addEventListener("zhiye:extension-saved", refresh);
    return () => window.removeEventListener("zhiye:extension-saved", refresh);
  }, [toast]);

  useEffect(() => {
    const clearHome = (event: Event) => {
      const invalid = homeCache.clearOnError((event as CustomEvent<unknown>).detail);
      if (cloudMode && invalid && !sessionScopeInvalidatedRef.current) {
        // Authentication or epoch invalidation ends the reader session. Retain
        // only unsaved draft snapshots for explicit copy recovery, not cached
        // document metadata, parsed trees, editor history, or a live editor.
        sessionScopeInvalidatedRef.current = true;
        navigationGenerationRef.current += 1;
        const pending: Array<{ id: string; draft: Draft }> = [];
        for (const entry of documentSessions.values()) {
          if (!draftsEqual(entry.draft, draftOf(entry.document))) pending.push({
            id: entry.document.id, draft: { ...entry.draft, tags: [...entry.draft.tags] },
          });
        }
        const document = currentDocRef.current, value = draftRef.current;
        if (document && value && !draftsEqual(value, draftOf(document))) pending.push({
          id: document.id, draft: { ...value, tags: [...value.tags] },
        });
        for (const [id, draft] of collaborativeRecoveryRef.current) pending.push({ id, draft });
        collaborativeRecoveryRef.current.clear();
        documentSessions.clear();
        activeSessionRef.current = null;
        editorSessionRef.current = null;
        setRestoredSession(null);
        setScopeRecovery(pending);
        setSaveError("知识库身份或数据版本已变更；请复制未保存内容并刷新。");
        setSaveState("error");
        updateSessionVersion(value => value + 1);
      }
    };
    window.addEventListener(DATA_SCOPE_INVALIDATED_EVENT, clearHome);
    return () => window.removeEventListener(DATA_SCOPE_INVALIDATED_EVENT, clearHome);
  }, [cloudMode, documentSessions, homeCache]);

  useEffect(() => {
    if (cloudMode && restoredSession?.id === selectedId) return;
    if (longArticle && (!cloudMode || longPreviewDocumentId !== selectedId)) setMode("edit");
    else if (!longArticle) setLongPreviewDocumentId(null);
  }, [longArticle, cloudMode, selectedId, restoredSession]);

  useEffect(() => () => {
    bulkImportAbortRef.current?.abort();
    portableExportAbortRef.current?.abort();
  }, []);

  const persistedDraft = currentDoc ? draftOf(currentDoc) : null;
  const dirty = Boolean(draft && persistedDraft && !draftsEqual(draft, persistedDraft));
  const cloudEditingRef = useRef(cloudEditing);
  cloudEditingRef.current = cloudEditing;
  const [tweetVideoState, setTweetVideoState] = useState<TweetVideoJobState | null>(null);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const metadataDirty = Boolean(sourceMetadata && currentDoc && !sourceMetadataEqual(sourceMetadata, currentDoc));
  const hasArticle = currentDoc?.kind === "article" && currentDoc.id === selectedId;
  const outlineReadsSaved = webArticleMode && !cloudEditing || inkWorkspace && !cloudEditing && !dirty && !metadataDirty;
  const splitAnalyzed = Boolean(hasArticle && !outlineReadsSaved && !currentDoc?.deletedAt && mode === "split" && longPreviewAllowed);
  const outlineEditsSource = !outlineReadsSaved && (mode === "edit" || splitAnalyzed);
  const outlineRawSource = hasArticle ? (outlineReadsSaved ? currentDoc.markdown : deferredDraftMarkdown) : "";
  const outlineSource = outlineEditsSource || cloudMode ? outlineRawSource.replace(/\r\n?/gu, "\n") : outlineRawSource;
  const outlineLiveSource = hasArticle ? (outlineReadsSaved ? currentDoc.markdown : draft?.markdown ?? "") : "";
  const normalizedLiveSource = outlineEditsSource || cloudMode ? outlineLiveSource.replace(/\r\n?/gu, "\n") : outlineLiveSource;
  const restoredAnalysis = cloudMode && restoredSession?.id === selectedId && restoredSession.entry.analysis?.source === outlineSource
    ? restoredSession.entry.analysis.data : undefined;
  const workerAnalysis = useMarkdownAnalysis(outlineSource, Boolean(outlineSource.trim()) && (showTools || splitAnalyzed) && restoredAnalysis === undefined, hasArticle ? currentDoc.id : "", !outlineReadsSaved && !splitAnalyzed);
  const analysis = restoredAnalysis !== undefined ? restoredAnalysis : workerAnalysis;
  const metadataDirtyRef = useRef(metadataDirty);
  metadataDirtyRef.current = metadataDirty;
  const hasUnsavedChanges = dirty || metadataDirty || paperDirty || studyDirty || homeDirty;
  const confirmDiscardChanges = async (message: string) => {
    if (!dirty && !metadataDirty && !paperDirty && !studyDirtyRef.current && !homeDirtyRef.current) { setStudyOpen(false); return true; }
    if (discardConfirmationRef.current) return false;
    discardConfirmationRef.current = true;
    setDiscardPromptOpen(true);
    const confirmed = await dialogs.confirm(message, {
      title: "存在未保存修改",
      confirmLabel: "继续并放弃",
      tone: "warning",
    });
    if (confirmed) {
      if (cloudMode && selectedIdRef.current) {
        documentSessions.delete(selectedIdRef.current);
        editorSessionRef.current = null;
        activeSessionRef.current = null;
      }
      homeDirtyRef.current = false; setHomeDirty(false); setHomeDiscardRevision(value => value + 1);
      setStudyDirty(false);studyDirtyRef.current=false;setStudyOpen(false);
      const document = currentDocRef.current;
      if (document) {
        const restored = draftOf(document);
        const metadata = sourceMetadataOf(document);
        draftRef.current = restored;
        sourceMetadataRef.current = metadata;
        setDraft(restored);
        setTagText(document.tags.join(", "));
        setSourceMetadata(metadata);
        setDraftNotice("");
        setDraftError("");
        setSaveError("");
        setSaveState("idle");
        const stored = persistedDraftRef.current;
        if (!cloudMode && stored?.documentId === document.id) {
          void tombstoneDraft(document.id, stored.draftRevision).catch((error) => setDraftError((error as Error).message));
        }
      }
    }
    discardConfirmationRef.current = false;
    setDiscardPromptOpen(false);
    return confirmed;
  };
  const activeCapture = currentDoc ? ACTIVE_STATUSES.has(currentDoc.status) : false;
  const editorLocked = closing || captureApplying || organizationSaving || batchBusy || Boolean(collectionAction) || Boolean(tagAction) || metadataDirty || Boolean(organizationConflict) || Boolean(lifecycleAction) || restoringRevision !== null || Boolean(conflict && saveState === "saving");
  const organizationLocked = (
    closing || captureApplying || organizationSaving || batchBusy || Boolean(collectionAction) || Boolean(tagAction) || dirty || saveState === "saving" ||
    Boolean(conflict) || Boolean(remoteDraftConflict) || Boolean(organizationConflict) ||
    Boolean(lifecycleAction) || restoringRevision !== null || Boolean(currentDoc?.deletedAt) || currentDoc?.status !== "ready"
  );
  const navigationMutationLocked = Boolean(lifecycleAction) || restoringRevision !== null;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const bulkImportReady = bulkImportKind === "urls" ? Boolean(bulkImportText.trim()) : bulkImportFiles.length > 0;
  const bulkResultById = useMemo(() => new Map(bulkImportResult?.items.map((item) => [item.id, item]) || []), [bulkImportResult]);
  const bulkImportTouchesDirtyDocument = Boolean(
    bulkImportStrategy === "update" && hasUnsavedChanges && currentDoc &&
    bulkImportPreview?.items.some((item) => item.existingDocumentId === currentDoc.id),
  );

  const loadCaptureQueue = useCallback(async (signal?: AbortSignal) => {
    try {
      const queue = await api.getCaptureQueue(signal);
      const pending = queue.active + queue.queued;
      if (pending < capturePending.current) setHomeRefresh((value) => value + 1);
      capturePending.current = pending;
      setCaptureQueue(queue);
      setQueueError("");
    } catch (error) {
      if ((error as Error).name !== "AbortError") setQueueError((error as Error).message);
    }
  }, []);

  useEffect(() => {
    if (safetyOpen) return;
    const controller = new AbortController();
    void loadCaptureQueue(controller.signal);
    return () => controller.abort();
  }, [loadCaptureQueue, safetyOpen]);

  useEffect(() => {
    if (safetyOpen || !captureQueue || (!captureQueue.active && !captureQueue.queued)) return;
    const timer = window.setInterval(() => void loadCaptureQueue(), 1800);
    return () => window.clearInterval(timer);
  }, [captureQueue?.active, captureQueue?.queued, loadCaptureQueue, safetyOpen]);

  const invalidateCollectionsLoad = useCallback(() => {
    collectionsRequestSequenceRef.current += 1;
    collectionsRequestRef.current?.controller.abort();
    collectionsRequestRef.current = null;
    setCollectionsLoading(false);
  }, []);

  const loadCollections = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++collectionsRequestSequenceRef.current;
    collectionsRequestRef.current?.controller.abort();
    const controller = new AbortController();
    collectionsRequestRef.current = { sequence, controller };
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    setCollectionsLoading(true);
    try {
      const result = await api.listCollections(controller.signal);
      if (collectionsRequestSequenceRef.current === sequence && !controller.signal.aborted) {
        setCollections(result);
      }
    } catch (error) {
      if ((error as Error).name !== "AbortError" && collectionsRequestSequenceRef.current === sequence) {
        setOrganizationError((error as Error).message);
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      if (collectionsRequestRef.current?.sequence === sequence) {
        collectionsRequestRef.current = null;
        setCollectionsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (safetyOpen) return;
    const controller = new AbortController();
    void loadCollections(controller.signal);
    return () => controller.abort();
  }, [loadCollections, safetyOpen]);

  const folderRequestSequence = useRef(0);
  const loadFolders = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++folderRequestSequence.current;
    const epoch = currentDataEpoch();
    try {
      const latest = await api.listFolders(signal);
      if (!signal?.aborted && sequence === folderRequestSequence.current &&
        !sessionScopeInvalidatedRef.current && (epoch === null || currentDataEpoch() === epoch)) setFolders(latest);
    } catch (error) {
      if (!signal?.aborted && sequence === folderRequestSequence.current && (error as Error).name !== "AbortError") toast.error((error as Error).message);
    }
  }, [toast]);

  useEffect(() => {
    if (safetyOpen) return;
    const controller = new AbortController();
    void loadFolders(controller.signal);
    return () => controller.abort();
  }, [listRefresh, loadFolders, safetyOpen]);

  useEffect(() => {
    if (!cloudMode || safetyOpen) return;
    let controller: AbortController | undefined;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      controller?.abort();
      controller = new AbortController();
      void loadFolders(controller.signal);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [cloudMode, safetyOpen, loadFolders]);

  const updateListItem = useCallback((document: KnowledgeDocument) => {
    setItems((previous) => previous.map((item) => item.id === document.id ? {
      ...item,
      title: document.title,
      tags: document.tags,
      status: document.status,
      warning: document.warning,
      errorCode: document.errorCode,
      errorMessage: document.errorMessage,
      revision: document.revision,
      deletedAt: document.deletedAt,
      favorite: document.favorite,
      archivedAt: document.archivedAt,
      collections: document.collections,
      folderId: document.folderId,
      updatedAt: document.updatedAt,
    } : item));
  }, []);

  const installCurrentDocument = useCallback((document: KnowledgeDocument | null) => {
    const metadata = document ? sourceMetadataOf(document) : null;
    currentDocRef.current = document;
    sourceMetadataRef.current = metadata;
    setCurrentDoc(document);
    if (document) setOpenDocuments((tabs) => tabs.some((tab) => tab.id === document.id)
      ? tabs.map((tab) => tab.id === document.id ? { id: document.id, title: document.title } : tab)
      : [...tabs, { id: document.id, title: document.title }]);
    setSourceMetadata(metadata);
  }, []);

  const updateCurrentPaperRevision = useCallback((paperId: string, revision: number, status: PaperDocument["status"], title?: string) => {
    const current = currentDocRef.current;
    if (!current || current.id !== paperId || current.kind !== "paper" || revision < current.revision || (revision === current.revision && status === current.status && (title === undefined || title === current.title))) return;
    const updated = { ...current, revision, status, title: title ?? current.title };
    currentDocRef.current = updated;
    setCurrentDoc(updated);
    if (updated.title !== current.title) setOpenDocuments((tabs) => tabs.map((tab) => tab.id === paperId ? { ...tab, title: updated.title } : tab));
  }, []);

  const queueAutoTitle = useCallback((id: string) => {
    pendingTitlesRef.current.add(id);
    pendingTitleAttemptsRef.current.set(id, 0);
    setPendingTitleCount(pendingTitlesRef.current.size);
  }, []);

  const dropAutoTitle = useCallback((id: string) => {
    pendingTitlesRef.current.delete(id);
    pendingTitleAttemptsRef.current.delete(id);
    setPendingTitleCount(pendingTitlesRef.current.size);
  }, []);

  const retryAutoTitle = useCallback((id: string) => {
    const attempts = (pendingTitleAttemptsRef.current.get(id) ?? 0) + 1;
    if (attempts >= 3) return false;
    pendingTitleAttemptsRef.current.set(id, attempts);
    return true;
  }, []);

  // A cloud capture finishes in a queue with the publisher's own title. Once
  // the document is ready, ask cloud AI for a Chinese title. Titles are a
  // nicety: every failure just leaves the captured title in place.
  const autoTitleActive = cloudMode && pendingTitleCount > 0;
  useEffect(() => {
    if (!autoTitleActive) return;
    const controller = new AbortController();
    let running = false;
    // Giving up is reported: otherwise a document silently keeps the title the
    // publisher happened to use, which reads as "the feature did nothing".
    const giveUp = (error: unknown) => {
      const code = error instanceof ApiRequestError ? error.code : "";
      toast.error(code ? `AI 标题未能生成（${code}），已保留原标题。` : "AI 标题未能生成，已保留原标题。");
    };
    const attempt = async () => {
      for (const id of [...pendingTitlesRef.current]) {
        if (controller.signal.aborted) return;
        let document: KnowledgeDocument;
        try {
          document = await api.getDocument(id, controller.signal);
        } catch (error) {
          if ((error as Error).name === "AbortError") return;
          if (!retryAutoTitle(id)) { dropAutoTitle(id); giveUp(error); }
          continue;
        }
        if (document.deletedAt || (document.status !== "ready" && !ACTIVE_STATUSES.has(document.status))) {
          dropAutoTitle(id);
          continue;
        }
        if (document.status !== "ready") continue;
        try {
          const updated = await api.autoTitleDocument(id, document.revision);
          if (updated) {
            updateListItem(updated);
            if (updated.kind === "article") setHomeRefresh((value) => value + 1);
            // The folder view fetches its own rows and only reloads on this
            // counter; without it the new title waits for a manual refresh.
            setListRefresh((value) => value + 1);
            // The open editor reads `draft`, not `currentDoc`, and the autosave
            // compares the two: installing only the document would mark it dirty
            // and write the captured title back over the generated one.
            if (currentDocRef.current?.id === id && !dirtyRef.current && !metadataDirtyRef.current) {
              installCurrentDocument(updated);
              setDraft(draftOf(updated));
              setTagText(updated.tags.join(", "));
            }
          }
          dropAutoTitle(id);
        } catch (error) {
          if ((error as Error).name === "AbortError") return;
          if (!retryAutoTitle(id)) { dropAutoTitle(id); giveUp(error); }
        }
      }
    };
    const timer = window.setInterval(() => {
      if (running) return;
      running = true;
      void attempt().finally(() => { running = false; });
    }, 3_000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [autoTitleActive, dropAutoTitle, installCurrentDocument, retryAutoTitle, toast, updateListItem]);

  const trackOrganizationTask = useCallback(function track<T>(request: Promise<T>) {
    organizationInFlight.current = true;
    organizationPromiseRef.current = request;
    return request.finally(() => {
      if (organizationPromiseRef.current === request) {
        organizationPromiseRef.current = null;
        organizationInFlight.current = false;
      }
    });
  }, []);

  const sendOrganizationPatch = useCallback((document: KnowledgeDocument, patch: Omit<DocumentPatch, "revision">) => (
    api.updateDocument(document.id, { ...patch, revision: document.revision })
  ), []);

  const focusReader = useCallback(() => {
    window.requestAnimationFrame(() => { readerPanelRef.current?.scrollIntoView({ block: "start" }); readerPanelRef.current?.focus({ preventScroll: true }); });
  }, []);

  useEffect(() => {
    if (quickActionsOpen || !quickJumpRef.current || detailLoading || !currentDoc || currentDoc.id !== selectedId) return;
    quickJumpRef.current = false; focusReader();
  }, [quickActionsOpen, detailLoading, currentDoc, selectedId, focusReader]);

  const currentDirtyDraft = () => {
    const document = currentDocRef.current;
    const value = draftRef.current;
    if (!document || !value || draftsEqual(value, draftOf(document))) return null;
    return { documentId: document.id, draft: { ...value, tags: [...value.tags] } };
  };

  const currentDirtySourceMetadata = () => {
    const document = currentDocRef.current;
    const value = sourceMetadataRef.current;
    if (!document || !value || sourceMetadataEqual(value, document)) return null;
    return { documentId: document.id, draft: { ...value } };
  };

  const moveDocumentToFolder = async (target: MoveDocumentTarget, folderId: string | null) => {
    if (target.folderId === folderId) return;
    const movingCurrent = selectedIdRef.current === target.id;
    if (movingCurrent && (currentDirtyDraft() || currentDirtySourceMetadata())) {
      toast.error("请先保存或放弃当前修改，再移动这张织片。");
      return;
    }
    const guard = movingCurrent ? beginNavigation() : null;
    try {
      const updated = await api.updateDocument(target.id, { revision: target.revision, folderId });
      updateListItem(updated);
      if (updated.kind === "article") setHomeRefresh((value) => value + 1);
      if (guard && selectedIdRef.current === updated.id && canApplyNavigation(guard)) installCurrentDocument(updated);
      setListRefresh((value) => value + 1);
      await loadFolders();
      toast.success(`已移到“${folders.find(({ id }) => id === folderId)?.name ?? "未分组"}”。`);
    } catch (error) {
      if (error instanceof ApiRequestError && error.document) {
        updateListItem(error.document);
        if (guard && selectedIdRef.current === error.document.id && canApplyNavigation(guard)) {
          installCurrentDocument(error.document);
          setDraft(draftOf(error.document));
          setTagText(error.document.tags.join(", "));
        }
      }
      toast.error(error instanceof ApiRequestError && error.status === 409 ? "织片已在别处变化，未移动；请刷新后重试。" : (error as Error).message);
    }
  };

  const renameDocument = async (target: { id: string; revision: number }, value: string) => {
    const title = value.trim();
    if (!title || title.length > 1000) { toast.error("标题不能为空，且最多 1000 个字符。"); return; }
    if (closing || organizationInFlight.current || saveInFlight.current || navigationMutationLocked ||
      (selectedIdRef.current === target.id && (currentDirtyDraft() || currentDirtySourceMetadata() || paperDirty || conflict || remoteDraftConflict || organizationConflict))) {
      toast.error("请先保存或处理当前修改，再改名。"); return;
    }
    setOrganizationSaving(true);
    try {
      const updated = await trackOrganizationTask(api.updateDocument(target.id, { title, revision: target.revision, recordHistory: sidebar.recordHistory }));
      updateListItem(updated);
      if (updated.kind === "article") setHomeRefresh((value) => value + 1);
      setOpenDocuments((tabs) => tabs.map((tab) => tab.id === updated.id ? { ...tab, title: updated.title } : tab));
      if (selectedIdRef.current === updated.id) {
        installCurrentDocument(updated);
        setDraft(draftOf(updated));
      }
      setListRefresh((value) => value + 1);
      toast.success("标题已更新。");
    } catch (error) {
      toast.error(error instanceof ApiRequestError && error.status === 409 ? "文章已在别处更新，未覆盖标题；请重新打开后重试。" : (error as Error).message);
    } finally { setOrganizationSaving(false); }
  };

  const promptRenameDocument = async (document: DocumentSummary) => {
    const title = await dialogs.prompt(null, { title: "修改标题", label: "文章标题", initialValue: document.title, confirmLabel: "保存", maxLength: 1000 });
    if (title !== null && title !== undefined) await renameDocument(document, title);
  };

  const refreshFoldersAndCurrent = async () => {
    setHomeRefresh((value) => value + 1);
    await loadFolders();
    const document = currentDocRef.current;
    if (document && !currentDirtyDraft() && !currentDirtySourceMetadata()) {
      const guard = beginNavigation();
      try {
        const refreshed = await api.getDocument(document.id);
        if (selectedIdRef.current === refreshed.id && canApplyNavigation(guard)) {
          installCurrentDocument(refreshed);
          updateListItem(refreshed);
          setDraft(draftOf(refreshed));
          setTagText(refreshed.tags.join(", "));
        }
      } catch {
        // The ordinary detail/list refresh paths retain the last complete state.
      }
    }
    setListRefresh((value) => value + 1);
  };

  const beginNavigation = (): NavigationGuard => ({
    generation: ++navigationGenerationRef.current,
    selectedId: selectedIdRef.current,
    dirty: currentDirtyDraft(),
    metadata: currentDirtySourceMetadata(),
  });

  const canApplyNavigation = (guard: NavigationGuard) => {
    if (navigationGenerationRef.current !== guard.generation || selectedIdRef.current !== guard.selectedId) return false;
    const liveDraft = currentDirtyDraft();
    const sameDraft = !liveDraft || Boolean(
      guard.dirty && guard.dirty.documentId === liveDraft.documentId && draftsEqual(guard.dirty.draft, liveDraft.draft)
    );
    const liveMetadata = currentDirtySourceMetadata();
    const sameMetadata = !liveMetadata || Boolean(
      guard.metadata && guard.metadata.documentId === liveMetadata.documentId &&
      guard.metadata.draft.author === liveMetadata.draft.author &&
      guard.metadata.draft.publishedDate === liveMetadata.draft.publishedDate &&
      guard.metadata.draft.sourceNote === liveMetadata.draft.sourceNote
    );
    return sameDraft && sameMetadata;
  };

  const invalidateNavigation = () => {
    navigationGenerationRef.current += 1;
  };

  const enqueueDraftSync = useCallback((work: () => Promise<void>) => {
    draftSyncPendingRef.current += 1;
    const task = draftSaveChain.current.then(async () => {
      try {
        await work();
      } finally {
        draftSyncPendingRef.current -= 1;
      }
    });
    draftSaveChain.current = task.catch(() => undefined);
    return task;
  }, []);

  const reportDraftConflict = useCallback((documentId: string, error: unknown) => {
    if (!(error instanceof ApiRequestError) || error.code !== "DRAFT_CONFLICT") return false;
    if (selectedIdRef.current === documentId) {
      setRemoteDraftConflict({ remote: error.draft ?? null });
      setDraftError("草稿已在另一窗口发生变化，你的当前编辑仍保留在本窗口。");
      setSaveState("conflict");
    }
    return true;
  }, []);

  const persistDraft = useCallback((
    document: KnowledgeDocument,
    value: Draft,
    expectedDraftRevision?: number | null,
  ) => {
    const snapshot = { title: value.title, markdown: value.markdown, tags: [...value.tags] };
    return enqueueDraftSync(async () => {
      const known = persistedDraftRef.current;
      const expected = expectedDraftRevision === undefined
        ? known?.documentId === document.id ? known.draftRevision : null
        : expectedDraftRevision;
      let stored: DocumentDraft;
      try {
        stored = await api.saveDocumentDraft(document.id, {
          expectedDraftRevision: expected,
          baseRevision: document.revision,
          ...snapshot,
        });
      } catch (error) {
        reportDraftConflict(document.id, error);
        throw error;
      }
      if (selectedIdRef.current === document.id) {
        persistedDraftRef.current = stored;
        const latestDocument = currentDocRef.current;
        const latestValue = draftRef.current;
        if (
          latestDocument?.id === document.id && latestValue &&
          draftsEqual(latestValue, draftOf(latestDocument))
        ) {
          try {
            await api.deleteDocumentDraft(document.id, stored.draftRevision);
          } catch (error) {
            reportDraftConflict(document.id, error);
            throw error;
          }
          if (persistedDraftRef.current?.draftRevision === stored.draftRevision) {
            persistedDraftRef.current = null;
          }
        }
        setDraftError("");
      }
    });
  }, [enqueueDraftSync, reportDraftConflict]);

  const tombstoneDraft = useCallback((documentId: string, expectedDraftRevision?: number) => {
    return enqueueDraftSync(async () => {
      const known = persistedDraftRef.current;
      const expected = expectedDraftRevision ?? (
        known?.documentId === documentId ? known.draftRevision : undefined
      );
      if (expected === undefined) return;
      try {
        await api.deleteDocumentDraft(documentId, expected);
      } catch (error) {
        reportDraftConflict(documentId, error);
        throw error;
      }
      if (
        selectedIdRef.current === documentId &&
        persistedDraftRef.current?.documentId === documentId &&
        persistedDraftRef.current.draftRevision === expected
      ) {
        persistedDraftRef.current = null;
        setDraftError("");
      }
    });
  }, [enqueueDraftSync, reportDraftConflict]);

  const prepareDataSafetyOperation = useCallback(async () => {
    if (closeAttemptRef.current) throw new Error("应用正在关闭，请重新打开后再操作。");
    if (remoteDraftConflict) throw new Error("请先处理当前草稿冲突。");
    if (currentDirtySourceMetadata() || organizationInFlight.current || organizationConflict) {
      throw new Error("请先保存或放弃当前来源信息。");
    }
    if (cloudMode) {
      await Promise.all(documentSessions.values().flatMap(entry => entry.saving ? [entry.saving] : []));
      if (documentSessions.values().some(entry => !draftsEqual(entry.draft, draftOf(entry.document)))) throw new Error("请先保存其他文章标签页中的未保存正文。");
      if (currentDirtyDraft()) {
        await saveNowRef.current();
        if (currentDirtyDraft()) throw new Error("请先保存当前正文修改。");
      }
      return;
    }
    await draftSaveChain.current;
    const document = currentDocRef.current;
    const value = draftRef.current;
    if (!document || !value || document.status !== "ready") return;
    if (draftsEqual(value, draftOf(document))) await tombstoneDraft(document.id);
    else await persistDraft(document, value);
    await draftSaveChain.current;
  }, [cloudMode, documentSessions, organizationConflict, persistDraft, remoteDraftConflict, tombstoneDraft]);

  const reloadDraftConflict = useCallback(async (documentId: string) => {
    const [document, stored] = await Promise.all([
      api.getDocument(documentId),
      api.getDocumentDraft(documentId),
    ]);
    if (selectedIdRef.current !== documentId) return;
    installCurrentDocument(document);
    updateListItem(document);
    setRemoteDraftConflict({ remote: stored });
    setSaveState("conflict");
    setDraftNotice("检测到另一个窗口写入的草稿，你的当前编辑未被覆盖。");
  }, [installCurrentDocument, updateListItem]);

  useEffect(() => {
    let running = false;
    let queued = false;
    let disposed = false;
    let controller: AbortController | null = null;
    let continuation = 0;
    let annBackfill = false;
    const wake = () => {
      if (disposed) return;
      window.clearTimeout(continuation); continuation = 0;
      if (running) { queued = true; return; }
      running = true;
      controller = new AbortController();
      void (async () => {
        const settings = await api.getSemanticSettings(controller!.signal);
        if (!settings.enabled || !settings.apiKeyConfigured) return;
        const result = await api.advanceSemanticIndex(controller!.signal);
        if (result.status === "progress" && result.documentId === null) {
          annBackfill = true;
          if (!disposed) continuation = window.setTimeout(wake, 100);
        } else if (result.status !== "busy" && (result.status !== "idle" || annBackfill)) {
          annBackfill = false; setSemanticRefresh((value) => value + 1);
        }
      })().catch(() => { if (!disposed) setSemanticRefresh((value) => value + 1); }).finally(() => {
        running = false;
        controller = null;
        if (queued && !disposed) { queued = false; wake(); }
      });
    };
    semanticWakeRef.current = wake;
    const timer = window.setInterval(wake, 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") wake(); };
    window.addEventListener("zhiye:semantic-wake", wake);
    document.addEventListener("visibilitychange", onVisible);
    wake();
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.clearTimeout(continuation);
      window.removeEventListener("zhiye:semantic-wake", wake);
      document.removeEventListener("visibilitychange", onVisible);
      controller?.abort();
    };
  }, []);

  useEffect(() => { semanticWakeRef.current(); }, [listRefresh]);

  useEffect(() => {
    const controller = new AbortController();
    itemsContextRef.current = "";
    selectionContextRef.current = null;
    setSelectedIds(new Set());
    const timer = window.setTimeout(async () => {
      setListLoading(true);
      setListError("");
      try {
        const result = await api.listDocuments(
          {
            q: query,
            scope: searchScope,
            kind: kindFilter,
            tag,
            collectionId: collectionFilter,
            favorite: favoriteFilter,
            sort: sortOrder,
            page,
            trash: inTrash ? "only" : undefined,
          },
          controller.signal,
        );
        const lastPage = Math.max(1, Math.ceil(result.total / (result.pageSize || 30)));
        if (page > lastPage) {
          setPage(lastPage);
          return;
        }
        itemsContextRef.current = listContextKey;
        setItems(result.items);
        setTotal(result.total);
        setPageSize(result.pageSize || 30);
      } catch (error) {
        if ((error as Error).name !== "AbortError") setListError((error as Error).message);
      } finally {
        if (!controller.signal.aborted) setListLoading(false);
      }
    }, query ? 220 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [collectionFilter, favoriteFilter, inTrash, kindFilter, listRefresh, page, query, searchScope, sortOrder, tag]);

  useEffect(() => {
    if (!inTrash || !items.some(needsCapturePolling)) return;
    const controller = new AbortController();
    const timer = window.setInterval(async () => {
      try {
        const result = await api.listDocuments({
          q: query,
          scope: searchScope,
          tag,
          collectionId: collectionFilter,
          favorite: favoriteFilter,
          sort: sortOrder,
          page,
          trash: inTrash ? "only" : undefined,
        }, controller.signal);
        if (controller.signal.aborted) return;
        const lastPage = Math.max(1, Math.ceil(result.total / (result.pageSize || 30)));
        if (page > lastPage) {
          setPage(lastPage);
          return;
        }
        itemsContextRef.current = listContextKey;
        setItems(result.items);
        setTotal(result.total);
      } catch (error) {
        if ((error as Error).name === "AbortError") return;
        // Background refresh failures should not replace the current workspace.
      }
    }, 2500);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [collectionFilter, favoriteFilter, inTrash, items, page, query, searchScope, sortOrder, tag]);

  useEffect(() => {
    if (inTrash) setSelectedIds((previous) => new Set(items.filter((item) => previous.has(item.id)).map((item) => item.id)));
  }, [inTrash, items]);

  useEffect(() => {
    for (const id of selectedDocumentRevisionsRef.current.keys()) if (!selectedIds.has(id)) selectedDocumentRevisionsRef.current.delete(id);
  }, [selectedIds]);

  useEffect(() => {
    selectionContextRef.current = null;
    selectedDocumentRevisionsRef.current.clear();
    setSelectedIds(new Set());
    setBatchAction("");
  }, [listContextKey]);

  useEffect(() => {
    setLibraryView((value) => inTrash ? "trash" : value === "trash" ? "all" : value);
  }, [inTrash]);

  const loadSelectedDocument = () => {
    if (studyOpen) return;
    if (!selectedId) {
      installCurrentDocument(null);
      setCurrentPaper(null);
      setDraft(null);
      setAssets([]);
      setAssetError("");
      activeSessionRef.current = null;
      editorSessionRef.current = null;
      setRestoredSession(null);
      return;
    }
    if (cloudMode && sessionScopeInvalidatedRef.current) return;
    const cached = cloudMode ? documentSessions.take(selectedId, currentDataEpoch()) : undefined;
    const restoring = cached ?? undefined;
    activeSessionRef.current = restoring ?? null;
    editorSessionRef.current = restoring?.editor ? { id: selectedId, snapshot: restoring.editor } : null;
    setRestoredSession(restoring ? { id: selectedId, entry: restoring } : null);
    setCloudEditing(restoring ? restoring.editing || folderArticleToEditRef.current === selectedId : folderArticleToEditRef.current === selectedId && (cloudMode || desktopRuntime || paperInk));
    folderArticleToEditRef.current = null;
    setEditorComposing(false);
    const controller = new AbortController();
    installCurrentDocument(null);
    setCurrentPaper(null);
    setDraft(null);
    setAssets([]);
    setAssetError("");
    setTagText("");
    setDetailLoading(true);
    setDetailError("");
    setSaveState("idle");
    setSaveError("");
    setDraftNotice("");
    setDraftError("");
    setOrganizationError("");
    setOrganizationNotice("");
    updateOrganizationConflict(null);
    setCollectionsOpen(false);
    setRenamingCollection(null);
    persistedDraftRef.current = null;
    setConflict(null);
    setRemoteDraftConflict(null);
    setResolvedDuplicate(null);
    setDuplicateError("");
    setDuplicateNotice("");
    setCaptureHistoryOpen(false);
    setQualityOpen(false);
    setRestoringRevision(null);
    if (restoring) {
      installCurrentDocument(restoring.document);
      draftRef.current = restoring.draft;
      setDraft(restoring.draft);
      setTagText(restoring.draft.tags.join(", "));
      setMode(restoring.mode);
      setLongPreviewDocumentId(restoring.longPreview ? selectedId : null);
      setConflict(restoring.conflict);
      setSaveState(restoring.phase);
      setSaveError(restoring.error);
      setDetailLoading(false);
      // This network request does not block the resumed UI. A newer revision
      // cannot overwrite a dirty or actively edited document; surface a conflict.
      void (async () => {
        try {
          if (restoring.saving) await restoring.saving;
          if (controller.signal.aborted || sessionScopeInvalidatedRef.current || activeSessionRef.current !== restoring) return;
          const latest = await api.getDocument(selectedId, controller.signal);
          if (controller.signal.aborted || activeSessionRef.current !== restoring || currentDocRef.current?.id !== selectedId || currentDataEpoch() !== restoring.epoch) return;
          const liveDocument = currentDocRef.current;
          if (latest.revision <= liveDocument.revision || saveInFlight.current) return;
          const liveDraft = draftRef.current;
          if (liveDraft && !draftsEqual(liveDraft, draftOf(liveDocument))) {
            setConflict(latest);
            setSaveState("conflict");
            return;
          }
          if (latest.markdown !== liveDocument.markdown && cloudEditingRef.current) {
            setConflict(latest); setSaveState("conflict"); return;
          }
          installCurrentDocument(latest);
          setDraft(draftOf(latest));
          setTagText(latest.tags.join(", "));
          if (latest.deletedAt) setCloudEditing(false);
        } catch (error) {
          if (controller.signal.aborted || activeSessionRef.current !== restoring) return;
          if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403 || error.code === "STALE_DATA_EPOCH" || error.status === 404)) {
            setSaveError(error.message); setSaveState("error");
            if (!cloudEditingRef.current) toast.error(error.message);
          }
          // Ordinary network loss doesn't make a cached reading session unusable.
        }
      })();
      return () => controller.abort();
    }
    if (cloudMode) {
      setMode(preferredMode.current);
      setLongPreviewDocumentId(null);
    }
    Promise.all([
      api.getDocument(selectedId, controller.signal),
      api.getDocumentDraft(selectedId, controller.signal),
    ])
      .then(([document, stored]) => {
        if (controller.signal.aborted || selectedIdRef.current !== selectedId) return;
        installCurrentDocument(document);
        if (document.kind === "paper") {
          setDraft(null);
          if (cloudMode && document.deletedAt) return;
          return api.getPaper(document.id, controller.signal).then((paper) => {
            if (!controller.signal.aborted) setCurrentPaper(paper);
          });
        }
        if (document.markdown.length > 250_000) setMode("edit");
        const serverDraft = draftOf(document);
        const recovered = stored
          ? { title: stored.title, markdown: stored.markdown, tags: [...stored.tags] }
          : null;
        if (stored && recovered && !draftsEqual(recovered, serverDraft)) {
          persistedDraftRef.current = stored;
          setDraft(recovered);
          setTagText(recovered.tags.join(", "));
          setDraftNotice("已恢复上次未正式保存的本地草稿。");
          if (stored.baseRevision !== document.revision || document.deletedAt) {
            setConflict(document);
            setSaveState("conflict");
          }
        } else {
          persistedDraftRef.current = stored;
          setDraft(serverDraft);
          setTagText(document.tags.join(", "));
        }
      })
      .catch((error) => {
        if ((error as Error).name !== "AbortError") setDetailError((error as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  };
  // Desktop/local retains its existing asynchronous loading lifecycle.
  useLayoutEffect(() => cloudMode ? loadSelectedDocument() : undefined, [selectedId, studyOpen, detailAttempt, cloudMode]);
  useEffect(() => !cloudMode ? loadSelectedDocument() : undefined, [selectedId, studyOpen, detailAttempt, cloudMode]);

  useEffect(() => {
    if (!selectedId) return;
    const documentId = selectedId;
    const controller = new AbortController();
    void api.listDocumentAssets(documentId, controller.signal).then((result) => {
      if (selectedIdRef.current !== documentId) return;
      setAssets(result);
      setAssetError("");
    }).catch((error) => {
      if ((error as Error).name !== "AbortError" && selectedIdRef.current === documentId) {
        setAssetError((error as Error).message);
      }
    });
    return () => controller.abort();
  }, [currentDoc?.status, selectedId]);

  const activeAssetCapture = assets.some((asset) => asset.status === "queued" || asset.status === "fetching");

  useEffect(() => {
    if (!selectedId || !activeAssetCapture) return;
    const documentId = selectedId;
    const timer = window.setInterval(async () => {
      try {
        const result = await api.listDocumentAssets(documentId);
        if (selectedIdRef.current !== documentId) return;
        setAssets(result);
        setAssetError("");
      } catch (error) {
        if (selectedIdRef.current === documentId) setAssetError((error as Error).message);
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [activeAssetCapture, selectedId]);

  useEffect(() => {
    if (!selectedId || currentDoc?.status !== "ready" || currentDoc.deletedAt || keptDuplicateIdsRef.current.has(selectedId)) {
      setResolvedDuplicate(null);
      setDuplicateError("");
      return;
    }
    const documentId = selectedId;
    const controller = new AbortController();
    void api.getDocumentDuplicate(documentId, controller.signal).then((duplicate) => {
      if (selectedIdRef.current !== documentId) return;
      setResolvedDuplicate(duplicate);
      setDuplicateError("");
    }).catch((error) => {
      if ((error as Error).name !== "AbortError" && selectedIdRef.current === documentId) {
        setDuplicateError((error as Error).message);
      }
    });
    return () => controller.abort();
  }, [currentDoc?.deletedAt, currentDoc?.status, selectedId]);

  useEffect(() => {
    if (!selectedId || !currentDoc || !needsCapturePolling(currentDoc)) return;
    const documentId = selectedId;
    const controller = new AbortController();
    const timer = window.setInterval(async () => {
      try {
        const document = await api.getDocument(documentId, controller.signal);
        const live = currentDocRef.current;
        if (
          controller.signal.aborted || selectedIdRef.current !== documentId || !live || live.id !== documentId ||
          !needsCapturePolling(live)
        ) return;
        updateListItem(document);
        installCurrentDocument(document);
        if (document.kind === "article" && document.status !== live.status) setHomeRefresh((value) => value + 1);
        setDraft(draftOf(document));
        setTagText(document.tags.join(", "));
      } catch (error) {
        if ((error as Error).name === "AbortError") return;
        // The list poll remains the visible source of capture progress.
      }
    }, 1800);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [currentDoc?.id, currentDoc?.status, selectedId, updateListItem]);

  useEffect(() => {
    setTweetVideoState(null);
    if (!cloudMode || !currentDoc || currentDoc.deletedAt || !normalizeTweetUrl(currentDoc.sourceUrl)) return;
    const documentId = currentDoc.id;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const status = await api.getTweetVideoStatus(documentId, controller.signal);
        if (controller.signal.aborted || selectedIdRef.current !== documentId) return;
        setTweetVideoState(status);
        if (!status) return;
        if (status.status === "queued" || status.status === "processing") {
          timer = window.setTimeout(() => void poll(), 3000);
        } else if (status.status === "ready" && !cloudEditingRef.current && !dirtyRef.current && !metadataDirtyRef.current) {
          const updated = await api.getDocument(documentId, controller.signal);
          const live = currentDocRef.current;
          if (controller.signal.aborted || selectedIdRef.current !== documentId || cloudEditingRef.current || dirtyRef.current || metadataDirtyRef.current || !live || live.id !== documentId || live.deletedAt || updated.revision <= live.revision) return;
          installCurrentDocument(updated); updateListItem(updated); setDraft(draftOf(updated)); setTagText(updated.tags.join(", "));
        }
      } catch { /* The document remains readable when background video status is unavailable. */ }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [cloudMode, currentDoc?.id, currentDoc?.deletedAt, selectedId, cloudEditing, dirty, metadataDirty, installCurrentDocument, updateListItem]);

  useEffect(() => {
    if (cloudMode) return;
    const stored = persistedDraftRef.current;
    if (
      closing || discardPromptOpen || remoteDraftConflict || saveState === "saving" || !dirty || !currentDoc || !draft ||
      currentDoc.status !== "ready" ||
      currentDoc.deletedAt ||
      (stored?.documentId === currentDoc.id && draftsEqual(draft, stored))
    ) return;
    const document = currentDoc;
    const snapshot = { title: draft.title, markdown: draft.markdown, tags: [...draft.tags] };
    const timer = window.setTimeout(() => {
      if (discardConfirmationRef.current) return;
      void persistDraft(document, snapshot).catch((error) => {
        if (!(error instanceof ApiRequestError) || error.code !== "DRAFT_CONFLICT") {
          setDraftError((error as Error).message);
        }
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [closing, cloudMode, currentDoc, dirty, discardPromptOpen, draft, persistDraft, remoteDraftConflict, saveState]);

  useEffect(() => {
    if (cloudMode) return;
    const stored = persistedDraftRef.current;
    if (
      closing || remoteDraftConflict || dirty || !currentDoc || !draft ||
      stored?.documentId !== currentDoc.id || !draftsEqual(draft, draftOf(currentDoc))
    ) return;
    void tombstoneDraft(currentDoc.id).catch((error) => {
      if (!(error instanceof ApiRequestError) || error.code !== "DRAFT_CONFLICT") {
        setDraftError((error as Error).message);
      }
    });
  }, [closing, cloudMode, currentDoc, dirty, draft, remoteDraftConflict, tombstoneDraft]);

  const performSaveNow = useCallback(async (automatic = false) => {
    if (
      closeAttemptRef.current || !currentDoc || !draft || currentDoc.status !== "ready" || !dirty ||
      (cloudMode && (sessionScopeInvalidatedRef.current || activeSessionRef.current?.saving)) ||
      discardConfirmationRef.current ||
      saveInFlight.current || organizationInFlight.current || collectionAction || metadataDirty || organizationConflict ||
      conflict || remoteDraftConflict
    ) return;
    const sent = { ...draft, tags: [...draft.tags] };
    saveInFlight.current = true;
    setSaveState(automatic ? "autosaving" : "saving");
    setSaveError("");
    try {
      if (!cloudMode) await persistDraft(currentDoc, sent);
      const updated = await api.updateDocument(currentDoc.id, cloudMode
        ? { title: sent.title, markdown: sent.markdown, revision: currentDoc.revision, recordHistory: sidebar.recordHistory }
        : { ...sent, revision: currentDoc.revision, recordHistory: sidebar.recordHistory });
      if (selectedIdRef.current !== currentDoc.id || (cloudMode && sessionScopeInvalidatedRef.current)) return;
      installCurrentDocument(updated);
      updateListItem(updated);
      setListRefresh((value) => value + 1);
      if (updated.title !== currentDoc.title || updated.folderId !== currentDoc.folderId || updated.status !== currentDoc.status) setHomeRefresh((value) => value + 1);
      const unchangedSinceRequest = Boolean(draftRef.current && draftsEqual(draftRef.current, sent));
      // A successful patch consumes its matching local draft, even if typing continued.
      if (persistedDraftRef.current?.documentId === currentDoc.id && draftsEqual(persistedDraftRef.current, sent)) {
        persistedDraftRef.current = null;
      }
      if (unchangedSinceRequest) {
        setDraft(latest => latest && draftsEqual(latest, sent) ? draftOf(updated) : latest);
        setTagText(updated.tags.join(", "));
        setDraftNotice("");
      }
      setSaveState(unchangedSinceRequest ? "saved" : "idle");
    } catch (error) {
      if (selectedIdRef.current !== currentDoc.id) return;
      if (error instanceof ApiRequestError && error.code === "DRAFT_CONFLICT") {
        setSaveError(error.message);
        setSaveState("conflict");
      } else if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        setConflict(error.document);
        setSaveState("conflict");
      } else {
        setSaveError((error as Error).message);
        setSaveState("error");
      }
    } finally {
      saveInFlight.current = false;
    }
  }, [cloudMode, collectionAction, conflict, currentDoc, dirty, draft, metadataDirty, organizationConflict, persistDraft, remoteDraftConflict, sidebar.recordHistory, updateListItem]);

  const saveNow = useCallback((automatic = false): Promise<void> => {
    const task = performSaveNow(automatic);
    if (!activeSavePromise.current) {
      activeSavePromise.current = task;
      void task.finally(() => { if (activeSavePromise.current === task) activeSavePromise.current = null; });
    }
    return task;
  }, [performSaveNow]);

  saveNowRef.current = saveNow;

  useEffect(() => {
    autoSaveDeadlineRef.current = dirty ? Date.now() + 20_000 : null;
  }, [currentDoc?.id, dirty, draft, editorComposing]);

  useEffect(() => {
    if (closing || editorComposing || discardPromptOpen || !dirty || saveState === "saving" || saveState === "conflict" || saveState === "error" || currentDoc?.status !== "ready") return;
    const remaining = Math.max(0, (autoSaveDeadlineRef.current ?? Date.now() + 20_000) - Date.now());
    const timer = window.setTimeout(() => { if (!discardConfirmationRef.current) void saveNowRef.current(true); }, remaining);
    return () => window.clearTimeout(timer);
  }, [closing, currentDoc?.id, currentDoc?.status, dirty, discardPromptOpen, draft, editorComposing, saveState, sessionVersion]);

  useEffect(() => {
    if (saveState !== "saved") return;
    const timer = window.setTimeout(() => setSaveState("idle"), 1600);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  useEffect(() => {
    const handleSave = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveNow();
      }
    };
    window.addEventListener("keydown", handleSave);
    return () => window.removeEventListener("keydown", handleSave);
  }, [saveNow]);

  useEffect(() => {
    const warnUnsaved = (event: BeforeUnloadEvent) => {
      const document = currentDocRef.current;
      const value = draftRef.current;
      const stored = persistedDraftRef.current;
      const storedForDocument = Boolean(document && stored?.documentId === document.id);
      const contentIsDirty = Boolean(document && value && !draftsEqual(value, draftOf(document)));
      const safelyPersisted = contentIsDirty
        ? Boolean(value && storedForDocument && stored && draftsEqual(value, stored))
        : !storedForDocument || Boolean(document && stored && draftsEqual(stored, draftOf(document)));
      if (
        !homeDirtyRef.current &&
        draftSyncPendingRef.current === 0 &&
        !currentDirtySourceMetadata() &&
        !organizationInFlight.current &&
        !organizationConflict &&
        !remoteDraftConflict &&
        !scopeRecovery?.length &&
        !documentSessions.values().some(entry => entry.saving || !draftsEqual(entry.draft, draftOf(entry.document))) &&
        safelyPersisted
      ) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnUnsaved);
    return () => window.removeEventListener("beforeunload", warnUnsaved);
  }, [organizationConflict, remoteDraftConflict, documentSessions, scopeRecovery]);

  useEffect(() => {
    const cancelStagedMigration = () => {
      if (!("__TAURI_INTERNALS__" in window)) return;
      void invoke("cancel_staged_data_directory_change").catch(() => undefined);
    };
    const prepareClose = (event: Event) => {
      const attemptId = (event as CustomEvent<{ attemptId?: unknown }>).detail?.attemptId;
      if (typeof attemptId !== "string" || !/^[1-9]\d{0,19}$/u.test(attemptId)) {
        setDraftError("关闭请求缺少有效标识，请再次关闭窗口重试。");
        return;
      }
      if (closeAttemptRef.current) return;
      closeAttemptRef.current = attemptId;
      setClosing(true);
      void (async () => {
        try {
          if (organizationConflictRef.current) throw new Error("请先处理来源信息的版本有变。");
          if (organizationPromiseRef.current) await organizationPromiseRef.current;
          if (organizationConflictRef.current) throw new Error("请先处理来源信息的版本有变。");
          await draftSaveChain.current;
          if (closeAttemptRef.current !== attemptId) return;
          let document = currentDocRef.current;
          const value = draftRef.current;
          const metadata = sourceMetadataRef.current;
          if (!safetyRecovery && document && metadata && !sourceMetadataEqual(metadata, document)) {
            document = await trackOrganizationTask(
              sendOrganizationPatch(document, sourceMetadataPatch(metadata, document)),
            );
            installCurrentDocument(document);
            updateListItem(document);
          }
          if (!safetyRecovery && document && value) {
            const stored = persistedDraftRef.current;
            const alreadyDurable = stored?.documentId === document.id && draftsEqual(value, stored);
            if (draftsEqual(value, draftOf(document))) {
              if (!safetyOpen) await tombstoneDraft(document.id);
            } else if (!alreadyDurable) {
              await persistDraft(document, value);
            }
          }
          const stagedImportId = bulkImportPreview?.id ?? null;
          if (stagedImportId) {
            try {
              await api.cancelImport(stagedImportId, AbortSignal.timeout(400));
              setBulkImportPreview((preview) => preview?.id === stagedImportId ? null : preview);
            } catch {
              // Closing must never fail because temporary import cleanup failed.
            }
          }
          if (closeAttemptRef.current !== attemptId) return;
          await api.desktopCloseReady(attemptId);
        } catch (error) {
          if (closeAttemptRef.current !== attemptId) return;
          cancelStagedMigration();
          closeAttemptRef.current = null;
          setClosing(false);
          setDraftError(`关闭前无法保存更改：${(error as Error).message}`);
        }
      })();
    };
    const closeTimedOut = (event: Event) => {
      const attemptId = (event as CustomEvent<{ attemptId?: unknown }>).detail?.attemptId;
      if (attemptId !== closeAttemptRef.current) return;
      cancelStagedMigration();
      closeAttemptRef.current = null;
      setClosing(false);
      setDraftError("关闭确认超时，请再次关闭窗口重试。");
    };
    window.addEventListener("zhiye:close-requested", prepareClose);
    window.addEventListener("zhiye:close-timeout", closeTimedOut);
    return () => {
      window.removeEventListener("zhiye:close-requested", prepareClose);
      window.removeEventListener("zhiye:close-timeout", closeTimedOut);
    };
  }, [bulkImportPreview, installCurrentDocument, persistDraft, safetyOpen, safetyRecovery, sendOrganizationPatch, tombstoneDraft, trackOrganizationTask, updateListItem]);

  const revealDocument = async (document: DocumentSummary, guard: NavigationGuard) => {
    const inTargetTrash = Boolean(document.deletedAt);
    if (!canApplyNavigation(guard)) return false;
    itemsContextRef.current = "";
    selectionContextRef.current = null;
    setLibraryView(inTargetTrash ? "trash" : "all");
    setQuery("");
    setSearchScope("all");
    setTag("");
    setCollectionFilter("");
    setFavoriteFilter(undefined);
    setSortOrder("updated");
    setPage(1);
    setInTrash(inTargetTrash);
    setItems([]);
    setSelectedIds(new Set());
    setListRefresh((value) => value + 1);
    setSelectedId(document.id);
    focusReader();
    return true;
  };

  const importDocument = async (url: string, force: boolean, guard: NavigationGuard) => {
    setImporting(true);
    setImportError("");
    setImportNotice("");
    try {
      const result = await api.createDocument(url, force);
      if (result.created) setHomeRefresh((value) => value + 1);
      if (!canApplyNavigation(guard)) return;
      if (!result.created) {
        setImportDuplicate({
          document: result.document,
          kind: result.duplicateKind === "resolved" ? "resolved" : "source",
          url,
        });
        return;
      }
      setImportDuplicate(null);
      setImportUrl("");
      if (cloudMode) queueAutoTitle(result.document.id);
      if (force) keptDuplicateIdsRef.current.add(result.document.id);
      if (!await revealDocument(result.document, guard)) return;
      const notice = force ? "已保留为另一张织片，两篇内容都不会被删除。" : "";
      if (cloudMode || (paperInk && bulkImportOpen)) {
        setBulkImportOpen(false);
        toast.success(notice || "网页已加入保存队列。");
      } else setImportNotice(notice);
      void loadCaptureQueue();
    } catch (error) {
      if (canApplyNavigation(guard)) setImportError((error as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const captureUrl = async (value: string) => {
    if (closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    setImportError("");
    setImportNotice("");
    setImportDuplicate(null);
    if (!await confirmDiscardChanges("当前修改尚未保存，继续收取新网页吗？")) return;
    if (closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    let normalized: string;
    try {
      normalized = normalizeCaptureUrl(value);
    } catch {
      setImportError("请输入完整的 http(s) 网页链接。");
      return;
    }
    await importDocument(normalized, false, beginNavigation());
  };

  const handleImport = async (event: FormEvent) => {
    event.preventDefault();
    await captureUrl(importUrl);
  };

  const createArticle = async (title?: string, markdown?: string, folder?: Pick<KnowledgeFolder, "id" | "name">): Promise<boolean> => {
    if (importing || createArticleBusyRef.current || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return false;
    createArticleBusyRef.current = true;
    try {
      if (!await confirmDiscardChanges("当前修改尚未保存，仍要新建文章吗？")) return false;
      const guard = beginNavigation();
      setImporting(true);
      try {
        let document: DocumentSummary;
        if (markdown !== undefined) {
          const filename = (title || "中文对照").replace(/[\\/]/gu, "_");
          const preview = await api.previewImport({ kind: "markdown", files: [{ path: `${filename}.md`, content: markdown }] });
          const result = await api.applyImport(preview.id, "copy");
          const item = result.items[0];
          if (item?.status !== "created" || !item.documentId) throw new Error(item?.error || "创建文章失败，请重试。");
          document = await api.getDocument(item.documentId);
        } else document = (await api.createArticle(title?.trim() || undefined, folder?.id)).document;
        setHomeRefresh((value) => value + 1);
        if (folder && canApplyNavigation(guard)) folderArticleToEditRef.current = document.id;
        if (!await revealDocument(document, guard)) return false;
        setMode("edit");
        if (folder && inkWorkspace) { setInkDirectory(false); setGraphMode(false); }
        toast.success(folder ? `已在“${folder.name}”新建文章。` : "已在未分组新建文章。");
        return true;
      } catch (error) {
        if (canApplyNavigation(guard)) toast.error((error as Error).message);
        return false;
      } finally {
        setImporting(false);
      }
    } finally {
      createArticleBusyRef.current = false;
    }
  };

  const openImportedDuplicate = async () => {
    if (!importDuplicate || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    const prompt = importDuplicate;
    if (prompt.document.id !== currentDoc?.id && !await confirmDiscardChanges("当前修改尚未保存，确定打开已有知识吗？")) return;
    if (!importDuplicate || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    const guard = beginNavigation();
    setImporting(true);
    setImportError("");
    try {
      if (!await revealDocument(prompt.document, guard)) return;
      setImportUrl("");
      setImportDuplicate(null);
      const notice = prompt.document.deletedAt ? "已有知识在回收站中，可在右侧恢复。" : "已打开已有知识，没有创建重复条目。";
      if (cloudMode || (paperInk && bulkImportOpen)) {
        setBulkImportOpen(false);
        toast.success(notice);
      } else setImportNotice(notice);
    } catch (error) {
      if (canApplyNavigation(guard)) setImportError((error as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const keepImportedDuplicate = async () => {
    if (
      !importDuplicate || importDuplicate.kind !== "resolved" || closeAttemptRef.current ||
      lifecycleAction || restoringRevision !== null
    ) return;
    if (!await confirmDiscardChanges("当前修改尚未保存，仍要保留为另一张织片吗？")) return;
    if (!importDuplicate || importDuplicate.kind !== "resolved" || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    await importDocument(importDuplicate.url, true, beginNavigation());
  };

  const clearBulkImport = () => {
    setBulkImportText("");
    setBulkImportFiles([]);
    setBulkImportPreview(null);
    setBulkImportResult(null);
    setBulkImportStrategy("skip");
    setBulkImportError("");
    setBulkImportNotice("");
  };

  const cancelBulkImportTask = () => {
    bulkImportAbortRef.current?.abort();
  };

  const cancelBulkPreview = async () => {
    if (!bulkImportPreview) return true;
    setBulkImportBusy(true);
    setBulkImportError("");
    try {
      await api.cancelImport(bulkImportPreview.id);
      return true;
    } catch (error) {
      if (bulkImportResult) {
        const notice = `批量导入已完成（新增 ${bulkImportResult.counts.created}，更新 ${bulkImportResult.counts.updated}）；临时导入记录将在稍后清理。`;
        if (cloudMode) toast.success(notice);
        else setImportNotice(notice);
        return true;
      }
      setBulkImportError((error as Error).message);
      return false;
    } finally {
      setBulkImportBusy(false);
    }
  };

  const openImport = () => {
    if (!bulkImportPreview) setBulkImportKind("urls");
    setBulkImportOpen(true);
  };

  const closeBulkImport = async () => {
    if (bulkImportBusy || !await cancelBulkPreview()) return;
    setBulkImportOpen(false);
    clearBulkImport();
  };

  const restartBulkImport = async () => {
    if (!await cancelBulkPreview()) return;
    if (bulkImportKind !== "urls") setBulkImportFiles([]);
    setBulkImportPreview(null);
    setBulkImportResult(null);
    setBulkImportError("");
  };

  const chooseBulkFiles = (selected: File[]) => {
    const files = acceptedImportFiles(bulkImportKind, selected);
    const error = selected.length && !files.length ? unsupportedImportFileMessage(bulkImportKind) : importFileLimitError(bulkImportKind, files);
    if (!error) setBulkImportFiles(files);
    setBulkImportError(error); setBulkImportNotice("");
  };
  const switchImportFormat = (kind: ImportKind | "paper") => {
    if (bulkImportBusy || paperImportBusy || uploadPreparing) return;
    if (kind === "paper") { setBulkImportOpen(false); setPaperImportOpen(true); setPaperImportError(""); }
    else { setPaperImportOpen(false); setBulkImportOpen(true); setBulkImportKind(kind); setBulkImportStrategy("skip"); setBulkImportFiles([]); setBulkImportText(""); setBulkImportError(""); setBulkImportNotice(""); }
  };
  const importTabs = (active: ImportKind | "paper", disabled: boolean) => <SegmentedControl label="导入格式" className="import-format-tabs" value={active} disabled={disabled} options={([["urls", "网页链接"], ["bookmarks", "浏览书签"], ["markdown", "Markdown"], ["bundle", "资料包"], ["paper", "论文 PDF"]] as const).map(([value, label]) => ({ value, label, disabled: cloudMode && (value === "bookmarks" || value === "bundle") }))} onChange={switchImportFormat} />;

  externalIntentHandlerRef.current = async (intents) => {
    const externalError = intents.find((intent): intent is Extract<ExternalIntent, { kind: "error" }> => intent.kind === "error");
    if (externalError) {
      setBulkImportError("桌面文件未能加入导入列表，请重新选择文件。");
      setBulkImportOpen(true);
    }
    for (const intent of intents) {
      if (intent.kind !== "capture") continue;
      setImportUrl(intent.url);
      if (safetyOpen || bulkImportBusy) {
        setImportError("请先完成当前操作，网址已保留在收取栏。");
        continue;
      }
      await captureUrl(intent.url);
    }

    const fileIntents = intents.filter((intent): intent is Extract<ExternalIntent, { token: string }> => "token" in intent);
    if (!fileIntents.length) return;
    const pendingTokens = new Set(fileIntents.map((intent) => intent.token));
    try {
      const kind = fileIntents[0]!.kind;
      if (fileIntents.some((intent) => intent.kind !== kind)) throw new Error("一次只能打开一种导入文件。");
      if (safetyOpen) throw new Error("请先退出备份恢复界面，再重新打开或拖入文件。");
      if (kind === "markdown" && (bulkImportOpen || paperImportOpen || paperImportBusy || uploadPreparing)) {
        toast.error("请先完成或关闭当前导入窗口，再重新打开 Markdown 文件。");
        return;
      }
      if (bulkImportBusy) throw new Error("当前导入完成后，请重新打开或拖入文件。");
      const files: File[] = [];
      for (const intent of fileIntents) {
        if (kind === "bundle") {
          const raw = await invoke<ArrayBuffer | Uint8Array<ArrayBuffer>>("read_external_binary", { token: intent.token });
          pendingTokens.delete(intent.token);
          const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          files.push(new File([bytes], intent.name, { type: "application/zip" }));
        } else {
          const value = await invoke<ExternalTextFile>("read_external_text", { token: intent.token });
          pendingTokens.delete(intent.token);
          files.push(new File([value.content], value.name, { type: kind === "bookmarks" ? "text/html" : "text/markdown" }));
        }
      }
      const accepted = acceptedImportFiles(kind, files);
      const error = accepted.length !== files.length
        ? unsupportedImportFileMessage(kind)
        : importFileLimitError(kind, accepted);
      if (error) throw new Error(error);
      if (kind === "markdown") {
        if (closeAttemptRef.current || lifecycleAction || restoringRevision !== null) throw new Error("请完成当前操作后重新打开文件。");
        const guard = beginNavigation();
        setBulkImportBusy(true);
        let batchId: string | undefined;
        try {
          const preview = await api.previewImport({
            kind: "markdown",
            files: await Promise.all(accepted.map(async (file) => ({ path: file.name, content: await file.text() }))),
          });
          batchId = preview.id;
          const result = await api.applyImport(preview.id, "skip");
          setListRefresh((value) => value + 1);
          setHomeRefresh((value) => value + 1);
          void loadCollections();
          if (result.counts.failed || result.counts.conflicts) toast.error(`有 ${result.counts.failed + result.counts.conflicts} 个文件未能导入，请检查文件后重试。`);
          const documentId = result.items.find((item) => item.documentId)?.documentId;
          if (documentId && canApplyNavigation(guard)) {
            const document = await api.getDocument(documentId);
            if (canApplyNavigation(guard) && await confirmDiscardChanges("当前修改尚未保存，确定打开 Markdown 文档吗？") && await revealDocument(document, guard)) {
              setCloudEditing(false);
              setMode("preview");
            }
          }
        } finally {
          setBulkImportBusy(false);
          if (batchId) await api.cancelImport(batchId).catch(() => undefined);
        }
        return;
      }
      if (bulkImportPreview && !await cancelBulkPreview()) return;
      clearBulkImport();
      setBulkImportKind(kind);
      setBulkImportFiles(accepted);
      setBulkImportOpen(true);
      setBulkImportNotice(`已从桌面接收 ${accepted.length} 个文件，请检查后导入。`);
    } catch (error) {
      const message = userErrorFrom(error, "无法读取桌面导入文件，请检查文件后重试。");
      if (fileIntents.every((intent) => intent.kind === "markdown")) toast.error(message);
      else { setBulkImportError(message); setBulkImportOpen(true); }
    } finally {
      if (pendingTokens.size) {
        try {
          await invoke("discard_external_tokens", { tokens: [...pendingTokens] });
        } catch (error) {
          setBulkImportError(userErrorFrom(error, "无法清理未读取的桌面文件，请重启织页后重试。"));
        }
      }
    }
  };

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let stopped = false;
    const drain = async () => {
      while (!stopped) {
        const intents = await invoke<ExternalIntent[]>("take_external_intents");
        if (!intents.length) break;
        await externalIntentHandlerRef.current(intents);
      }
    };
    let chain = Promise.resolve();
    const onReady = () => {
      chain = chain.then(drain).catch((error) => {
        if (!stopped) setImportError(userErrorFrom(error, "无法处理桌面导入，请重新打开文件。"));
      });
    };
    window.addEventListener("zhiye:external-intents-ready", onReady);
    onReady();
    return () => {
      stopped = true;
      window.removeEventListener("zhiye:external-intents-ready", onReady);
    };
  }, []);

  const previewBulkImport = async () => {
    const controller = new AbortController();
    bulkImportAbortRef.current = controller;
    setBulkImportBusy(true);
    setBulkImportTask("validating");
    setBulkImportError("");
    setBulkImportNotice("正在校验导入内容…");
    setBulkImportResult(null);
    try {
      const fileError = importFileLimitError(bulkImportKind, bulkImportFiles);
      if (fileError) throw new Error(fileError);
      const markdownFiles: Array<{ path: string; content: string }> = [];
      if (bulkImportKind === "markdown") {
        for (const file of bulkImportFiles) {
          controller.signal.throwIfAborted();
          markdownFiles.push({ path: file.webkitRelativePath || file.name, content: await file.text() });
        }
      }
      if (bulkImportKind === "bundle") {
        setBulkImportPreview(await api.previewBundle(bulkImportFiles[0]!, controller.signal));
      } else {
        const payload = bulkImportKind === "urls"
          ? { kind: "urls" as const, content: bulkImportText }
          : bulkImportKind === "bookmarks"
            ? { kind: "bookmarks" as const, content: await bulkImportFiles[0]?.text() || "" }
            : { kind: "markdown" as const, files: markdownFiles };
        controller.signal.throwIfAborted();
        setBulkImportPreview(await api.previewImport(payload, controller.signal));
      }
      setBulkImportNotice("校验完成，请确认逐项结果与冲突策略。");
    } catch (error) {
      if ((error as Error).name === "AbortError") setBulkImportNotice("已取消校验。");
      else { setBulkImportError((error as Error).message); setBulkImportNotice(""); }
    } finally {
      if (bulkImportAbortRef.current === controller) bulkImportAbortRef.current = null;
      setBulkImportTask(null);
      setBulkImportBusy(false);
    }
  };

  const importPaper = async () => {
    if (paperImportBusy || (paperImportMode === "url" ? !paperImportUrl.trim() : !paperImportFile)) return;
    if (!await confirmDiscardChanges("当前修改尚未保存，仍要导入论文吗？")) return;
    setPaperImportBusy(true);
    setPaperImportError("");
    try {
      const result = paperImportMode === "url"
        ? await api.createPaperFromUrl(paperImportUrl.trim())
        : await api.uploadPaper(paperImportFile!);
      const paper = result.paper || result.duplicate;
      setAiSettingsOpen(false); setSafetyOpen(false); setDiagnosticsOpen(false); setGraphMode(false); focusReader();
      setPaperImportOpen(false);
      setPaperImportUrl("");
      setPaperImportFile(null);
      setListRefresh((value) => value + 1);
      if (paper?.id) {
        setSelectedId(paper.id);
        // The reader owns extraction: page images can only be rendered here, so
        // it hands off to the reader instead of starting a request itself.
        if (result.created) setPaperAutoStart(paper.id);
      }
    } catch (error) {
      setPaperImportError((error as Error).message);
    } finally { setPaperImportBusy(false); }
  };

  const applyBulkImport = async () => {
    if (!bulkImportPreview) return;
    const controller = new AbortController();
    bulkImportAbortRef.current = controller;
    setBulkImportBusy(true);
    setBulkImportTask("importing");
    setBulkImportError("");
    setBulkImportNotice("正在导入知识…");
    try {
      const result = await api.applyImport(bulkImportPreview.id, bulkImportStrategy, controller.signal);
      setBulkImportResult(result);
      setListRefresh((value) => value + 1);
      setHomeRefresh((value) => value + 1);
      void loadCaptureQueue();
      void loadCollections();
      if (!cloudMode) setImportNotice(`批量导入完成：新增 ${result.counts.created}，更新 ${result.counts.updated}，跳过 ${result.counts.skipped}。`);
      setBulkImportNotice(bulkImportPreview.studyRecords ? "研究记录已处理，可在研究工作台查看。" : bulkImportPreview.kind === "bundle" ? "知识包已导入，资料库已刷新。" : "导入完成，资料库已刷新。");
      const currentId = selectedIdRef.current;
      if (currentId && result.items.some((item) => item.status === "updated" && item.documentId === currentId)) {
        const updated = await api.getDocument(currentId);
        if (selectedIdRef.current === currentId) {
          installCurrentDocument(updated);
          setDraft(draftOf(updated));
          setTagText(updated.tags.join(", "));
          updateListItem(updated);
        }
      }
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        setBulkImportNotice("已停止等待导入结果；服务端可能已完成，可再次开始导入以同步结果。");
        setListRefresh((value) => value + 1);
        setHomeRefresh((value) => value + 1);
      } else setBulkImportError((error as Error).message);
    } finally {
      if (bulkImportAbortRef.current === controller) bulkImportAbortRef.current = null;
      setBulkImportTask(null);
      setBulkImportBusy(false);
    }
  };

  const toggleCaptureQueue = async () => {
    if (!captureQueue || closeAttemptRef.current) return;
    setQueueUpdating(true);
    setQueueError("");
    try {
      setCaptureQueue(await api.updateCaptureQueue(!captureQueue.paused));
    } catch (error) {
      setQueueError((error as Error).message);
    } finally {
      setQueueUpdating(false);
    }
  };

  const finishOrganizationUpdate = (updated: KnowledgeDocument, message: string) => {
    if (selectedIdRef.current !== updated.id) return;
    installCurrentDocument(updated);
    setDraft(draftOf(updated));
    setTagText(updated.tags.join(", "));
    updateListItem(updated);
    setListRefresh((value) => value + 1);
    updateOrganizationConflict(null);
    setOrganizationError("");
    setOrganizationNotice(message);
  };

  const commitOrganization = async (
    patch: Omit<DocumentPatch, "revision">,
    successMessage: string,
    baseDocument = currentDocRef.current,
    retryingConflict = false,
    rebase?: OrganizationConflict["rebase"],
  ) => {
    const body = draftRef.current;
    if (
      closeAttemptRef.current || organizationInFlight.current || saveInFlight.current || !baseDocument ||
      baseDocument.status !== "ready" || baseDocument.deletedAt || !body || !draftsEqual(body, draftOf(currentDocRef.current || baseDocument)) ||
      conflict || remoteDraftConflict || (!retryingConflict && organizationConflict)
    ) return false;
    setOrganizationSaving(true);
    setOrganizationError("");
    setOrganizationNotice("");
    return trackOrganizationTask((async () => {
      try {
        const updated = await sendOrganizationPatch(baseDocument, patch);
        finishOrganizationUpdate(updated, successMessage);
        if ("collectionIds" in patch) await loadCollections();
        return true;
      } catch (error) {
        if (
          error instanceof ApiRequestError && error.status === 409 && error.document &&
          selectedIdRef.current === baseDocument.id
        ) {
          updateOrganizationConflict({ server: error.document, patch, successMessage, rebase });
          setOrganizationError("这张织片已在别处更新，请基于最新版本重试或放弃这次更改。");
        } else if (selectedIdRef.current === baseDocument.id) {
          setOrganizationError((error as Error).message);
        }
        return false;
      } finally {
        setOrganizationSaving(false);
      }
    })());
  };

  const saveSourceMetadata = async (event: FormEvent) => {
    event.preventDefault();
    if (!currentDoc || !sourceMetadata || organizationLocked) return;
    const patch = sourceMetadataPatch(sourceMetadata, currentDoc);
    if (!Object.keys(patch).length) return;
    await commitOrganization(patch, "来源信息已保存。");
  };

  const retryOrganizationUpdate = async () => {
    if (!organizationConflict) return;
    const pending = organizationConflict;
    const patch = pending.rebase ? pending.rebase(pending.server) : pending.patch;
    await commitOrganization(patch, pending.successMessage, pending.server, true, pending.rebase);
  };

  const discardOrganizationUpdate = () => {
    if (!organizationConflict) return;
    const server = organizationConflict.server;
    installCurrentDocument(server);
    setDraft(draftOf(server));
    setTagText(server.tags.join(", "));
    updateListItem(server);
    updateOrganizationConflict(null);
    setOrganizationError("");
    setOrganizationNotice("已放弃这次组织与来源信息更改。");
  };

  const toggleFavorite = async () => {
    if (!currentDoc || organizationLocked || metadataDirty) return;
    await commitOrganization(
      { favorite: !currentDoc.favorite },
      currentDoc.favorite ? "已取消收藏。" : "已加入收藏。",
    );
  };

  const toggleArchive = async () => {
    if (!currentDoc || organizationLocked || metadataDirty) return;
    await commitOrganization(
      { archived: !currentDoc.archivedAt },
      currentDoc.archivedAt ? "已取消归档。" : "已归档。",
    );
  };

  const toggleDocumentCollection = async (collectionId: string, checked: boolean) => {
    if (!currentDoc || organizationLocked || metadataDirty) return;
    const ids = currentDoc.collections.map((collection) => collection.id);
    const next = checked ? [...new Set([...ids, collectionId])] : ids.filter((id) => id !== collectionId);
    const rebase = (server: KnowledgeDocument) => {
      const serverIds = server.collections.map((collection) => collection.id);
      return {
        collectionIds: checked
          ? [...new Set([...serverIds, collectionId])]
          : serverIds.filter((id) => id !== collectionId),
      };
    };
    await commitOrganization(
      { collectionIds: next },
      checked ? "已加入专题。" : "已移出专题。",
      currentDoc,
      false,
      rebase,
    );
  };

  const adoptDerivedTags = async (tags: string[]) => {
    const document = currentDocRef.current;
    if (!document || organizationLocked || metadataDirty) throw new Error("请先保存或处理当前更改。");
    const next = [...new Set([...document.tags, ...tags])];
    if (next.length === document.tags.length) return;
    if (!await commitOrganization({ tags: next }, `已采纳 ${next.length - document.tags.length} 个 AI 建议标签。`)) {
      throw new Error("标签尚未采纳，请处理当前更改后重试。");
    }
  };

  const createCollection = async (event: FormEvent) => {
    event.preventDefault();
    const name = collectionName.trim();
    if (!name || organizationInFlight.current || closeAttemptRef.current) return;
    setCollectionAction("create");
    setOrganizationError("");
    setOrganizationNotice("");
    try {
      const created = await trackOrganizationTask(api.createCollection(name));
      invalidateCollectionsLoad();
      setCollections((previous) => [...previous, created].sort((a, b) => a.name.localeCompare(b.name, "zh-CN")));
      setCollectionName("");
      setOrganizationNotice(`已新建专题“${created.name}”。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setCollectionAction(null);
    }
  };

  const renameCollection = async (event: FormEvent) => {
    event.preventDefault();
    if (!renamingCollection || organizationInFlight.current || closeAttemptRef.current) return;
    const name = renamingCollection.name.trim();
    if (!name) return;
    const id = renamingCollection.id;
    setCollectionAction(id);
    setOrganizationError("");
    setOrganizationNotice("");
    try {
      const updated = await trackOrganizationTask(api.updateCollection(id, name));
      invalidateCollectionsLoad();
      setCollections((previous) => previous.map((value) => value.id === id ? updated : value));
      setListRefresh((value) => value + 1);
      const document = currentDocRef.current;
      if (document?.collections.some((value) => value.id === id)) {
        const renamed = {
          ...document,
          collections: document.collections.map((value) => value.id === id ? { id, name: updated.name } : value),
        };
        currentDocRef.current = renamed;
        setCurrentDoc(renamed);
        updateListItem(renamed);
      }
      setRenamingCollection(null);
      setOrganizationNotice(`专题已更名为“${updated.name}”。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setCollectionAction(null);
    }
  };

  const deleteCollection = async (collection: KnowledgeCollection) => {
    if (organizationInFlight.current || closeAttemptRef.current || !await dialogs.confirm(
      `删除专题“${collection.name}”？它将从 ${collection.documentCount} 张织片中移除，文档本身不会删除。`,
      { title: "删除专题", confirmLabel: "删除专题", tone: "danger" },
    )) return;
    if (organizationInFlight.current || closeAttemptRef.current) return;
    setCollectionAction(collection.id);
    setOrganizationError("");
    setOrganizationNotice("");
    try {
      const document = currentDocRef.current;
      const { result, refreshed } = await trackOrganizationTask((async () => {
        const deleted = await api.deleteCollection(collection.id);
        invalidateCollectionsLoad();
        const nextDocument = document?.collections.some((value) => value.id === collection.id)
          ? await api.getDocument(document.id)
          : null;
        return { result: deleted, refreshed: nextDocument };
      })());
      setCollections((previous) => previous.filter((value) => value.id !== collection.id));
      setListRefresh((value) => value + 1);
      setRenamingCollection((value) => value?.id === collection.id ? null : value);
      if (refreshed && selectedIdRef.current === refreshed.id) {
        installCurrentDocument(refreshed);
        setDraft(draftOf(refreshed));
        setTagText(refreshed.tags.join(", "));
        updateListItem(refreshed);
      }
      setOrganizationNotice(`已删除专题“${collection.name}”，从 ${result.affectedDocuments} 张织片中移除。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
      void loadCollections();
    } finally {
      setCollectionAction(null);
    }
  };

  const refreshClassificationData = async () => {
    const [tags] = await Promise.all([api.listManagedTags(), loadCollections()]);
    setManagedTags(tags);
    setListRefresh((value) => value + 1);
    const document = currentDocRef.current;
    if (document) {
      const refreshed = await api.getDocument(document.id);
      if (selectedIdRef.current === refreshed.id) {
        installCurrentDocument(refreshed);
        setDraft(draftOf(refreshed));
        setTagText(refreshed.tags.join(", "));
        updateListItem(refreshed);
      }
    }
  };

  const renameTag = async (tagValue: KnowledgeTag) => {
    const name = (await dialogs.prompt(`将标签“${tagValue.name}”改名为`, {
      title: "修改标签", label: "标签名称", initialValue: tagValue.name, confirmLabel: "保存名称", maxLength: 100,
    }))?.trim();
    if (!name || name === tagValue.name || tagAction || organizationInFlight.current) return;
    setTagAction(tagValue.name);
    setOrganizationError("");
    try {
      const result = await trackOrganizationTask((async () => {
        const response = await api.renameTag(tagValue.name, name);
        await refreshClassificationData();
        return response;
      })());
      setOrganizationNotice(`已在 ${result.affectedDocuments} 张织片中将标签更名为“${name}”。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setTagAction(null);
    }
  };

  const mergeTag = async (tagValue: KnowledgeTag) => {
    const targetName = (await dialogs.prompt(`将标签“${tagValue.name}”合并到哪个标签？`, {
      title: "合并标签", label: "目标标签", confirmLabel: "继续", maxLength: 100,
    }))?.trim();
    if (!targetName || targetName === tagValue.name || tagAction || organizationInFlight.current) return;
    if (!await dialogs.confirm(`将影响 ${tagValue.documentCount} 张织片，源标签将被删除。继续？`, {
      title: "确认合并标签", confirmLabel: "合并标签", tone: "danger",
    })) return;
    if (tagAction || organizationInFlight.current) return;
    setTagAction(tagValue.name);
    setOrganizationError("");
    try {
      const result = await trackOrganizationTask((async () => {
        const response = await api.mergeTag(tagValue.name, targetName);
        await refreshClassificationData();
        return response;
      })());
      setOrganizationNotice(`已合并 ${result.affectedDocuments} 张织片的标签。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setTagAction(null);
    }
  };

  const deleteTag = async (tagValue: KnowledgeTag) => {
    if (tagAction || organizationInFlight.current || !await dialogs.confirm(
      `从 ${tagValue.documentCount} 张织片中移除标签“${tagValue.name}”？文档本身不会删除。`,
      { title: "删除标签", confirmLabel: "删除标签", tone: "danger" },
    )) return;
    if (tagAction || organizationInFlight.current) return;
    setTagAction(tagValue.name);
    setOrganizationError("");
    try {
      const result = await trackOrganizationTask((async () => {
        const response = await api.deleteTag(tagValue.name);
        await refreshClassificationData();
        return response;
      })());
      setOrganizationNotice(`已从 ${result.affectedDocuments} 张织片中移除标签。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setTagAction(null);
    }
  };

  const mergeCollection = async (collection: KnowledgeCollection) => {
    const targetName = (await dialogs.prompt(`将专题“${collection.name}”合并到哪个专题？`, {
      title: "合并专题", label: "目标专题", confirmLabel: "继续", maxLength: 100,
    }))?.trim();
    const target = collections.find((value) => value.name.toLocaleLowerCase() === targetName?.toLocaleLowerCase());
    if (!targetName || !target || target.id === collection.id) {
      if (targetName) setOrganizationError("请输入另一个已有专题的完整名称。");
      return;
    }
    if (!await dialogs.confirm(`将影响 ${collection.documentCount} 张织片，源专题将被删除。继续？`, {
      title: "确认合并专题", confirmLabel: "合并专题", tone: "danger",
    })) return;
    if (collectionAction || organizationInFlight.current) return;
    setCollectionAction(collection.id);
    setOrganizationError("");
    try {
      const result = await trackOrganizationTask((async () => {
        const response = await api.mergeCollection(collection.id, target.id);
        await refreshClassificationData();
        return response;
      })());
      setOrganizationNotice(`已合并 ${result.affectedDocuments} 张织片的专题。`);
    } catch (error) {
      setOrganizationError((error as Error).message);
    } finally {
      setCollectionAction(null);
    }
  };

  const openResolvedDuplicate = async () => {
    if (!resolvedDuplicate || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    if (!await confirmDiscardChanges("当前修改尚未保存，确定打开已有知识吗？")) return;
    if (!resolvedDuplicate || closeAttemptRef.current || lifecycleAction || restoringRevision !== null) return;
    const duplicate = resolvedDuplicate;
    const guard = beginNavigation();
    setResolvedDuplicate(null);
    setDuplicateNotice("");
    try {
      if (!await revealDocument(duplicate, guard)) {
        if (navigationGenerationRef.current === guard.generation && selectedIdRef.current === guard.selectedId) {
          setResolvedDuplicate(duplicate);
        }
        return;
      }
      if (currentDoc) keptDuplicateIdsRef.current.add(currentDoc.id);
      keptDuplicateIdsRef.current.add(duplicate.id);
      const notice = duplicate.deletedAt ? "重复知识在回收站中，可在右侧恢复。" : "已打开已有知识；当前条目仍完整保留。";
      if (cloudMode) toast.success(notice);
      else setImportNotice(notice);
    } catch (error) {
      if (canApplyNavigation(guard)) {
        setResolvedDuplicate(duplicate);
        setDetailError((error as Error).message);
      }
    }
  };

  const keepResolvedDuplicate = () => {
    if (currentDoc) keptDuplicateIdsRef.current.add(currentDoc.id);
    setResolvedDuplicate(null);
    setDuplicateNotice("已保留两张织片，当前条目没有被删除。");
  };

  const cacheCurrentSession = () => {
    if (!cloudMode || sessionScopeInvalidatedRef.current) return;
    const document = currentDocRef.current, liveDraft = draftRef.current;
    if (!document || document.id !== selectedIdRef.current || document.kind !== "article" || document.status !== "ready" || document.deletedAt || !liveDraft) return;
    const editor = markdownEditorRef.current?.snapshot() ?? (editorSessionRef.current?.id === document.id ? editorSessionRef.current.snapshot : undefined);
    const entry: DocumentSession = activeSessionRef.current?.document.id === document.id ? activeSessionRef.current : {
      document, draft: liveDraft, epoch: currentDataEpoch(), mode, editing: cloudEditing, longPreview: longPreviewDocumentId === document.id,
      scrolls: {}, conflict, error: saveError, phase: saveState,
    };
    Object.assign(entry, {
      document, draft: { ...liveDraft, tags: [...liveDraft.tags] },
      mode, editing: cloudEditing, longPreview: longPreviewDocumentId === document.id,
      editor,
      // Keep only a complete, bounded parse for the exact source; never reuse a
      // deferred tree from the wrong document or replay stale source offsets.
      analysis: outlineSource === normalizedLiveSource && outlineSource.length <= 250_000 && analysis !== undefined
        ? { source: outlineSource, data: analysis } : undefined,
      scrolls: captureSessionScrolls(readerScrollRef.current), conflict, phase: saveState, error: saveError,
    });
    documentSessions.put(document.id, entry);
    activeSessionRef.current = null;
    return entry;
  };

  const saveSessionInBackground = (entry: DocumentSession) => {
    if (entry.saving || entry.conflict || draftsEqual(entry.document, entry.draft)) return;
    const id = entry.document.id, base = entry.document, sent = entry.draft;
    const isLive = () => activeSessionRef.current === entry && selectedIdRef.current === id && currentDocRef.current?.id === id;
    const stillScoped = () => !sessionScopeInvalidatedRef.current && currentDataEpoch() === entry.epoch;
    // Keep a failed draft on its original tab, never install the result into
    // whichever document happens to be selected when this request finishes.
    entry.error = "";
    entry.phase = "idle";
    const save = async () => {
      try {
        if (!stillScoped()) throw new Error("知识库发生变化，请刷新后继续。");
        const updated = await api.updateDocument(id, { title: sent.title, markdown: sent.markdown, revision: base.revision, recordHistory: sidebar.recordHistory });
        if (!stillScoped()) {
          entry.phase = "error";
          entry.error = "知识库身份或数据版本已变更，修改仍保留在内存中。";
          return;
        }
        const latestDraft = isLive() ? draftRef.current : entry.draft;
        entry.document = updated;
        if (latestDraft && draftsEqual(latestDraft, sent)) entry.draft = draftOf(updated);
        else if (latestDraft) entry.draft = latestDraft;
        entry.phase = "idle"; // silent: no success toast or transient saved indicator
        if (isLive()) {
          installCurrentDocument(updated);
          if (latestDraft && draftsEqual(latestDraft, sent)) {
            draftRef.current = entry.draft;
            setDraft(entry.draft);
            setTagText(updated.tags.join(", "));
          }
          setSaveState("idle");
          setSaveError("");
        }
        updateListItem(updated);
        setOpenDocuments(tabs => tabs.map(tab => tab.id === id ? { ...tab, title: updated.title } : tab));
        setListRefresh(value => value + 1);
        if (updated.title !== base.title || updated.folderId !== base.folderId) setHomeRefresh(value => value + 1);
      } catch (cause) {
        const error = cause as Error;
        entry.conflict = cause instanceof ApiRequestError && cause.status === 409 ? cause.document ?? null : null;
        entry.error = error.message;
        entry.phase = entry.conflict ? "conflict" : "error";
        if (isLive()) {
          setConflict(entry.conflict);
          setSaveError(entry.error);
          setSaveState(entry.phase);
        } else if (!sessionScopeInvalidatedRef.current) {
          toast.error(`“${base.title}”未能自动保存；修改仍保留在标签页中。`);
        }
      } finally {
        entry.saving = undefined;
        updateSessionVersion(value => value + 1);
      }
    };
    entry.saving = save().then(() => {
      // A user may return and edit while the previous switch-save is pending,
      // then leave again. Serialize the new snapshot against the new revision.
      if (!isLive() && stillScoped() && !entry.error && !entry.conflict && !draftsEqual(entry.draft, draftOf(entry.document)) && documentSessions.get(id, entry.epoch) === entry) saveSessionInBackground(entry);
    });
  };

  const selectDocument = async (id: string, restorePosition = true, retainSession = true): Promise<boolean> => {
    if (closeAttemptRef.current || organizationInFlight.current || id === selectedIdRef.current || lifecycleAction || restoringRevision !== null || navigationSwitchRef.current || (cloudMode && sessionScopeInvalidatedRef.current)) return false;
    if (cloudMode && retainSession && !studyDirtyRef.current && !homeDirtyRef.current && !paperDirty && !metadataDirty &&
        !organizationConflict && !remoteDraftConflict && currentDocRef.current?.kind !== "paper") {
      if (editorComposing || markdownEditorRef.current?.isUploading()) {
        toast.error(editorComposing ? "请结束当前输入后再切换文章。" : "图片正在插入，请完成后再切换文章。");
        return false;
      }
      // If a manual/periodic save is already in flight, observe its updated
      // revision before attempting a second write. Do not save the old base.
      if (activeSavePromise.current && saveInFlight.current) {
        navigationSwitchRef.current = true;
        const original = selectedIdRef.current;
        await activeSavePromise.current;
        navigationSwitchRef.current = false;
        if (selectedIdRef.current !== original) return false;
        // Wait for the save state to commit before taking the snapshot.
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        return selectDocumentRef.current(id, restorePosition, retainSession);
      }
      const entry = cacheCurrentSession();
      if (entry && !sessionScopeInvalidatedRef.current) saveSessionInBackground(entry);
      else if (currentDocRef.current?.id === selectedIdRef.current && currentDirtyDraft()) return false;
      invalidateNavigation();
      setReadingAnchorTarget(restorePosition ? null : id);
      setSelectedId(id);
      setInkDirectory(false);
      return true;
    }
    if (!await confirmDiscardChanges("当前修改尚未保存，确定离开吗？")) return false;
    if (closeAttemptRef.current || organizationInFlight.current || id === selectedIdRef.current || lifecycleAction || restoringRevision !== null) return false;
    invalidateNavigation();
    setReadingAnchorTarget(restorePosition ? null : id);
    setSelectedId(id);
    setInkDirectory(false);
    return true;
  };
  const selectDocumentRef = useRef(selectDocument);
  useLayoutEffect(() => { selectDocumentRef.current = selectDocument; });

  const openGraphDocument = async (id: string) => {
    if (await selectDocument(id, true, false)) {
      graphReturnRef.current = true;
      setGraphMode(false);
    }
  };

  const toggleCloudEditing = async () => {
    if (!currentDoc || !draft) return;
    if (cloudEditing) {
      if (cloudMode && activeSessionRef.current?.saving) { toast.error("文章正在后台保存，请稍后返回阅读。"); return; }
      // Snapshot the visible viewport before the discard dialog can restore
      // saved text or destroy the CodeMirror state.
      const readerReturn = cloudMode ? readerEditorPosition.captureReaderReturn() : null;
      if ((dirty || metadataDirty) && !await confirmDiscardChanges("当前修改尚未保存，确定返回阅读吗？")) return;
      if (selectedIdRef.current !== currentDoc.id || currentDocRef.current?.id !== currentDoc.id || !draftRef.current || !cloudEditingRef.current) return;
      const readable = conflict ?? currentDocRef.current;
      if (cloudMode && readerEditorPosition.restoreReaderReturn(readerReturn, readable.id, readable.markdown)) setReadingAnchorTarget(readable.id);
      if (conflict) {
        installCurrentDocument(conflict);
        updateListItem(conflict);
      }
      setDraft(draftOf(readable));
      setConflict(null);
      setSaveState("idle");
      setSaveError("");
      if (cloudMode) setRestoredSession(null);
    } else if (cloudMode) {
      readerEditorPosition.captureReading();
      // An explicit reading opt-in carries into editing. Otherwise a long
      // document keeps the existing performance guard, without changing the preference.
      const preferred = preferredMode.current;
      setMode(longPreviewAllowed ? preferred : "edit");
      setRestoredSession(null);
    } else setMode("split");
    setCloudEditing((value) => !value);
  };

  const dismissSelectedDocument = (removeTab = true) => {
    if (removeTab) setOpenDocuments((tabs) => tabs.filter((tab) => tab.id !== selectedIdRef.current));
    setSelectedId(null);
    if (graphReturnRef.current) {
      graphReturnRef.current = false;
      setGraphMode(true);
    }
  };

  const closeDocument = async () => {
    if (cloudMode && activeSessionRef.current?.saving) { toast.error("文章正在后台保存，请稍后离开。"); return false; }
    if (closeAttemptRef.current || organizationInFlight.current || lifecycleAction || restoringRevision !== null) return false;
    if (!await confirmDiscardChanges("当前修改尚未保存，确定离开吗？")) return false;
    if (closeAttemptRef.current || organizationInFlight.current || lifecycleAction || restoringRevision !== null) return false;
    if (cloudMode && !dirty && !metadataDirty && !hasUnsavedChanges) cacheCurrentSession();
    invalidateNavigation();
    dismissSelectedDocument(false);
    return true;
  };

  const openKnowledgeMap = async () => {
    if (closing || (!graphMode && !await canLeaveLibraryPage())) return;
    if (paperInk) {
      setLibraryCollapsed(true);
      setInkDirectory(false);
    }
    if (graphMode) return;
    graphReturnRef.current = false;
    setSelectedId(null);
    setGraphMounted(true);
    setGraphMode(true);
  };

  const closeDocumentTab = async (id: string) => {
    if (closing || organizationInFlight.current || lifecycleAction || restoringRevision !== null) return;
    if (id !== selectedIdRef.current) {
      const entry = documentSessions.get(id, currentDataEpoch());
      if (cloudMode && entry && (entry.saving || !draftsEqual(entry.draft, draftOf(entry.document)))) {
        if (entry.saving) { toast.error("文章正在后台保存，请稍后关闭。"); return; }
        if (!await dialogs.confirm("此文章仍有未保存修改，确定关闭并放弃吗？", { title: "存在未保存修改", confirmLabel: "继续并放弃", tone: "warning" })) return;
        if (selectedIdRef.current === id || documentSessions.get(id, currentDataEpoch()) !== entry) return;
      }
      documentSessions.delete(id);
      setOpenDocuments((tabs) => tabs.filter((tab) => tab.id !== id));
      updateSessionVersion(value => value + 1);
      return;
    }
    if (cloudMode && (activeSessionRef.current?.saving || saveInFlight.current)) { toast.error("文章正在保存，请稍后关闭。"); return; }
    const index = openDocuments.findIndex((tab) => tab.id === id);
    const neighbor = openDocuments[index + 1] ?? openDocuments[index - 1];
    if (neighbor) {
      if (!await selectDocument(neighbor.id, true, !cloudMode)) return;
      documentSessions.delete(id);
      setOpenDocuments((tabs) => tabs.filter((tab) => tab.id !== id));
    } else if (await closeDocument()) {
      documentSessions.delete(id);
      setOpenDocuments((tabs) => tabs.filter((tab) => tab.id !== id));
    }
    updateSessionVersion(value => value + 1);
  };

  const returnToLibrary = async () => {
    if (!await closeDocument()) return false;
    setHomeDirectoryOpen(false);
    setAiSettingsOpen(false);
    setDiagnosticsOpen(false);
    setSafetyOpen(false);
    return true;
  };

  const canLeaveLibraryPage = async () => {
    if (cloudMode && activeSessionRef.current?.saving) { toast.error("文章正在后台保存，请稍后离开。"); return false; }
    if (closeAttemptRef.current || organizationInFlight.current || lifecycleAction || restoringRevision !== null) return false;
    if (!await confirmDiscardChanges("当前修改尚未保存，确定离开吗？")) return false;
    if (closeAttemptRef.current || organizationInFlight.current || lifecycleAction || restoringRevision !== null) return false;
    if (cloudMode && !dirty && !metadataDirty && !hasUnsavedChanges) cacheCurrentSession();
    invalidateNavigation();
    return true;
  };

  const resetLibraryView = (view: LibraryView) => {
    graphReturnRef.current = false;
    setGraphMode(false);
    setLibraryView(view);
    setSidebarSearch(false);
    setLibraryCollapsed(false);
    setAiSettingsOpen(false);
    setSafetyOpen(false);
    setDiagnosticsOpen(false);
    setInTrash(view === "trash");
    setPage(1);
    setItems([]);
    setSelectedId(null);
    setSelectedIds(new Set());
    setQuery("");
    setSearchScope("all");
    setTag("");
    setCollectionFilter("");
    setFavoriteFilter(view === "favorites" ? true : undefined);
    setImportNotice("");
  };

  const applyLibraryView = async (view: LibraryView) => {
    if (!await canLeaveLibraryPage()) return false;
    resetLibraryView(view);
    return true;
  };

  const historyLocked = closing || organizationSaving || batchBusy || captureApplying || Boolean(collectionAction || tagAction) ||
    navigationMutationLocked || saveState === "saving" || discardPromptOpen;
  const travel = async (step: -1 | 1) => {
    const target = step < 0 ? visits.back : visits.forward;
    if (!target || historyLocked || !await canLeaveLibraryPage()) return;
    visits.move(step);
    if (target.view !== libraryView || target.search !== sidebarSearch) resetLibraryView(target.view);
    setSidebarSearch(target.search);
    setLibraryCollapsed(target.collapsed);
    setInkDirectory(narrowWorkspace && !target.documentId && !target.map);
    setReadingAnchorTarget(null);
    graphReturnRef.current = target.fromMap;
    if (target.map) setGraphMounted(true);
    setGraphMode(target.map);
    setSelectedId(target.documentId);
  };

  const returnToDirectory = async () => {
    if (await closeDocument() && narrowWorkspace) {
      setHomeDirectoryOpen(true);
      setLibraryCollapsed(false);
    }
  };

  const toggleDirectory = async () => {
    if (narrowWorkspace && !selectedIdRef.current && !graphMode && !aiSettingsOpen && !safetyOpen && !diagnosticsOpen) {
      if (homeDirtyRef.current && !await confirmDiscardChanges("首页布置尚未保存，确定打开资料目录吗？")) return;
      setHomeDirectoryOpen(value => !value); setLibraryCollapsed(false); return;
    }
    if (graphMode) {
      const returnToGraph = graphReturnRef.current;
      graphReturnRef.current = false;
      if (!await closeDocument()) { graphReturnRef.current = returnToGraph; return; }
      setGraphMode(false);
      setLibraryCollapsed(false);
      return;
    }
    if (aiSettingsOpen || safetyOpen || diagnosticsOpen) { await applyLibraryView("all"); return; }
    if (window.matchMedia("(max-width: 820px)").matches && selectedIdRef.current) {
      if (!await closeDocument()) return;
      setHomeDirectoryOpen(true);
      setLibraryCollapsed(false);
    } else setLibraryCollapsed((value) => !value);
  };

  const openSidebarSearch = async () => {
    setHomeDirectoryOpen(true);
    if (sidebarSearch && !graphMode && !aiSettingsOpen && !safetyOpen && !diagnosticsOpen) {
      if (window.matchMedia("(max-width: 820px)").matches && selectedIdRef.current && !await closeDocument()) return;
      setLibraryCollapsed(false);
      window.requestAnimationFrame(() => sidebarSearchRef.current?.focus());
      return;
    }
    if (!await canLeaveLibraryPage()) return;
    resetLibraryView("all");
    setSidebarSearch(true);
    window.requestAnimationFrame(() => sidebarSearchRef.current?.focus());
  };

  const openQuickActions = () => setQuickSearch("");

  const runBatchAction = async () => {
    if (
      !batchAction || !selectedIds.size || batchBusy || (inTrash && listLoading) || hasUnsavedChanges ||
      organizationInFlight.current || (inTrash && itemsContextRef.current !== listContextKey) ||
      selectionContextRef.current !== listContextKey
    ) return;
    const requestContext = listContextKey;
    let value: string | undefined;
    if (batchAction === "add-tag" || batchAction === "remove-tag") {
      value = (await dialogs.prompt(batchAction === "add-tag" ? "输入要添加的标签" : "输入要移除的标签", {
        title: batchAction === "add-tag" ? "批量添加标签" : "批量移除标签",
        label: "标签名称", confirmLabel: "继续", maxLength: 100,
      }))?.trim();
      if (!value) return;
    }
    if (batchAction === "add-collection" || batchAction === "remove-collection") {
      value = batchCollectionId;
      if (!value) return;
    }
    if (batchAction === "trash" && !await dialogs.confirm(`将全部已选的 ${selectedIds.size} 张织片（包括其他页的选择）移入回收站？之后可以恢复。`, {
      title: "批量删除", confirmLabel: "删除资料", tone: "danger",
    })) return;
    if (batchBusy || (inTrash && listLoading) || organizationInFlight.current || (inTrash && itemsContextRef.current !== listContextKey)) return;
    const documents = [...selectedIds].flatMap((id) => {
      const revision = selectedDocumentRevisionsRef.current.get(id) ?? items.find((item) => item.id === id)?.revision;
      return revision === undefined ? [] : [{ id, revision }];
    });
    if (documents.length !== selectedIds.size) { setBatchError("选中的知识已更新，请重新选择。"); return; }
    setBatchBusy(true);
    setBatchError("");
    setBatchNotice("");
    try {
      await trackOrganizationTask((async () => {
        const result = await api.batchDocuments({
          documents,
          action: batchAction,
          value,
        });
        if (listContextRef.current === requestContext) {
          setBatchNotice(`已处理全部已选的 ${result.affectedDocuments} 张织片。`);
          if (selectedIdRef.current && (batchAction === "trash" || batchAction === "restore")) {
            invalidateNavigation();
            dismissSelectedDocument();
          } else if (selectedIdRef.current) {
            try {
              const document = await api.getDocument(selectedIdRef.current);
              installCurrentDocument(document);
              setDraft(draftOf(document));
              setTagText(document.tags.join(", "));
              updateListItem(document);
            } catch {
              dismissSelectedDocument();
            }
          }
        }
        selectionContextRef.current = null;
        setSelectedIds(new Set());
        setBatchAction("");
        setListRefresh((value) => value + 1);
        if (batchAction === "trash" || batchAction === "restore") setHomeRefresh((value) => value + 1);
        await loadCollections();
      })());
    } catch (error) {
      setBatchError((error as Error).message);
    } finally {
      setBatchBusy(false);
    }
  };

  const exportPortable = async (scope: "selected" | "all") => {
    if (portableExporting) {
      portableExportAbortRef.current?.abort();
      return;
    }
    if (closeAttemptRef.current || (inTrash && listLoading)) return;
    const documentIds = scope === "selected" ? [...selectedIds] : [];
    if (
      inTrash || (scope === "selected" && (
        !documentIds.length || selectionContextRef.current !== listContextKey
      ))
    ) return;
    const controller = new AbortController();
    portableExportAbortRef.current = controller;
    setPortableExporting(scope);
    setPortableNotice(scope === "all" ? "正在导出全部知识包…" : `正在导出所选 ${documentIds.length} 张织片…`);
    setPortableError("");
    try {
      const { blob, fileName } = await api.exportPortable(scope, documentIds, controller.signal);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setPortableNotice(`知识包已生成：${fileName}`);
    } catch (error) {
      if ((error as Error).name === "AbortError") setPortableNotice("已取消知识包导出。");
      else setPortableError((error as Error).message);
    } finally {
      if (portableExportAbortRef.current === controller) portableExportAbortRef.current = null;
      setPortableExporting(null);
    }
  };

  const alignLibraryWithDocument = (document: KnowledgeDocument) => {
    const targetIsTrash = Boolean(document.deletedAt);
    if (targetIsTrash === inTrash) {
      updateListItem(document);
      return;
    }
    setInTrash(targetIsTrash);
    setPage(1);
    setItems([]);
    setTag("");
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key.toLowerCase() === "x") {
      const checkbox = (document.activeElement as HTMLElement | null)?.closest(".document-row-wrap")?.querySelector<HTMLInputElement>(".row-select input");
      if (checkbox && !checkbox.disabled) {
        event.preventDefault();
        checkbox.click();
      }
      return;
    }
    const key = event.key.toLowerCase();
    if (key !== "arrowdown" && key !== "arrowup" && key !== "j" && key !== "k") return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".document-row")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, index + (key === "arrowdown" || key === "j" ? 1 : -1)))]?.focus();
  };

  useEffect(() => {
    const handleShortcuts = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (bulkImportOpen || guideOpen || shortcutHelp) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("dialog, [popover]") || document.querySelector("dialog[open]")) return;
      const editing = Boolean(target?.closest("input, textarea, select, [role='combobox'], [contenteditable='true']"));
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openQuickActions();
        return;
      }
      if (!editing && event.key === "/") {
        event.preventDefault();
        openQuickActions();
      } else if (!editing && event.key === "?") {
        event.preventDefault();
        setShortcutHelp(true);
      } else if (!editing && (event.key.toLowerCase() === "j" || event.key.toLowerCase() === "k") && !libraryListRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        const rows = [...(libraryListRef.current?.querySelectorAll<HTMLButtonElement>(".document-row") || [])];
        (rows.find((row) => row.getAttribute("aria-current") === "true") || rows[0])?.focus();
      } else if (event.key === "Escape") {
        if (shortcutHelp) setShortcutHelp(false);
        else if (collectionsOpen || qualityOpen || captureHistoryOpen || derivedOpen) {
          setCollectionsOpen(false);
          setQualityOpen(false);
          setCaptureHistoryOpen(false);
          setDerivedOpen(false);
        } else if (!editing) void closeDocument();
      }
    };
    window.addEventListener("keydown", handleShortcuts);
    return () => window.removeEventListener("keydown", handleShortcuts);
  }, [bulkImportOpen, captureHistoryOpen, closeDocument, collectionsOpen, derivedOpen, guideOpen, qualityOpen, shortcutHelp, openQuickActions]);

  const retryCapture = async () => {
    if (!currentDoc) return;
    setRetrying(true);
    setDetailError("");
    try {
      const updated = await api.retryDocument(currentDoc.id);
      if (updated.kind === "article") setHomeRefresh((value) => value + 1);
      installCurrentDocument(updated);
      setDraft(draftOf(updated));
      setTagText(updated.tags.join(", "));
      updateListItem(updated);
      if (cloudMode) queueAutoTitle(currentDoc.id);
      void loadCaptureQueue();
    } catch (error) {
      setDetailError((error as Error).message);
    } finally {
      setRetrying(false);
    }
  };

  const beginManualExcerpt = async () => {
    if (!currentDoc || retrying) return;
    setRetrying(true);
    try {
      const updated = await api.convertFailedDocumentToManual(currentDoc.id, currentDoc.revision);
      installCurrentDocument(updated);
      updateListItem(updated);
      setDraft(draftOf(updated));
      setMode("edit");
      setDraftNotice("已保留原链接。请粘贴正文并保存；自动收取失败记录仍可在收取记录中查看。");
      setListRefresh((value) => value + 1);
      setHomeRefresh((value) => value + 1);
    } catch (error) {
      setDetailError((error as Error).message);
    } finally {
      setRetrying(false);
    }
  };

  const cancelCapture = async () => {
    if (!currentDoc || currentDoc.status !== "queued" || closeAttemptRef.current) return;
    const documentId = currentDoc.id;
    setCancelling(true);
    setDetailError("");
    try {
      const updated = await api.cancelDocument(documentId);
      if (selectedIdRef.current !== documentId) return;
      installCurrentDocument(updated);
      setDraft(draftOf(updated));
      setTagText(updated.tags.join(", "));
      updateListItem(updated);
      void loadCaptureQueue();
    } catch (error) {
      if (selectedIdRef.current === documentId) setDetailError((error as Error).message);
    } finally {
      setCancelling(false);
    }
  };

  const moveToTrash = async () => {
    if (closeAttemptRef.current || organizationInFlight.current || remoteDraftConflict || organizationConflict || !currentDoc || hasUnsavedChanges) return;
    const document = currentDoc;
    if (!await dialogs.confirm(`把“${document.title || "未命名织片"}”移入回收站？之后可以恢复。`, {
      title: "删除资料", confirmLabel: "删除资料", tone: "danger",
    })) return;
    if (closeAttemptRef.current || organizationInFlight.current || currentDocRef.current?.id !== document.id || remoteDraftConflict || organizationConflict || hasUnsavedChanges) return;
    setLifecycleAction("delete");
    setDetailError("");
    try {
      const deleted = await api.deleteDocument(document.id, document.revision);
      setHomeRefresh((value) => value + 1);
      installCurrentDocument(deleted);
      if (deleted.kind === "paper") setPaperAutoStart(null);
      setDraft(draftOf(deleted));
      setTagText(deleted.tags.join(", "));
      setInTrash(true);
      setPage(1);
      setItems([]);
      focusReader();
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        installCurrentDocument(error.document);
        setDraft(draftOf(error.document));
        setTagText(error.document.tags.join(", "));
        alignLibraryWithDocument(error.document);
      }
      setDetailError((error as Error).message);
    } finally {
      setLifecycleAction(null);
    }
  };

  const trashDirectoryDocument = async (document: DocumentSummary) => {
    if (currentDocRef.current?.id === document.id) {
      if (currentDirtyDraft() || currentDirtySourceMetadata() || remoteDraftConflict || organizationConflict) {
        toast.error("请先保存或放弃当前修改，再删除这张织片。");
        return;
      }
      await moveToTrash();
      setListRefresh((value) => value + 1);
      void loadFolders();
      return;
    }
    if (closeAttemptRef.current || !await dialogs.confirm(`把“${document.title || "未命名织片"}”移入回收站？之后可以恢复。`, {
      title: "删除资料", confirmLabel: "删除资料", tone: "danger",
    })) return;
    try {
      const cached = documentSessions.get(document.id, currentDataEpoch());
      if (cached && (cached.saving || !draftsEqual(cached.draft, draftOf(cached.document)))) {
        toast.error("请先保存或放弃该文章标签页中的修改，再删除。"); return;
      }
      const deleted = await api.deleteDocument(document.id, document.revision);
      documentSessions.delete(document.id);
      updateListItem(deleted);
      setHomeRefresh((value) => value + 1);
      setListRefresh((value) => value + 1);
      await loadFolders();
      toast.success("已删除资料。");
    } catch (error) {
      if (error instanceof ApiRequestError && error.document) updateListItem(error.document);
      setListRefresh((value) => value + 1);
      void loadFolders();
      toast.error(error instanceof ApiRequestError && error.status === 409 ? "织片已在别处变化，未删除；请刷新后重试。" : (error as Error).message);
    }
  };

  const restoreFromTrash = async () => {
    if (closeAttemptRef.current || importing || !currentDoc?.deletedAt || currentDoc.id !== selectedIdRef.current) return;
    const document = currentDoc;
    const guard = beginNavigation();
    const recovered = dirty && draft ? { ...draft, tags: [...draft.tags] } : null;
    setLifecycleAction("restore");
    setDetailError("");
    try {
      const restored = await api.restoreDocument(document.id, document.revision);
      if (restored.kind === "article") setHomeRefresh((value) => value + 1);
      if (!canApplyNavigation(guard)) return;
      installCurrentDocument(restored);
      if (recovered) {
        setDraft(recovered);
        setTagText(recovered.tags.join(", "));
        setConflict(restored);
        setSaveState("conflict");
      } else {
        setDraft(draftOf(restored));
        setTagText(restored.tags.join(", "));
      }
      setInTrash(false);
      setPage(1);
      setItems([]);
      focusReader();
    } catch (error) {
      if (!canApplyNavigation(guard)) return;
      if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        installCurrentDocument(error.document);
        alignLibraryWithDocument(error.document);
        if (recovered) {
          setDraft(recovered);
          setTagText(recovered.tags.join(", "));
          setConflict(error.document);
          setSaveState("conflict");
        } else {
          setDraft(draftOf(error.document));
          setTagText(error.document.tags.join(", "));
        }
      }
      setDetailError((error as Error).message);
    } finally {
      setLifecycleAction(null);
    }
  };

  const permanentlyDelete = async () => {
    if (closeAttemptRef.current || organizationInFlight.current || !currentDoc || hasUnsavedChanges || conflict || organizationConflict || remoteDraftConflict) return;
    const document = currentDoc;
    if (!await dialogs.confirm(`永久删除“${document.title || "未命名织片"}”？网页存档和历史版本也会被删除，删除后无法恢复。`, {
      title: "永久删除", confirmLabel: "永久删除", tone: "danger",
    })) return;
    if (closeAttemptRef.current || organizationInFlight.current || currentDocRef.current?.id !== document.id || hasUnsavedChanges || conflict || organizationConflict || remoteDraftConflict) return;
    setLifecycleAction("permanent");
    setDetailError("");
    try {
      const stored = persistedDraftRef.current;
      await api.permanentlyDeleteDocument(
        document.id,
        document.revision,
        stored?.documentId === document.id ? stored.draftRevision : null,
      );
      setItems((previous) => previous.filter((item) => item.id !== document.id));
      setTotal((value) => Math.max(0, value - 1));
      visits.forget(document.id);
      selectedDocumentRevisionsRef.current.delete(document.id);
      setSelectedIds((previous) => { const next = new Set(previous); next.delete(document.id); return next; });
      setPage(1);
      invalidateNavigation();
      dismissSelectedDocument();
      focusReader();
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "DRAFT_EXISTS") {
        try {
          await reloadDraftConflict(document.id);
        } catch (reloadError) {
          setDetailError((reloadError as Error).message);
          return;
        }
        setDetailError((error as Error).message);
        return;
      }
      if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        installCurrentDocument(error.document);
        alignLibraryWithDocument(error.document);
        if (error.code !== "DRAFT_EXISTS") {
          setDraft(draftOf(error.document));
          setTagText(error.document.tags.join(", "));
        }
      }
      setDetailError((error as Error).message);
    } finally {
      setLifecycleAction(null);
    }
  };

  const permanentlyDeleteListItem = async (document: DocumentSummary) => {
    if (batchBusy || listLoading) return;
    if (currentDocRef.current?.id === document.id) {
      await permanentlyDelete();
      return;
    }
    const requestContext = listContextKey;
    setBatchBusy(true);
    setBatchError("");
    try {
      const stored = cloudMode ? null : await api.getDocumentDraft(document.id);
      if (!await dialogs.confirm(`永久删除“${document.title || "未命名织片"}”？${stored ? "检测到未保存草稿；草稿、" : ""}网页存档和历史版本也会被删除，删除后无法恢复。`, {
        title: "永久删除", confirmLabel: "永久删除", tone: "danger",
      })) return;
      await api.permanentlyDeleteDocument(document.id, document.revision, stored?.draftRevision ?? null);
      visits.forget(document.id);
      documentSessions.delete(document.id);
      setOpenDocuments((tabs) => tabs.filter((tab) => tab.id !== document.id));
      selectedDocumentRevisionsRef.current.delete(document.id);
      setSelectedIds((previous) => { const next = new Set(previous); next.delete(document.id); return next; });
      if (listContextRef.current === requestContext) {
        setItems((previous) => previous.filter((item) => item.id !== document.id));
        setTotal((value) => Math.max(0, value - 1));
        setPage(1);
      } else setListRefresh((value) => value + 1);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409 && error.document) updateListItem(error.document);
      setBatchError((error as Error).message);
    } finally {
      setBatchBusy(false);
    }
  };

  const toggleCaptureHistory = () => {
    if (closeAttemptRef.current || !currentDoc) return;
    setQualityOpen(false);
    setCollectionsOpen(false);
    setDerivedOpen(false);
    setCaptureHistoryOpen((value) => !value);
  };

  const toggleQuality = () => {
    if (closeAttemptRef.current || !currentDoc) return;
    setCaptureHistoryOpen(false);
    setCollectionsOpen(false);
    setDerivedOpen(false);
    setQualityOpen((value) => !value);
  };

  const toggleCollectionManager = () => {
    if (closeAttemptRef.current || !currentDoc) return;
    setCaptureHistoryOpen(false);
    setQualityOpen(false);
    setDerivedOpen(false);
    setRenamingCollection(null);
    if (!collectionsOpen) {
      void api.listManagedTags().then(setManagedTags).catch((error) => setOrganizationError((error as Error).message));
    }
    setCollectionsOpen((value) => !value);
  };

  const toggleDerived = () => {
    if (closeAttemptRef.current || !currentDoc) return;
    setCaptureHistoryOpen(false);
    setQualityOpen(false);
    setCollectionsOpen(false);
    if (inkWorkspace && !showTools) {
      setInkTools(true);
      setInkDirectory(false);
      setDerivedPreferredType("summary");
      setDerivedOpen(true);
      return;
    }
    setDerivedOpen((value) => {
      if (!value) setDerivedPreferredType("summary");
      return !value;
    });
  };

  const openTranslation = () => {
    if (closeAttemptRef.current || !currentDoc) return;
    setCaptureHistoryOpen(false);
    setQualityOpen(false);
    setCollectionsOpen(false);
    if (inkWorkspace && !showTools) {
      setInkTools(true);
      setInkDirectory(false);
    }
    setDerivedPreferredType("translation");
    setDerivedOpen(true);
  };

  const applyReextraction = async (
    preview: ReextractionPreview,
    applyTitle: boolean,
    applyMarkdown: boolean,
  ) => {
    if (closeAttemptRef.current || !currentDoc || !draft || (!applyTitle && !applyMarkdown)) return;
    setCaptureApplying(true);
    try {
      await draftSaveChain.current;
      const current = currentDocRef.current;
      const value = draftRef.current;
      if (!current || !value || current.id !== currentDoc.id || !draftsEqual(value, draftOf(current))) {
        throw new Error("请先保存或放弃当前编辑，再采纳整理结果。");
      }
      if (current.revision !== preview.baseRevision) {
        throw new Error("文档已变化，请重新从快照生成对比。");
      }
      const stored = persistedDraftRef.current;
      if (stored?.documentId === current.id) {
        await tombstoneDraft(current.id, stored.draftRevision);
        await draftSaveChain.current;
      }
      const updated = await api.updateDocument(current.id, {
        revision: preview.baseRevision,
        recordHistory: sidebar.recordHistory,
        ...(applyTitle ? { title: preview.after.title } : {}),
        ...(applyMarkdown ? { markdown: preview.after.markdown } : {}),
      });
      if (updated.title !== current.title) setHomeRefresh((value) => value + 1);
      if (selectedIdRef.current === updated.id) {
        installCurrentDocument(updated);
        setDraft(draftOf(updated));
        setTagText(updated.tags.join(", "));
        setSaveState("saved");
        updateListItem(updated);
      }
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        if (selectedIdRef.current === error.document.id) {
          installCurrentDocument(error.document);
          setDraft(draftOf(error.document));
          setTagText(error.document.tags.join(", "));
          alignLibraryWithDocument(error.document);
        }
        throw new Error("文档已在别处变化，请重新从快照生成对比。");
      }
      throw error;
    } finally {
      setCaptureApplying(false);
    }
  };

  const restoreRevision = async (revision: DocumentRevision) => {
    if (closeAttemptRef.current || organizationInFlight.current || saveInFlight.current || importing || !currentDoc ||
      currentDocRef.current?.id !== currentDoc.id || selectedIdRef.current !== currentDoc.id || !sidebar.recordHistory ||
      currentDirtyDraft() || currentDirtySourceMetadata() || conflict || remoteDraftConflict || restoringRevision !== null) return;
    const document = currentDoc;
    const guard = beginNavigation();
    setRestoringRevision(revision.revision);
    try {
      const restored = await api.restoreDocumentRevision(document.id, revision.revision, document.revision);
      if (restored.title !== document.title) setHomeRefresh((value) => value + 1);
      if (!canApplyNavigation(guard)) return;
      installCurrentDocument(restored);
      setDraft(draftOf(restored));
      setTagText(restored.tags.join(", "));
      updateListItem(restored);
      setSaveState("saved");
      focusReader();
    } catch (error) {
      if (!canApplyNavigation(guard)) return;
      if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        const tags = cloudMode ? error.document.tags : revision.tags;
        setDraft({ title: revision.title, markdown: revision.markdown, tags: [...tags] });
        setTagText(tags.join(", "));
        setConflict(error.document);
        setSaveState("conflict");
        if (cloudMode || desktopRuntime || paperInk) setCloudEditing(true);
        focusReader();
      } else {
        toast.error(userErrorFrom(error, "无法恢复历史版本，请重试。"));
      }
    } finally {
      setRestoringRevision(null);
    }
  };

  const useRemoteDraft = () => {
    if (closeAttemptRef.current || !currentDoc || !remoteDraftConflict) return;
    const remote = remoteDraftConflict.remote;
    let hasDocumentConflict = Boolean(conflict);
    if (remote) {
      const value = { title: remote.title, markdown: remote.markdown, tags: [...remote.tags] };
      persistedDraftRef.current = remote;
      setDraft(value);
      setTagText(value.tags.join(", "));
      setDraftNotice("已切换到另一窗口的草稿。");
      if (remote.baseRevision !== currentDoc.revision || currentDoc.deletedAt) {
        setConflict(currentDoc);
        hasDocumentConflict = true;
      }
    } else {
      persistedDraftRef.current = null;
      setDraft(draftOf(currentDoc));
      setTagText(currentDoc.tags.join(", "));
      setDraftNotice("另一窗口已放弃草稿，已恢复上次保存的内容。");
    }
    setRemoteDraftConflict(null);
    setDraftError("");
    setSaveState(hasDocumentConflict ? "conflict" : "idle");
  };

  const keepLocalDraft = async () => {
    if (closeAttemptRef.current || !currentDoc || !draft || !remoteDraftConflict) return;
    const local = { ...draft, tags: [...draft.tags] };
    const expected = remoteDraftConflict.remote?.draftRevision ?? null;
    setSaveState("saving");
    setSaveError("");
    try {
      await persistDraft(currentDoc, local, expected);
      setRemoteDraftConflict(null);
      setDraftNotice("已保留本窗口的草稿。");
      setSaveState(conflict ? "conflict" : "idle");
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.code !== "DRAFT_CONFLICT") {
        setDraftError((error as Error).message);
        setSaveState("error");
      }
    }
  };

  const acceptServerVersion = async () => {
    if (closeAttemptRef.current || remoteDraftConflict || !conflict) return;
    const server = conflict;
    setSaveState("saving");
    setSaveError("");
    try {
      await tombstoneDraft(server.id);
      const latest = await api.getDocument(server.id);
      persistedDraftRef.current = null;
      installCurrentDocument(latest);
      setDraft(draftOf(latest));
      setTagText(latest.tags.join(", "));
      updateListItem(latest);
      if (latest.deletedAt) {
        setInTrash(true);
        setTag("");
        setPage(1);
        setItems([]);
      }
      setConflict(null);
      setRemoteDraftConflict(null);
      setDraftNotice("");
      setSaveState("idle");
      focusReader();
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "DRAFT_CONFLICT") {
        try {
          await reloadDraftConflict(server.id);
        } catch (reloadError) {
          setSaveError((reloadError as Error).message);
          setDraftError((reloadError as Error).message);
          setSaveState("conflict");
          return;
        }
        setSaveError((error as Error).message);
        setDraftError((error as Error).message);
        return;
      }
      setSaveError((error as Error).message);
      setDraftError((error as Error).message);
      setSaveState("conflict");
    }
  };

  const keepLocalVersion = async () => {
    if (closeAttemptRef.current || remoteDraftConflict || !conflict || !draft) return;
    const local = { ...draft, tags: [...draft.tags] };
    const wasDeleted = Boolean(conflict.deletedAt);
    setSaveState("saving");
    setSaveError("");
    try {
      const base = wasDeleted ? await api.restoreDocument(conflict.id, conflict.revision) : conflict;
      await persistDraft(base, local);
      const updated = await api.updateDocument(base.id, cloudMode
        ? { title: local.title, markdown: local.markdown, revision: base.revision, recordHistory: sidebar.recordHistory }
        : { ...local, revision: base.revision, recordHistory: sidebar.recordHistory });
      persistedDraftRef.current = null;
      installCurrentDocument(updated);
      setDraft(draftOf(updated));
      setTagText(updated.tags.join(", "));
      setConflict(null);
      setDraftNotice("");
      setSaveState("saved");
      setPage(1);
      if (wasDeleted) {
        setInTrash(false);
        setTag("");
      }
      updateListItem(updated);
      setListRefresh((value) => value + 1);
      focusReader();
      setHomeRefresh((value) => value + 1);
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "DRAFT_CONFLICT") {
        // persistDraft keeps the local value and exposes the remote draft resolution banner.
      } else if (error instanceof ApiRequestError && error.status === 409 && error.document) {
        setConflict(error.document);
      } else {
        setDetailError((error as Error).message);
      }
      setSaveState("conflict");
    }
  };

  const directoryFilters = useMemo<Omit<DocumentFilters, "folderId" | "unfiled" | "page" | "trash">>(() => ({
    q: query, scope: searchScope, kind: kindFilter, tag, collectionId: collectionFilter,
    favorite: favoriteFilter, sort: sortOrder,
  }), [query, searchScope, kindFilter, tag, collectionFilter, favoriteFilter, sortOrder]);
  const directoryFoldersChanged = useStableCallback(() => { void refreshFoldersAndCurrent(); });
  const directoryFolderPinChanged = useStableCallback((folder: KnowledgeFolder, epoch: string | null) => {
    if (sessionScopeInvalidatedRef.current || currentDataEpoch() !== epoch) return;
    // A response initiated before this write must not overwrite the new pin.
    ++folderRequestSequence.current;
    setFolders(current => current.map(value => value.id === folder.id ? { ...value, pinned: folder.pinned } : value));
    // Reconcile concurrent changes (including newly created/deleted folders)
    // after discarding a potentially stale list response.
    void loadFolders();
  });
  const directoryOpen = useStableCallback((id: string) => { if (id === selectedId) setInkDirectory(false); else if (inkWorkspace && graphMode) void openGraphDocument(id); else void selectDocument(id); });
  const directoryMove = useStableCallback(moveDocumentToFolder);
  const directoryTrash = useStableCallback(trashDirectoryDocument);
  const directoryRename = useStableCallback(async (target: DocumentSummary) => {
    if (!inkWorkspace || target.kind !== "article") return promptRenameDocument(target);
    if (target.id !== selectedId && !await selectDocument(target.id, false, false)) return;
    setInkDirectory(false);
    setGraphMode(false);
    setTitleEdit({ id: target.id, revision: target.revision, title: target.title });
  });
  const directoryCreateArticle = useStableCallback((folder?: KnowledgeFolder) => createArticle(undefined, undefined, folder).then(() => undefined));
  const directoryCreatePaper = useStableCallback(() => { setPaperImportOpen(true); setPaperImportError(""); });
  const directoryKeyDown = useStableCallback(handleListKeyDown);
  const directorySelect = useStableCallback((document: DocumentSummary, checked: boolean) => {
    selectionContextRef.current = listContextKey;
    if (checked) selectedDocumentRevisionsRef.current.set(document.id, document.revision);
    else selectedDocumentRevisionsRef.current.delete(document.id);
    setSelectedIds((previous) => { const next = new Set(previous); if (checked) next.add(document.id); else next.delete(document.id); return next; });
  });

  const hasActiveFilters = Boolean(query || tag || collectionFilter || favoriteFilter !== undefined);
  const filteredDescription = useMemo(() => {
    const parts = [
      query && `“${query}”`,
      tag && `#${tag}`,
      collectionFilter && collections.find((value) => value.id === collectionFilter)?.name,
      favoriteFilter === true && "已收藏",
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : inTrash ? "已移除的网页" : "全部网页";
  }, [collectionFilter, collections, favoriteFilter, inTrash, query, tag]);
  const queueLabel = !captureQueue
    ? "正在读取队列"
    : captureQueue.paused
      ? `队列已暂停${captureQueue.active ? ` · ${captureQueue.active} 篇仍在完成` : ""} · ${captureQueue.queued} 篇等待`
      : captureQueue.active
        ? `正在收取 ${captureQueue.active} 篇 · ${captureQueue.queued} 篇等待`
        : captureQueue.queued
          ? `${captureQueue.queued} 篇等待收取`
          : "暂无等待网页";
  const captureBlockedReason = !currentDoc || currentDoc.status !== "ready"
    ? "只能从可以阅读的文档采纳候选。"
    : currentDoc.deletedAt
      ? "先从回收站恢复文档，再采纳候选。"
      : hasUnsavedChanges || saveState === "saving" || organizationSaving
        ? "请先保存或放弃当前编辑。"
        : conflict || remoteDraftConflict || organizationConflict
          ? "请先处理当前的版本或草稿冲突。"
          : null;
  const derivedBlockedReason = !currentDoc || currentDoc.status !== "ready"
    ? "只能为可以阅读的文档生成内容。"
    : currentDoc.deletedAt
      ? "请先从回收站恢复文档。"
      : hasUnsavedChanges || saveState === "saving" || organizationSaving
        ? "请先保存当前编辑，发送范围才能准确对应正式版本。"
        : conflict || remoteDraftConflict || organizationConflict
          ? "请先处理当前版本或草稿冲突。"
          : null;
  const qualityIssues: Array<{ title: string; detail: string }> = [];
  if (currentDoc?.status === "ready") {
    const bodyLength = currentDoc.markdown.replace(/\s/gu, "").length;
    if (bodyLength < 200) {
      qualityIssues.push({
        title: "正文待确认",
        detail: `当前正文约 ${bodyLength} 个非空白字符。可在收取记录中比较 网页存档的重新处理结果。`,
      });
    }
    if (!currentDoc.title.trim() || currentDoc.title.trim().toLowerCase() === sourceName(currentDoc.sourceUrl).toLowerCase()) {
      qualityIssues.push({
        title: "标题待确认",
        detail: "标题可能不准确。可在标题框修改并保存。",
      });
    }
    const failedAssets = assets.filter((asset) => asset.status === "failed").length;
    if (failedAssets) {
      qualityIssues.push({
        title: `${failedAssets} 张图片未能离线保存`,
        detail: "预览不会回连原站；原始图片 URL 仍保留在 Markdown 中，可检查地址后手动调整。",
      });
    }
  }

  const workspaceClassName = ["workspace", selectedId ? "has-selection" : "", libraryCollapsed ? "library-collapsed" : "", graphMode ? "is-map-mode" : "", !selectedId && !graphMode ? "is-home-mode" : "", homeDirectoryOpen ? "is-home-directory" : ""].filter(Boolean).join(" ");
  const openStudy = async () => {if(!await confirmDiscardChanges("当前修改尚未保存，确定打开研究工作台吗？"))return;setAiSettingsOpen(false);setSafetyOpen(false);setDiagnosticsOpen(false);setReadingAnchorTarget(null);setStudyOpen(true);};
  const openStudyDocument = async (id:string,anchor?:SourceAnchor) => {
    try {
      if(!studyOpen&&!await confirmDiscardChanges("当前修改尚未保存，确定打开引用来源吗？"))return;
      setStudyDirty(false);studyDirtyRef.current=false;setReadingAnchorTarget(anchor ? id : null);setStudyOpen(false);setGraphMode(false);
      if(id===selectedIdRef.current) {
        const guard=beginNavigation(),fresh=await api.getDocument(id);if(!canApplyNavigation(guard))return;
        installCurrentDocument(fresh);const next=draftOf(fresh);draftRef.current=next;setDraft(next);
      } else if(!await selectDocument(id, !anchor, false))return;
      if(!anchor)return;
      if(anchor.source==="editor"){setMode("edit");if(cloudMode||desktopRuntime||paperInk)setCloudEditing(true);}
      const navigation = navigationGenerationRef.current;
      // Allow an unresponsive Markdown worker to hit its 8-second fallback first.
      const deadline = performance.now() + 12_000;
      const locate=async()=>{
        if(navigationGenerationRef.current!==navigation)return;
        const context=readerTools.getSnapshot().context;
        if(context?.id===id&&context.blockedReason)return;
        if(anchor.source==="editor"&&currentDocRef.current?.id===id&&!markdownEditorRef.current){setMode("edit");if(cloudMode||desktopRuntime||paperInk)setCloudEditing(true);}
        const reader = readerPanelRef.current?.querySelector(".reader-main");
        // Suspense can mount CodeMirror after the preview appears. Wait for
        // both surfaces so mounting the editor cannot clear the native range.
        const editorPending = Boolean(reader?.querySelector(".editor-pane")) && !markdownEditorRef.current?.isReady();
        const preview = reader?.querySelector(".markdown-preview");
        const surfaceReady = anchor.source === "editor" ? Boolean(markdownEditorRef.current?.isReady())
          : anchor.source === "preview" ? Boolean(preview && !preview.hasAttribute("data-markdown-pending"))
          : true;
        const ready = selectedIdRef.current === id && context?.id === id &&
          context.revision === currentDocRef.current?.revision && currentDocRef.current?.id === id &&
          reader && !editorPending && surfaceReady;
        if (!ready) {
          if (performance.now() < deadline) window.requestAnimationFrame(() => void locate());
          else toast.error("来源尚未加载完成，请稍后再打开引用。");
          return;
        }
        if(!await revealReaderAnchor(anchor))toast.error("引用原文无法唯一定位，请核对来源是否已修改。");
      };window.requestAnimationFrame(()=>void locate());
    }catch(error){toast.error(userErrorFrom(error,"无法打开引用来源，请重试。"));}
  };
  const trashPreview = cloudMode && currentDoc?.id === selectedId && Boolean(currentDoc?.deletedAt);
  useReaderContext(!scopeRecovery && currentDoc && !trashPreview && currentDoc.id === selectedId && !studyOpen && !aiSettingsOpen && !safetyOpen && !diagnosticsOpen && !guideOpen ? {
    id: currentDoc.id, title: currentDoc.title, revision: currentDoc.revision, kind: currentDoc.kind, folderId: currentDoc.folderId,
    blockedReason: derivedBlockedReason, hideSelectionActions: currentDoc.kind === "article" && mode !== "preview" && (!(webArticleMode || inkWorkspace) || cloudEditing),
  } : null, directoryOpen, (anchor) => markdownEditorRef.current?.locateAnchor(anchor) ?? false, (citation)=>void openStudyDocument(citation.documentId,citation.anchor), setQuickSearch);
  if (scopeRecovery) return <main className="scope-recovery-page" aria-labelledby="scope-recovery-title">
    <h1 id="scope-recovery-title">知识库访问已变更</h1>
    <p role="alert">当前知识库访问权限或数据版本发生变化，已暂停读取与保存。请刷新页面重新连接。</p>
    {scopeRecovery.length > 0 && <section aria-label="未保存修改">
      <p>以下是切换前仍未保存的修改，仅保留在此页面。请先复制需要保留的内容再刷新。</p>
      {scopeRecovery.map(({ id, draft: value }, index) => <div className="reading-setting" key={id}>
        <label htmlFor={`scope-draft-${index}`}>{value.title || `未保存文章 ${index + 1}`}</label>
        <Textarea id={`scope-draft-${index}`} aria-label={`未保存正文 ${index + 1}`} rows={8} readOnly value={value.markdown} />
      </div>)}
    </section>}
    <Button type="button" className="primary-button" onClick={() => window.location.reload()}>重新连接</Button>
  </main>;
  if (onboarding === null || runtimeMode === null || !appearanceLoaded) {
    return <main className="onboarding-loading" aria-live="polite"><span className="brand-seal brand-seal--mark"><BrandMark size={48} /></span><p>正在打开知识库…</p></main>;
  }
  if (onboarding !== "unavailable" && !onboarding.completed) {
    return <Onboarding state={onboarding} onComplete={setOnboarding} onLater={() => undefined} />;
  }

  const displayModeLabel = cloudMode
    ? (fullscreen ? "退出全屏" : "全屏")
    : (immersiveMode ? "退出专注" : "专注阅读");
  const cloudLinkImport = cloudMode && !paperImportOpen && bulkImportKind === "urls";
  const captureImportBusy = (cloudLinkImport || (inkWorkspace && bulkImportKind === "urls")) && importing;
  const queueControls = <>
          <div className={`queue-control ${captureQueue?.paused ? "is-paused" : ""}`}>
            <span role="status"><i />{queueLabel}</span>
            <Button type="button" aria-pressed={captureQueue?.paused || false} onClick={() => void toggleCaptureQueue()} disabled={!captureQueue || queueUpdating || closing}>
              {queueUpdating ? "调整中…" : captureQueue?.paused ? "继续收取" : "暂停收取"}
            </Button>
            {!inkWorkspace && <Button type="button" onClick={() => setBulkImportOpen(true)} disabled={closing || importing}>批量导入</Button>}
          </div>
          {queueError && <span className="queue-error" role="alert">队列状态不可用：{queueError}</span>}
  </>;
  const captureForm = <>
    <form className="capture-form" onSubmit={handleImport}>
      <label className="sr-only" htmlFor="capture-url">网页链接</label>
      <span className="url-prefix" aria-hidden="true">URL</span>
      <Input id="capture-url" value={importUrl} onChange={(event) => { setImportUrl(event.target.value); setImportDuplicate(null); setImportError(""); setImportNotice(""); }} placeholder={cloudMode ? "https://example.com/article" : "https://example.com/an-article"} inputMode="url" autoComplete="url" disabled={importing || closing || navigationMutationLocked} />
      <Button className="primary-button" type="submit" disabled={closing || importing || navigationMutationLocked || !importUrl.trim()}>
        {importing ? <><Spinner />{cloudMode ? "入队中" : "收取中"}</> : <><span>保存网页</span>{!cloudMode && <Icon><path d="M5 12h14M13 6l6 6-6 6" /></Icon>}</>}
      </Button>
    </form>
    <div className="form-message" aria-live="polite">
      {importError ? <span className="error-text">{importError}</span> : importDuplicate ? (
        <div className="import-duplicate" role="status">
          <span>{importDuplicate.kind === "source" ? "这个网页已经保存过。" : "这个链接对应的织片已存在。"}{importDuplicate.document.deletedAt ? " 已有织片在回收站中。" : ""}</span>
          <span className="import-duplicate-actions">
            <Button type="button" onClick={() => void openImportedDuplicate()} disabled={importing || closing || navigationMutationLocked}>打开已有</Button>
            {importDuplicate.kind === "resolved" && <Button type="button" onClick={() => void keepImportedDuplicate()} disabled={importing || closing || navigationMutationLocked}>保留两篇</Button>}
          </span>
        </div>
      ) : !cloudMode && importNotice && <span className="notice-text">{importNotice}</span>}
    </div>
  </>;

  const guardNavigation = (event: React.MouseEvent<HTMLElement>) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
    if (homeDirtyRef.current && button && ["返回首页","资料库","知识地图","设置","备份恢复","研究","全部资料","我的收藏","论文","回收站","集合","标签","归档","新建笔记"].includes(button.dataset.navigation ?? button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "")) {
      event.preventDefault(); event.stopPropagation();
      void confirmDiscardChanges("首页布置尚未保存，确定离开吗？").then(yes => { if (yes) button.click(); });
      return;
    }
    if (!studyOpen || !button || !["返回首页","资料库","知识地图","设置","备份恢复"].includes(button.getAttribute("aria-label") ?? "")) return;
    if (!studyDirtyRef.current) { setStudyOpen(false); return; }
    event.preventDefault(); event.stopPropagation();
    void dialogs.confirm("专题笔记尚未保存，确定离开吗？", {title:"存在未保存修改",confirmLabel:"放弃并离开"}).then((yes) => { if (yes) { studyDirtyRef.current=false;setStudyDirty(false);setStudyOpen(false);button.click(); } });
  };
  const closeTools = () => {
    if (inkWorkspace) setInkTools(false);
    else setToolsOpen(false);
    window.requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(
      inkWorkspace ? ".ink-topbar .ink-tools-toggle" : ".document-tabbar > .ui-icon-button"
    )?.focus());
  };
  function renderTitleControl(heading: boolean) {
    const title = currentDoc?.title || (heading ? "未命名文章" : "正在打开…");
    const start = () => {
      if (currentDoc) setTitleEdit({ id: currentDoc.id, revision: currentDoc.revision, title: currentDoc.title });
    };
    if (titleEdit && titleEdit.id === currentDoc?.id) {
      return <Input autoFocus aria-label="文章标题" className={heading ? "ink-title-input" : "breadcrumb-title-input"}
        maxLength={1000} size={heading ? undefined : Math.max(1, Math.min(20, Array.from(titleEdit.title).length))}
        value={titleEdit.title} onFocus={event => event.target.select()}
        onChange={event => setTitleEdit({ ...titleEdit, title: event.target.value })} onBlur={() => setTitleEdit(null)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
          event.preventDefault();
          setTitleEdit(null);
          if (event.key === "Enter" && titleEdit.title.trim() !== currentDoc.title) void renameDocument(titleEdit, titleEdit.title);
          requestAnimationFrame(() => readerPanelRef.current?.querySelector<HTMLButtonElement>(".ink-title-button, .breadcrumb-title")?.focus({ preventScroll: true }));
        }} />;
    }
    const TitleButton = heading ? "button" : Button;
    return <TitleButton type="button" className={heading ? "ink-title-button" : "breadcrumb-title"} title={heading ? "双击修改标题" : currentDoc?.title || "双击修改标题"}
      aria-label={heading ? title : `修改标题：${title}`} disabled={!currentDoc || organizationLocked || metadataDirty || paperDirty}
      onDoubleClick={start} onClick={event => { if (event.detail === 0) start(); }}
      onKeyDown={event => { if (event.key === "F2") { event.preventDefault(); start(); } }}>
      {heading ? title : Array.from(title).slice(0, 20).join("") + (Array.from(title).length > 20 ? "…" : "")}
    </TitleButton>;
  }
  const inkRead = inkWorkspace && currentDoc?.kind === "article" && currentDoc.status === "ready" && !currentDoc.deletedAt && !cloudEditing && !dirty && !metadataDirty;
  const openInkMode = (mode: DerivedMode) => {
    setDerivedPreferredType(mode);
    setDerivedOpen(true);
  };
  const selectTab = async (id: string) => {
    const opened = await selectDocument(id);
    if (opened) { graphReturnRef.current = false; setGraphMode(false); }
    return opened;
  };
  const documentTabs = <DocumentTabs retainOpenTabs={cloudMode} documents={openDocuments} backgroundDirtyIds={cloudMode ? new Set(documentSessions.keys().filter(id => { const entry = documentSessions.get(id, currentDataEpoch()); return entry && !draftsEqual(entry.draft, draftOf(entry.document)); })) : undefined} selectedId={selectedId} dirty={hasUnsavedChanges} disabled={closing || organizationSaving || batchBusy || captureApplying || Boolean(collectionAction) || Boolean(tagAction) || Boolean(lifecycleAction) || restoringRevision !== null} onSelect={selectTab} onClose={closeDocumentTab} toolbar={!inkWorkspace} toolsOpen={showTools} onToggleTools={() => setToolsOpen((value) => !value)} />;
  const browseInk = async (view: LibraryView) => {
    if (await applyLibraryView(view)) setInkDirectory(true);
  };
  return (
    <MermaidEnabled.Provider value={renderMermaid}>
    <LatexSettings.Provider value={latex}>
    <WebSessionMode.Provider value={cloudMode}>
    <div className={`app-shell editor-shell ${inkWorkspace ? workspaceClass : sectionClass}${inkDirectory ? " ink-directory-open" : ""}${immersiveActive ? " is-immersive" : ""}`} data-reading-style={readingText.style} style={{ "--reading-margin": readingMargin, "--reading-font": `var(--font-${readingText.font})`, "--reading-font-size": `${readingText.fontSize}px`, "--reading-line-height": readingText.lineHeight, "--reading-letter-spacing": `${readingText.letterSpacing}em` } as import("react").CSSProperties}>
      <a className="skip-link" href="#library-panel">跳到资料库</a>
      {!inkWorkspace && <Navigation onClickCapture={guardNavigation}>
        <Button type="button" className="rail-brand" aria-label="返回首页" disabled={closing} onClick={() => void returnToLibrary()}><BrandMark size={26} /></Button>
        <IconButton label="资料库" title={directoryVisible ? "收起资料目录" : "展开资料目录"} ref={libraryRailRef} aria-expanded={directoryVisible} aria-controls={workspaceVisible ? "library-panel" : undefined} aria-pressed={workspaceVisible && !libraryCollapsed && !sidebarSearch && !graphMode && libraryView === "all"} disabled={closing} onClick={() => void toggleDirectory()}><WorkspaceIcon name="document" /></IconButton>
        <IconButton label="快捷查找" aria-haspopup="dialog" aria-expanded={quickActionsOpen} disabled={closing} onClick={openQuickActions}><WorkspaceIcon name="quickSearch" /></IconButton>
        <IconButton label="知识地图" aria-pressed={workspaceVisible && graphMode} disabled={closing} onClick={() => { setAiSettingsOpen(false); setSafetyOpen(false); setDiagnosticsOpen(false); void openKnowledgeMap(); }}><WorkspaceIcon name="map" /></IconButton>
        <IconButton label="导入" disabled={closing} onClick={openImport}><WorkspaceIcon name="import" /></IconButton>
        <IconButton label="研究" aria-pressed={studyOpen} disabled={closing} onClick={() => {if(!studyOpen)void openStudy();}}><WorkspaceIcon name="paper" /></IconButton>
        <div className="rail-spacer" />
        <IconButton label="使用帮助" disabled={closing} onClick={() => setShortcutHelp(true)}><WorkspaceIcon name="help" /></IconButton>
        <IconButton label="备份恢复" aria-pressed={safetyOpen} disabled={closing} onClick={() => { setAiSettingsOpen(false); setDiagnosticsOpen(false); setSafetyOpen(true); }}><WorkspaceIcon name="shield" /></IconButton>
        <ThemeToggle />
        <IconButton ref={immersiveToggleRef} label={displayModeLabel} aria-pressed={cloudMode ? fullscreen : immersiveMode} aria-disabled={appearanceSaving || closing} onClick={() => void toggleDisplayMode()}><WorkspaceIcon name="immersive" /></IconButton>
        <IconButton label="设置" aria-pressed={aiSettingsOpen} disabled={closing} onClick={() => { setDerivedOpen(false); setSafetyOpen(false); setDiagnosticsOpen(false); setAiSettingsOpen(true); }}><WorkspaceIcon name="settings" /></IconButton>
      </Navigation>}

      {offline && <div className="offline-banner" role="status">{cloudMode ? "云端服务当前不可达，请恢复网络后继续。" : "系统报告当前离线；本地阅读、编辑与搜索仍可使用，网页抓取和远程 AI 可能失败。"}</div>}

      {guideOpen && onboarding !== "unavailable" && (
        <Onboarding
          revisit
          state={onboarding}
          onComplete={(next) => { setOnboarding(next); setGuideOpen(false); }}
          onLater={() => setGuideOpen(false)}
        />
      )}

      {shortcutHelp && <Modal open panel={false} className="shortcut-backdrop" title="使用帮助" onClose={() => setShortcutHelp(false)}>
        <section className="shortcut-card help-card">
          <header><h2 id="help-title">使用帮助</h2><IconButton autoFocus label="关闭帮助" onClick={() => setShortcutHelp(false)}><WorkspaceIcon name="close" /></IconButton></header>
          {safetyRecovery ? <p className="notice warning">恢复资料后才能生成扩展连接码。</p> : <BrowserExtension />}
          <section className="help-shortcuts" aria-labelledby="shortcut-title">
            <h3 id="shortcut-title">快捷键</h3>
            <dl className="shortcut-list"><div><dt><kbd>⌘</kbd><kbd>K</kbd></dt><dd>打开快捷搜索</dd></div><div><dt><kbd>/</kbd></dt><dd>打开快捷搜索</dd></div><div><dt><kbd>J</kbd> / <kbd>K</kbd></dt><dd>在列表中移动</dd></div>{!cloudMode && <div><dt><kbd>X</kbd></dt><dd>选中或取消当前行</dd></div>}<div><dt><kbd>↵</kbd></dt><dd>打开当前行</dd></div>{!cloudMode && <div><dt><kbd>⌘</kbd><kbd>S</kbd></dt><dd>立即保存</dd></div>}<div><dt><kbd>Esc</kbd></dt><dd>关闭面板或返回列表</dd></div><div><dt><kbd>?</kbd></dt><dd>显示本帮助</dd></div></dl>
          </section>
          {"__TAURI_INTERNALS__" in window && <AppUpdater beforeOperation={prepareDataSafetyOperation} disabled={closing || safetyRecovery} />}
          <nav className="help-links" aria-label="项目帮助链接">
            {!cloudMode && <Button type="button" className="guide-button" disabled={onboarding === "unavailable"} onClick={() => { setShortcutHelp(false); setGuideOpen(true); }}>{onboarding === "unavailable" ? "恢复资料后可打开指南" : "使用指南"}</Button>}
            <a href="https://github.com/SaraiNoQ/web-knowledge-set/blob/main/LICENSE" target="_blank" rel="noreferrer noopener">开源许可</a>
            <a href="https://github.com/SaraiNoQ/web-knowledge-set/blob/main/docs/PRIVACY.md" target="_blank" rel="noreferrer noopener">隐私说明</a>
            <a href="https://github.com/SaraiNoQ/web-knowledge-set/blob/main/docs/SUPPORT.md" target="_blank" rel="noreferrer noopener">获取帮助</a>
            <a href="https://github.com/SaraiNoQ/web-knowledge-set/blob/main/docs/SECURITY.md" target="_blank" rel="noreferrer noopener">安全说明</a>
          </nav>
        </section>
      </Modal>}

      <QuickActions open={quickActionsOpen} initialQuery={quickSearch ?? ""} onClose={() => setQuickSearch(null)} onOpenDocument={async (id) => {
        if (id !== selectedId && !await selectDocument(id, true, false)) return false;
        setAiSettingsOpen(false); setSafetyOpen(false); setDiagnosticsOpen(false); setGraphMode(false); graphReturnRef.current = false;
        quickJumpRef.current = true; return true;
      }} onCreateArticle={async (title) => { const created = await createArticle(title); if (created) { setAiSettingsOpen(false); setSafetyOpen(false); setDiagnosticsOpen(false); quickJumpRef.current = true; } return created; }} />

      {(bulkImportOpen || paperImportOpen) && (
        <Modal
          open
          panel={false}
          className="shortcut-backdrop bulk-import-backdrop"
          title="导入"
          dismissible={!paperImportBusy && !captureImportBusy && (!bulkImportBusy || Boolean(bulkImportTask))}
          onClose={() => { if (paperImportOpen) { if (!paperImportBusy) setPaperImportOpen(false); } else if (bulkImportTask) cancelBulkImportTask(); else void closeBulkImport(); }}
        >
          <section className="bulk-import-card">
            <header>
              <div><h2 id="bulk-import-title">导入</h2>{(paperImportOpen || bulkImportKind === "bundle") && <p>{paperImportOpen ? "保存论文，生成分页中文对照。" : "导入资料包；完整备份请到“备份恢复”。"}</p>}</div>
              {bulkImportTask
                ? <Button className="bulk-cancel-task" type="button" autoFocus onClick={cancelBulkImportTask}>{bulkImportTask === "validating" ? "取消校验" : "取消导入"}</Button>
                : <Button type="button" autoFocus onClick={() => { if (paperImportOpen) setPaperImportOpen(false); else void closeBulkImport(); }} disabled={bulkImportBusy || paperImportBusy || captureImportBusy} aria-label="关闭导入">×</Button>}
            </header>

            {!bulkImportPreview && importTabs(paperImportOpen ? "paper" : bulkImportKind, bulkImportBusy || paperImportBusy || uploadPreparing || captureImportBusy)}
            {paperImportOpen ? <div className="paper-import-content">
              <SegmentedControl label="论文来源类型" className="paper-import-tabs" value={paperImportMode} disabled={paperImportBusy} options={[{ value: "url", label: "论文链接" }, { value: "pdf", label: "上传文件" }]} onChange={(mode) => { setPaperImportMode(mode); setPaperImportError(""); }} />
              {paperImportMode === "url" ? <label className="paper-import-field"><span>论文链接</span><Input type="url" value={paperImportUrl} onChange={(event) => { setPaperImportUrl(event.target.value); setPaperImportError(""); }} placeholder="https://arxiv.org/abs/..." disabled={paperImportBusy} /><small>支持 arXiv 页面和直接 PDF；IEEE / ACM 等请上传文件。</small></label> : <FilePicker title="拖入论文文件，或点击选择。" label="选择文件" icon="paper" accept="application/pdf,.pdf" file={paperImportFile} disabled={paperImportBusy} onFile={(file) => { setPaperImportFile(file); setPaperImportError(""); }} hint="每份限 50 MiB，保留原始文件。" />}
              {paperImportError && <p className="paper-import-error" role="alert">{paperImportError}</p>}
              <footer className="bulk-dialog-actions paper-import-actions"><Button type="button" onClick={() => setPaperImportOpen(false)} disabled={paperImportBusy}>取消</Button><Button type="button" className="primary-button" onClick={() => void importPaper()} disabled={paperImportBusy || (paperImportMode === "url" ? !paperImportUrl.trim() : !paperImportFile)}>{paperImportBusy ? <><Spinner />处理中…</> : "添加论文"}</Button></footer>
            </div> : cloudLinkImport ? captureForm : !bulkImportPreview ? <>
              {inkWorkspace && bulkImportKind === "urls" && <div className="ink-single-capture">{captureForm}{queueControls}</div>}

              {bulkImportKind === "urls" ? (
                <label className="bulk-text"><span>每行一个公开网页链接</span><Textarea value={bulkImportText} onChange={(event) => { setBulkImportText(event.target.value); setBulkImportError(""); }} rows={10} placeholder={'https://example.com/article-one\nhttps://example.com/article-two'} disabled={bulkImportBusy} /></label>
              ) : bulkImportKind === "bookmarks" ? (
                <FilePicker title="导入浏览书签" hint="选择浏览器导出的 bookmarks.html" accept=".html,text/html" file={bulkImportFiles[0]} disabled={bulkImportBusy} onFile={(file) => chooseBulkFiles(file ? [file] : [])} />
              ) : bulkImportKind === "markdown" ? (
                <MarkdownUpload files={bulkImportFiles} onChange={chooseBulkFiles} disabled={bulkImportBusy} onPreparingChange={setUploadPreparing} />
              ) : (
                <FilePicker title="导入资料包" hint="选择 .zip 知识包，文件上限 100 MiB" accept=".zip,application/zip" file={bulkImportFiles[0]} disabled={bulkImportBusy} onFile={(file) => chooseBulkFiles(file ? [file] : [])} />
              )}

              <div className="bulk-dialog-actions"><Button className="primary-button" type="button" onClick={() => void previewBulkImport()} disabled={bulkImportBusy || captureImportBusy || uploadPreparing || !bulkImportReady}>{bulkImportBusy ? <><Spinner />检查中</> : "检查内容"}</Button></div>
            </> : <>
              <div className={`bulk-counts ${bulkImportPreview.kind === "bundle" ? "has-assets" : ""}`} aria-label="导入检查统计">
                <span><strong>{bulkImportPreview.counts.total}</strong>{bulkImportPreview.kind === "bundle" ? "文档" : "总计"}</span>
                <span className="is-valid"><strong>{bulkImportPreview.counts.valid}</strong>有效</span>
                <span className="is-duplicate"><strong>{bulkImportPreview.counts.duplicate}</strong>重复</span>
                <span className="is-invalid"><strong>{bulkImportPreview.counts.invalid}</strong>{bulkImportPreview.kind === "bundle" ? "错误" : "无效"}</span>
                {bulkImportPreview.kind === "bundle" && <span className="is-assets"><strong>{bulkImportPreview.counts.assets || 0}</strong>资源</span>}
              </div>

              {bulkImportResult && <div className="bulk-result-summary" role="status">新增 {bulkImportResult.counts.created} · 更新 {bulkImportResult.counts.updated} · 跳过 {bulkImportResult.counts.skipped} · 冲突 {bulkImportResult.counts.conflicts} · 失败 {bulkImportResult.counts.failed}</div>}

              <ol className="bulk-preview-list">
                {bulkImportPreview.items.slice(0, 100).map((item) => {
                  const result = bulkResultById.get(item.id);
                  const status = result ? IMPORT_RESULT_LABEL[result.status] : IMPORT_PREVIEW_LABEL[item.status];
                  const detail = result?.error
                    ? result.status === "conflict" ? "预检后原织片发生了变化，请重新检查内容。" : "此项导入失败，请检查文件内容后重试。"
                    : item.error
                      ? "格式无效，请检查链接、编码和文件头。"
                      : item.warnings.length
                        ? "文件头有未知字段，原内容已保留。"
                        : item.sourceUrl || "准备就绪";
                  return <li key={item.id} className={`is-${result?.status || item.status}`}><span className="bulk-item-index">{item.index + 1}</span><div><strong>{item.label}</strong><small>{item.error || detail}</small>{bulkImportPreview.kind === "markdown" && bulkImportFiles[item.index] && <small>{bulkImportFiles[item.index].webkitRelativePath || bulkImportFiles[item.index].name} · {(bulkImportFiles[item.index].size / 1024).toFixed(1)} KB</small>}</div><em>{status}</em></li>;
                })}
              </ol>
              {bulkImportPreview.items.length > 100 && <p className="bulk-list-limit">仅展示前 100 项；其余 {bulkImportPreview.items.length - 100} 项仍会按同一策略处理。</p>}

              <footer className="bulk-dialog-footer">
                {!bulkImportResult ? <>
                  <label><span>重复处理</span><Select value={bulkImportStrategy} onChange={(event) => setBulkImportStrategy(event.target.value as ImportStrategy)} disabled={bulkImportBusy}><option value="skip">跳过重复</option><option value="copy">保留副本</option><option value="update">替换已有</option></Select>{bulkImportStrategy === "update" && <small>{bulkImportTouchesDirtyDocument ? "当前打开的重复条目有未保存修改，请先保存或改用其他策略。" : "会用导入内容替换已有正文与组织信息；预检后发生变化的条目会报告冲突。"}</small>}</label>
                  {Boolean(bulkImportPreview.studyRecords) && <p>研究记录 {bulkImportPreview.studyRecords} 条</p>}<div><Button type="button" onClick={() => void restartBulkImport()} disabled={bulkImportBusy}>重新选择</Button><Button className="primary-button" type="button" onClick={() => void applyBulkImport()} disabled={bulkImportBusy || bulkImportTouchesDirtyDocument || (bulkImportPreview.counts.valid + bulkImportPreview.counts.duplicate === 0 && !(bulkImportPreview.studyRecords ?? 0))}>{bulkImportBusy ? <><Spinner />导入中</> : "开始导入"}</Button></div>
                </> : <Button className="primary-button" type="button" onClick={() => void closeBulkImport()}>完成</Button>}
              </footer>
            </>}
            {!paperImportOpen && bulkImportNotice && <p className="bulk-import-notice" role="status">{bulkImportNotice}</p>}
            {!paperImportOpen && bulkImportError && <p className="bulk-import-error" role="alert">{bulkImportError}</p>}
          </section>
        </Modal>
      )}

      {studyOpen ? <div className="study-host"><Suspense fallback={<p role="status">正在打开研究工作台…</p>}><StudyWorkspace currentDocumentId={selectedId ?? undefined} onOpenDocument={(id,anchor)=>void openStudyDocument(id,anchor)} onDirtyChange={setStudyDirty} /></Suspense></div> : diagnosticsOpen ? (
        <Diagnostics onClose={() => { setDiagnosticsOpen(false); setSafetyOpen(true); }} />
      ) : aiSettingsOpen ? (
        <WorkspaceSettings documentSessionLimit={sessionLimit} onDocumentSessionLimitChange={value => { documentSessions.trim(value, selectedIdRef.current); setSessionLimit(value); return saveDocumentSessionLimit(value); }} sidebar={sidebar} onSidebarChange={value => { setSidebar(value); return saveSidebarPreferences(value); }} latex={latex} onLatexChange={changeLatex} renderMermaid={renderMermaid} onRenderMermaidChange={(enabled) => { setRenderMermaid(enabled); return saveRenderMermaid(enabled); }} restoreReadingPosition={restoreReadingPosition} onRestoreReadingPositionChange={setRestoreReadingPosition} readingText={readingText} onReadingTextChange={setReadingText} readingMargin={readingMargin} onReadingMarginChange={setReadingMargin} cloud={cloudMode} semanticRefresh={semanticRefresh} onClose={() => setAiSettingsOpen(false)} />
      ) : safetyOpen ? (
        <DataSafety
          cloud={cloudMode}
          beforeOperation={prepareDataSafetyOperation}
          onClose={() => setSafetyOpen(false)}
          onModeChange={setSafetyRecovery}
          onDiagnostics={() => { setSafetyOpen(false); setDiagnosticsOpen(true); }}
        />
      ) : <>
      {inkWorkspace && Topbar && <Topbar
        guard={guardNavigation}
        directory={<IconButton ref={libraryRailRef} label="切换资料目录" aria-expanded={narrowWorkspace ? inkDirectory : !libraryCollapsed} onClick={() => { if (narrowWorkspace) { setInkDirectory(!inkDirectory); setLibraryCollapsed(false); } else setLibraryCollapsed(!libraryCollapsed); }}><WorkspaceIcon name="panel" size={16} /></IconButton>}
        previous={<IconButton label="后退" disabled={historyLocked || !visits.back} onClick={() => void travel(-1)}><WorkspaceIcon name="chevron" size={14} /></IconButton>}
        next={<IconButton label="前进" disabled={historyLocked || !visits.forward} onClick={() => void travel(1)}><WorkspaceIcon name="chevron" size={14} /></IconButton>}
        folder={folders.find(f => f.id === currentDoc?.folderId)?.name || "资料库"} documents={documentTabs}
        create={<IconButton label="新建笔记" disabled={closing || importing} onClick={async () => {
          if (await createArticle()) {
            graphReturnRef.current = false;
            setGraphMode(false);
            setInkDirectory(false);
          }
        }}><WorkspaceIcon name="plus" size={16} /></IconButton>}
        research={<IconButton label="研究" disabled={closing} onClick={() => void openStudy()}><WorkspaceIcon name="paper" size={16} /></IconButton>}
        map={<IconButton label="知识地图" aria-pressed={graphMode} disabled={closing} onClick={() => void openKnowledgeMap()}><WorkspaceIcon name="map" size={16} /></IconButton>}
        display={<IconButton label={displayModeLabel} ref={immersiveToggleRef} onClick={() => void toggleDisplayMode()}><WorkspaceIcon name="immersive" size={16} /></IconButton>}
        tools={<IconButton className="ink-tools-toggle" label={showTools ? "收起侧栏" : "展开侧栏"} aria-expanded={showTools} onClick={() => { setInkTools(!showTools); setInkDirectory(false); }}><WorkspaceIcon name="panelRight" size={16} /></IconButton>}
      />}
      {!cloudMode && !inkWorkspace && <section className="capture-band" aria-labelledby="capture-title">
        <div className="capture-index" aria-hidden="true">01</div>
        <div className="capture-copy">
          <h2 id="capture-title">保存网页</h2>
          <p>输入网址，保存正文和来源。</p>
          {queueControls}
        </div>
        {captureForm}
      </section>}

      <main className={workspaceClassName}>
        <aside id="library-panel" className={`library-panel ${libraryCollapsed ? "is-collapsed" : ""}`} aria-label="知识列表">
          {inkWorkspace && Brand && <Brand guard={guardNavigation} onHome={async () => {
            if (await returnToLibrary()) { setInkDirectory(false); setGraphMode(false); }
          }} onImport={openImport} onSearch={openQuickActions} searchOpen={quickActionsOpen} />}
          {!inkWorkspace && <nav className="sidebar-tabbar" aria-label="目录分类">
            <SegmentedControl label="目录视图切换" className="sidebar-category-toggle" value={sidebarSearch ? "search" : libraryView} disabled={closing || batchBusy} options={([["all", "全部资料"], ["favorites", "收藏"], ["paper", "论文"], ["trash", "回收站"], ["search", "搜索"]] as const).map(([value, label]) => ({ value, label, icon: <WorkspaceIcon name={({ all: "list", favorites: "star", paper: "paper", trash: "trash", search: "search" } as const)[value]} size={18} /> }))} onChange={(value) => { if (value === "search") void openSidebarSearch(); else void applyLibraryView(value); }} />
            <IconButton className="sidebar-collapse-button" label="收起资料目录" aria-controls="library-panel" disabled={closing} onClick={() => { setHomeDirectoryOpen(false); setLibraryCollapsed(true); libraryRailRef.current?.focus(); }}><WorkspaceIcon name="panelCollapse" size={18} /></IconButton>
          </nav>}
          {inkWorkspace && <nav className="ink-library-nav" aria-label="目录分类" onClickCapture={guardNavigation}>
            <SegmentedControl label="目录视图切换" className="ink-library-tabs" showIconTitles={false} value={sidebarSearch ? "search" : libraryView}
              disabled={closing || batchBusy}
              options={([
                ["all", "全部资料", "list"],
                ["favorites", "我的收藏", "star"],
                ["paper", "论文", "paper"],
                ["trash", "回收站", "trash"],
                ["search", "高级搜索", "quickSearch"],
              ] as const).map(([value, label, icon]) => ({
                value, label, icon: <WorkspaceIcon name={icon} size={17} />,
              }))}
              onChange={value => { if (value === "search") void openSidebarSearch(); else void browseInk(value); }} />
          </nav>}
          <div className="sidebar-scroll-region" onClickCapture={inkWorkspace ? guardNavigation : undefined}>
          <div className="sidebar-search-host" hidden={!sidebarSearch}><LibrarySearch folders={folders} refreshKey={listRefresh} inputRef={sidebarSearchRef} onOpen={(id) => selectDocument(id, true, false)} active={sidebarSearch && !libraryCollapsed} /></div>
          <div className="sidebar-directory-body" hidden={sidebarSearch}>
          {inTrash && <div className="panel-heading">
            <div className="library-title-group"><h2>回收站</h2><span className="total-count">{total}<small>篇</small></span></div>
          </div>}

          {!inTrash ? <><LibraryDirectory
            heading={inkWorkspace ? "文件夹" : undefined}
            total={total}
            folders={folders}
            filters={directoryFilters}
            refreshKey={listRefresh}
            onFoldersChanged={directoryFoldersChanged}
            onFolderPinChanged={directoryFolderPinChanged}
            onOpen={directoryOpen}
            onMove={directoryMove}
            onTrash={directoryTrash}
            onRename={directoryRename}
            onCreateArticle={directoryCreateArticle}
            onCreatePaper={directoryCreatePaper}
            selectedId={selectedId}
            activeFolderId={currentDoc?.id === selectedId ? currentDoc.folderId : items.find((item) => item.id === selectedId)?.folderId}
            selectedIds={selectedIds}
            selectionDisabled={batchBusy}
            listRef={libraryListRef}
            onListKeyDown={directoryKeyDown}
            onSelect={selectionEnabled ? directorySelect : undefined}
          />
            {!!selectedIds.size && selectionEnabled && <div className="bulk-toolbar" aria-label="选中知识批量操作">
              <span className="batch-selection-summary">已选 <strong>{selectedIds.size}</strong> 篇（包括其他页）</span>
              <Select density="compact" aria-label="批量操作" disabled={batchBusy} value={batchAction} onChange={(event) => setBatchAction(event.target.value as BatchDocumentAction | "")}><option value="">批量操作</option><option value="add-tag">添加标签</option><option value="remove-tag">移除标签</option><option value="add-collection">加入专题</option><option value="remove-collection">移出专题</option><option value="archive">归档</option><option value="unarchive">取消归档</option><option value="trash">删除资料</option></Select>
              {(batchAction === "add-collection" || batchAction === "remove-collection") && <Select density="compact" aria-label="批量操作专题" disabled={batchBusy} value={batchCollectionId} onChange={(event) => setBatchCollectionId(event.target.value)}><option value="">选择专题</option>{collections.map((value) => <option key={value.id} value={value.id}>{value.name}</option>)}</Select>}
              <Button type="button" onClick={() => void runBatchAction()} disabled={batchBusy || !batchAction}>{batchBusy ? "处理中…" : "执行操作"}</Button>
            </div>}
          </> : <>
            {!inkWorkspace && <div className="result-caption"><span>{filteredDescription}</span>{items.some(needsCapturePolling) && <span className="polling-mark"><i />更新中</span>}</div>}
            {!!items.length && selectionEnabled && <div className="bulk-toolbar" aria-label="当前页批量操作">
              <label><Checkbox disabled={listLoading || batchBusy || itemsContextRef.current !== listContextKey} checked={items.length > 0 && items.every((item) => selectedIds.has(item.id))} onChange={(event) => { if (itemsContextRef.current !== listContextKey) return; selectionContextRef.current = listContextKey; setSelectedIds(event.target.checked ? new Set(items.map((item) => item.id)) : new Set()); }} />本页全选 <strong>{selectedIds.size}</strong> 篇</label>
              {!!selectedIds.size && <><Select density="compact" aria-label="批量操作" disabled={listLoading || batchBusy} value={batchAction} onChange={(event) => setBatchAction(event.target.value as BatchDocumentAction | "")}><option value="">批量操作</option><option value="add-tag">添加标签</option><option value="remove-tag">移除标签</option><option value="add-collection">加入专题</option><option value="remove-collection">移出专题</option><option value="restore">恢复</option></Select>{(batchAction === "add-collection" || batchAction === "remove-collection") && <Select density="compact" aria-label="批量操作专题" disabled={listLoading || batchBusy} value={batchCollectionId} onChange={(event) => setBatchCollectionId(event.target.value)}><option value="">选择专题</option>{collections.map((value) => <option key={value.id} value={value.id}>{value.name}</option>)}</Select>}<Button type="button" onClick={() => void runBatchAction()} disabled={listLoading || batchBusy || !batchAction}>{batchBusy ? "处理中…" : "执行操作"}</Button></>}
            </div>}
            <div ref={libraryListRef} className="document-list" onKeyDown={handleListKeyDown}>
              {listLoading && !items.length ? <StatePanel kind="loading" title="正在翻阅知识库" /> : listError ? <StatePanel kind="error" title="无法读取列表">{listError}</StatePanel> : !items.length ? <StatePanel kind="empty" title={hasActiveFilters ? "没有符合筛选条件的知识" : "回收站是空的"}>{hasActiveFilters ? "试试放宽筛选条件。" : "删除的织片会放在这里。"}</StatePanel> : items.map((item) => (
                <DocumentDirectoryRow
                  key={item.id}
                  document={item}
                  folders={folders}
                  selected={selectedId === item.id}
                  onOpen={(id) => void selectDocument(id)}
                  onMove={moveDocumentToFolder}
                  onPermanentDelete={permanentlyDeleteListItem}
                  checkbox={selectionEnabled ? <label className="row-select"><span className="sr-only">选择 {item.title || "未命名织片"}</span><Checkbox disabled={listLoading || batchBusy || itemsContextRef.current !== listContextKey} checked={selectedIds.has(item.id)} onChange={(event) => { if (itemsContextRef.current !== listContextKey) return; selectionContextRef.current = listContextKey; setSelectedIds((previous) => { const next = new Set(previous); if (event.target.checked) next.add(item.id); else next.delete(item.id); return next; }); }} /></label> : undefined}
                />
              ))}
            </div>
            {pageCount > 1 && <nav className="pagination" aria-label="知识列表分页"><Button type="button" disabled={listLoading || batchBusy || page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</Button><span>{page} / {pageCount}</span><Button type="button" disabled={listLoading || batchBusy || page >= pageCount} onClick={() => setPage((value) => value + 1)}>下一页</Button></nav>}
          </>}
          {selectionEnabled && (!inTrash || portableExporting) && <div className="portable-toolbar" aria-label="资料包导出">
            <div><strong>资料包</strong><span>用于分享或搬移资料，不能代替完整备份。</span><Button type="button" onClick={() => setSafetyOpen(true)} disabled={Boolean(portableExporting)}>查看备份</Button></div>
            <div>
              <Button type="button" onClick={() => void exportPortable("selected")} disabled={(portableExporting !== null && portableExporting !== "selected") || (!selectedIds.size && portableExporting !== "selected")}>{portableExporting === "selected" ? "取消所选导出" : `导出所选${selectedIds.size ? ` ${selectedIds.size} 篇` : ""}`}</Button>
              <Button type="button" onClick={() => void exportPortable("all")} disabled={((listLoading || closing) && portableExporting !== "all") || (inTrash && portableExporting !== "all") || (portableExporting !== null && portableExporting !== "all")}>{portableExporting === "all" ? "取消全部导出" : "导出全部"}</Button>
            </div>
          </div>}
          {selectionEnabled && portableNotice && <p className="batch-message" role="status">{portableNotice}</p>}
          {selectionEnabled && portableError && <p className="batch-message error-text" role="alert">{portableError}</p>}
          {batchNotice && <p className="batch-message" role="status">{batchNotice}</p>}
          {batchError && <p className="batch-message error-text" role="alert">{batchError}</p>}

          </div>
          </div>
          {inkWorkspace && <footer className="ink-foot" onClickCapture={guardNavigation}>
            <Button variant="ghost" className="ink-nav-item" disabled={closing || batchBusy} onClick={() => {
              setDerivedOpen(false);
              setAiSettingsOpen(true);
            }}><WorkspaceIcon name="settings" size={17} />设置</Button>
            <IconButton label="备份恢复" onClick={() => setSafetyOpen(true)}><WorkspaceIcon name="shield" size={16} /></IconButton>
            <IconButton label="使用帮助" onClick={() => setShortcutHelp(true)}><WorkspaceIcon name="help" size={16} /></IconButton><ThemeToggle />
          </footer>}
        </aside>

        <section id="reader-panel" ref={readerPanelRef} className="reader-panel" aria-label="文档工作台" tabIndex={-1}>
          {!inkWorkspace && documentTabs}
          {selectedId && <ReadingProgress documentId={selectedId} restorePosition={restoreReadingPosition && readingAnchorTarget !== selectedId && !(cloudMode && (restoredSession?.id === selectedId || documentSessions.get(selectedId, currentDataEpoch())))} />}
          {selectedId && !inkWorkspace && <div className="workspace-location">
            <IconButton label="返回目录" disabled={closing} onClick={() => void returnToDirectory()}><Icon size={18}><path d="M20 12H4m6-6-6 6 6 6" /></Icon></IconButton>
            <span>{folders.find((folder) => folder.id === currentDoc?.folderId)?.name ?? "目录"}</span><WorkspaceIcon name="chevron" size={13} />{renderTitleControl(false)}

          </div>}

          <div ref={readerScrollRef} className={`reader-layout${showTools ? " has-tools" : ""}`}><div className="reader-main"
            onCompositionStart={() => setEditorComposing(true)}
            onCompositionEnd={() => setEditorComposing(false)}
            onBlur={() => setEditorComposing(false)}
          >
          {selectedId === currentDoc?.id && tweetVideoState && (tweetVideoState.status === "queued" || tweetVideoState.status === "processing" || tweetVideoState.errorCode === "VIDEO_TOO_LARGE" || tweetVideoState.errorCode === "VIDEO_FORMAT_UNSUPPORTED" || tweetVideoState.status === "failed") && <p className="tweet-video-status" role="status">{tweetVideoState.errorCode === "VIDEO_TOO_LARGE" ? "视频超过本条推文的大小上限，已跳过；文字和图片已保留。" : tweetVideoState.errorCode === "VIDEO_FORMAT_UNSUPPORTED" ? "该视频暂无可下载的 MP4，文字和图片已保留。" : tweetVideoState.status === "failed" ? "视频暂未保存，文字和图片已保留。" : "正在后台保存推文视频，文字和图片可正常阅读。"}</p>}
          {graphMounted && <div className={`knowledge-map-host ${graphMode && !selectedId ? "is-active" : "is-dormant"}`} aria-hidden={!graphMode || Boolean(selectedId)}><Suspense fallback={<div className="map-load-fallback" role="status">正在准备知识地图…</div>}><KnowledgeMap active={graphMode && !selectedId} cloud={cloudMode} libraryView={libraryView === "trash" ? "all" : libraryView} query={query} onQueryChange={setQuery} onOpenDocument={(id) => void openGraphDocument(id)} refreshKey={listRefresh + semanticRefresh} /></Suspense></div>}
          {graphMode && !selectedId ? null : !selectedId ? (
            <HomeShelf onArrange={() => { setHomeDirectoryOpen(false); setInkDirectory(false); }} cache={homeCache} view={homeView} refreshKey={homeRefresh} onDirtyChange={setHomeDirty} discardRevision={homeDiscardRevision} onOpenDocument={selectDocument} onImport={openImport} />
          ) : currentDoc && currentDoc.id !== selectedId ? (
            cloudMode ? <MarkdownSkeleton variant="document" label="正在打开织片…" /> : <StatePanel kind="loading" title="正在打开织片…" />
          ) : trashPreview && currentDoc ? (
            <section className="preview-pane cloud-reader" aria-label="回收站文档预览">
              <header className="trash-callout" ref={documentHeadRef}>
                <div>
                  <h3>{currentDoc.title || "未命名资料"}</h3>
                  <p>{currentDoc.kind === "paper" ? "论文已移至回收站，恢复后可继续处理。" : "已移至回收站，恢复后可编辑。"}</p>
                </div>
                <Button variant="primary" disabled={closing || importing || Boolean(lifecycleAction)} onClick={() => void restoreFromTrash()}>
                  {lifecycleAction === "restore" ? <><Spinner />恢复中</> : "恢复资料"}
                </Button>
              </header>
              {detailError && <div className="inline-error" role="alert">{detailError}</div>}
              {currentDoc.kind === "paper" ? (
                currentDoc.status === "ready" && <PaperReader paperId={currentDoc.id} title={currentDoc.title} readOnly
                  onClose={returnToDirectory} onRevisionChange={updateCurrentPaperRevision} onCreateArticle={createArticle} />
              ) : !longPreviewAllowed ? <StatePanel kind="empty" title="长文预览已暂停"><Button onClick={() => setLongPreviewDocumentId(currentDoc.id)}>打开预览</Button></StatePanel>
                : currentDoc.markdown.trim() ? <MarkdownPreview markdown={currentDoc.markdown} sourceUrl={currentDoc.finalUrl || currentDoc.sourceUrl} assets={EMPTY_DOCUMENT_ASSETS} />
                : <StatePanel kind="empty" title="暂无正文" />}
            </section>
          ) : detailLoading && (!currentDoc || (currentDoc.kind === "paper" && !currentPaper)) ? (
            cloudMode ? <MarkdownSkeleton variant="document" label="正在打开织片…" /> : <StatePanel kind="loading" title="正在打开织片…" />
          ) : detailError && (!currentDoc || (currentDoc.kind === "paper" && !currentPaper)) ? (
            <StatePanel kind="error" title="无法打开织片">
              {detailError}<br />
              <Button variant="primary" style={{ marginTop: 12 }} onClick={() => setDetailAttempt(value => value + 1)}>重新打开</Button>
            </StatePanel>
          ) : currentDoc?.kind === "paper" ? (
            <PaperReader paperId={currentDoc.id} title={currentDoc.title} autoStart={paperAutoStart === currentDoc.id} onClose={closeDocument} onRevisionChange={updateCurrentPaperRevision} onDirtyChange={setPaperDirty} onCreateArticle={createArticle} />
          ) : currentDoc && draft && (webArticleMode || inkRead) ? (
            <>
              <Button type="button" className="mobile-back" onClick={closeDocument}><Icon size={16}><path d="m15 18-6-6 6-6" /></Icon>返回列表</Button>
              {!inkRead && <header ref={documentHeadRef} className="document-head compact-document-head">
                {inkWorkspace && titleEdit?.id === currentDoc.id && renderTitleControl(true)}
                <div className="document-kicker">
                  <DocumentStatus status={currentDoc.status} favorite={currentDoc.favorite} />
                  {/^(?:https?):/u.test(currentDoc.finalUrl || currentDoc.sourceUrl) ? <a href={currentDoc.finalUrl || currentDoc.sourceUrl} target="_blank" rel="noreferrer noopener">{sourceName(currentDoc.finalUrl || currentDoc.sourceUrl)}<Icon size={13}><path d="M14 5h5v5M10 14 19 5M19 14v5H5V5h5" /></Icon></a> : !inkWorkspace && <span>本地文章</span>}
                  <span>{formatDate(currentDoc.updatedAt)}</span>
                </div>

                <div className="document-actions">
                  <MarkdownStyleSelect value={readingText} onChange={changeMarkdownStyle} />
                  {cloudEditing && <SegmentedControl label="编辑器显示模式" className="mode-switch" value={mode} options={(["edit", "split", "preview"] as EditorMode[]).map((value) => ({ value, label: value === "edit" ? "编辑" : value === "split" ? "边写边看" : "预览", icon: <WorkspaceIcon name={value === "edit" ? "edit" : value === "split" ? "editorSplit" : "book"} size={17} /> }))} onChange={changeEditorMode} />}
                  {cloudEditing
                    ? <IconButton label="返回阅读" className="editor-return-button" variant={cloudMode ? "primary" : "ghost"} onClick={() => void toggleCloudEditing()} disabled={currentDoc.status !== "ready" || saveState === "saving"}><WorkspaceIcon name="editorReturn" size={17} /></IconButton>
                    : <Button type="button" className="primary-button" onClick={() => void toggleCloudEditing()} disabled={currentDoc.status !== "ready" || saveState === "saving"}>编辑</Button>}
                  {cloudMode && !cloudEditing && !dirty && !metadataDirty && currentDoc.status === "ready" && !currentDoc.deletedAt && <CollaborationEntry key={currentDoc.id} documentId={currentDoc.id} title={currentDoc.title} onPendingChange={rememberCollaborativeDraft} onClose={async () => {
                    const id = currentDoc.id;
                    try {
                      const fresh = await api.getDocument(id);
                      if (selectedIdRef.current !== id || currentDocRef.current?.id !== id || dirtyRef.current || metadataDirtyRef.current) return false;
                      installCurrentDocument(fresh); updateListItem(fresh); setDraft(draftOf(fresh)); return true;
                    } catch { return false; }
                  }} />}
                  <Button type="button" className={`favorite-button ${currentDoc.favorite ? "is-active" : ""}`} aria-pressed={currentDoc.favorite} onClick={() => void toggleFavorite()} disabled={organizationLocked || metadataDirty}><WorkspaceIcon name="star" size={17} />{currentDoc.favorite ? "取消收藏" : "收藏"}</Button>
                  {!inkWorkspace && <Button type="button" className="history-button" onClick={toggleDerived} disabled={currentDoc.status !== "ready" || cloudEditing || dirty} aria-expanded={derivedOpen} aria-controls="derived-knowledge">智能助手</Button>}
                  {!inkWorkspace && <Button type="button" className="history-button translation-button" onClick={openTranslation} disabled={currentDoc.status !== "ready" || cloudEditing || dirty} aria-expanded={derivedOpen && derivedPreferredType === "translation"} aria-controls="derived-knowledge">翻译</Button>}
                </div>
              </header>}
              <section className={cloudEditing ? "cloud-article-body" : "preview-pane cloud-reader"} data-web-position={cloudMode || undefined} aria-label={cloudEditing ? "文章编辑区域" : "Markdown 预览"}>
              {inkRead && <header ref={documentHeadRef} className="ink-article-head" data-repeats-title={currentDoc.markdown.trimStart().split("\n",1)[0].replace(/^#\s+/, "").trim() === currentDoc.title.trim() || undefined}>
                <PaperLandscape articleId={currentDoc.id} />
                <h1 data-heading-offset={currentDoc.markdown.startsWith("# " + currentDoc.title + "\n") ? 0 : undefined}>{renderTitleControl(true)}</h1>
                <div className="ink-article-actions">
                  <Button variant="primary" disabled={editorLocked} onClick={() => void toggleCloudEditing()}><WorkspaceIcon name="edit" size={15} />编辑</Button>
                  {cloudMode && !cloudEditing && !dirty && !metadataDirty && currentDoc.status === "ready" && !currentDoc.deletedAt && <CollaborationEntry key={currentDoc.id} documentId={currentDoc.id} title={currentDoc.title} onPendingChange={rememberCollaborativeDraft} onClose={async () => {
                    const id = currentDoc.id;
                    try {
                      const fresh = await api.getDocument(id);
                      if (selectedIdRef.current !== id || currentDocRef.current?.id !== id || dirtyRef.current || metadataDirtyRef.current) return false;
                      installCurrentDocument(fresh); updateListItem(fresh); setDraft(draftOf(fresh)); return true;
                    } catch { return false; }
                  }} />}
                  <Button variant="secondary" aria-pressed={currentDoc.favorite} disabled={organizationLocked || metadataDirty} onClick={() => void toggleFavorite()}><WorkspaceIcon name="star" size={15} />{currentDoc.favorite ? "取消收藏" : "收藏"}</Button>
                  <Button onClick={openTranslation}><WorkspaceIcon name="languages" size={15} />翻译</Button>
                  <MarkdownStyleSelect value={readingText} onChange={changeMarkdownStyle} />
                </div>
                <dl>{[["来源", /^https?:/i.test(currentDoc.finalUrl || currentDoc.sourceUrl) ? <a href={currentDoc.finalUrl || currentDoc.sourceUrl} target="_blank" rel="noreferrer noopener">{sourceName(currentDoc.finalUrl || currentDoc.sourceUrl)}</a> : "个人笔记"], ["更新日期", formatDate(currentDoc.updatedAt)], ["字数", currentDoc.markdown.replace(/[\s#>]/gu,"").length.toLocaleString()+" 字"], ["标签",currentDoc.tags.join(" · ") || "—"]].map(([label,value]) => <div key={String(label)}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
              </header>}
              <DerivedKnowledge dock={inkWorkspace ? assistantDock : null} onOpenMode={inkWorkspace ? openInkMode : undefined} cloud={cloudMode} hideTagSuggestions={desktopRuntime} document={currentDoc} open={derivedOpen} preferredType={derivedPreferredType} onTypeChange={setDerivedPreferredType} onClose={() => setDerivedOpen(false)} generationBlockedReason={derivedBlockedReason} onAdoptTags={desktopRuntime ? adoptDerivedTags : async () => undefined} />
              {needsCapturePolling(currentDoc) ? <div className="capture-progress" aria-live="polite"><div className="progress-orbit"><i /><i /><span>织</span></div><h3>{STATUS_LABEL[currentDoc.status]}</h3><p>{cloudMode ? "正在处理网页，完成后会自动刷新。" : "本地服务正在处理，完成后会自动刷新。"}</p></div> : currentDoc.status === "failed" ? <div className="capture-failed" role="alert"><span className="failure-code">{currentDoc.errorCode || "BROWSER_FAILED"}</span><h3>保存失败</h3><p>{userErrorMessage(currentDoc.errorCode ?? "BROWSER_FAILED")}</p><Button type="button" className="primary-button" onClick={() => void retryCapture()} disabled={retrying}>{retrying ? "重试中…" : "重新收取"}</Button></div> : cloudEditing ? <div className="editor-workbench">
                <div className="editor-toolbar">
                  <div className="markdown-toolbar-host" ref={setMarkdownToolbarHost} />
                  <div className={`save-indicator save-${saveState}`}><span aria-live="polite">{saveState === "saving" ? <><Spinner />正在保存</> : saveState === "saved" ? "已保存" : saveState === "error" ? "保存失败" : saveState === "conflict" ? "版本有变" : dirty ? "未保存" : "已同步"}</span><span className="editor-stats">{draft.markdown.length.toLocaleString("zh-CN")} 字符</span></div>
                  <Button type="button" className="text-button save-button" aria-keyshortcuts="Meta+S Control+S" onClick={() => void saveNow()} disabled={!dirty || saveState === "saving" || saveState === "conflict" || (cloudMode && (Boolean(activeSessionRef.current?.saving) || sessionScopeInvalidatedRef.current))}>保存</Button>
                </div>
                {saveState === "error" && <div className="inline-error" role="alert">{saveError}</div>}
                {conflict && <div className="conflict-banner" role="alert"><div><strong>这张织片已在别处更新</strong><span>你的文字仍保留在编辑器中。请复制需要保留的内容，然后载入最新版。</span></div><Button type="button" disabled={Boolean(activeSessionRef.current?.saving)} onClick={() => { installCurrentDocument(conflict); updateListItem(conflict); setDraft(draftOf(conflict)); setConflict(null); setSaveState("idle"); }}>载入最新版</Button></div>}
                <div ref={editorGridRef} className={`editor-grid mode-${mode}`} onScrollCapture={event => { markPaneScroll(event); readerEditorPosition.onScroll(event); }}>
                  {mode !== "preview" && <section className="editor-pane" aria-label="Markdown 源文编辑"><PaneLabel>MARKDOWN</PaneLabel><Suspense fallback={cloudMode ? <MarkdownSkeleton variant="editor" label="正在打开编辑器…" /> : <p role="status">正在打开编辑器…</p>}><MarkdownEditor key={currentDoc.id} documentId={currentDoc.id} ref={markdownEditorRef} toolbarHost={markdownToolbarHost} alignViewport={cloudMode} session={cloudMode && editorSessionRef.current?.id === currentDoc.id ? editorSessionRef.current.snapshot : undefined} onSessionSnapshot={cloudMode ? snapshot => rememberEditor(currentDoc.id, snapshot) : undefined} value={draft.markdown} onChange={(markdown) => { if (selectedIdRef.current !== currentDoc.id) return; if (cloudMode && draftRef.current) draftRef.current = { ...draftRef.current, markdown }; setDraft((value) => value ? { ...value, markdown } : value); }} readOnly={organizationSaving || savePhase === "saving" || (cloudMode && sessionScopeInvalidatedRef.current)} /></Suspense></section>}
                  {mode !== "edit" && longPreviewAllowed && <section className="preview-pane" aria-label="Markdown 预览" tabIndex={0}><PaneLabel>PREVIEW</PaneLabel>{draft.markdown.trim() ? <MarkdownPreview key={currentDoc.id} markdown={deferredDraftMarkdown} sourceUrl={currentDoc.finalUrl || currentDoc.sourceUrl} assets={cloudMode ? EMPTY_DOCUMENT_ASSETS : assets} analysis={analysis} onNavigateSource={mode === "split" ? navigatePreviewSource : undefined} /> : <StatePanel kind="empty" title="暂无正文" />}</section>}
                </div>
              </div> : <>
                <div className="pane-label">READ ONLY · MARKDOWN</div>
                {!longPreviewAllowed ? <StatePanel kind="empty" title="长文预览已暂停"><Button type="button" onClick={() => setLongPreviewDocumentId(currentDoc.id)}>打开预览</Button></StatePanel> : currentDoc.markdown.trim() ? <MarkdownPreview markdown={currentDoc.markdown} sourceUrl={currentDoc.finalUrl || currentDoc.sourceUrl} assets={cloudMode ? EMPTY_DOCUMENT_ASSETS : assets} /> : <StatePanel kind="empty" title="暂无正文" />}
              </>}
              </section>
            </>
          ) : currentDoc && draft ? (
            <>
              <Button type="button" className="mobile-back" onClick={closeDocument}><Icon size={16}><path d="m15 18-6-6 6-6" /></Icon>返回列表</Button>
              <header ref={documentHeadRef} className="document-head">
                {inkWorkspace && cloudEditing && <IconButton label="返回阅读" className="editor-return-button" variant={cloudMode ? "primary" : "ghost"} onClick={() => void toggleCloudEditing()}><WorkspaceIcon name="editorReturn" size={17} /></IconButton>}
                <div className="document-kicker">
                  <DocumentStatus status={currentDoc.status} favorite={currentDoc.favorite} />
                  {/^(?:https?):/u.test(currentDoc.finalUrl || currentDoc.sourceUrl) ? <a href={currentDoc.finalUrl || currentDoc.sourceUrl} target="_blank" rel="noreferrer noopener">{sourceName(currentDoc.finalUrl || currentDoc.sourceUrl)}<Icon size={13}><path d="M14 5h5v5M10 14 19 5M19 14v5H5V5h5" /></Icon></a> : !inkWorkspace && <span>本地文章</span>}
                  <span>{formatDate(currentDoc.updatedAt)}</span>
                  {currentDoc.archivedAt && <span className="archive-stamp">已归档</span>}
                </div>
                <label className="title-field"><span className="sr-only">文档标题</span><Input value={draft.title} onChange={(event) => { if (!closeAttemptRef.current) setDraft({ ...draft, title: event.target.value }); }} disabled={Boolean(currentDoc.deletedAt) || currentDoc.status !== "ready" || editorLocked} /></label>
                <div className="document-meta">
                  <label className="tag-field"><span>标签</span><Input value={tagText} onChange={(event) => { if (!closeAttemptRef.current) { setTagText(event.target.value); setDraft({ ...draft, tags: parseTags(event.target.value) }); } }} placeholder="用逗号分隔" disabled={Boolean(currentDoc.deletedAt) || currentDoc.status !== "ready" || editorLocked} /></label>
                  <fieldset className="collection-picker" disabled={organizationLocked || metadataDirty}>
                    <legend>专题</legend>
                    <div>
                      {collectionsLoading && !collections.length ? <span>读取中…</span> : !collections.length ? <span>尚未创建</span> : collections.map((collection) => (
                        <label key={collection.id}>
                          <Checkbox
                            checked={currentDoc.collections.some((value) => value.id === collection.id)}
                            onChange={(event) => void toggleDocumentCollection(collection.id, event.target.checked)}
                          />
                          {collection.name}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                </div>
                {sourceMetadata && (
                  <form className="source-metadata-form" aria-label="来源信息" onSubmit={saveSourceMetadata}>
                    <label><span>作者</span><Input aria-label="作者" maxLength={1000} value={sourceMetadata.author} onChange={(event) => { setSourceMetadata({ ...sourceMetadata, author: event.target.value }); setOrganizationNotice(""); setOrganizationError(""); }} placeholder="未识别" disabled={organizationLocked} /></label>
                    <label><span>发布日期</span><Input aria-label="发布日期" type="date" value={sourceMetadata.publishedDate} onChange={(event) => { setSourceMetadata({ ...sourceMetadata, publishedDate: event.target.value }); setOrganizationNotice(""); setOrganizationError(""); }} disabled={organizationLocked} /></label>
                    <label className="source-note-field"><span>来源备注</span><Textarea aria-label="来源备注" maxLength={50_000} rows={2} value={sourceMetadata.sourceNote} onChange={(event) => { setSourceMetadata({ ...sourceMetadata, sourceNote: event.target.value }); setOrganizationNotice(""); setOrganizationError(""); }} placeholder="记下收录背景、可信度或阅读线索" disabled={organizationLocked} /></label>
                    <div className="source-metadata-save">
                      <span>收取·{currentDoc.captureMode === "browser" ? "浏览器" : currentDoc.captureMode === "http" ? "直接读取" : "—"}</span>
                      <Button type="submit" disabled={organizationLocked || !metadataDirty}>{organizationSaving ? "保存中…" : "保存来源"}</Button>
                    </div>
                  </form>
                )}
                <div className="document-actions">
                  <Button type="button" className={`favorite-button ${currentDoc.favorite ? "is-active" : ""}`} aria-pressed={currentDoc.favorite} onClick={() => void toggleFavorite()} disabled={organizationLocked || metadataDirty}><WorkspaceIcon name="star" size={17} />{currentDoc.favorite ? "取消收藏" : "收藏"}</Button>
                  <Button type="button" className="history-button" onClick={() => void toggleArchive()} disabled={organizationLocked || metadataDirty}>{currentDoc.archivedAt ? "取消归档" : "归档"}</Button>
                  <Button type="button" className="history-button" onClick={toggleCollectionManager} disabled={closing} aria-expanded={collectionsOpen} aria-controls="collection-manager">分类管理</Button>
                  <Button type="button" className="history-button" onClick={toggleQuality} disabled={closing || currentDoc.status !== "ready"} aria-expanded={qualityOpen} aria-controls="capture-quality">内容检查</Button>
                  <Button type="button" className="history-button" onClick={toggleCaptureHistory} disabled={closing} aria-expanded={captureHistoryOpen} aria-controls="capture-history">收取记录</Button>
                  {!inkWorkspace && <Button type="button" className="history-button" onClick={toggleDerived} disabled={closing} aria-expanded={derivedOpen} aria-controls="derived-knowledge">智能助手</Button>}
                  {!inkWorkspace && <Button type="button" className="history-button translation-button" onClick={openTranslation} disabled={closing} aria-expanded={derivedOpen && derivedPreferredType === "translation"} aria-controls="derived-knowledge">翻译</Button>}
                  {!currentDoc.deletedAt && (
                    <Button type="button" className="text-button danger" onClick={() => void moveToTrash()} disabled={closing || organizationSaving || Boolean(organizationConflict) || Boolean(remoteDraftConflict) || Boolean(lifecycleAction) || hasUnsavedChanges || saveState === "saving"} title={hasUnsavedChanges || remoteDraftConflict || organizationConflict ? "请先处理当前更改" : undefined}>
                      {lifecycleAction === "delete" ? "正在移除…" : "删除资料"}
                    </Button>
                  )}
                </div>
              </header>

              {collectionsOpen && (
                <aside id="collection-manager" className="collection-manager" aria-label="专题管理">
                  <header><div><h3>专题标签</h3></div><Button type="button" onClick={() => setCollectionsOpen(false)} aria-label="关闭分类管理">×</Button></header>
                  <h4>专题</h4>
                  <form className="collection-create" onSubmit={createCollection}>
                    <label><span className="sr-only">新专题名</span><Input aria-label="新专题名" maxLength={100} value={collectionName} onChange={(event) => setCollectionName(event.target.value)} placeholder="新专题名" disabled={organizationLocked || metadataDirty} /></label>
                    <Button type="submit" className="primary-button" disabled={organizationLocked || metadataDirty || !collectionName.trim()}>{collectionAction === "create" ? "创建中…" : "新建专题"}</Button>
                  </form>
                  {collectionsLoading && !collections.length ? <StatePanel kind="loading" title="正在读取专题" /> : !collections.length ? <p className="collection-empty">将同一主题的织片放在一起。</p> : (
                    <ul>
                      {collections.map((collection) => (
                        <li key={collection.id}>
                          {renamingCollection?.id === collection.id ? (
                            <form className="collection-rename" onSubmit={renameCollection}>
                              <label><span className="sr-only">专题名称</span><Input aria-label="专题名称" maxLength={100} value={renamingCollection.name} onChange={(event) => setRenamingCollection({ id: collection.id, name: event.target.value })} autoFocus /></label>
                              <Button type="submit" disabled={Boolean(collectionAction) || !renamingCollection.name.trim()}>保存名称</Button>
                              <Button type="button" onClick={() => setRenamingCollection(null)}>取消</Button>
                            </form>
                          ) : (
                            <><div><strong>{collection.name}</strong><span>{collection.documentCount} 张织片</span></div><div><Button type="button" onClick={() => setRenamingCollection({ id: collection.id, name: collection.name })} disabled={organizationLocked || metadataDirty} aria-label={`改名 ${collection.name}`}>改名</Button><Button type="button" onClick={() => void mergeCollection(collection)} disabled={organizationLocked || metadataDirty} aria-label={`合并 ${collection.name}`}>合并</Button><Button type="button" className="danger" onClick={() => void deleteCollection(collection)} disabled={organizationLocked || metadataDirty} aria-label={`删除 ${collection.name}`}>删除</Button></div></>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  <h4>标签</h4>
                  {!managedTags.length ? <p className="collection-empty">还没有标签。</p> : <ul className="tag-manager-list">{managedTags.map((tagValue) => <li key={tagValue.name}><div><strong>#{tagValue.name}</strong><span>{tagValue.documentCount} 张织片</span></div><div><Button type="button" onClick={() => void renameTag(tagValue)} disabled={Boolean(tagAction) || organizationLocked}>改名</Button><Button type="button" onClick={() => void mergeTag(tagValue)} disabled={Boolean(tagAction) || organizationLocked}>合并</Button><Button type="button" className="danger" onClick={() => void deleteTag(tagValue)} disabled={Boolean(tagAction) || organizationLocked}>删除</Button></div></li>)}</ul>}
                </aside>
              )}

              {currentDoc.warning && <div className="notice warning" role="status"><strong>注意</strong><span>{currentDoc.warning}</span></div>}
              {organizationNotice && <div className="notice organization-notice" role="status"><strong>已更新</strong><span>{organizationNotice}</span></div>}
              {organizationError && !organizationConflict && <div className="notice error" role="alert"><strong>分类未保存</strong><span>{organizationError}</span></div>}
              {assetError && <div className="notice error" role="alert"><strong>离线图片状态不可用</strong><span>{assetError}。预览不会连接原站。</span></div>}
              {draftNotice && <div className="notice warning" role="status"><strong>草稿恢复</strong><span>{draftNotice}</span></div>}
              {draftError && <div className="notice error" role="alert"><strong>草稿未保存</strong><span>{draftError}</span></div>}
              {detailError && <div className="notice error" role="alert"><strong>请求失败</strong><span>{detailError}</span></div>}
              {duplicateError && <div className="notice error" role="alert"><strong>重复检测不可用</strong><span>{duplicateError}</span></div>}
              {duplicateNotice && <div className="notice warning" role="status"><strong>重复知识</strong><span>{duplicateNotice}</span></div>}
              {resolvedDuplicate && <div className="conflict-banner duplicate-banner" role="alert"><div><strong>发现另一篇相同来源的知识</strong><span>已有条目“{resolvedDuplicate.title || "未命名织片"}”{resolvedDuplicate.deletedAt ? "在回收站中" : "仍在资料库中"}。你可以打开已有条目，或明确保留两篇；当前条目不会自动删除。</span></div><div><Button type="button" onClick={() => void openResolvedDuplicate()} disabled={closing || navigationMutationLocked}>打开已有</Button><Button type="button" className="primary-button" onClick={keepResolvedDuplicate} disabled={closing || navigationMutationLocked}>保留两篇</Button></div></div>}
              {organizationConflict && <div className="conflict-banner" role="alert"><div><strong>来源分类已改</strong><span>本次修改尚未保存。可按新版重试，或放弃修改。</span></div><div><Button type="button" onClick={discardOrganizationUpdate} disabled={closing || organizationSaving}>放弃修改</Button><Button type="button" className="primary-button" onClick={() => void retryOrganizationUpdate()} disabled={closing || organizationSaving}>{organizationSaving ? "重试中…" : "按新版重试"}</Button></div></div>}
              {qualityOpen && (
                <aside id="capture-quality" className="quality-panel" aria-label="内容检查">
                  <header><div><h3>内容检查</h3></div><Button type="button" onClick={() => setQualityOpen(false)} aria-label="关闭内容检查">×</Button></header>
                  {qualityIssues.length ? <ul>{qualityIssues.map((issue) => <li key={issue.title}><strong>{issue.title}</strong><span>{issue.detail}</span></li>)}</ul> : <div className="quality-ok"><i aria-hidden="true">✓</i><div><strong>未发现明显问题</strong><span>标题、正文长度和本机图片检查通过。</span></div></div>}
                  <Button type="button" className="history-button" onClick={toggleCaptureHistory}>查看记录</Button>
                </aside>
              )}
              {remoteDraftConflict && <div className="conflict-banner" role="alert"><div><strong>草稿在另一窗口发生了变化</strong><span>{remoteDraftConflict.remote ? "你的当前编辑仍在内存中，可以显式保留，或切换到另一窗口的草稿。" : "另一窗口已放弃草稿；你可保留当前编辑，或恢复正文。"}</span></div><div><Button type="button" onClick={useRemoteDraft} disabled={closing || saveState === "saving"}>{remoteDraftConflict.remote ? "切换草稿" : "恢复正文"}</Button><Button type="button" className="primary-button" onClick={() => void keepLocalDraft()} disabled={closing || saveState === "saving"}>{saveState === "saving" ? "处理中…" : "保留草稿"}</Button></div></div>}
              {conflict && <div className="conflict-banner" role="alert"><div><strong>{conflict.deletedAt ? "织片已删除" : "织片已有新版"}</strong><span>{conflict.deletedAt ? "可接受回收站状态，或恢复文档后保存你的本地修改。" : "选择保留服务器新版，或基于新版继续保存你的文字。"}</span></div><div><Button type="button" onClick={() => void acceptServerVersion()} disabled={closing || Boolean(remoteDraftConflict) || saveState === "saving"}>{conflict.deletedAt ? "查看回收站版本" : "使用新版"}</Button><Button type="button" className="primary-button" onClick={() => void keepLocalVersion()} disabled={closing || Boolean(remoteDraftConflict) || saveState === "saving"}>{saveState === "saving" ? "处理中…" : "保留修改"}</Button></div></div>}
              {captureHistoryOpen && (
                <CaptureHistoryPanel
                  document={currentDoc}
                  blockedReason={captureBlockedReason}
                  onClose={() => setCaptureHistoryOpen(false)}
                  onApply={applyReextraction}
                />
              )}
              <DerivedKnowledge
                dock={inkWorkspace ? assistantDock : null}
                onOpenMode={inkWorkspace ? openInkMode : undefined}
                document={currentDoc}
                open={derivedOpen}
                preferredType={derivedPreferredType}
                onTypeChange={setDerivedPreferredType}
                onClose={() => setDerivedOpen(false)}
                generationBlockedReason={derivedBlockedReason}
                onAdoptTags={adoptDerivedTags}
              />

              {currentDoc.deletedAt ? (
                <div className="trash-workbench">
                  <div className="trash-callout">
                    <div><span className="eyebrow">READ ONLY · {formatDateTime(currentDoc.deletedAt)}</span><h3>已删除</h3><p>正文和历史版本仍在，恢复后可编辑。</p></div>
                    <div className="trash-actions">
                      <Button type="button" className="primary-button" onClick={() => void restoreFromTrash()} disabled={closing || importing || Boolean(lifecycleAction)}>{lifecycleAction === "restore" ? <><Spinner />恢复中</> : "恢复资料"}</Button>
                      <Button type="button" className="text-button danger" onClick={() => void permanentlyDelete()} disabled={closing || organizationSaving || Boolean(lifecycleAction) || hasUnsavedChanges || Boolean(conflict) || Boolean(organizationConflict) || Boolean(remoteDraftConflict)} title={hasUnsavedChanges || conflict || organizationConflict || remoteDraftConflict ? "请先处理当前更改" : undefined}>{lifecycleAction === "permanent" ? "删除中…" : "永久删除"}</Button>
                    </div>
                  </div>
                  <section className="trash-preview" aria-label="回收站文档预览">
                    <div className="pane-label">READ ONLY</div>
                    {!longPreviewAllowed ? <StatePanel kind="empty" title="长文预览已暂停"><Button type="button" onClick={() => setLongPreviewDocumentId(currentDoc.id)}>打开预览</Button></StatePanel> : draft.markdown.trim() ? <MarkdownPreview key={currentDoc.id} markdown={deferredDraftMarkdown} sourceUrl={currentDoc.finalUrl || currentDoc.sourceUrl} assets={assets} /> : <StatePanel kind="empty" title="暂无正文" />}
                  </section>
                </div>
              ) : activeCapture ? (
                <div className="capture-progress" aria-live="polite">
                  <div className="progress-orbit"><i /><i /><span>织</span></div>
                  <span className="eyebrow">{currentDoc.status === "queued" && captureQueue?.paused ? "PAUSED" : currentDoc.status.toUpperCase()}</span>
                  <h3>{currentDoc.status === "queued" && captureQueue?.paused ? "等待继续收取" : STATUS_LABEL[currentDoc.status]}</h3>
                  <p>{currentDoc.status === "queued" && captureQueue?.paused ? "收取已暂停，可继续收取或取消等待。" : "你可以先看其他织片，完成后会自动刷新。"}</p>
                  {!(currentDoc.status === "queued" && captureQueue?.paused) && <div className="progress-line"><span /></div>}
                  {currentDoc.status === "queued" && <Button type="button" className="text-button danger" onClick={() => void cancelCapture()} disabled={cancelling || closing}>{cancelling ? "取消中…" : "取消等待"}</Button>}
                </div>
              ) : currentDoc.status === "failed" ? (
                <div className="capture-failed" role="alert">
                  <span className="failure-code">{currentDoc.errorCode || "CAPTURE_FAILED"}</span>
                  <h3>保存失败</h3>
                  <p>{userErrorMessage(currentDoc.errorCode ?? "CAPTURE_FAILED")}</p>
                  <div className="capture-failed-actions">
                    <Button type="button" className="primary-button" onClick={retryCapture} disabled={retrying}>{retrying ? <><Spinner />处理中…</> : "重新收取"}</Button>
                    <Button type="button" className="text-button" onClick={() => void beginManualExcerpt()} disabled={retrying}>手动摘录</Button>
                  </div>
                </div>
              ) : (
                <>{!longPreviewAllowed && <div className="notice warning" role="status"><strong>长文模式</strong><span>长文已暂停预览，可手动打开。</span></div>}<div className="editor-workbench">
                  <div className="editor-toolbar">
                    <SegmentedControl label="编辑器显示模式" className="mode-switch" value={mode} options={(["edit", "split", "preview"] as EditorMode[]).map((value) => ({ value, label: value === "edit" ? "编辑" : value === "split" ? "边写边看" : "预览", icon: <WorkspaceIcon name={value === "edit" ? "edit" : value === "split" ? "editorSplit" : "book"} size={17} /> }))} onChange={changeEditorMode} />
                    <MarkdownStyleSelect value={readingText} onChange={changeMarkdownStyle} />
                    <div className="markdown-toolbar-host" ref={setMarkdownToolbarHost} />
                    <div className={`save-indicator save-${saveState}`}><span aria-live="polite">{saveState === "saving" ? <><Spinner />正在保存</> : saveState === "saved" ? "已保存" : saveState === "error" ? "保存失败" : saveState === "conflict" ? "版本有变" : dirty ? "未保存" : "已同步"}</span><span className="editor-stats">{draft.markdown.length.toLocaleString("zh-CN")} 字符</span></div>
                    {saveState === "error" && <Button type="button" className="text-button danger" onClick={() => void saveNow()} disabled={closing}>重试</Button>}
                    <Button type="button" className="text-button save-button" aria-keyshortcuts="Meta+S Control+S" onClick={() => void saveNow()} disabled={closing || !dirty || saveState === "saving" || saveState === "conflict"} title="保存（⌘S）">保存</Button>
                    <a className="export-button" href={api.exportUrl(currentDoc.id)} download><Icon size={15}><path d="M12 3v12M7 10l5 5 5-5M5 20h14" /></Icon>导出 .md</a>
                  </div>

                  {saveState === "error" && <div className="inline-error" role="alert">{saveError}</div>}
                  <div ref={editorGridRef} className={`editor-grid mode-${mode}`} onScrollCapture={event => { markPaneScroll(event); readerEditorPosition.onScroll(event); }}>
                    {mode !== "preview" && <section className="editor-pane" aria-label="Markdown 源文编辑"><PaneLabel>MARKDOWN</PaneLabel><Suspense fallback={<p role="status">正在打开编辑器…</p>}><MarkdownEditor key={currentDoc.id} documentId={currentDoc.id} ref={markdownEditorRef} toolbarHost={markdownToolbarHost} value={draft.markdown} onChange={(markdown) => { if (!closeAttemptRef.current) setDraft((value) => value ? { ...value, markdown } : value); }} readOnly={editorLocked} /></Suspense></section>}
                    {mode !== "edit" && longPreviewAllowed && <section className="preview-pane" aria-label="Markdown 预览" tabIndex={0}><PaneLabel>PREVIEW</PaneLabel>{draft.markdown.trim() ? <MarkdownPreview key={currentDoc.id} markdown={deferredDraftMarkdown} sourceUrl={currentDoc.finalUrl || currentDoc.sourceUrl} assets={assets} analysis={analysis} onNavigateSource={mode === "split" ? navigatePreviewSource : undefined} /> : <StatePanel kind="empty" title="暂无正文">写下正文，即可查看排版效果。</StatePanel>}</section>}
                  </div>
                </div></>
              )}
            </>
          ) : null}
          </div>{showTools && <ReaderSidebar preferences={sidebar} history={sidebar.recordHistory && currentDoc?.id === selectedId && currentDoc?.kind === "article" && currentDoc.status === "ready" && !currentDoc.deletedAt
            ? <DocumentHistory key={currentDoc.id} documentId={currentDoc.id} currentRevision={currentDoc.revision}
              disabled={editorLocked || importing || hasUnsavedChanges || saveState === "saving" || Boolean(conflict || remoteDraftConflict)}
              restoring={restoringRevision} onRestore={restoreRevision} /> : undefined}
            outlineOnly={trashPreview} dockRef={inkWorkspace ? setAssistantDock : undefined} onClose={closeTools} outline={<DocumentOutline embedded ink={inkWorkspace} key={`outline:${selectedId ?? "empty"}`} markdown={outlineSource} analysis={analysis} sourceCurrent={outlineSource === normalizedLiveSource} onClose={closeTools} onNavigate={(offset) => {
            if (outlineSource !== normalizedLiveSource || analysis === undefined) return;
            const heading = readerPanelRef.current?.querySelector<HTMLElement>(`[data-heading-offset="${offset}"]`);
            if (heading?.closest("[data-markdown-pending]")) {
              markdownEditorRef.current?.jumpTo(offset, outlineSource);
              return;
            }
            if (heading) {
              const toolbar = readerPanelRef.current?.querySelector<HTMLElement>(".editor-toolbar");
              const pane = heading.closest<HTMLElement>(".preview-pane");
              if (pane && pane.scrollHeight > pane.clientHeight) {
                const top = Math.max(pane.getBoundingClientRect().top, toolbar?.getBoundingClientRect().bottom ?? 0);
                pane.scrollTop += heading.getBoundingClientRect().top - top - 12;
              } else {
                heading.style.scrollMarginTop = `${(toolbar?.getBoundingClientRect().height ?? 0) + 12}px`;
                heading.scrollIntoView({ block: "start" });
              }
            }
            else markdownEditorRef.current?.jumpTo(offset, outlineSource);
          }} />} />}</div>
          {showBackToTitle && <div className="reader-floating-actions">
            {(inkRead || (webArticleMode && !cloudEditing && !trashPreview && currentDoc?.kind === "article" && currentDoc.status === "ready" && !currentDoc.deletedAt)) &&
              <Button type="button" aria-label="编辑文章" title="编辑文章" className="reader-floating-action" disabled={editorLocked || saveState === "saving"} onClick={() => void toggleCloudEditing()}><WorkspaceIcon name="edit" size={18} /></Button>}
            <Button type="button" aria-label="回到顶部" title="回到顶部" className="reader-floating-action" onClick={() => { const reader = readerScrollRef.current?.querySelector<HTMLElement>(".cloud-reader[data-web-position]"); if (reader) reader.scrollTop = 0; else documentHeadRef.current?.scrollIntoView({ block: "start" }); }}><Icon size={20}><path d="m6 10 6-6 6 6M12 4v16" /></Icon></Button>
          </div>}
        </section>
      </main>
      </>}
    </div>
    </WebSessionMode.Provider>
    </LatexSettings.Provider>
    </MermaidEnabled.Provider>
  );
}

