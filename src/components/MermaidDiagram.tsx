import { useEffect, useRef, useState, type ReactNode } from "react";

import { CachedImage } from "./ImageViewer";
import { cachedMermaidImage, getMermaidImage } from "./mermaid-image-cache";
import { IconButton } from "./ui/Controls";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";

const MAX_SOURCE = 10_000;
const MAX_SVG = 1_000_000;
let serial = 0;
let renderer: Promise<typeof import("mermaid").default> | undefined;

function loadRenderer() {
  return renderer ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "neutral",
      deterministic: true,
      linkSchemes: [],
      limits: { maxSourceLength: MAX_SOURCE, maxEdges: 150, maxNodes: 120, maxDepth: 12, maxOutputLength: MAX_SVG, maxLayoutWork: 150_000 },
    });
    return mermaid;
  }).catch(error => {
    renderer = undefined;
    throw error;
  });
}

export function MermaidDiagram({ source, fallback, offset, onNavigateSource, readerFrom, readerTo }: { source: string; fallback: ReactNode; offset?: number; readerFrom?: number; readerTo?: number; onNavigateSource?: (offset: number) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [result, setResult] = useState<{ source: string; image?: string }>();
  const allowed = source.length <= MAX_SOURCE && !/^\s*---\s*$/mu.test(source.trimStart().split("\n")[0] ?? "") &&
    !/%%\s*\{/u.test(source);

  useEffect(() => {
    if (near || !allowed) return;
    if (!host.current || typeof IntersectionObserver !== "function") { setNear(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setNear(true);
      }
    }, { rootMargin: "160px" });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [near, allowed]);

  useEffect(() => {
    if (!near || !allowed) return;
    let cancelled = false;
    const cached = cachedMermaidImage(source);
    if (cached !== undefined) {
      setResult({ source, image: cached });
      return;
    }
    const timeout = setTimeout(() => {
      void getMermaidImage(source, async () => {
        const mermaid = await loadRenderer();
        const { svg } = await mermaid.render(`zhiye-diagram-${++serial}`, source);
        if (svg.length > MAX_SVG) throw new Error("Diagram output limit");
        // SVG remains an inert image, never a DOM fragment.
        return "data:image/svg+xml," + encodeURIComponent(svg);
      }).then(image => { if (!cancelled) setResult({ source, image }); })
        .catch(() => { if (!cancelled) setResult({ source }); });
    }, 220);
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [source, allowed, near]);

  if (allowed && result?.source === source && result.image) {
    return <div ref={host} className="mermaid-diagram" data-source-offset={offset} data-reader-from={readerFrom} data-reader-to={readerTo}>
      <CachedImage key={source} src={result.image} alt="Mermaid 图表" eager onError={() => setResult({ source })} />
      {offset !== undefined && onNavigateSource && <IconButton className="mermaid-source-jump" label="跳到 Mermaid 源码" onClick={() => onNavigateSource(offset)}>
        <WorkspaceIcon name="locate" size={17} />
      </IconButton>}
    </div>;
  }
  const failed = !allowed || (result?.source === source && !result.image);
  return <div ref={host} className="mermaid-source" data-source-offset={offset}>
    {failed && <p role="status">{allowed ? "Mermaid 图表无法渲染，已保留源码。" : "Mermaid 图表过长或含有配置指令，已保留源码。"}</p>}
    {fallback}
  </div>;
}
