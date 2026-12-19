import { useSyncExternalStore } from "react";

export const layouts = [
  { value: "flow", label: "A · 翻阅画廊" },
  { value: "grid", label: "B · 样本图鉴" },
  { value: "shelf", label: "C · 抽取书脊" },
] as const;

export const palettes = [
  { value: "fan", label: "1 · 纸样色扇" },
  { value: "seasons", label: "2 · 四季色笺" },
  { value: "mixer", label: "3 · 手调墨盘" },
] as const;

export type Pickers = {
  layout: (typeof layouts)[number]["value"];
  palette: (typeof palettes)[number]["value"];
};

export const defaults: Pickers = { layout: "shelf", palette: "fan" };
const key = "zhiye.paperInk.coverPickers";
const listeners = new Set<() => void>();

function read(): Pickers {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!value || typeof value !== "object") return defaults;
    return {
      layout: layouts.find((option) => "layout" in value && option.value === value.layout)?.value ?? defaults.layout,
      palette: palettes.find((option) => "palette" in value && option.value === value.palette)?.value ?? defaults.palette,
    };
  } catch {
    return defaults;
  }
}

let current: Pickers | undefined;
function notify(next: Pickers) {
  current = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Like the workspace theme, picker preferences belong to this browser, never the book.
export function setPickers(next: Pickers) {
  notify(next);
  try {
    localStorage.setItem(key, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

export function usePickers() {
  return useSyncExternalStore(subscribe, () => (current ??= read()));
}
