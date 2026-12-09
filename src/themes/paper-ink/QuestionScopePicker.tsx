import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../api";
import { Button, Input } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";
import { MAX_SELECTED_ARTICLES, type QuestionScope } from "../../../shared/question-scope";
import type { DocumentListResponse } from "../../../shared/types";

export function QuestionScopePicker({ scope, onChange, disabled, title }: {
  scope?: QuestionScope; onChange: (value?: QuestionScope) => void; disabled: boolean; title: string;
}) {
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<DocumentListResponse | null>(null);
  const [error, setError] = useState("");
  const selected = Array.isArray(scope) ? scope : [];
  const label = scope === undefined ? "当前文章" : scope === "all" ? "所有文章" : "指定文章";
  const expanded = open && choosing;
  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    setResult(null);
    setError("");
    const timer = window.setTimeout(() => {
      void api.listDocuments({ kind: "article", status: "ready", q: query, scope: "title", page }, controller.signal)
        .then(value => { if (!controller.signal.aborted) setResult(value); })
        .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    }, 100);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [expanded, query, page]);
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    const panel = menu.current, button = trigger.current;
    function position() {
      const rect = button.getBoundingClientRect();
      panel.style.left = Math.max(8, Math.min(rect.left + 4, innerWidth - panel.offsetWidth - 8)) + "px";
      const above = rect.top - 7, below = innerHeight - rect.bottom - 7;
      const up = above >= Math.min(panel.scrollHeight, 320) || above >= below;
      panel.style.maxHeight = Math.max(48, (up ? above : below) - 8) + "px";
      panel.style.top = up ? "auto" : (rect.bottom + 7) + "px";
      panel.style.bottom = up ? (innerHeight - rect.top + 7) + "px" : "auto";
    }
    position();
    if (expanded) search.current?.focus();
    else panel.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); };
  }, [open, expanded]);
  function finish() { menu.current?.hidePopover(); trigger.current?.focus(); }
  return <>
    <Button ref={trigger} className="ink-context-toggle" variant="ghost" popoverTarget={menuId}
      aria-expanded={open} aria-controls={menuId} disabled={disabled}>
      <WorkspaceIcon name="document" size={14} />{label}{Array.isArray(scope) && selected.length > 0 && <small>{selected.length}</small>}<WorkspaceIcon name="chevron" size={11} />
    </Button>
    <div ref={menu} id={menuId} popover="auto" role="group" aria-label="提问范围" className="ink-scope-menu"
      data-choosing={choosing || undefined} onToggle={event => {
        const next = event.currentTarget.matches(":popover-open");
        setOpen(next);
        if (!next) { setChoosing(false); setQuery(""); setPage(1); }
      }}>
      <div className="ink-scope-list"><h4>提问范围</h4>
        {(["当前文章", "所有文章", "指定文章"] as const).map((name, index) => <Button key={name}
          variant="ghost" aria-pressed={label === name} title={index === 0 ? title : undefined}
          onClick={() => {
            if (index === 2) { setChoosing(true); if (!Array.isArray(scope)) onChange([]); }
            else { onChange(index === 1 ? "all" : undefined); finish(); }
          }}>
          <WorkspaceIcon name={index === 0 ? "document" : index === 1 ? "folder" : "list"} size={14} />
          {name}{index === 2 && <WorkspaceIcon name="chevron" size={12} />}
        </Button>)}
      </div>
      {choosing && <section className="ink-scope-picker" aria-label="选择文章">
        <label><WorkspaceIcon name="search" size={14}/><Input ref={search} value={query} aria-label="搜索文章标题" placeholder="搜索文章标题" onChange={e => { setQuery(e.target.value); setPage(1); }} /></label>
        <div className="ink-scope-items">
          {error ? <p role="alert">{error}</p> : !result ? <p role="status">正在查找…</p> : !result.items.length ? <p>没有匹配的文章</p> : result.items.map(item =>
            <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)} disabled={!selected.includes(item.id) && selected.length >= MAX_SELECTED_ARTICLES}
              onChange={e => onChange(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
              <span>{item.title || "未命名文章"}</span></label>)}
        </div>
        {result && result.total > result.pageSize && <nav aria-label="文章分页"><Button disabled={page === 1} onClick={() => setPage(page-1)}>上一页</Button><Button disabled={page*result.pageSize >= result.total} onClick={() => setPage(page+1)}>下一页</Button></nav>}
        <footer><small>已选 {selected.length} 篇{selected.length === MAX_SELECTED_ARTICLES && "（已达上限）"}</small><Button onClick={finish}>完成</Button></footer>
      </section>}
    </div>
  </>;
}
