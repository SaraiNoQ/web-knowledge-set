-- deployment: manual

-- Ephemeral collaboration coordination. Canonical saved content remains cloud_documents.
CREATE TABLE cloud_collab_rooms (
  document_id TEXT PRIMARY KEY REFERENCES cloud_documents(id) ON DELETE CASCADE,
  generation TEXT NOT NULL UNIQUE,
  epoch TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  writing INTEGER NOT NULL DEFAULT 0 CHECK (writing IN (0, 1))
);
CREATE INDEX cloud_collab_expiry ON cloud_collab_rooms(expires_at);
CREATE TABLE cloud_collab_updates (
  generation TEXT NOT NULL REFERENCES cloud_collab_rooms(generation) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  delta TEXT NOT NULL CHECK (length(delta) <= 131072),
  PRIMARY KEY (generation, version)
);
CREATE TABLE cloud_collab_participants (
  generation TEXT NOT NULL REFERENCES cloud_collab_rooms(generation) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  cursor_version INTEGER,
  anchor INTEGER,
  head INTEGER,
  PRIMARY KEY (generation, client_id)
);
-- Block legacy writers (including imports, history restore and background capture)
-- at the database boundary. Only the collab transaction opens its write barrier.
-- Backup restore reserves a distinct data epoch first, so the old room cannot
-- block it; deleting old articles cascades transient coordination data.
CREATE TRIGGER cloud_collab_guard_update BEFORE UPDATE ON cloud_documents
WHEN EXISTS (
  SELECT 1 FROM cloud_collab_rooms r JOIN app_settings e ON e.key='data_epoch' AND e.value=r.epoch
  WHERE r.document_id=OLD.id AND r.writing=0 AND r.expires_at>unixepoch('now')*1000
)
BEGIN SELECT RAISE(ABORT, 'COLLAB_ACTIVE'); END;
CREATE TRIGGER cloud_collab_guard_delete BEFORE DELETE ON cloud_documents
WHEN EXISTS (
  SELECT 1 FROM cloud_collab_rooms r JOIN app_settings e ON e.key='data_epoch' AND e.value=r.epoch
  WHERE r.document_id=OLD.id AND r.expires_at>unixepoch('now')*1000
)
BEGIN SELECT RAISE(ABORT, 'COLLAB_ACTIVE'); END;
