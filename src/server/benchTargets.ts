import { proxyStream } from "./proxySocket";
import "server-only";
import { existsSync, readFileSync } from "node:fs";
import pg, { type ClientConfig } from "pg";
import { newClient, quoteIdent, withApp } from "./db";
import type { Workspace } from "./workspace";

// Where a benchmark can run.
//  - "learning": the learning database itself (default). Runs as the workspace role in bench_<ws>.
//  - external targets: other PostgreSQL servers registered by an administrator in BENCH_TARGETS, e.g.
//      [{"id":"rds","label":"Amazon RDS db.m7g.large","host":"x.rds.amazonaws.com","port":5432,"database":"bench","secret":"BENCH_RDS"}]
//    Credentials come from the mounted secret /secrets/<secret>/username|password (app.yml secrets), or locally
//    from BENCH_<ID>_USER / BENCH_<ID>_PASSWORD. On App Runtime each host also needs an egress rule in the EAI.
//    A target must contain the marker table public.pls_bench_target (scripts/bench-target.sql); without it the
//    app refuses to run anything there, so a production database cannot be benchmarked by mistake.
//    Each learner uses the schema pls_bench_<ws> on the target.

export type BenchTarget = {
  id: string;
  label: string;
  kind: "learning" | "external";
  host?: string;
  port?: number;
  database?: string;
  secret?: string;
  sslmode?: string;
};

const SECRET_ROOT = process.env.PG_SECRET_ROOT ?? "/secrets";

export function listTargets(): BenchTarget[] {
  const learning: BenchTarget = { id: "learning", label: process.env.LEARNING_DB_LABEL ?? "Learning database", kind: "learning" };
  let external: BenchTarget[] = [];
  try {
    const raw = JSON.parse(process.env.BENCH_TARGETS ?? "[]") as Partial<BenchTarget>[];
    external = raw
      .filter((t) => t && typeof t.id === "string" && /^[a-z][a-z0-9_]{0,30}$/.test(t.id) && t.id !== "learning" && t.host)
      .map((t) => ({ id: t.id!, label: t.label ?? t.id!, kind: "external" as const, host: t.host, port: Number(t.port ?? 5432), database: t.database ?? "postgres", secret: t.secret, sslmode: t.sslmode ?? "require" }));
  } catch {
    console.error("BENCH_TARGETS is not valid JSON; only the learning database is available");
  }
  return [learning, ...external];
}

export function targetById(id: string | undefined): BenchTarget {
  const t = listTargets().find((x) => x.id === (id || "learning"));
  if (!t) throw new Error("bench.unknownTarget");
  return t;
}

function credentials(t: BenchTarget): { user: string; password: string } {
  const dir = t.secret ? `${SECRET_ROOT}/${t.secret}` : null;
  const read = (f: string, env: string) => (dir && existsSync(`${dir}/${f}`) ? readFileSync(`${dir}/${f}`, "utf8").trim() : process.env[env]);
  const key = t.id.toUpperCase();
  const user = read("username", `BENCH_${key}_USER`);
  const password = read("password", `BENCH_${key}_PASSWORD`);
  if (!user) throw new Error(`No credentials for benchmark target "${t.id}"`);
  return { user, password: password ?? "" };
}

function externalConfig(t: BenchTarget, applicationName: string): ClientConfig {
  const c = credentials(t);
  return {
    host: t.host,
    port: t.port,
    database: t.database,
    user: c.user,
    password: c.password,
    ssl: t.sslmode === "disable" ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 15_000,
    application_name: applicationName,
    ...(proxyStream(t.host) && t.sslmode !== "disable" ? { stream: proxyStream(t.host) as ClientConfig["stream"], sslnegotiation: "direct" } : {}),
  };
}

export function benchSchemaOf(ws: Workspace, t: BenchTarget) {
  return t.kind === "learning" ? ws.benchSchema : quoteIdent(`pls_bench_${ws.wsId}`);
}

// A connection for the workload, positioned in the learner's bench schema.
export async function connectWorker(ws: Workspace, t: BenchTarget, tag: string, timeout = "30s"): Promise<pg.Client> {
  if (t.kind === "learning") {
    const c = newClient(`pls:${ws.wsId}:${tag}`);
    await c.connect();
    await c.query(`SET ROLE ${quoteIdent(ws.role)}; SET search_path = ${quoteIdent(ws.benchSchema)}; SET statement_timeout = '${timeout}'`);
    return c;
  }
  const c = new pg.Client(externalConfig(t, `pls:${ws.wsId}:${tag}`));
  c.on("error", () => {});
  await c.connect();
  await c.query(`SET search_path = ${benchSchemaOf(ws, t)}; SET statement_timeout = '${timeout}'`);
  return c;
}

// Monitoring queries (settings, checkpoints, table sizes) against the target, as the app — never as a learner.
export async function withMonitor<T>(t: BenchTarget, fn: (c: pg.ClientBase) => Promise<T>): Promise<T> {
  if (t.kind === "learning") return withApp((c) => fn(c));
  const c = new pg.Client(externalConfig(t, "pls:monitor"));
  c.on("error", () => {});
  await c.connect();
  try {
    await c.query("SET statement_timeout = '15s'; SET lock_timeout = '2s'");
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

export async function checkTarget(t: BenchTarget): Promise<void> {
  if (t.kind === "learning") return;
  const ok = await withMonitor(t, async (c) => (await c.query("SELECT to_regclass('public.pls_bench_target') IS NOT NULL AS ok")).rows[0].ok);
  if (!ok) throw new Error("bench.noMarker");
}

// Creates the learner's schema on an external target (the learning database's bench schema exists already).
export async function ensureSchema(ws: Workspace, t: BenchTarget) {
  if (t.kind === "learning") return;
  await checkTarget(t);
  await withMonitor(t, (c) => c.query(`CREATE SCHEMA IF NOT EXISTS ${benchSchemaOf(ws, t)}`));
}

// Workspace deletion: remove the learner's schemas on external targets too (best effort).
export async function dropExternalSchemas(ws: Workspace) {
  for (const t of listTargets().filter((x) => x.kind === "external")) {
    await withMonitor(t, (c) => c.query(`DROP SCHEMA IF EXISTS ${benchSchemaOf(ws, t)} CASCADE`)).catch(() => {});
  }
}
