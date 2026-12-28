import { useSyncExternalStore } from "react";
import { DefaultNavigation } from "./default/Shell";
import { PaperBrand, PaperNavigation, PaperTopbar, PaperWordmark } from "./paper-ink/Shell";

export const interfaceThemes = {
  default: { label: "默认", workspace: "rail", workspaceClass: "", sectionClass: "", Wordmark: null, motion: "spring", Navigation: DefaultNavigation, Brand: null, Topbar: null },
  "paper-ink": { label: "纸墨", workspace: "library", workspaceClass: "ink-workbench", sectionClass: "ink-secondary", Wordmark: PaperWordmark, motion: "flat", Navigation: PaperNavigation, Brand: PaperBrand, Topbar: PaperTopbar },
} as const;

export type InterfaceTheme = keyof typeof interfaceThemes;
const key = "zhiye.interfaceTheme";
export const isDesktop = "__TAURI_INTERNALS__" in globalThis;
let current: InterfaceTheme = "default";
const listeners = new Set<() => void>();

function apply(value: string | null) {
  current = value && Object.hasOwn(interfaceThemes, value) ? value as InterfaceTheme : "default";
  if (current === "default") delete document.documentElement.dataset.interfaceTheme;
  else document.documentElement.dataset.interfaceTheme = current;
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.setAttribute("href", current === "paper-ink" ? "/favicon-paper-ink.svg" : "/favicon.svg");
  const windowsInk = current === "paper-ink" && /\bWindows NT\b/i.test(navigator.userAgent);
  document.documentElement.toggleAttribute("data-ink-windows", windowsInk);
  if (windowsInk) {
    // A missing font bundle must not prevent opening a document.
    void import("./paper-ink/windows-fonts.css").catch(() => {
      console.warn("纸墨字体暂时不可用，已使用系统字体。");
    });
  }
  for (const notify of listeners) notify();
}

export function restoreInterfaceTheme() {
  try { apply(localStorage.getItem(key)); } catch { apply(null); }
}

export function restoreDesktopInterfaceTheme(value: string | null) {
  if (isDesktop) apply(value);
}

export function setInterfaceTheme(value: string) {
  apply(value);
  try { localStorage.setItem(key, current); return true; } catch { return false; }
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useInterfaceTheme() {
  return useSyncExternalStore(subscribe, () => current);
}

export function currentMotion() { return interfaceThemes[current].motion; }
