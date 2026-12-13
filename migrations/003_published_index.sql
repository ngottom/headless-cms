-- Public reads only touch published entries; a partial index keeps the
-- newest-first listing (and its keyset pagination) fast.
CREATE INDEX entries_published_idx
  ON entries (content_type_id, published_at DESC, id DESC)
  WHERE published_revision IS NOT NULL;
