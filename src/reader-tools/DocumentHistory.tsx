import { useEffect, useState } from "react";
import type { HistoryPage } from "../../shared/document-history";
import type { DocumentRevision } from "../../shared/types";
import { api } from "../api";
import { Button } from "../components/ui/Controls";
import { useDialogs } from "../components/ui/Feedback";

const time = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const dateLabel = (stamp: string) => Number.isNaN(Date.parse(stamp)) ? stamp : time.format(new Date(stamp));

export function DocumentHistory({ documentId, currentRevision, disabled, restoring, onRestore }: {
  documentId: string; currentRevision: number; disabled: boolean; restoring: number | null;
  onRestore: (version: DocumentRevision) => Promise<void>;
}) {
  const [trail, setTrail] = useState<(number | null)[]>([null]);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [version, setVersion] = useState<DocumentRevision | null>(null);
  const [detailError, setDetailError] = useState("");
  const dialogs = useDialogs();
  const before = trail.at(-1) ?? null;
  useEffect(() => {
    const controller = new AbortController();
    setPage(null); setError("");
    void api.listDocumentHistory(documentId, before, controller.signal).then(value => {
      if (!controller.signal.aborted) setPage(value);
    }).catch(() => { if (!controller.signal.aborted) setError("无法读取历史。"); });
    return () => controller.abort();
  }, [documentId, currentRevision, before, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    setVersion(null); setDetailError("");
    if (selected !== null) void api.getDocumentRevision(documentId, selected, controller.signal).then(value => {
      if (!controller.signal.aborted) setVersion(value);
    }).catch(() => { if (!controller.signal.aborted) setDetailError("无法读取该版本。"); });
    return () => controller.abort();
  }, [documentId, selected]);
  return <section aria-label="文章编辑历史" className="document-history">
    <h3>历史版本</h3>
    {error ? <p role="alert">{error} <Button onClick={() => setAttempt(n => n + 1)}>重试</Button></p>
    : !page ? <p role="status">正在读取历史…</p>
    : page.entries.length === 0 ? <p>暂无版本。保存文章修改后，版本会出现在这里。</p>
    : <ol className="document-history-list">
      {page.entries.map(entry => <li key={entry.revision}>
        <div className="document-history-meta"><strong>版本 {entry.revision}</strong>
          <time dateTime={entry.createdAt}>{dateLabel(entry.createdAt)}</time></div>
        <h4>{entry.title || "未命名织片"}</h4>
        <p>{entry.preview.replace(/\s+/gu, " ").trim().slice(0, 100) || "空白正文"}</p>
        {entry.revision === currentRevision && <span>当前版本</span>}
        <Button aria-expanded={selected === entry.revision} onClick={() => setSelected(value => value === entry.revision ? null : entry.revision)}>
          {selected === entry.revision ? "收起内容" : "查看内容"}
        </Button>
        {selected === entry.revision && (detailError ? <p role="alert">{detailError}</p> : version?.revision !== entry.revision
          ? <p role="status">正在读取正文…</p> : <>
            <pre tabIndex={0} aria-label="历史 Markdown 源文">{version.markdown || "空白正文"}</pre>
            {entry.revision !== currentRevision && <Button disabled={disabled || restoring !== null} onClick={async () => {
              if (await dialogs.confirm(`将版本 ${version.revision} 的内容保存为一个新版本？新版本仍受历史保留上限约束。`,
                { title: "恢复历史版本", confirmLabel: "恢复" })) await onRestore(version);
            }}>{restoring === entry.revision ? "恢复中…" : "恢复版本"}</Button>}
          </>)}
      </li>)}
    </ol>}
    {page && (trail.length > 1 || page.nextBefore !== null) && <nav aria-label="历史分页">
      <Button disabled={trail.length <= 1} onClick={() => { setSelected(null); setTrail(value => value.slice(0, -1)); }}>较新</Button>
      <Button disabled={page.nextBefore === null} onClick={() => { setSelected(null); setTrail(value => [...value, page.nextBefore]); }}>较旧</Button>
    </nav>}
  </section>;
}
