import path from "node:path";
import pg from "pg";
import { buildApp } from "./app.js";
import { migrate } from "./migrate.js";

const apiKey = process.env.CMS_API_KEY;
if (!apiKey) throw new Error("set CMS_API_KEY");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const ran = await migrate(pool, path.resolve("migrations"));
if (ran.length) console.log("applied migrations:", ran.join(", "));
const app = buildApp({ pool, apiKey, logger: true });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
