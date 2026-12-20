import { useEffect, useId, useState } from "react";
import type { RefObject } from "react";
import type { DocumentListResponse, DocumentSearchScope, DocumentSort, KnowledgeFolder } from "../../shared/types";
import { highlight, searchExcerpts } from "./SearchExcerpt";
import { api } from "../api";
import { Button, IconButton, Select, Checkbox, Input } from "./ui/Controls";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import { useInterfaceTheme } from "../themes/registry";
import { PaperSearchSort } from "../themes/paper-ink/SearchResults";
import { SearchFailure, SearchPending } from "./SearchFeedback";
import "../library-search.css";

export interface LibrarySearchProps {
  folders: KnowledgeFolder[];
  refreshKey: number;
  inputRef: RefObject<HTMLInputElement | null>;
  onOpen: (id: string) => Promise<boolean>;
  active: boolean;
}

export function LibrarySearch({ folders, refreshKey, inputRef, onOpen, active }: LibrarySearchProps) {
  const id = useId();
  const paperInk = useInterfaceTheme() === "paper-ink";
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<DocumentSearchScope>("all");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [folderId, setFolderId] = useState("");
  const [kind, setKind] = useState<"" | "article" | "paper">("");
  const [favorite, setFavorite] = useState(false);
  const [sort, setSort] = useState<DocumentSort>("updated");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<DocumentListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [collapseResults, setCollapseResults] = useState(false);
  const [moreContext, setMoreContext] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const term = query.trim();

  useEffect(() => {
    if (!active || !term) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setResult(null);
    const timer = window.setTimeout(() => {
      void api.listDocuments({ q: term, scope, caseSensitive, folderId: folderId || undefined, kind: kind || undefined, favorite: favorite || undefined, sort, page }, controller.signal).then((response) => {
        if (controller.signal.aborted) return;
        setResult(response);
        setHistory((previous) => [term, ...previous.filter((value) => value !== term)].slice(0, 6));
        setLoading(false);
      }).catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "搜索失败，请稍后重试。");
        setLoading(false);
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [term, scope, caseSensitive, folderId, kind, favorite, sort, page, active, refreshKey, retryKey]);

  async function openDocument(documentId: string) {
    if (openingId) return;
    setOpeningId(documentId);
    try { await onOpen(documentId); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法打开文档，请稍后重试。"); }
    finally { setOpeningId(null); }
  }

  function changeQuery(value: string) { setQuery(value); setPage(1); }

  const filtered = scope !== "all" || folderId !== "" || kind !== "" || favorite || caseSensitive;
  function broadenSearch() {
    if (filtered) {
      setScope("all"); setFolderId(""); setKind(""); setFavorite(false); setCaseSensitive(false); setPage(1);
    } else {
      inputRef.current?.select();
    }
    inputRef.current?.focus();
  }

  return <section className="library-search" aria-label="搜索文档">
    <div className="library-search-controls">
      <div className="library-search-input">
        <WorkspaceIcon name="search" size={18} />
        <Input ref={inputRef} aria-label="搜索文档" type="search" maxLength={200} placeholder="输入关键词" value={query} onChange={(event) => changeQuery(event.target.value)} />
        <Button type="button" variant="ghost" density="compact" className="library-search-icon library-search-case" aria-label="区分大小写" aria-pressed={caseSensitive} title="区分大小写" onClick={() => { setCaseSensitive(!caseSensitive); setPage(1); }}>Aa</Button>
        {query && <IconButton className="library-search-icon" label="清空输入" title="清空输入" onClick={() => changeQuery("")}><WorkspaceIcon name="close" size={16} /></IconButton>}
      </div>
      <IconButton className="library-search-icon library-search-settings-button" label="搜索设置" aria-expanded={settingsOpen} aria-controls={`${id}-settings`} onClick={() => setSettingsOpen(!settingsOpen)}>
        <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><path d="M3 6h18M3 12h18M3 18h18M8 3v6M16 9v6M9 15v6" /></svg>
      </IconButton>
    </div>
    {settingsOpen && <div className="library-search-settings" id={`${id}-settings`}>
      <label className="library-search-switch"><span>收起片段</span><Checkbox role="switch" checked={collapseResults} onChange={(event) => { setCollapseResults(event.target.checked); setExpanded({}); }} /></label>
      <label className="library-search-switch"><span>更多原文</span><Checkbox role="switch" checked={moreContext} onChange={(event) => setMoreContext(event.target.checked)} /></label>
      <div className="library-search-filters">
        <label>搜索范围<Select density="compact" aria-label="搜索范围" aria-describedby={scope === "source" ? `${id}-source-help` : undefined} value={scope} onChange={(event) => { setScope(event.target.value as DocumentSearchScope); setPage(1); }}><option value="all">全部内容</option><option value="title">标题</option><option value="body">正文</option><option value="source">来源信息</option></Select></label>
        {scope === "source" && <p className="library-search-scope-help" id={`${id}-source-help`}>查找链接、作者和来源备注。</p>}
        <label>分组<Select density="compact" aria-label="搜索分组" value={folderId} onChange={(event) => { setFolderId(event.target.value); setPage(1); }}><option value="">全部分组</option>{folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</Select></label>
        <label>资料类型<Select density="compact" aria-label="搜索资料类型" value={kind} onChange={(event) => { setKind(event.target.value as typeof kind); setPage(1); }}><option value="">全部类型</option><option value="article">文章</option><option value="paper">论文</option></Select></label>
        <label className="library-search-checkbox"><Checkbox checked={favorite} onChange={(event) => { setFavorite(event.target.checked); setPage(1); }} />只看收藏</label>
      </div>
    </div>}
    {!term ? <div className="library-search-start">
      {history.length > 0 && <div className="library-search-history"><div className="library-search-history-heading"><h3>最近搜索</h3><IconButton className="library-search-icon" label="清除记录" onClick={() => setHistory([])}><WorkspaceIcon name="close" size={16} /></IconButton></div>{history.map((value) => <Button type="button" key={value} onClick={() => changeQuery(value)}><WorkspaceIcon name="search" size={14} /><span>{value}</span></Button>)}</div>}
    </div> : <>
      <div className="library-search-summary"><span role="status" aria-live="polite">{loading ? "正在搜索…" : result ? `${result.total} 篇结果` : "搜索结果"}</span>{paperInk
        ? <PaperSearchSort value={sort} onChange={value => { setSort(value); setPage(1); }} />
        : <label><span className="sr-only">搜索结果排序</span><Select density="compact" aria-label="搜索结果排序" value={sort} onChange={(event) => { setSort(event.target.value as DocumentSort); setPage(1); }}><option value="updated">最近修改</option><option value="created">最近添加</option><option value="title">标题排序</option></Select></label>}</div>
      {loading && <SearchPending />}
      {error && !result && <SearchFailure detail={error} onRetry={() => { setRetryKey(key => key + 1); inputRef.current?.focus(); }} />}
      {error && result && <p className="library-search-message" role="alert">{error}</p>}
      {!loading && result?.total === 0 && <div className="library-search-message">
        <p>没找到织片，试试换词或调整范围。</p>
        <Button density="compact" onClick={broadenSearch}>
          <WorkspaceIcon name={filtered ? "rotate" : "search"} size={14} />{filtered ? "清除筛选" : "更换关键词"}
        </Button>
      </div>}
      {!loading && result && <div className="library-search-results">{result.items.map((document) => {
        const isExpanded = expanded[document.id] ?? !collapseResults;
        const matches = document.searchMatches?.length ? document.searchMatches : [document.sourceUrl].filter(Boolean);
        const snippets = searchExcerpts(matches, document.title, term);
        const canExpand = !paperInk || snippets.length > 0;
        return <article className="library-search-result" key={document.id}>
          <div className="library-search-result-heading">{canExpand && <IconButton className={`library-search-icon library-search-expand${isExpanded ? " is-expanded" : ""}`} label={`${isExpanded ? "折叠" : "展开"} ${document.title} 的搜索结果`} aria-expanded={isExpanded} aria-controls={`${id}-${document.id}`} onClick={() => setExpanded((previous) => ({ ...previous, [document.id]: !isExpanded }))}><WorkspaceIcon name="chevron" size={14} /></IconButton>}<Button type="button" className="library-search-result-title" disabled={openingId !== null} onClick={() => void openDocument(document.id)} title={document.title}>{highlight(document.title, term, caseSensitive)}</Button><span className="library-search-kind">{document.kind === "paper" ? "论文" : "文章"}</span></div>
          {canExpand && isExpanded && <div className={`library-search-snippets${moreContext ? " has-more-context" : ""}`} id={`${id}-${document.id}`}>{snippets.length ? snippets.slice(0, moreContext ? 5 : 2).map((snippet, index) => <Button type="button" key={index} disabled={openingId !== null} onClick={() => void openDocument(document.id)}>{highlight(snippet, term, caseSensitive)}</Button>) : <p>标题符合，点击查看织片。</p>}</div>}
        </article>;
      })}</div>}
      {result && result.total > result.pageSize && <nav className="library-search-pagination" aria-label="搜索结果分页"><Button type="button" disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>上一页</Button><span>{page} / {Math.ceil(result.total / result.pageSize)}</span><Button type="button" disabled={loading || page * result.pageSize >= result.total} onClick={() => setPage(page + 1)}>下一页</Button></nav>}
    </>}
  </section>;
}
