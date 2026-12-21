const key = "zhiye:render-mermaid";

export function loadRenderMermaid() {
  try { return localStorage.getItem(key) === "true"; }
  catch { return false; }
}

export function saveRenderMermaid(enabled: boolean) {
  try { localStorage.setItem(key, String(enabled)); return true; }
  catch { return false; }
}
