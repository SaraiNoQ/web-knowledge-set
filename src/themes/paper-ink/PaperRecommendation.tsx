import type { RelatedItem } from "../../../shared/related";
import { extractSemanticMarkdown } from "../../../shared/semantic";
import { readerTools } from "../../reader-tools/runtime";
import { Button } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

export function PaperRecommendation({ item, add }: { item: RelatedItem; add?: () => void }) {
  const { document, reasons, evidence } = item;
  const reason = reasons.map(r => r.type === "semantic" && r.score != null ? `内容相近 · ${r.score.toFixed(2)}` : r.label).join("、");
  return <li>
    <Button variant="ghost" className="ink-peer" onClick={() => readerTools.openDocument(document.id)}>
      <WorkspaceIcon name={document.kind === "paper" ? "paper" : "document"} size={16} />
      <span>{document.title || "未命名资料"}</span><WorkspaceIcon name="arrowUpRight" size={14} />
    </Button>
    {evidence.length ? <details className="ink-passages">
      <summary><span>{reason}</span><WorkspaceIcon name="chevron" size={13} /></summary>
      {evidence.map((entry, index) => <Button key={`${entry.id}:${index}`} variant="ghost" aria-label={`查看原文：${entry.title}，片段 ${index + 1}`}
        onClick={() => readerTools.openEvidence(entry)}>
        <span>{extractSemanticMarkdown(entry.anchor.quote) || entry.anchor.quote}</span>
        <small>{entry.anchor.pageNumber ? `第 ${entry.anchor.pageNumber} 页` : "查看原文"}<WorkspaceIcon name="arrowUpRight" size={12} /></small>
      </Button>)}
    </details> : <p className="reader-related-reasons">{reason}</p>}
    {add && <Button className="ink-add-topic" onClick={add}><WorkspaceIcon name="plus" size={13} />加入所选专题</Button>}
  </li>;
}
