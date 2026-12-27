# headless-cms

A headless CMS API written in TypeScript (Node.js, Fastify, PostgreSQL).
Editors define content types, write drafts and publish them. Front ends read
published content through a paginated JSON API.

## Features

- Content types with typed fields (`string`, `text`, `number`, `boolean`,
  `date`, `string[]`). Entries are validated against their type, and unknown
  fields are rejected.
- Drafts and publishing. A published entry can be edited; the public API
  keeps serving the published version until it is published again.
- Revision history with rollback. Rolling back saves the old revision as a
  new version.
- Optimistic locking: an edit with a stale version number returns `409`.
- Public read API with cursor pagination and `ETag` support.
- Plain SQL migrations, applied in order and safe to run from two processes
  at once (Postgres advisory lock).
- API key auth on admin routes (`x-api-key` header).

## Run it

Requires Node.js and Docker (for Postgres).

```bash
docker compose up -d                 # Postgres on localhost:5433
npm install
npm test
npm run build
DATABASE_URL=postgres://postgres@localhost:5433/cms CMS_API_KEY=dev-key npm start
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

`npm test` runs the integration tests against Postgres (`TEST_DATABASE_URL`,
default `postgres://postgres@localhost:5433/cms_test`). They cover
validation, auth, publishing, edit conflicts (including concurrent edits),
rollback, ETags, pagination, concurrent migrations and error handling.

## Performance

`npm run bench` seeds published articles, starts the server and sends HTTP
requests with 20 concurrent clients. Results on a 4-CPU cloud VM, with
Postgres on the same machine:

| Entries | Route | Throughput | p50 | p95 |
| --- | --- | --- | --- | --- |
| 10,000 | `GET /api/article/:slug` | 1,322 req/s | 13.1 ms | 25.9 ms |
| 10,000 | `GET /api/article?limit=20` | 1,275 req/s | 15.1 ms | 22.7 ms |
| 100,000 | `GET /api/article/:slug` | 1,126 req/s | 15.7 ms | 29.1 ms |
| 100,000 | `GET /api/article?limit=20` | 1,111 req/s | 17.2 ms | 25.9 ms |

The partial index on published entries (`migrations/003`) makes the biggest
difference for listing. At 100,000 entries, the first-page query took about
27 to 38 ms without it and 0.1 to 0.25 ms with it (`EXPLAIN ANALYZE`, 3 runs
each).

## Design notes

- Public reads come from `entry_revisions` at `published_revision`, not from
  the current draft, so unpublished edits are never served.
- Pagination uses a keyset on `(published_at, id)` rather than `OFFSET`, so
  it doesn't skip or repeat rows when new entries are published.
