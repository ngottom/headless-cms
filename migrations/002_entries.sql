-- Entries hold the current draft; published_revision points at what the public API serves.
CREATE TABLE entries (
  id                  SERIAL PRIMARY KEY,
  content_type_id     INTEGER NOT NULL REFERENCES content_types(id) ON DELETE RESTRICT,
  slug                TEXT NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  data                JSONB NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  published_revision  INTEGER,
  published_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (content_type_id, slug)
);

-- Every save keeps a revision so editors can see history and roll back.
CREATE TABLE entry_revisions (
  entry_id    INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (entry_id, version)
);
