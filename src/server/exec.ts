import "server-only";
import Cursor from "pg-cursor";
import { withApp } from "./db";
import { snapshot, tableStats } from "./catalog";
import { closeSession, getSession, type PaneId, type PaneSession, SessionLimitError } from "./sessions";
import { interpolate, runMeta, tokenize } from "./psql";
import type { Workspace } from "./workspace";
import { analyze, guard, LIMITS, returnsRows, type Statement } from "@/lib/sqltext";
import type { RunResponse, StatementResult } from "@/lib/types";

function display(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return `\\x${v.subarray(0, 32).toString("hex")}${v.length > 32 ? "…" : ""}`;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

type PgError = Error & { code?: string; position?: string };

const NUMERIC_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700]);

async function runOne(client: import("pg").Client, s: Statement): Promise<Omit<StatementResult, "sql" | "line" | "analysis" | "notices" | "ms">> {
  if (returnsRows(s)) {
    // Read at most maxRows + 1 rows through a cursor; the rest never leaves the server.
    const cursor = client.query(new Cursor(s.text, [], { rowMode: "array" }));
    try {
      const rows = (await cursor.read(LIMITS.maxRows + 1)) as unknown[][];
      const fields = (cursor as unknown as { _result?: { fields?: { name: string; dataTypeID: number }[] } })._result?.fields ?? [];
      return {
        command: "SELECT",
        rowCount: rows.length > LIMITS.maxRows ? null : rows.length,
        columns: fields.map((f) => f.name),
        numeric: fields.map((f) => NUMERIC_OIDS.has(f.dataTypeID)),
        rows: rows.slice(0, LIMITS.maxRows).map((r) => r.map(display)),
        truncated: rows.length > LIMITS.maxRows,
      };
    } finally {
      await cursor.close().catch(() => {});
    }
  }
  const res = await client.query({ text: s.text, rowMode: "array" });
  const r = Array.isArray(res) ? res[res.length - 1] : res;
  const rows = (r.rows ?? []) as unknown[][];
  return {
    command: r.command ?? null,
    rowCount: r.rowCount ?? null,
    columns: (r.fields ?? []).map((f: { name: string }) => f.name),
    numeric: (r.fields ?? []).map((f: { dataTypeID: number }) => NUMERIC_OIDS.has(f.dataTypeID)),
    rows: rows.slice(0, LIMITS.maxRows).map((row) => row.map(display)),
    truncated: rows.length > LIMITS.maxRows,
  };
}

