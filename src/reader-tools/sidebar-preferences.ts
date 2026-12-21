const KEY = "zhiye:reader-sidebar:v1";
export const DEFAULT_SIDEBAR_ORDER = ["outline", "notes", "links", "history", "translation"] as const;
export type SidebarId = typeof DEFAULT_SIDEBAR_ORDER[number];
export interface SidebarPreferences {
  order: SidebarId[];
  hidden: SidebarId[];
  recordHistory: boolean;
}

function ids(value: unknown): SidebarId[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is SidebarId =>
    DEFAULT_SIDEBAR_ORDER.some(known => known === id)))] : [];
}

export function normalizeSidebarPreferences(value: unknown): SidebarPreferences {
  const data: Partial<SidebarPreferences> = value && typeof value === "object" ? value : {};
  const order = ids(data.order);
  return { order: [...order, ...DEFAULT_SIDEBAR_ORDER.filter(id => !order.includes(id))],
    hidden: ids(data.hidden), recordHistory: typeof data.recordHistory === "boolean" ? data.recordHistory : false };
}

export function loadSidebarPreferences() {
  try { return normalizeSidebarPreferences(JSON.parse(localStorage.getItem(KEY) ?? "null")); }
  catch { return normalizeSidebarPreferences(null); }
}

export function saveSidebarPreferences(value: SidebarPreferences) {
  try { localStorage.setItem(KEY, JSON.stringify(value)); return true; }
  catch { return false; }
}

export function sidebarLabel(id: string, ink: boolean) {
  return ({ outline: "大纲", notes: ink ? "摘录" : "管理", links: "关联", history: "历史", translation: "翻译" })[id as SidebarId];
}


export function sidebarTabIds(preferences: SidebarPreferences, registeredIds: string[], ink: boolean, hasHistory: boolean): string[] {
  return [
    ...preferences.order.filter(id => !preferences.hidden.includes(id) && (id !== "history" || hasHistory)
      && (id !== "links" || ink) && (id !== "translation" || registeredIds.includes(id))),
    ...registeredIds.filter(id => !DEFAULT_SIDEBAR_ORDER.some(builtin => builtin === id)),
  ];
}
