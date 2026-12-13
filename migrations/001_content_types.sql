-- Content types describe the shape of entries (like a CMS "model").
CREATE TABLE content_types (
  id          SERIAL PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name        TEXT NOT NULL,
  fields      JSONB NOT NULL,          -- [{name, type, required}]
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