export async function runInPane(ws: Workspace, pane: PaneId, sql: string, lang: "en" | "ja" = "en"): Promise<RunResponse> {
  const { statements, issues } = guard(sql);
  if (issues.length) return { ok: false, pane, pid: null, txStatus: "unknown", results: [], issues };

  let session: PaneSession;
  try {
    session = await getSession(ws.wsId, pane);
  } catch (e) {
    if (e instanceof SessionLimitError) return { ok: false, pane, pid: null, txStatus: "unknown", results: [], error: e.message };
    throw e;
  }
  if (session.busy) return { ok: false, pane, pid: session.pid, txStatus: session.status, results: [], error: "session.busy" };

  // Statistics before the run, for the "how many rows did this touch" part of the table animation.
  const statsBefore = await withApp((c) => tableStats(c, ws.schema)).catch(() => undefined);

  session.busy = true;
  session.lastUsed = Date.now();
  const results: StatementResult[] = [];
  let closeAfter = false;
  let searchPath: string[] | undefined;
  const display = () => ({ expanded: session.psql.expanded, timing: session.psql.timing, nullStr: session.psql.nullStr });

  // Runs one SQL statement and records it as the query buffer (\g, \watch) and the last error (\errverbose).
  const execSql = async (text: string, line: number, opts: { expandedOnce?: boolean } = {}): Promise<StatementResult> => {
    session.notices = [];
    session.tags = [];
    const st: Statement = { text, code: text, line };
    const analysis = analyze({ ...st, code: guard(text).statements[0]?.code ?? text });
    const txBefore = session.status;
    const started = performance.now();
    // Variables are expanded after the first check, so check the final text again.
    const issue = guard(text).issues.find((i) => i.key !== "guard.lines");
    if (issue)
      return { sql: text, line, analysis, command: null, rowCount: null, columns: [], rows: [], truncated: false, txBefore, display: display(), ms: 0, notices: [], error: issue.key };
    session.psql.lastSql = text;
    try {
      const out = await runOne(session.client, { ...st, code: guard(text).statements[0]?.code ?? text });
      const result: StatementResult = {
        sql: text, line, analysis, ...out, tag: session.tags[session.tags.length - 1] ?? out.command,
        ms: Math.round((performance.now() - started) * 10) / 10, notices: session.notices, txBefore, display: display(), expandedOnce: opts.expandedOnce,
      };
      if (analysis.kind === "explain" && out.columns[0] === "QUERY PLAN" && typeof out.rows[0]?.[0] === "string" && /^\s*\[/.test(out.rows[0][0] as string)) {
        try {
          result.plan = JSON.parse(out.rows[0][0] as string);
        } catch {}
      }
      // Flush this statement's table statistics before the next statement runs. Otherwise a later VACUUM
      // reports first and the pending DELETE/UPDATE counts land on top of it (n_dead_tup looks wrong).
      if (session.status === "idle" && (analysis.kind === "insert" || analysis.kind === "update" || analysis.kind === "delete" || analysis.kind === "truncate"))
        await session.client.query("SELECT pg_stat_force_next_flush()").catch(() => {});
      return result;
    } catch (e) {
      const err = e as PgError;
      session.psql.lastError = err as unknown as PaneSession["psql"]["lastError"];
      return {
        sql: text, line, analysis, command: null, rowCount: null, columns: [], rows: [], truncated: false, txBefore, display: display(),
        ms: Math.round((performance.now() - started) * 10) / 10, notices: session.notices, error: err.message, errorCode: err.code,
      };
    }
  };

  // \gset: a one-row result becomes psql variables
  const gset = (r: StatementResult, prefix: string) => {
    if (r.error) return;
    if (r.rows.length !== 1) {
      r.error = r.rows.length ? "more than one row returned for \\gset" : "no rows returned for \\gset";
      return;
    }
    r.columns.forEach((c, i) => {
      const v = r.rows[0][i];
      if (v === null) delete session.psql.vars[prefix + c];
      else session.psql.vars[prefix + c] = String(v);
    });
  };

  try {
    // One statement at a time, like psql: each runs in its own transaction unless the learner wrote BEGIN.
    for (const s of statements) {
      if (s.meta) {
        const txBefore = session.status;
        const started = performance.now();
        const m = await runMeta(s.text, { session, lang, database: process.env.PGDATABASE ?? "pls" });
        if (m.rerun) {
          // \g, \gx, \gset, \watch on the query buffer
          const r = await execSql(m.rerun.sql, s.line, { expandedOnce: m.rerun.expanded });
          if (m.rerun.gset !== null && m.rerun.gset !== undefined) gset(r, m.rerun.gset);
          if (m.watch && !r.error) r.watch = { seconds: m.watch, sql: `${m.rerun.sql} \\watch ${m.watch}` };
          results.push(r);
          if (r.error) break;
          continue;
        }
        results.push({
          sql: s.text, line: s.line, analysis: analyze(s), command: null, rowCount: null, columns: m.blocks?.[0]?.columns ?? [], rows: m.blocks?.[0]?.rows ?? [],
          numeric: m.blocks?.[0]?.numeric, truncated: false, ms: Math.round((performance.now() - started) * 10) / 10, notices: [], txBefore, display: display(),
          blocks: m.blocks, messages: m.messages, hidden: m.hidden, error: m.error,
        });
        if (m.closeSession) {
          closeAfter = true;
          break;
        }
        if (m.reconnect) {
          // psql's \c opens a new connection: the old session (and any open transaction) ends.
          session.busy = false;
          await closeSession(ws.wsId, pane);
          session = await getSession(ws.wsId, pane);
          session.busy = true;
        }
        if (m.error) break;
        continue;
      }

      const text = interpolate(s.text, session.psql.vars, session.client);
      const term = s.terminator ? tokenize(s.terminator.replace(/^\\/, "")) : [];
      const tcmd = term[0]?.toLowerCase();
      const r = await execSql(text, s.line, { expandedOnce: tcmd === "gx" });
      if (tcmd === "gset") gset(r, term[1] ?? "");
      if (tcmd === "watch" && !r.error) {
        const sec = Math.max(1, Math.min(60, Number(term.find((a, i) => i > 0 && /^\d+(\.\d+)?$/.test(a)) ?? 2)));
        r.watch = { seconds: sec, sql: `${s.text} \\watch ${sec}` };
      }
      results.push(r);
      if (r.error) break; // stop at the first error, like psql with ON_ERROR_STOP
      // Any other meta-command used as a terminator ("SELECT 1 \x") runs after the query.
      if (tcmd && !["g", "gx", "gset", "watch"].includes(tcmd)) {
        const m = await runMeta(s.terminator!, { session, lang, database: process.env.PGDATABASE ?? "pls" });
        results.push({
          sql: s.terminator!, line: s.line, analysis: { kind: "meta", command: `\\${tcmd}` }, command: null, rowCount: null, columns: [], rows: [], truncated: false,
          ms: 0, notices: [], display: display(), blocks: m.blocks, messages: m.messages, hidden: m.hidden, error: m.error,
        });
      }
    }
    // Statistics are flushed by the backend when it goes idle, at most once a second. Ask for an immediate flush
    // so n_dead_tup etc. reflect this run (PostgreSQL 15+; ignored where not available).
    if (session.status === "idle") await session.client.query("SELECT pg_stat_force_next_flush()").catch(() => {});
    // the schemas this session sees by name: the object browser opens them
    if (!closeAfter && session.status !== "in_error")
      searchPath = await session.client.query("SELECT current_schemas(false)::text[] AS s").then((r) => r.rows[0].s as string[]).catch(() => undefined);
  } finally {
    session.busy = false;
    session.lastUsed = Date.now();
  }
  if (closeAfter) {
    await closeSession(ws.wsId, pane);
    session.status = "unknown";
  }

  const after = await withApp(async (c) => ({ catalog: await snapshot(c, ws.schema), stats: await tableStats(c, ws.schema) })).catch(() => null);
  const failed = results.find((r) => r.error);
  return {
    ok: !failed,
    pane,
    pid: session.pid,
    txStatus: session.status,
    results,
    error: failed?.error,
    catalog: after?.catalog,
    stats: after?.stats,
    statsBefore,
    searchPath,
  };
}
