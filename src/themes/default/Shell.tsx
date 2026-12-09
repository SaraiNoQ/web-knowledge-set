import type { MouseEventHandler, ReactNode } from "react";

export interface NavigationProps {
  children: ReactNode;
  onClickCapture: MouseEventHandler<HTMLElement>;
}

export function DefaultNavigation({ children, onClickCapture }: NavigationProps) {
  return <nav className="workspace-rail" aria-label="工作台导航" onClickCapture={onClickCapture}>{children}</nav>;
}
