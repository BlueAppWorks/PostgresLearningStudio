import "server-only";
import type { PoolClient } from "pg";
import { quoteIdent, withApp } from "./db";
import { HttpError, type Workspace } from "./workspace";
import type { SchemaInfo, TablePreview } from "@/lib/types";

// The object browser of the editor: the schemas the learner's role may use (USAGE), their relations, and a
// preview of one table. Everything is checked against the workspace role, so the browser never shows more than
// the learner's own SQL could reach.

const SCHEMAS_SQL = `
SELECT n.nspname AS name,
       (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm'))::int AS relations
FROM pg_namespace n
WHERE has_schema_privilege($1, n.oid, 'USAGE')
  AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
ORDER BY n.nspname`;

export async function listSchemas(c: PoolClient, ws: Workspace): Promise<SchemaInfo[]> {
  const r = await c.query(SCHEMAS_SQL, [ws.role]);
  return r.rows.map((x) => ({
    name: x.name,
    relations: x.relations,
    own: x.name === ws.schema ? "workspace" : x.name === ws.benchSchema ? "bench" : undefined,
  }));
}

/** Throws 404 unless the workspace role may use the schema. */
export async function requireSchema(c: PoolClient, ws: Workspace, schema: string) {
  const r = await c.query("SELECT has_schema_privilege($1, n.oid, 'USAGE') AS ok FROM pg_namespace n WHERE n.nspname = $2", [ws.role, schema]);
  if (!r.rows[0]?.ok || schema.startsWith("pg_") || schema === "information_schema") throw new HttpError(404, "no_schema");
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

function cell(x: unknown): string | null {
  if (x === null || x === undefined) return null;
  if (x instanceof Date) return x.toISOString().replace("T", " ").replace(/\.000Z$|Z$/, "");
  if (Buffer.isBuffer(x)) return `\\x${x.subarray(0, 32).toString("hex")}${x.length > 32 ? "…" : ""}`;
  if (typeof x === "object") {
    const o = x as { toPostgres?: () => string };
    return typeof o.toPostgres === "function" ? o.toPostgres() : JSON.stringify(x);
  }
  const s = String(x);
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

const PREVIEW_ROWS = 20;

/** The first rows of a table or view, read as the workspace role in a read-only transaction. */
export async function previewTable(ws: Workspace, schema: string, table: string): Promise<TablePreview> {
  return withApp(async (c) => {
    await requireSchema(c, ws, schema);
    const meta = await c.query(
      `SELECT c.relkind, c.reltuples::bigint AS est FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm')`,
      [schema, table],
    );
    if (!meta.rows[0]) throw new HttpError(404, "no_table");
    const est = Number(meta.rows[0].est);
    await c.query("BEGIN READ ONLY");
    try {
      // a learner's lock (LOCK TABLE, VACUUM FULL, an open ALTER) must not freeze the preview: give up quickly
      await c.query(`SET LOCAL ROLE ${quoteIdent(ws.role)}; SET LOCAL statement_timeout = '3s'; SET LOCAL lock_timeout = '1s'`);
      const r = await c.query({ text: `SELECT * FROM ${ident(schema)}.${ident(table)} LIMIT ${PREVIEW_ROWS + 1}`, rowMode: "array" });
      const rows = (r.rows as unknown[][]).slice(0, PREVIEW_ROWS).map((row) => row.map(cell));
      return { ok: true, schema, table, columns: r.fields.map((f) => f.name), rows, more: r.rows.length > PREVIEW_ROWS, estimate: est >= 0 ? est : null };
    } catch (e) {
      const err = e as { code?: string; message: string };
      const reason = err.code === "42501" ? "denied" : err.code === "55P03" ? "locked" : err.code === "57014" ? "timeout" : "error";
      return { ok: false, schema, table, columns: [], rows: [], more: false, estimate: est >= 0 ? est : null, error: reason, detail: err.message };
    } finally {
      await c.query("ROLLBACK").catch(() => {});
    }
  });
}
