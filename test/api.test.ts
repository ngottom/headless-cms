import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/migrate.js";

const url = process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5433/cms_test";
const pool = new pg.Pool({ connectionString: url });
const KEY = "test-key";
const app = buildApp({ pool, apiKey: KEY });
const admin = { "x-api-key": KEY };

const post = (url: string, payload?: object) => app.inject({ method: "POST", url, headers: admin, payload });
const patch = (url: string, payload: object) => app.inject({ method: "PATCH", url, headers: admin, payload });
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });

const ARTICLE = {
  key: "article", name: "Article",
  fields: [
    { name: "title", type: "string", required: true },
    { name: "body", type: "text" },
    { name: "tags", type: "string[]" },
  ],
};

before(async () => {
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(pool, path.resolve("migrations"));
});
beforeEach(async () => {
  await pool.query("TRUNCATE content_types, entries, entry_revisions RESTART IDENTITY CASCADE");
  assert.equal((await post("/admin/content-types", ARTICLE)).statusCode, 201);
});
after(async () => { await app.close(); await pool.end(); });

describe("migrations", () => {
  test("rerunning is a no-op", async () => {
    assert.deepEqual(await migrate(pool, path.resolve("migrations")), []);
  });
  test("two processes migrating at once apply each file once", async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const [a, b] = await Promise.all([migrate(pool, path.resolve("migrations")), migrate(pool, path.resolve("migrations"))]);
    assert.equal(a.length + b.length, 3);
  });
});

describe("auth", () => {
  test("admin routes reject a missing or wrong key", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/admin/content-types" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/admin/content-types", headers: { "x-api-key": "nope" } })).statusCode, 401);
  });
  test("public routes need no key", async () => {
    assert.equal((await get("/api/article")).statusCode, 200);
  });
});

describe("content types", () => {
  test("rejects bad field definitions", async () => {
    const r = await post("/admin/content-types", { key: "bad", name: "Bad", fields: [{ name: "x", type: "blob" }] });
    assert.equal(r.statusCode, 400);
  });
  test("duplicate key is a conflict", async () => {
    assert.equal((await post("/admin/content-types", ARTICLE)).statusCode, 409);
  });
});

describe("entries", () => {
  test("validates data against the content type", async () => {
    const missing = await post("/admin/article/entries", { slug: "a", data: { body: "x" } });
    assert.equal(missing.statusCode, 422);
    assert.match(missing.json().details.join(), /title is required/);
    const unknown = await post("/admin/article/entries", { slug: "a", data: { title: "t", titel: "typo" } });
    assert.match(unknown.json().details.join(), /unknown field titel/);
    const wrong = await post("/admin/article/entries", { slug: "a", data: { title: "t", tags: [1] } });
    assert.equal(wrong.statusCode, 422);
  });

  test("bad slugs are rejected and duplicates conflict", async () => {
    assert.equal((await post("/admin/article/entries", { slug: "Hello World", data: { title: "t" } })).statusCode, 400);
    assert.equal((await post("/admin/article/entries", { slug: "hello", data: { title: "t" } })).statusCode, 201);
    assert.equal((await post("/admin/article/entries", { slug: "hello", data: { title: "t" } })).statusCode, 409);
  });

  test("drafts are not public until published", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "Hello" } });
    assert.equal((await get("/api/article/hello")).statusCode, 404);
    const pub = await post("/admin/article/entries/hello/publish");
    assert.equal(pub.json().status, "published");
    assert.equal((await get("/api/article/hello")).json().data.title, "Hello");
  });

  test("editing a published entry keeps serving the published version", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    await post("/admin/article/entries/hello/publish");
    const ed = await patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: "v2 draft" } });
    assert.equal(ed.json().status, "changed");
    assert.equal((await get("/api/article/hello")).json().data.title, "v1");
    await post("/admin/article/entries/hello/publish");
    assert.equal((await get("/api/article/hello")).json().data.title, "v2 draft");
  });

  test("stale edits get 409 instead of overwriting", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    assert.equal((await patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: "A" } })).statusCode, 200);
    const stale = await patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: "B" } });
    assert.equal(stale.statusCode, 409);
  });

  test("concurrent edits of the same version: exactly one wins", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: `edit ${i}` } })));
    const codes = results.map((r) => r.statusCode).sort();
    assert.equal(codes.filter((c) => c === 200).length, 1);
    assert.equal(codes.filter((c) => c === 409).length, 9);
  });

  test("revisions are kept and rollback adds a new version", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    await patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: "v2" } });
    const rb = await post("/admin/article/entries/hello/rollback", { version: 1 });
    assert.equal(rb.json().version, 3);
    assert.equal(rb.json().data.title, "v1");
    const revs = (await get("/admin/article/entries/hello/revisions", admin)).json();
    assert.deepEqual(revs.map((r: any) => r.version), [3, 2, 1]);
  });

  test("unpublish hides the entry again", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    await post("/admin/article/entries/hello/publish");
    await post("/admin/article/entries/hello/unpublish");
    assert.equal((await get("/api/article/hello")).statusCode, 404);
  });
});

describe("public API", () => {
  test("ETag revalidation returns 304, and changes after publishing", async () => {
    await post("/admin/article/entries", { slug: "hello", data: { title: "v1" } });
    await post("/admin/article/entries/hello/publish");
    const first = await get("/api/article/hello");
    const etag = first.headers.etag as string;
    assert.equal((await get("/api/article/hello", { "if-none-match": etag })).statusCode, 304);
    await patch("/admin/article/entries/hello", { expectedVersion: 1, data: { title: "v2" } });
    await post("/admin/article/entries/hello/publish");
    assert.notEqual((await get("/api/article/hello")).headers.etag, etag);
  });

  test("keyset pagination walks every published entry exactly once", async () => {
    for (let i = 0; i < 45; i++) {
      await post("/admin/article/entries", { slug: `post-${i}`, data: { title: `Post ${i}` } });
      if (i % 3 !== 0) await post(`/admin/article/entries/post-${i}/publish`);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = (await get(`/api/article?limit=7${cursor ? `&cursor=${cursor}` : ""}`)).json();
      seen.push(...page.items.map((x: any) => x.slug));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(seen.length, 30);
    assert.equal(new Set(seen).size, 30);
  });

  test("a tampered cursor is a 400, not a 500", async () => {
    assert.equal((await get("/api/article?cursor=garbage")).statusCode, 400);
  });

  test("unknown content type is a 404", async () => {
    assert.equal((await get("/api/nope")).statusCode, 404);
  });
});
