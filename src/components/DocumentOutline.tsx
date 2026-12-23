import { useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";
import type { OutlineHeading } from "../markdown-outline";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import { Button, IconButton } from "./ui/Controls";

export function DocumentOutline({ markdown, onNavigate, onClose, embedded = false, ink = false }: { markdown: string; onNavigate: (offset: number) => void; onClose: () => void; embedded?: boolean; ink?: boolean }) {
  const deferred = useDeferredValue(markdown);
  const [resolved, setResolved] = useState<{ markdown: string; headings: OutlineHeading[] }>();
  const workerRef = useRef<Worker | null>(null);
  const revision = useRef(0);
  useEffect(() => () => { workerRef.current?.terminate(); workerRef.current = null; }, []);
  useEffect(() => {
    const id = ++revision.current;
    let cancelled = false;
    const publish = (headings: OutlineHeading[]) => {
      if (!cancelled && revision.current === id) setResolved({ markdown: deferred, headings });
    };
    const fallback = () => {
      void import("../markdown-outline").then(({ markdownOutline }) => {
        if (!cancelled && revision.current === id) publish(markdownOutline(deferred));
      }).catch(() => publish([]));
    };
    if (!deferred.trim()) { publish([]); return; }
    try {
      const worker = workerRef.current ??= new Worker(new URL("../markdown-outline.worker.ts", import.meta.url), { type: "module" });
      let pending = false;
      worker.onmessage = (event: MessageEvent<{ id: number; headings?: OutlineHeading[] }>) => {
        if (event.data.id !== id) return;
        pending = false;
        if (event.data.headings) publish(event.data.headings);
        else fallback();
      };
      worker.onerror = () => { worker.terminate(); if (workerRef.current === worker) workerRef.current = null; fallback(); };
      // Drop transient source snapshots from rapid edits before starting parser work.
      const timer = window.setTimeout(() => {
        pending = true;
        try { worker.postMessage({ id, markdown: deferred }); } catch { fallback(); }
      }, 70);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
        if (pending && workerRef.current === worker) { worker.terminate(); workerRef.current = null; }
      };
    } catch {
      fallback();
      return () => { cancelled = true; };
    }
  }, [deferred]);
  // Never offer navigation offsets from a previous source document.
  const headings = resolved?.markdown === markdown ? resolved.headings : [];
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => { setCollapsed(new Set()); setActive(null); }, [deferred]);
  function toggle(offset: number) {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(offset)) next.delete(offset);
      else next.add(offset);
      return next;
    });
  }

  function row(heading: OutlineHeading, hasChildren: boolean) {
    const expanded = !collapsed.has(heading.offset);
    const Fold = ink ? "button" : Button;
    return <>
      {hasChildren ? <Fold type="button" className={ink ? "ink-node ink-parent" : "outline-fold"}
        aria-label={`${expanded ? "折叠" : "展开"} ${heading.title}`} aria-expanded={expanded} onClick={() => toggle(heading.offset)}>
        {!ink && <WorkspaceIcon name="chevron" size={13} />}
      </Fold> : ink && <span className="ink-node" aria-hidden="true" />}
      <Button type="button" className="outline-heading" aria-current={active === heading.offset ? "location" : undefined}
        title={heading.title} onClick={() => { setActive(heading.offset); onNavigate(heading.offset); }}>{heading.title}</Button>
    </>;
  }

  const children = new Map<number | undefined, OutlineHeading[]>();
  if (ink) for (const heading of headings) {
    const parent = heading.ancestors.at(-1);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(heading);
  }
  function branch(parent?: number): ReactNode {
    return <ul>{children.get(parent)?.map(heading => <li key={heading.offset}>
      <div className="ink-outline-row">{row(heading, children.has(heading.offset))}</div>
      {children.has(heading.offset) && !collapsed.has(heading.offset) && branch(heading.offset)}
    </li>)}</ul>;
  }
  const content = headings.length ? <nav aria-label="Markdown 大纲" className={ink ? "ink-outline" : undefined}>
    {ink ? branch() : <ul>{headings.map((heading, index) =>
      heading.ancestors.some(offset => collapsed.has(offset)) ? null :
        <li key={heading.offset} style={{ paddingLeft: heading.ancestors.length * 14 }}>
          {row(heading, headings[index + 1]?.depth > heading.depth)}
        </li>
    )}</ul>}
  </nav> : ink ? null : <p className="outline-empty">添加文章标题后，这里会显示大纲。</p>;
  return embedded ? content : <aside id="document-tools" className="document-tools" aria-label="右侧功能区"><header><h2>大纲</h2><IconButton label="收起大纲" onClick={onClose}><WorkspaceIcon name="close" size={17} /></IconButton></header>{content}</aside>;
}
