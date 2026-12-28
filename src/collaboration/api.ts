import type { CollabCursor, CollabStart, CollabSync } from "../../shared/collaboration";
import { request } from "../api";
const base = (id: string) => "/api/documents/" + encodeURIComponent(id) + "/collaboration/";
export function collaborationAvailable() { return request<{ enabled: boolean }>("/api/settings/collaboration"); }
export function joinCollaboration(id: string, clientID: string, signal?: AbortSignal) {
  return request<CollabStart>(base(id) + "join", { method: "POST", body: JSON.stringify({ clientID }), signal });
}
export function syncCollaboration(id: string, session: CollabStart, version: number, updates: unknown[], cursor: CollabCursor | null, signal?: AbortSignal) {
  return request<CollabSync>(base(id) + "sync", {
    method: "POST", signal,
    body: JSON.stringify({ generation: session.generation, clientID: session.clientID, version, updates, cursor }),
  });
}
export function leaveCollaboration(id: string, session: CollabStart, signal?: AbortSignal) {
  return request<{ left: boolean }>(base(id) + "leave", { method: "POST", body: JSON.stringify({ generation: session.generation, clientID: session.clientID }), signal });
}
