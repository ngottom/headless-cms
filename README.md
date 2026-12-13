# headless-cms

A small headless CMS API in TypeScript on Node.js and PostgreSQL. Editors define
content types, write drafts, and publish them; front ends read only what is
published through a cached, paginated JSON API.

## What it does

- **Content types**: define a model such as `article` with typed fields
  (`string`, `text`, `number`, `boolean`, `date`, `string[]`). Entries are
  validated against it, and unknown fields are rejected so typos fail loudly.
- **Drafts and publishing**: an entry can be edited after it is published.
  The public API keeps serving the published version until the editor
  publishes again (status `draft`, `published` or `changed`).
- **Revisions and rollback**: every save is kept in `entry_revisions`.
  Rolling back copies an old revision forward as a new version, so history is
  never rewritten.
- **Safe concurrent editing**: edits send the version they started from.
  If someone else saved in between, the request gets `409` instead of silently
  overwriting their work. Rows are locked with `SELECT ... FOR UPDATE`.
- **Public read API**: newest-first listing with keyset (cursor) pagination,
  and single-entry reads with an `ETag` so a browser or CDN can revalidate
  with `If-None-Match` and get `304`.
- **Migrations**: plain SQL files in `migrations/`, applied in order inside
  transactions and recorded in `schema_migrations`. A Postgres advisory lock
  makes two processes deploying at once apply each file exactly once.
- **Admin auth**: write routes need an `x-api-key` header, compared in
  constant time.

## Run it

```bash
docker compose up -d                 # Postgres on localhost:5433
npm install
npm test                             # 18 integration tests against real Postgres
DATABASE_URL=postgres://postgres@localhost:5433/cms CMS_API_KEY=dev-key npm run build && npm start
```

```bash
# define a content type
curl -X POST localhost:3000/admin/content-types -H 'x-api-key: dev-key' -H 'content-type: application/json' \
  -d '{"key":"article","name":"Article","fields":[{"name":"title","type":"string","required":true},{"name":"body","type":"text"}]}'

# write a draft, then publish it
curl -X POST localhost:3000/admin/article/entries -H 'x-api-key: dev-key' -H 'content-type: application/json' \
  -d '{"slug":"hello-world","data":{"title":"Hello","body":"First post"}}'
curl -X POST localhost:3000/admin/article/entries/hello-world/publish -H 'x-api-key: dev-key'

# public reads
curl localhost:3000/api/article/hello-world
curl 'localhost:3000/api/article?limit=20'
```

## API

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/admin/content-types` | `{key, name, fields}` |
| GET | `/admin/content-types` | |
| POST | `/admin/:type/entries` | `{slug, data}`, creates a draft |
| GET | `/admin/:type/entries/:slug` | current draft and status |
| PATCH | `/admin/:type/entries/:slug` | `{expectedVersion, data}`, 409 if stale |
| POST | `/admin/:type/entries/:slug/publish` | publishes the current version |
| POST | `/admin/:type/entries/:slug/unpublish` | |
| GET | `/admin/:type/entries/:slug/revisions` | newest first |
| POST | `/admin/:type/entries/:slug/rollback` | `{version}` |
| GET | `/api/:type?limit=&cursor=` | published only, newest first |
| GET | `/api/:type/:slug` | published only, with `ETag` |

## Tests

`npm test` runs 18 integration tests against a real Postgres database
(`TEST_DATABASE_URL`, default `postgres://postgres@localhost:5433/cms_test`).
They cover validation, auth, draft vs published reads, stale-edit conflicts,
10 concurrent edits of the same version (exactly one wins), rollback, ETag
revalidation, cursor pagination over 30 entries, concurrent migrations and bad
input returning 4xx instead of 500.

## Performance

`npm run bench` seeds published articles, starts the server and measures real
HTTP requests (20 concurrent). On a 4-CPU cloud VM with Postgres on the same
machine:

| Entries | Route | Throughput | p50 | p95 |
| --- | --- | --- | --- | --- |
| 10,000 | `GET /api/article/:slug` | 1,322 req/s | 13.1 ms | 25.9 ms |
| 10,000 | `GET /api/article?limit=20` | 1,275 req/s | 15.1 ms | 22.7 ms |
| 100,000 | `GET /api/article/:slug` | 1,126 req/s | 15.7 ms | 29.1 ms |
| 100,000 | `GET /api/article?limit=20` | 1,111 req/s | 17.2 ms | 25.9 ms |

The partial index on published entries (`migrations/003`) matters most for
listing: at 100,000 entries the first-page query took about 27 to 38 ms
without it and about 0.1 to 0.25 ms with it (`EXPLAIN ANALYZE`, 3 runs each),
because Postgres reads the 21 newest rows straight from the index instead of
sorting the table.

## Design notes

- Published content is read from `entry_revisions` at `published_revision`,
  not from the live draft, so editing can never leak unpublished text.
- Keyset pagination on `(published_at, id)` stays fast at any depth and does
  not skip or repeat rows when new posts are published mid-scroll, which
  `OFFSET` pagination does.
- Rollback adds a version instead of deleting newer ones, so an accidental
  rollback can itself be undone.
