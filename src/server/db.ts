import "server-only";
import { existsSync, readFileSync } from "node:fs";
import pg, { Pool, type PoolClient, type ClientConfig } from "pg";
import { proxyStream } from "./proxySocket";

// On App Runtime the password secret (app.yml: secrets: - name: PG) is mounted at /secrets/PG/username and
// /secrets/PG/password. Locally PGUSER / PGPASSWORD are used. The database is fixed by configuration only:
// there is no way to choose another database or host from the UI.
const SECRET_DIR = process.env.PG_SECRET_DIR ?? "/secrets/PG";

function readSecret(file: string, envName: string): string | undefined {
  const path = `${SECRET_DIR}/${file}`;
  if (existsSync(path)) return readFileSync(path, "utf8").trim();
  return process.env[envName];
}

function ssl(): ClientConfig["ssl"] {
  if (process.env.PGSSLMODE === "disable") return false;
  const ca = process.env.PGSSL_CA;
  if (!ca) return { rejectUnauthorized: false };
  return { rejectUnauthorized: true, ca: ca.includes("BEGIN CERTIFICATE") ? ca : readFileSync(ca, "utf8") };
}

export function connectionConfig(applicationName: string): ClientConfig {
  if (!process.env.PGHOST) throw new Error("PGHOST is not set (app.yml environment_variables, or .env.local for local development).");
  return {
    host: process.env.PGHOST,
    port: Number(process.env.PGPORT ?? 5432),
    database: process.env.PGDATABASE ?? "pls",
    user: readSecret("username", "PGUSER"),
    password: async () => readSecret("password", "PGPASSWORD") ?? "",
    ssl: ssl(),
    connectionTimeoutMillis: 15_000,
    application_name: applicationName,
    // Through the egress proxy, start TLS right away (PG17+ direct SSL): the proxy passes TLS, not the SSLRequest preamble.
    ...(proxyStream(process.env.PGHOST) ? { stream: proxyStream(process.env.PGHOST) as ClientConfig["stream"], ...(ssl() ? { sslnegotiation: "direct" } : {}) } : {}),
  };
}

// The app's own pool: metadata, catalog snapshots, statistics. Learner SQL never runs here.
const g = globalThis as unknown as { __plsPool?: Pool; __plsMarker?: Promise<Marker> };

export function getPool(): Pool {
  if (g.__plsPool) return g.__plsPool;
  const pool = new Pool({ ...connectionConfig("pls:app"), max: 6, idleTimeoutMillis: 30_000 });
  pool.on("connect", (c) => {
    // The app's own queries must never queue behind a learner's locks: give up quickly instead.
    c.query("SET statement_timeout = '15s'; SET lock_timeout = '2s'").catch(() => {});
  });
  pool.on("error", () => {});
  g.__plsPool = pool;
  return pool;
}

export async function withApp<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

export function newClient(applicationName: string) {
  return new pg.Client(connectionConfig(applicationName));
}

// ── The marker ──
// sql/admin/meta.sql creates pls_meta.installation. Without it, this is not a Learning Studio database
// and nothing a learner types is executed.
export type Marker = { ok: true; database: string; version: string; serverVersionNum: number } | { ok: false; reason: string };

async function readMarker(): Promise<Marker> {
  try {
    return await withApp(async (c) => {
      const r = await c.query(
        `SELECT current_database() AS db, current_setting('server_version') AS v, current_setting('server_version_num')::int AS n,
                to_regclass('pls_meta.installation') IS NOT NULL AS has_marker`,
      );
      const row = r.rows[0];
      if (!row.has_marker) return { ok: false as const, reason: `Database "${row.db}" is not a Learning Studio database (pls_meta.installation is missing). Run scripts/setup-db.mjs.` };
      const m = await c.query("SELECT product FROM pls_meta.installation WHERE id = 1");
      if (m.rows[0]?.product !== "postgres-learning-studio") return { ok: false as const, reason: "The marker row in pls_meta.installation is missing." };
      return { ok: true as const, database: row.db, version: row.v, serverVersionNum: row.n };
    });
  } catch (e) {
    return { ok: false, reason: `Postgres not reachable: ${(e as Error).message}` };
  }
}

export async function marker(): Promise<Marker> {
  if (!g.__plsMarker) {
    g.__plsMarker = readMarker();
    // A failed check is retried on the next request (the database may come up later).
    g.__plsMarker.then((m) => {
      if (!m.ok) g.__plsMarker = undefined;
    });
  }
  return g.__plsMarker;
}

export async function requireMarker() {
  const m = await marker();
  if (!m.ok) throw new Error(m.reason);
  return m;
}

export function quoteIdent(name: string) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return name;
}
