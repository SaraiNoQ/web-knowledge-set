import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, readerDataApi, type ReaderDataSnapshot } from "../api";
import { builtinReaderTools, readerTools, readerToolStorage } from "./runtime";
import { TranslationGlossaryEditor } from "./TranslationGlossaryEditor";
import { useInterfaceTheme } from "../themes/registry";
import { revealReaderAnchor } from "./selection";
import { ReaderToolBoundary } from "./ReaderToolsHost";
import { Button, Checkbox, IconButton, Input, Textarea } from "../components/ui/Controls";
import { useDialogs, useToast } from "../components/ui/Feedback";
import type { DocumentSummary } from "../../shared/types";
import type { ReadingAnnotation } from "../../shared/reader-tools";
import { ReaderRecommendations, ConnectionEvidenceEditor } from "./ReaderRecommendations";
import { studyApi } from "../study/api";
import { WorkspaceIcon } from "../components/ui/WorkspaceIcon";
import { PluginSettings } from "./PluginSettings";
import { sidebarLabel, sidebarTabs, type SidebarPreferences } from "./sidebar-preferences";

export function ReaderToolSettings() {
  const state = useSyncExternalStore(readerTools.subscribe, readerTools.getSnapshot);
  const toast = useToast();
  const ink = useInterfaceTheme() === "paper-ink";
  const [storage] = useState(() => readerToolStorage("translation"));
  return <section className="reader-tool-settings" aria-label="阅读工具设置"><h2 className="reading-settings-title">阅读工具</h2>{builtinReaderTools.map(({ manifest }) => <div className="settings-toggle-row" key={manifest.id}>
    <Checkbox label={manifest.name} description="选择文字后翻译，快捷键 Alt+T。" aria-label={manifest.name} checked={state.enabled.includes(manifest.id)} onChange={(event) => { try { readerTools.enable(manifest.id, event.target.checked); } catch { toast.error("设置已生效，但未能保存。刷新后可能恢复原设置。"); } }} />
    {state.errors[manifest.id] && <p role="status">{state.errors[manifest.id]} <Button onClick={() => readerTools.retry(manifest.id)}>重试</Button></p>}
  </div>)}{ink && <TranslationGlossaryEditor settings storage={storage} />}<PluginSettings /></section>;
}

