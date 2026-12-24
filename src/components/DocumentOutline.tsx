import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { markdownOutline, outlineEntries, type OutlineEntry, type OutlineHeading } from "../markdown-outline";
import type { MarkdownAnalysis } from "../use-markdown-analysis";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import { Button, IconButton } from "./ui/Controls";

const EMPTY_HEADINGS: OutlineHeading[] = [];
type OutlineTreeProps = {
  headings: OutlineEntry[]; collapsed: Set<string>; active: string | null; ink: boolean; navigable: boolean;
  onToggle: (id: string) => void; onSelect: (id: string) => void;
};

// Offsets are intentionally not part of the visible tree's identity. When a
// prose-only edit moves subsequent headings, navigation uses the newest offset
// without replacing the visible rows or resetting focus/expanded state.
const OutlineTree = memo(function OutlineTree({ headings, collapsed, active, ink, navigable, onToggle, onSelect }: OutlineTreeProps) {
  function row(heading: OutlineEntry, hasChildren: boolean) {
    const expanded = !collapsed.has(heading.id);
    const Fold = ink ? "button" : Button;
    return <>
      {hasChildren ? <Fold type="button" className={ink ? "ink-node ink-parent" : "outline-fold"}
        aria-label={`${expanded ? "折叠" : "展开"} ${heading.title}`} aria-expanded={expanded} onClick={() => onToggle(heading.id)}>
        {!ink && <WorkspaceIcon name="chevron" size={13} />}
      </Fold> : ink && <span className="ink-node" aria-hidden="true" />}
      <Button type="button" className="outline-heading" aria-current={active === heading.id ? "location" : undefined}
        aria-disabled={!navigable || undefined} title={navigable ? heading.title : "正在同步标题位置"} onClick={() => onSelect(heading.id)}>{heading.title}</Button>
    </>;
  }

  const children = new Map<string | undefined, OutlineEntry[]>();
  if (ink) for (const heading of headings) {
    const parent = heading.parentIds.at(-1);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(heading);
  }
  function branch(parent?: string): ReactNode {
    return <ul>{children.get(parent)?.map(heading => <li key={heading.id}>
      <div className="ink-outline-row">{row(heading, children.has(heading.id))}</div>
      {children.has(heading.id) && !collapsed.has(heading.id) && branch(heading.id)}
    </li>)}</ul>;
  }
  return <nav aria-label="Markdown 大纲" className={ink ? "ink-outline" : undefined}>
    {ink ? branch() : <ul>{headings.map((heading, index) =>
      heading.parentIds.some(id => collapsed.has(id)) ? null :
        <li key={heading.id} style={{ paddingLeft: heading.parentIds.length * 14 }}>
          {row(heading, headings[index + 1]?.depth > heading.depth)}
        </li>
    )}</ul>}
  </nav>;
}, (previous, next) => previous.collapsed === next.collapsed && previous.active === next.active && previous.ink === next.ink
  && previous.navigable === next.navigable && previous.onToggle === next.onToggle && previous.onSelect === next.onSelect
  && (previous.headings === next.headings || previous.headings.length === next.headings.length
    && previous.headings.every((heading, index) => heading.id === next.headings[index].id)));

export function DocumentOutline({ markdown, analysis, sourceCurrent = true, onNavigate, onClose, embedded = false, ink = false }: { markdown: string; analysis: MarkdownAnalysis | null | undefined; sourceCurrent?: boolean; onNavigate: (offset: number) => void; onClose: () => void; embedded?: boolean; ink?: boolean }) {
  const settledHeadings = useMemo(() => !markdown.trim() ? EMPTY_HEADINGS : analysis === null ? markdownOutline(markdown) : analysis?.headings, [analysis, markdown]);
  const [lastHeadings, setLastHeadings] = useState<OutlineHeading[]>();
  useEffect(() => { if (settledHeadings !== undefined) setLastHeadings(settledHeadings); }, [settledHeadings]);
  // While worker requests are being replaced, preserve the last visible tree.
  // Only navigation (which requires current source offsets) waits.
  const shown = settledHeadings ?? lastHeadings ?? EMPTY_HEADINGS;
  const headings = useMemo(() => outlineEntries(shown), [shown]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const navigable = analysis !== undefined && sourceCurrent;
  const navigation = useRef({ headings, navigable, onNavigate });
  useLayoutEffect(() => { navigation.current = { headings, navigable, onNavigate }; }, [headings, navigable, onNavigate]);
  useEffect(() => {
    if (settledHeadings === undefined) return;
    const validIds = new Set(headings.map(heading => heading.id));
    setCollapsed(previous => {
      const next = new Set([...previous].filter(id => validIds.has(id)));
      return next.size === previous.size ? previous : next;
    });
    setActive(previous => previous !== null && !validIds.has(previous) ? null : previous);
  }, [settledHeadings, headings]);
  const toggle = useCallback((id: string) => {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const select = useCallback((id: string) => {
    const latest = navigation.current;
    if (!latest.navigable) return;
    const heading = latest.headings.find(heading => heading.id === id);
    if (!heading) return;
    setActive(id);
    latest.onNavigate(heading.offset);
  }, []);
  const content = headings.length ? <OutlineTree headings={headings} collapsed={collapsed} active={active} ink={ink}
    navigable={navigable} onToggle={toggle} onSelect={select} />
    : markdown.trim() && analysis === undefined && lastHeadings === undefined ? <p className="outline-empty" role="status">正在更新大纲…</p> : ink ? null : <p className="outline-empty">添加文章标题后，这里会显示大纲。</p>;
  return embedded ? content : <aside id="document-tools" className="document-tools" aria-label="右侧功能区"><header><h2>大纲</h2><IconButton label="收起大纲" onClick={onClose}><WorkspaceIcon name="close" size={17} /></IconButton></header>{content}</aside>;
}
