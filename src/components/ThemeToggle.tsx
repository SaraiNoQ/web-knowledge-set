import { useLayoutEffect, useState } from "react";
import { IconButton, Select } from "./ui/Controls";
import { useToast } from "./ui/Feedback";
import { api } from "../api";
import { interfaceThemes, isDesktop, setInterfaceTheme, useInterfaceTheme } from "../themes/registry";

export function InterfaceThemeSelect() {
  const toast = useToast();
  const theme = useInterfaceTheme();

  function change(next: string) {
    if (isDesktop) void api.saveDesktopTheme(next).catch(() => toast.error("无法保存桌面主题，请稍后重试。"));
    if (!setInterfaceTheme(next)) toast.error("界面主题已切换，但无法保存偏好。");
  }
  return <div className="reading-control">
    <label htmlFor="interface-theme">界面主题</label>
    <Select id="interface-theme" aria-label="界面主题" value={theme} onChange={event => change(event.target.value)}>
      {Object.entries(interfaceThemes).map(([id, entry]) => <option key={id} value={id}>{entry.label}</option>)}
    </Select>
  </div>;
}

export function ThemeToggle() {
  const toast = useToast();
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try { return localStorage.getItem("zhiye.theme") === "dark" ? "dark" : "light"; }
    catch { return "light"; }
  });

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    try { localStorage.setItem("zhiye.theme", next); }
    catch { toast.error("主题已切换，但无法保存偏好；刷新后可能恢复原来的主题。"); }
  };

  return (
    <IconButton label={theme === "light" ? "深色外观" : "浅色外观"} className="theme-toggle" onClick={toggleTheme}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {theme === "light" ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" /></> : <path d="M20.9 13.1A9 9 0 0 1 10.9 3.1a9 9 0 1 0 10 10Z" />}
      </svg>
    </IconButton>
  );
}
