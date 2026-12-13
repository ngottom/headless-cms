import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { checkEntryData, checkFieldDefs, type FieldDef } from "./validate.js";

interface Opts { pool: Pool; apiKey: string; logger?: boolean }

class HttpError extends Error {
  constructor(public status: number, message: string, public details?: string[]) { super(message); }
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function sameKey(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function buildApp({ pool, apiKey, logger = false }: Opts): FastifyInstance {
  const app = Fastify({ logger });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, details: err.details });
    if (err.code === "23505") return reply.code(409).send({ error: "already exists" });
    if (err.validation) return reply.code(400).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });

  // Write routes need the admin key; public read routes do not.
  app.addHook("onRequest", async (req) => {
    if (!req.url.startsWith("/admin")) return;
    const key = req.headers["x-api-key"];
    if (typeof key !== "string" || !sameKey(key, apiKey)) throw new HttpError(401, "missing or bad API key");
  });

  async function typeByKey(db: Pool | PoolClient, key: string) {
    const r = await db.query("SELECT id, key, name, fields FROM content_types WHERE key=$1", [key]);
    if (r.rowCount === 0) throw new HttpError(404, `no content type ${key}`);
    return r.rows[0] as { id: number; key: string; name: string; fields: FieldDef[] };
  }

  async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }

  // Locks the entry row so concurrent edits and publishes are serialized.
  async function lockEntry(c: PoolClient, typeKey: string, slug: string) {
    const t = await typeByKey(c, typeKey);
    const r = await c.query(
      "SELECT * FROM entries WHERE content_type_id=$1 AND slug=$2 FOR UPDATE", [t.id, slug]);
    if (r.rowCount === 0) throw new HttpError(404, `no entry ${slug}`);
    return { type: t, entry: r.rows[0] };
  }

  const view = (e: any) => ({
    slug: e.slug, version: e.version, data: e.data,
    status: e.published_revision == null ? "draft" : e.published_revision === e.version ? "published" : "changed",
    publishedVersion: e.published_revision, updatedAt: e.updated_at,
  });

  // ---- content types ----
  app.post("/admin/content-types", async (req: FastifyRequest<{ Body: any }>, reply) => {
    const { key, name, fields } = (req.body ?? {}) as Record<string, any>;
    if (typeof key !== "string" || !/^[a-z][a-z0-9_]*$/.test(key)) throw new HttpError(400, "key must be lower_snake_case");
    if (typeof name !== "string" || !name.trim()) throw new HttpError(400, "name is required");
    const errs = checkFieldDefs(fields);
    if (errs.length) throw new HttpError(400, "invalid fields", errs);
    const r = await pool.query(
      "INSERT INTO content_types(key, name, fields) VALUES ($1,$2,$3) RETURNING key, name, fields",
      [key, name.trim(), JSON.stringify(fields)]);
    return reply.code(201).send(r.rows[0]);
  });

  app.get("/admin/content-types", async () =>
    (await pool.query("SELECT key, name, fields FROM content_types ORDER BY key")).rows);

  // ---- entries (admin) ----
  app.post("/admin/:type/entries", async (req: FastifyRequest<{ Params: { type: string }; Body: any }>, reply) => {
    const { slug, data } = (req.body ?? {}) as Record<string, any>;
    if (typeof slug !== "string" || !SLUG.test(slug)) throw new HttpError(400, "slug must be lowercase words joined by hyphens");
    const out = await tx(async (c) => {
      const t = await typeByKey(c, req.params.type);
      const errs = checkEntryData(t.fields, data);
      if (errs.length) throw new HttpError(422, "invalid entry", errs);
      const e = (await c.query(
        "INSERT INTO entries(content_type_id, slug, data) VALUES ($1,$2,$3) RETURNING *",
        [t.id, slug, JSON.stringify(data)])).rows[0];
      await c.query("INSERT INTO entry_revisions(entry_id, version, data) VALUES ($1,1,$2)", [e.id, JSON.stringify(data)]);
      return e;
    });
    return reply.code(201).send(view(out));
  });

  app.get("/admin/:type/entries/:slug", async (req: FastifyRequest<{ Params: { type: string; slug: string } }>) => {
    const t = await typeByKey(pool, req.params.type);
    const r = await pool.query("SELECT * FROM entries WHERE content_type_id=$1 AND slug=$2", [t.id, req.params.slug]);
    if (r.rowCount === 0) throw new HttpError(404, `no entry ${req.params.slug}`);
    return view(r.rows[0]);
  });

  // Optimistic locking: the editor sends the version they loaded; if someone
  // saved in between, they get 409 instead of silently overwriting.
  app.patch("/admin/:type/entries/:slug", async (req: FastifyRequest<{ Params: { type: string; slug: string }; Body: any }>) => {
    const { data, expectedVersion } = (req.body ?? {}) as Record<string, any>;
    if (!Number.isInteger(expectedVersion)) throw new HttpError(400, "expectedVersion is required");
    return view(await tx(async (c) => {
      const { type, entry } = await lockEntry(c, req.params.type, req.params.slug);
      if (entry.version !== expectedVersion)
        throw new HttpError(409, `entry is at version ${entry.version}, you edited version ${expectedVersion}`);
      const merged = { ...entry.data, ...data };
      const errs = checkEntryData(type.fields, merged);
      if (errs.length) throw new HttpError(422, "invalid entry", errs);
      const next = entry.version + 1;
      await c.query("INSERT INTO entry_revisions(entry_id, version, data) VALUES ($1,$2,$3)", [entry.id, next, JSON.stringify(merged)]);
      return (await c.query(
        "UPDATE entries SET data=$2, version=$3, updated_at=now() WHERE id=$1 RETURNING *",
        [entry.id, JSON.stringify(merged), next])).rows[0];
    }));
  });

  app.post("/admin/:type/entries/:slug/publish", async (req: FastifyRequest<{ Params: { type: string; slug: string } }>) =>
    view(await tx(async (c) => {
      const { entry } = await lockEntry(c, req.params.type, req.params.slug);
      return (await c.query(
        `UPDATE entries SET published_revision=version,
           published_at = CASE WHEN published_revision IS NULL THEN now() ELSE published_at END
         WHERE id=$1 RETURNING *`, [entry.id])).rows[0];
    })));

  app.post("/admin/:type/entries/:slug/unpublish", async (req: FastifyRequest<{ Params: { type: string; slug: string } }>) =>
    view(await tx(async (c) => {
      const { entry } = await lockEntry(c, req.params.type, req.params.slug);
      return (await c.query(
        "UPDATE entries SET published_revision=NULL, published_at=NULL WHERE id=$1 RETURNING *", [entry.id])).rows[0];
    })));

  app.get("/admin/:type/entries/:slug/revisions", async (req: FastifyRequest<{ Params: { type: string; slug: string } }>) => {
    const t = await typeByKey(pool, req.params.type);
    const r = await pool.query(
      `SELECT r.version, r.data, r.created_at FROM entry_revisions r
       JOIN entries e ON e.id = r.entry_id
       WHERE e.content_type_id=$1 AND e.slug=$2 ORDER BY r.version DESC`, [t.id, req.params.slug]);
    if (r.rowCount === 0) throw new HttpError(404, `no entry ${req.params.slug}`);
    return r.rows;
  });

  // Rollback copies an old revision forward as a new version, so history is never rewritten.
  app.post("/admin/:type/entries/:slug/rollback", async (req: FastifyRequest<{ Params: { type: string; slug: string }; Body: any }>) => {
    const { version } = (req.body ?? {}) as Record<string, any>;
    if (!Number.isInteger(version)) throw new HttpError(400, "version is required");
    return view(await tx(async (c) => {
      const { entry } = await lockEntry(c, req.params.type, req.params.slug);
      const old = await c.query("SELECT data FROM entry_revisions WHERE entry_id=$1 AND version=$2", [entry.id, version]);
      if (old.rowCount === 0) throw new HttpError(404, `no version ${version}`);
      const next = entry.version + 1;
      await c.query("INSERT INTO entry_revisions(entry_id, version, data) VALUES ($1,$2,$3)", [entry.id, next, old.rows[0].data]);
      return (await c.query(
        "UPDATE entries SET data=$2, version=$3, updated_at=now() WHERE id=$1 RETURNING *",
        [entry.id, old.rows[0].data, next])).rows[0];
    }));
  });

  // ---- public read API: only published revisions are ever served ----
  app.get("/api/:type", async (req: FastifyRequest<{ Params: { type: string }; Querystring: { limit?: string; cursor?: string } }>) => {
    const t = await typeByKey(pool, req.params.type);
    const limit = Math.min(Math.max(parseInt(req.query.limit ?? "20", 10) || 20, 1), 100);
    let after: [string, number] | null = null;
    if (req.query.cursor) {
      try {
        const [ts, id] = JSON.parse(Buffer.from(req.query.cursor, "base64url").toString());
        if (typeof ts !== "string" || !Number.isInteger(id)) throw new Error();
        after = [ts, id];
      } catch { throw new HttpError(400, "bad cursor"); }
    }
    // Keyset pagination: stable under inserts and O(limit) instead of OFFSET scans.
    const r = await pool.query(
      `SELECT e.id, e.slug, e.published_at, r.data FROM entries e
       JOIN entry_revisions r ON r.entry_id = e.id AND r.version = e.published_revision
       WHERE e.content_type_id = $1 AND e.published_revision IS NOT NULL
         AND ($2::timestamptz IS NULL OR (e.published_at, e.id) < ($2::timestamptz, $3::int))
       ORDER BY e.published_at DESC, e.id DESC LIMIT $4`,
      [t.id, after?.[0] ?? null, after?.[1] ?? null, limit + 1]);
    const rows = r.rows.slice(0, limit);
    const last = rows[rows.length - 1];
    return {
      items: rows.map((x) => ({ slug: x.slug, publishedAt: x.published_at, data: x.data })),
      nextCursor: r.rows.length > limit
        ? Buffer.from(JSON.stringify([last.published_at.toISOString(), last.id])).toString("base64url") : null,
    };
  });

  app.get("/api/:type/:slug", async (req: FastifyRequest<{ Params: { type: string; slug: string } }>, reply: FastifyReply) => {
    const t = await typeByKey(pool, req.params.type);
    const r = await pool.query(
      `SELECT e.slug, e.published_revision, e.published_at, r.data FROM entries e
       JOIN entry_revisions r ON r.entry_id = e.id AND r.version = e.published_revision
       WHERE e.content_type_id=$1 AND e.slug=$2`, [t.id, req.params.slug]);
    if (r.rowCount === 0) throw new HttpError(404, "not found");
    const row = r.rows[0];
    // ETag lets a front end or CDN revalidate cheaply with If-None-Match.
    const etag = `"${createHash("sha1").update(`${t.key}/${row.slug}/${row.published_revision}`).digest("hex").slice(0, 16)}"`;
    reply.header("etag", etag).header("cache-control", "public, max-age=0, must-revalidate");
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return { slug: row.slug, publishedAt: row.published_at, data: row.data };
  });

  app.get("/health", async () => {
    await pool.query("SELECT 1");
    return { ok: true };
  });

  return app;
}
