export const LATEX_ENGINES = ["katex", "mathjax"] as const;
export type LatexEngine = (typeof LATEX_ENGINES)[number];
export type LatexPreference = { enabled: boolean; engine: LatexEngine };

export const DEFAULT_LATEX_PREFERENCE: LatexPreference = { enabled: true, engine: "katex" };
const key = "zhiye:latex-rendering";

export function loadLatexPreference(): LatexPreference {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      enabled: typeof saved?.enabled === "boolean" ? saved.enabled : DEFAULT_LATEX_PREFERENCE.enabled,
      engine: saved?.engine === "mathjax" ? "mathjax" : "katex",
    };
  } catch {
    return DEFAULT_LATEX_PREFERENCE;
  }
}

export function saveLatexPreference(value: LatexPreference) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}
