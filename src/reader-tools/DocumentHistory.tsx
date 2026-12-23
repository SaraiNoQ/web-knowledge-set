import { useEffect, useMemo, useState } from "react";
import type { HistoryPage } from "../../shared/document-history";
import type { DocumentRevision } from "../../shared/types";
import { api } from "../api";
import { Button } from "../components/ui/Controls";
import { Modal } from "../components/ui/Modal";
import { useDialogs } from "../components/ui/Feedback";
import { historyDiff } from "./history-diff";
import "./document-history.css";

const time = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const dateLabel = (stamp: string) => Number.isNaN(Date.parse(stamp)) ? stamp : time.format(new Date(stamp));

type Comparison = { version: DocumentRevision; previous: DocumentRevision | null; comparisonFailed: boolean };
function HistoryContent({ documentId, revision, currentRevision, disabled, restoring, onRestore }: {
  documentId: string; revision: number; currentRevision: number; disabled: boolean; restoring: number | null;
  onRestore: (version: DocumentRevision) => Promise<void>;
}) {
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const dialogs = useDialogs();
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setComparison(null); setError("");
    void (async () => {
      try {
        const version = await api.getDocumentRevision(documentId, revision, signal);
        let previous: DocumentRevision | null = null, comparisonFailed = false;
        try {
          const older = await api.listDocumentHistory(documentId, revision, signal);
          if (older.entries.length) previous = await api.getDocumentRevision(documentId, older.entries[0].revision, signal);
        } catch { comparisonFailed = true; }
        if (!signal.aborted) setComparison({ version, previous, comparisonFailed });
      } catch { if (!signal.aborted) setError("无法读取该版本。"); }
    })();
    return () => controller.abort();
  }, [documentId, revision, attempt]);
  const diff = useMemo(() => comparison ? historyDiff(comparison.previous?.markdown ?? null, comparison.version.markdown) : null, [comparison]);
  if (error) return <div className="history-state" role="alert">{error} <Button onClick={() => setAttempt(n => n + 1)}>重试</Button></div>;
  if (!comparison || !diff) return <div className="history-state" role="status">正在读取版本…</div>;
  const { version, previous, comparisonFailed } = comparison;
  const added = diff.rows.filter(row => row.kind === "added").length;
  const removed = diff.rows.filter(row => row.kind === "removed").length;
  return <div className="history-comparison">
    <header className="history-comparison-header">
      <div className="history-comparison-title">
        <strong>{version.title || "未命名织片"}</strong>
        <span>版本 {version.revision}{version.revision === currentRevision ? " · 当前版本" : ""} · {dateLabel(version.createdAt)}</span>
      </div>
      {version.revision !== currentRevision && <Button disabled={disabled || restoring !== null} onClick={async () => {
        if (await dialogs.confirm(`将版本 ${version.revision} 的内容保存为一个新版本？当前版本和已记录的历史不会被直接覆盖，但受历史保留上限约束。`,
          { title: "恢复历史版本", confirmLabel: "恢复" })) await onRestore(version);
      }}>恢复版本</Button>}
    </header>
    {disabled && version.revision !== currentRevision && <p className="history-warning">完成当前未保存的修改或冲突处理后，才可恢复版本。</p>}
    <div className="history-diff-summary">
      {previous ? <span>版本 {previous.revision} → {version.revision}{previous.revision + 1 !== version.revision ? "（上一可用版本）" : ""}</span>
        : <span>{comparisonFailed ? "无法读取上一版本，显示当前所选快照" : version.revision === 1 ? "初始版本" : "最早保留的版本（无更早记录）"}</span>}
      {comparisonFailed && <Button onClick={() => setAttempt(n => n + 1)}>重试对比</Button>}
      {diff.compared && <span className="history-counts"><span>+{added} 行新增</span><span>−{removed} 行删除</span></span>}
      {previous && previous.title !== version.title && <span className="history-title-change">标题：<del>{previous.title || "未命名织片"}</del> → {version.title || "未命名织片"}</span>}
    </div>
    {diff.limited && <p className="history-warning">正文过长或差异范围过大，暂显示所选版本快照；未计算行差异。</p>}
    {diff.truncated && <p className="history-warning">仅展示快照前 2,500 行、最多 180,000 字符。恢复操作仍使用完整版本。</p>}
    <div className="history-source" role="region" aria-label="历史 Markdown 源文" tabIndex={0}>
      {diff.rows.map((row, index) => <div className={`history-source-line history-source-${row.kind}`} key={index}>
        <span aria-hidden="true" className="history-line-number">{row.oldLine ?? ""}</span>
        <span aria-hidden="true" className="history-line-number">{row.newLine ?? ""}</span>
        <span className="history-line-marker">{row.kind === "added" ? "+" : row.kind === "removed" ? "−" : ""}</span>
        <code>{row.text || " "}</code>
      </div>)}
    </div>
  </div>;
}

