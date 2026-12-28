export function MarkdownSkeleton({ variant = "preview", label }: { variant?: "editor" | "preview" | "document"; label: string }) {
  return <div className={`markdown-skeleton markdown-skeleton--${variant}`} role="status" aria-label={label}>
    <span className="sr-only">{label}</span>
    <div className="markdown-skeleton-lines" aria-hidden="true">
      {Array.from({ length: 3 }, (_, group) => <div className="markdown-skeleton-group" key={group}>
        {variant !== "editor" && <i className="markdown-skeleton-heading" />}
        {[90, 100, 80, 96, 54].map((width, index) => <i className="markdown-skeleton-line" key={index} style={{ width: `${width}%` }} />)}
      </div>)}
    </div>
  </div>;
}
