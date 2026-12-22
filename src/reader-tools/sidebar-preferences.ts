const KEY = "zhiye:reader-sidebar:v1";
export const MAX_SIDEBAR_TABS = 4;
export const DEFAULT_SIDEBAR_ORDER = ["outline", "notes", "links", "history", "translation"] as const;
export type SidebarId = typeof DEFAULT_SIDEBAR_ORDER[number];
export interface SidebarPreferences {
  order: SidebarId[];
  hidden: SidebarId[];
  recordHistory: boolean;
}

const isSidebarId = (id: unknown): id is SidebarId => DEFAULT_SIDEBAR_ORDER.some(known => known === id);

function ids(value: unknown): SidebarId[] {
  return Array.isArray(value) ? [...new Set(value.filter(isSidebarId))] : [];
}

export function normalizeSidebarPreferences(value: unknown): SidebarPreferences {
  const data: Partial<SidebarPreferences> = value && typeof value === "object" ? value : {};
  const configured = ids(data.order);
  const order = [...configured, ...DEFAULT_SIDEBAR_ORDER.filter(id => !configured.includes(id))];
  const hidden = new Set(ids(data.hidden));
  for (const id of order.filter(id => !hidden.has(id)).slice(MAX_SIDEBAR_TABS)) hidden.add(id);
  return { order, hidden: [...hidden], recordHistory: data.recordHistory === true };
}

export function loadSidebarPreferences() {
  try { return normalizeSidebarPreferences(JSON.parse(localStorage.getItem(KEY) ?? "null")); }
  catch { return normalizeSidebarPreferences(null); }
}

export function saveSidebarPreferences(value: SidebarPreferences) {
  try { localStorage.setItem(KEY, JSON.stringify(normalizeSidebarPreferences(value))); return true; }
  catch { return false; }
}

export function sidebarLabel(id: string, ink: boolean) {
  return ({ outline: "大纲", notes: ink ? "摘录" : "管理", links: "关联", history: "历史", translation: "翻译" })[id as SidebarId];
}

export function sidebarUnavailable(id: SidebarId, ink: boolean, hasHistory: boolean, hasTranslation: boolean) {
  if (id === "links" && !ink) return "仅纸墨主题";
  if (id === "history" && !hasHistory) return "未开启历史记录";
  if (id === "translation" && !hasTranslation) return "在阅读工具中启用";
}

export function selectedSidebarIds(preferences: SidebarPreferences) {
  return preferences.order.filter(id => !preferences.hidden.includes(id)).slice(0, MAX_SIDEBAR_TABS);
}

export function activeSidebarIds(preferences: SidebarPreferences, ink: boolean, hasHistory: boolean, hasTranslation: boolean) {
  return selectedSidebarIds(preferences).filter(id => !sidebarUnavailable(id, ink, hasHistory, hasTranslation));
}

export function moveSidebarTab(preferences: SidebarPreferences, active: ReadonlyArray<SidebarId>, id: SidebarId, direction: -1 | 1) {
  const index = active.indexOf(id);
  const target = active[index + direction];
  if (index < 0 || !target) return null;
  return { ...preferences, order: preferences.order.map(item => item === id ? target : item === target ? id : item) };
}

export function sidebarTabs(preferences: SidebarPreferences, registeredIds: string[], ink: boolean, hasHistory: boolean) {
  const ordered = [...activeSidebarIds(preferences, ink, hasHistory, registeredIds.includes("translation")),
    ...registeredIds.filter(id => !isSidebarId(id))];
  return { visible: ordered.slice(0, MAX_SIDEBAR_TABS), overflow: ordered.slice(MAX_SIDEBAR_TABS) };
}
