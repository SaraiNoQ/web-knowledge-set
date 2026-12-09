import type { MouseEventHandler, ReactNode } from "react";
import type { NavigationProps } from "../default/Shell";
import { Button, IconButton } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

function PaperMark() {
  return <svg aria-hidden="true" viewBox="0 0 32 32" width="31" height="31">{Array.from({length: 9}, (_, i) => <path key={i} d={`M${3+i*3.2} ${10-Math.abs(i-4)*1.8}v19`} stroke="currentColor" strokeWidth="2.3" strokeDasharray="2.2 1.2"/>)}</svg>;
}

export function PaperWordmark() {
  return <><PaperMark /><strong>织页</strong></>;
}

export function PaperNavigation({ children, onClickCapture }: NavigationProps) {
  return <nav className="ink-section-bar" aria-label="工作台导航" onClickCapture={onClickCapture}>{children}</nav>;
}

export function PaperBrand({ onHome, onImport, onCreate, guard }: {
  onHome: () => void; onImport: () => void; onCreate: () => void; guard: MouseEventHandler<HTMLElement>;
}) {
  return <header className="ink-brand" onClickCapture={guard}>
    <Button variant="ghost" aria-label="返回首页" onClick={onHome}>
      <PaperMark />
      <strong>织页</strong><small>Zhiye</small>
    </Button>
    <div className="ink-brand-actions">
      <IconButton label="采集与导入" aria-haspopup="dialog" onClick={onImport}><WorkspaceIcon name="import" size={18} /></IconButton>
      <IconButton label="新建笔记" onClick={onCreate}><WorkspaceIcon name="edit" size={17} /></IconButton>
    </div>
  </header>;
}

export function PaperTopbar({ directory, previous, next, folder, documents, open, style, display, tools }: {
  directory: ReactNode; previous: ReactNode; next: ReactNode; folder: string; documents: ReactNode;
  open: ReactNode; style: ReactNode; display: ReactNode; tools: ReactNode;
}) {
  return <header className="ink-topbar">
    {directory}{previous}{next}
    <span className="ink-path"><WorkspaceIcon name="folder" size={15} />{folder}<WorkspaceIcon name="chevron" size={12} /></span>
    {documents}{open}<span className="ink-space" />{style}{display}{tools}
  </header>;
}
