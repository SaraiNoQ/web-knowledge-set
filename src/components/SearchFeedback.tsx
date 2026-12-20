import { Button } from "./ui/Controls";
import { WorkspaceIcon } from "./ui/WorkspaceIcon";
import "./search-feedback.css";

export function SearchPending() {
  return <div className="search-pending" role="status" aria-label="正在搜索资料"><i /><i /><i /></div>;
}

export function SearchFailure({ detail, onRetry }: { detail: string; onRetry: () => void }) {
  return <div className="search-failure">
    <strong role="alert">搜索未完成</strong>
    <Button density="compact" onClick={onRetry}><WorkspaceIcon name="rotate" size={14} />重新搜索</Button>
    <details><summary>错误详情</summary>{detail}</details>
  </div>;
}
