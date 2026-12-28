export const COLLAB_MAX_BATCH = 32;
export const COLLAB_MAX_DELTA_BYTES = 128 * 1024;
export const COLLAB_RETAIN_UPDATES = 256;
export const COLLAB_MAX_PEERS = 8;
export const COLLAB_PRESENCE_MS = 45_000;
export const COLLAB_LEASE_MS = 120_000;
export const COLLAB_POLL_MS = 1_000;
export const COLLAB_SEND_MS = 300;
export const COLLAB_BACKOFF_MAX_MS = 8_000;

export interface CollabDelta { clientID: string; changes: unknown }
export interface CollabCursor { anchor: number; head: number }
export interface CollabPeer { clientID: string; label: string; cursor: CollabCursor | null }
export interface CollabStart {
  generation: string; clientID: string; label: string;
  version: number; revision: number; markdown: string;
}
export interface CollabSync {
  version: number;
  revision: number;
  updates: CollabDelta[];
  peers: CollabPeer[];
}