function ReadingDataPanel({ view }: { view: "notes" | "links" | "all" }) {
  const ink = view !== "all";
  const [adding, setAdding] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const itemCount = (value: ReaderDataSnapshot) => view === "notes" ? value.totalAnnotations
    : view === "links" ? value.totalConnections : Math.max(value.totalAnnotations, value.totalConnections);
  const state = useSyncExternalStore(readerTools.subscribe, readerTools.getSnapshot), context = state.context;
  const toast = useToast(), dialogs = useDialogs();
  const [data, setData] = useState<ReaderDataSnapshot | null>(null), [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0), [page, setPage] = useState(1);
  const [search, setSearch] = useState(""), [results, setResults] = useState<DocumentSummary[]>([]), [target, setTarget] = useState<DocumentSummary | null>(null), [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setPage(1); setTarget(null); setSearch(""); setNote(""); }, [context?.id]);
  useEffect(() => {
    const changed = () => setRefresh((value) => value + 1);
    window.addEventListener("zhiye:reading-data-changed", changed);
    return () => window.removeEventListener("zhiye:reading-data-changed", changed);
  }, []);
  useEffect(() => {
    if (!context) { setData(null); return; }
    const controller = new AbortController();
    setError("");
    void readerDataApi.list(context.id, controller.signal, page).then((value) => {
      if (controller.signal.aborted) return;
      const last = Math.max(1, Math.ceil(itemCount(value) / 20));
      if (page > last) setPage(last); else setData(value);
    }).catch((cause) => { if (!controller.signal.aborted) setError((cause as Error).message); });
    return () => controller.abort();
  }, [context?.id, context?.revision, refresh, page]);
  useEffect(() => {
    setSearchFailed(false);
    if (!search.trim() || (ink && !adding) || target) {
      setResults([]); setSearching(false); return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const value = await api.listDocuments({ q: search, scope: "title", page: 1 }, controller.signal);
        if (!controller.signal.aborted) setResults(value.items.filter(item => item.id !== context?.id).slice(0, 8));
      } catch {
        if (!controller.signal.aborted) setSearchFailed(true);
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [searchAttempt, search, context?.id, adding, ink, target]);
  if (!context) return <p>打开资料后，可查看摘录与关联。</p>;
  const perform = async (operation: () => Promise<unknown>) => { setBusy(true); setError(""); try { await operation(); setRefresh((value) => value + 1); } catch (cause) { setError((cause as Error).message); } finally { setBusy(false); } };
  const edit = async (entry: ReadingAnnotation) => {
    const value = await dialogs.prompt("修改这条摘录的笔记，原始引文和译文保持不变。", { title: "编辑笔记", label: "笔记", initialValue: entry.note, maxLength: 4000 });
    if (value !== null) await perform(() => readerDataApi.update(context.id, entry, value));
  };
  const total = data ? itemCount(data) : 0;
  const pages = Math.ceil(total / 20);
  const pagination = pages > 1 && <nav aria-label="摘录关联分页">
    <Button disabled={page === 1} onClick={() => setPage(value => value - 1)}>上一页</Button>
    <span>{page} / {pages}</span>
    <Button disabled={page >= pages} onClick={() => setPage(value => value + 1)}>下一页</Button>
  </nav>;
  const saveConnection = () => {
    if (!target) return;
    void perform(async () => {
      await readerDataApi.connect(context.id, context.revision, target.id, note);
      setTarget(null); setSearch(""); setNote(""); setAdding(false); setPage(1);
      toast.success("双向关联已保存。");
    });
  };
  const newConnection = <div className="connection-form">
    {(!ink || !target) && <label>{!ink && "查找要关联的资料"}
      <Input autoFocus={ink} aria-label="查找要关联的资料" value={search} disabled={busy}
        onChange={event => { setSearch(event.target.value); setTarget(null); setResults([]); }} placeholder="搜索标题" />
    </label>}
    {search.trim() && !target && (searching ? <p role="status">正在查找资料…</p>
      : searchFailed ? <p role="alert">查找资料失败。 <Button onClick={() => setSearchAttempt(value => value + 1)}>重试搜索</Button></p>
      : !results.length && <p role="status">没有匹配的资料</p>)}
    {results.length > 0 && !target && <ul className="connection-search">{results.map(item =>
      <li key={item.id}><Button onClick={() => setTarget(item)}>{item.title || "未命名资料"}</Button></li>)}</ul>}
    {target && <p>{ink ? <IconButton label="重新选择资料" disabled={busy} onClick={() => setTarget(null)}><WorkspaceIcon name="close" size={14} /></IconButton> : "关联到："}{target.title}</p>}
    {(!ink || target) && <>
      <label>{!ink && "关联说明"}<Textarea aria-label="关联说明" placeholder={ink ? "关联说明（可选）" : undefined} disabled={busy}
        value={note} maxLength={2000} onChange={event => setNote(event.target.value)} /></label>
      <Button variant={ink ? "primary" : "secondary"} disabled={!target || busy || Boolean(context.blockedReason)} onClick={saveConnection}>建立关联</Button>
    </>}
  </div>;
  const recommendations = view !== "notes" && <ReaderRecommendations key={`${context.id}:${refresh}`}
    documentId={context.id} revision={context.revision} ink={ink} />;
  return <div className="reading-data-panel">
    {context.blockedReason && <p role="status">{context.blockedReason}</p>}
    {!ink && recommendations}
    {error && <p role="alert" className="error-text">{error} <Button onClick={() => setRefresh(value => value + 1)}>重新载入</Button></p>}
    {view !== "links" && <section>
      <h3>摘录与笔记 <span>{data?.totalAnnotations}</span></h3>
      {data?.annotations.length ? <ul className="reader-excerpts">{data.annotations.map(entry => <li key={entry.id}>
        <blockquote>{entry.anchor.quote}</blockquote>
        {entry.translation && <pre>{entry.translation}</pre>}
        {entry.note && <p>{entry.note}</p>}
        {entry.sourceRevision !== context.revision && <small>原文版本已更新，定位时会重新校验。</small>}
        <div className="reader-tool-actions">
          <NoteAction ink={ink} label="定位原文" icon="locate" onClick={() => void revealReaderAnchor(entry.anchor).then(found => {
            if (!found) toast.error("无法唯一定位原文；内容可能已修改，或当前页面无法读取文字。");
          })} />
          <NoteAction ink={ink} label="编辑笔记" icon="edit" disabled={busy} onClick={() => void edit(entry)} />
          <NoteAction ink={ink} label="加入复习" icon="review" disabled={busy} onClick={() => void perform(async () => {
            await studyApi.scheduleReview(entry.id); toast.success("已加入摘录复习。");
          })} />
          <NoteAction ink={ink} label="删除" icon="trash" disabled={busy} onClick={async () => {
            if (await dialogs.confirm("删除此摘录、译文及笔记？", { title: "删除摘录", tone: "danger", confirmLabel: "删除" }))
              void perform(() => readerDataApi.remove(context.id, entry));
          }} />
        </div>
      </li>)}</ul> : ink ? data && <p className="ink-no-notes"><WorkspaceIcon name="bookmark" size={25} />选中文字，保存第一条摘录</p> : <p>本页暂无摘录。在正文中选择文字后可保存。</p>}
    </section>}
    {view !== "notes" && <section className="reader-connections">
      <h3>{ink ? "我的关联" : "人工关联"} <span>{data?.totalConnections}</span>
        {ink && <Button aria-expanded={adding} disabled={busy} onClick={() => {
          if (adding) { setTarget(null); setSearch(""); setNote(""); }
          setAdding(!adding);
        }}>
          {!adding && <WorkspaceIcon name="plus" size={15} />}{adding ? "取消" : "添加关联"}
        </Button>}
      </h3>
      {ink && adding && newConnection}
      {data?.connections.length ? <ul>{data.connections.map(entry => <li key={entry.id}>
        <Button className="connection-title" onClick={() => readerTools.openDocument(entry.peer.id)}>
          {ink && <WorkspaceIcon name="link" size={16} />}{entry.peer.title || "未命名资料"}{ink && <WorkspaceIcon name="arrowUpRight" size={14} />}
        </Button>
        {entry.note && <p>{entry.note}</p>}
        <div className="connection-actions">
          <ConnectionEvidenceEditor documentId={context.id} revision={context.revision} connection={entry}
            annotations={data.annotations} separatePages={ink ? data.totalAnnotations > 20 : undefined}
            onSaved={() => window.dispatchEvent(new Event("zhiye:reading-data-changed"))} />
          <Button disabled={busy} onClick={async () => {
            if (await dialogs.confirm("解除这两篇资料的关联？正文不会删除。", { title: "解除关联", confirmLabel: "解除关联" }))
              void perform(() => readerDataApi.disconnect(context.id, entry));
          }}>解除关联</Button>
        </div>
      </li>)}</ul> : !ink && <p>本页暂无人工关联。</p>}
      {!ink && newConnection}
    </section>}
    {pagination}
    {ink && recommendations}
  </div>;
}

function NoteAction({ ink, label, icon, disabled, onClick }: {
  ink: boolean; label: string; icon: "locate" | "edit" | "review" | "trash"; disabled?: boolean; onClick: () => void;
}) {
  return ink
    ? <IconButton label={label} disabled={disabled} onClick={onClick}><WorkspaceIcon name={icon} size={16} /></IconButton>
    : <Button disabled={disabled} onClick={onClick}>{label}</Button>;
}

export function ReaderSidebar({ outline, outlineOnly, onClose, dockRef, preferences, history }: {
  outline: ReactNode; outlineOnly?: boolean; onClose: () => void; dockRef?: (node: HTMLDivElement | null) => void;
  preferences: SidebarPreferences; history?: ReactNode;
}) {
  const state = useSyncExternalStore(readerTools.subscribe, readerTools.getSnapshot);
  const [selectedTab, setTab] = useState<string | null>(null);
  const ink = Boolean(dockRef);
  const { visible, overflow } = sidebarTabs(preferences, Object.keys(state.tools), ink, Boolean(history));
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const tab = outlineOnly ? "outline" : selectedTab && (visible.includes(selectedTab) || overflow.includes(selectedTab)) ? selectedTab : visible[0];
  const label = (id: string) => state.tools[id]?.module.manifest.name ?? sidebarLabel(id, ink) ?? id;
  const tool = tab ? state.tools[tab] : undefined;
  return <aside id="document-tools" className="document-tools reader-sidebar" aria-label="右侧功能区">
    <header>
      {outlineOnly ? <h2>大纲</h2> : <nav className="reader-sidebar-tabs" aria-label="阅读功能">
        {visible.map(id => <Button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label(id)}</Button>)}
      </nav>}
      {!outlineOnly && overflow.length > 0 && <>
        <IconButton ref={menuButton} className="reader-sidebar-overflow-trigger"
          label={tab && overflow.includes(tab) ? `更多阅读工具（当前：${label(tab)}）` : "更多阅读工具"}
          popoverTarget={menuId} aria-controls={menuId} aria-haspopup="dialog" onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            menu.current?.style.setProperty("--reader-menu-right", `${Math.max(8, innerWidth - rect.right)}px`);
            menu.current?.style.setProperty("--reader-menu-top", `${rect.bottom + 5}px`);
          }}><WorkspaceIcon name="more" size={18} /></IconButton>
        <div id={menuId} ref={menu} className="reader-sidebar-overflow" popover="auto" role="dialog" aria-label="更多阅读工具">
          {overflow.map(id => <Button key={id} aria-pressed={tab === id} onClick={() => {
            setTab(id);
            menu.current?.hidePopover();
            menuButton.current?.focus();
          }}>{label(id)}</Button>)}
        </div>
      </>}
      {(!ink || outlineOnly) && <IconButton label={tab === "outline" ? "收起大纲" : "收起阅读工具"} onClick={onClose}>×</IconButton>}
    </header>
    <div className="reader-sidebar-content" key={tab}>
      {tab === "outline" ? <>{outline}{ink && state.context && visible.includes("links") &&
        <ReaderRecommendations key={state.context.id} documentId={state.context.id} revision={state.context.revision} compact onShowAll={() => setTab("links")} />}</>
        : tab === "notes" || tab === "links" ? <ReadingDataPanel key={state.context?.id ?? "empty"} view={ink ? tab : "all"} />
        : tab === "history" ? history
        : tool ? <ReaderToolBoundary key={tab} onClose={() => setTab(null)}><tool.module.Panel api={tool.api} selection={state.selection} active={!state.overlay} /></ReaderToolBoundary>
        : <p>没有可显示的功能，可在设置中调整右侧边栏。</p>}
    </div>
    {dockRef && <div className="ink-dock" ref={dockRef} />}
  </aside>;
}
