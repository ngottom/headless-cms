// Seeds N published articles, starts the API on a random port, and measures
// real HTTP latency for the two public read routes.
import path from "node:path";
import os from "node:os";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/migrate.js";

const N = Number(process.env.N ?? 10000);
const REQUESTS = Number(process.env.REQUESTS ?? 5000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 20);
const url = process.env.BENCH_DATABASE_URL ?? "postgres://postgres@localhost:5433/cms_test";
const pool = new pg.Pool({ connectionString: url, max: 20 });

await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await migrate(pool, path.resolve("migrations"));
const fields = [{ name: "title", type: "string", required: true }, { name: "body", type: "text" }];
const { rows: [t] } = await pool.query(
  "INSERT INTO content_types(key,name,fields) VALUES ('article','Article',$1) RETURNING id", [JSON.stringify(fields)]);
await pool.query(
  `WITH e AS (
     INSERT INTO entries(content_type_id, slug, data, version, published_revision, published_at)
     SELECT $1, 'post-' || g, jsonb_build_object('title','Post ' || g,'body', repeat('lorem ipsum ', 80)),
            1, 1, now() - (g || ' seconds')::interval
     FROM generate_series(1, $2) g RETURNING id, data)
   INSERT INTO entry_revisions(entry_id, version, data) SELECT id, 1, data FROM e`, [t.id, N]);
await pool.query("ANALYZE");

const app = buildApp({ pool, apiKey: "bench" });
const base = await app.listen({ port: 0, host: "127.0.0.1" });

async function run(name: string, makeUrl: (i: number) => string) {
  const times: number[] = [];
  let next = 0;
  const start = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < REQUESTS) {
      const i = next++;
      const t0 = performance.now();
      const res = await fetch(base + makeUrl(i));
      await res.arrayBuffer();
      if (res.status !== 200) throw new Error(`${name}: HTTP ${res.status}`);
      times.push(performance.now() - t0);
    }
  }));
  const secs = (performance.now() - start) / 1000;
  times.sort((a, b) => a - b);
  const pct = (p: number) => times[Math.min(times.length - 1, Math.floor(p * times.length))].toFixed(1);
  console.log(`${name.padEnd(28)} ${(REQUESTS / secs).toFixed(0).padStart(6)} req/s  p50 ${pct(0.5)} ms  p95 ${pct(0.95)} ms  p99 ${pct(0.99)} ms`);
}

console.log(`${N} published entries, ${REQUESTS} requests, ${CONCURRENCY} concurrent, ${os.cpus().length} CPUs (${os.cpus()[0].model.trim()})`);
await run("GET /api/article/:slug", (i) => `/api/article/post-${(i * 7919) % N + 1}`);
await run("GET /api/article?limit=20", () => `/api/article?limit=20`);
const plan = await pool.query(
  `EXPLAIN SELECT id FROM entries WHERE content_type_id=$1 AND published_revision IS NOT NULL
   ORDER BY published_at DESC, id DESC LIMIT 21`, [t.id]);
console.log("listing plan:", plan.rows.map((r) => r["QUERY PLAN"]).join(" | "));
await app.close();
await pool.end();
