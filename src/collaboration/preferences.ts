import { useEffect, useState } from "react";
export const COLLAB_PREFERENCE = "zhiye:dev-collaboration:v1";
const eventName = "zhiye:collaboration-preference";
export function readCollaborationPreference() {
  try { return localStorage.getItem(COLLAB_PREFERENCE) === "true"; } catch { return false; }
}
export function saveCollaborationPreference(enabled: boolean) {
  try {
    localStorage.setItem(COLLAB_PREFERENCE, enabled ? "true" : "false");
    window.dispatchEvent(new Event(eventName));
    return true;
  } catch { return false; }
}
export function useCollaborationPreference() {
  const [value, setValue] = useState(readCollaborationPreference);
  useEffect(() => {
    const changed = () => setValue(readCollaborationPreference());
    window.addEventListener(eventName, changed);
    window.addEventListener("storage", changed);
    return () => { window.removeEventListener(eventName, changed); window.removeEventListener("storage", changed); };
  }, []);
  return value;
}