export function DocumentHistory({ documentId, currentRevision, disabled, restoring, onRestore }: {
  documentId: string; currentRevision: number; disabled: boolean; restoring: number | null;
  onRestore: (version: DocumentRevision) => Promise<void>;
}) {
  const [trail, setTrail] = useState<(number | null)[]>([null]);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const before = trail.at(-1) ?? null;
  useEffect(() => {
    const controller = new AbortController();
    setPage(null); setError("");
    void api.listDocumentHistory(documentId, before, controller.signal).then(value => {
      if (!controller.signal.aborted) setPage(value);
    }).catch(() => { if (!controller.signal.aborted) setError("无法读取历史。"); });
    return () => controller.abort();
  }, [documentId, currentRevision, before, attempt]);

  const rows = (inWorkspace: boolean) => <>
    {error ? <p role="alert">{error} <Button onClick={() => setAttempt(n => n + 1)}>重试</Button></p>
    : !page ? <p role="status">正在读取历史…</p>
    : page.entries.length === 0 ? <p>暂无版本。保存文章修改后，版本会出现在这里。</p>
    : <ol className="history-versions">
      {page.entries.map(entry => <li key={entry.revision}>
        <Button className="history-version-row" aria-current={inWorkspace && selected === entry.revision ? "true" : undefined}
          title={entry.revision === currentRevision ? "当前版本" : undefined} onClick={() => setSelected(entry.revision)}>
          <strong>版本 {entry.revision}</strong><time dateTime={entry.createdAt}>{dateLabel(entry.createdAt)}</time>
        </Button>
      </li>)}
    </ol>}
    {page && (trail.length > 1 || page.nextBefore !== null) && <nav className="history-version-pages" aria-label={inWorkspace ? "版本详情分页" : "历史分页"}>
      <Button disabled={trail.length <= 1} onClick={() => setTrail(value => value.slice(0, -1))}>较新</Button>
      <Button disabled={page.nextBefore === null} onClick={() => setTrail(value => [...value, page.nextBefore])}>较旧</Button>
    </nav>}
  </>;
  return <section aria-label="文章编辑历史" className="document-history history-sidebar">
    <h3>历史版本</h3>
    {rows(false)}
    {selected !== null && <Modal open panel={false} className="history-workspace-dialog" title="版本历史" onClose={() => setSelected(null)}>
      <section className="history-workspace">
        <header className="history-workspace-header">
          <Button onClick={() => setSelected(null)} aria-label="返回文章">← 返回文章</Button>
          <h2>版本历史</h2>
        </header>
        <div className="history-workspace-body">
          <HistoryContent key={selected} documentId={documentId} revision={selected} currentRevision={currentRevision}
            disabled={disabled} restoring={restoring} onRestore={async version => {
              setSelected(null);
              await onRestore(version);
            }} />
          <aside className="history-workspace-sidebar" aria-label="选择历史版本">
            <h3>历史版本</h3>{rows(true)}
          </aside>
        </div>
      </section>
    </Modal>}
  </section>;
}
