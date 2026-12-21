-- deployment: compatible

CREATE TABLE cloud_document_revisions (
  document_id TEXT NOT NULL REFERENCES cloud_documents(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (document_id, revision)
);
