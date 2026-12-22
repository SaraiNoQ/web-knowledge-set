import type { MouseEventHandler, ReactNode } from "react";
import type { NavigationProps } from "../default/Shell";
import { Button, IconButton } from "../../components/ui/Controls";
import { WorkspaceIcon } from "../../components/ui/WorkspaceIcon";

import { BrandMark } from "../../components/BrandMark";

export function PaperWordmark() {
  return <><BrandMark paperInk size={30} /><strong>织页</strong></>;
}

export function PaperNavigation({ children, onClickCapture }: NavigationProps) {
  return <nav className="ink-section-bar" aria-label="工作台导航" onClickCapture={onClickCapture}>{children}</nav>;
}

export function PaperBrand({ onHome, onImport, onSearch, searchOpen, guard }: {
  onHome: () => void; onImport: () => void; onSearch: () => void; searchOpen: boolean; guard: MouseEventHandler<HTMLElement>;
}) {
  return <header className="ink-brand" onClickCapture={guard}>
    <Button variant="ghost" aria-label="织页 Zhiye，返回首页" data-navigation="返回首页" onClick={onHome}>
      <BrandMark paperInk size={30} />
      <strong>织页</strong><small>Zhiye</small>
    </Button>
    <div className="ink-brand-actions">
      <IconButton label="采集与导入" aria-haspopup="dialog" onClick={onImport}><WorkspaceIcon name="import" size={18} /></IconButton>
      <IconButton label="快捷查找" aria-haspopup="dialog" aria-expanded={searchOpen} aria-keyshortcuts="Meta+K Control+K" onClick={onSearch}><WorkspaceIcon name="search" size={17} /></IconButton>
    </div>
  </header>;
}

export function PaperTopbar({ directory, previous, next, folder, documents, create, research, map, display, tools, guard }: {
  directory: ReactNode; previous: ReactNode; next: ReactNode; folder: string; documents: ReactNode;
  create: ReactNode; research: ReactNode; map: ReactNode; display: ReactNode; tools: ReactNode;
  guard: MouseEventHandler<HTMLElement>;
}) {
  return <header className="ink-topbar" onClickCapture={guard}>
    {directory}{previous}{next}
    <span className="ink-path"><WorkspaceIcon name="folder" size={15} />{folder}<WorkspaceIcon name="chevron" size={12} /></span>
    {documents}{create}<span className="ink-space" />{research}{map}{display}{tools}
  </header>;
}
