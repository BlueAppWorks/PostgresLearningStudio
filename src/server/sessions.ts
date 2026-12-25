import "server-only";
import type pg from "pg";
import { newClient, quoteIdent } from "./db";
import { LIMITS } from "@/lib/sqltext";

// One editor pane = one Postgres session. The connection is held by the server between requests,
// so BEGIN in one request and COMMIT in a later one work like psql, and two panes can block each other.
//
// Requires a single App Runtime instance (sessions live in this process's memory).

export const PANES = ["a", "b", "c"] as const;
export type PaneId = (typeof PANES)[number];
export type TxStatus = "idle" | "in_transaction" | "in_error" | "unknown";

export type PaneSession = {
  key: string;
  wsId: string;
  pane: PaneId;
  client: pg.Client;
  pid: number;
  status: TxStatus;
  busy: boolean;
  lastUsed: number;
  notices: string[];
  // psql emulation state of this session
  psql: {
    expanded: "on" | "off" | "auto";
    timing: boolean;
    nullStr: string;
    vars: Record<string, string>;
    lastSql: string | null; // the query buffer for \g / \watch
    lastError: (Error & Record<string, unknown>) | null; // for \errverbose
  };
  tags: string[]; // CommandComplete tags of the current statement ("CREATE TABLE", "INSERT 0 3")
};

const MAX_PER_WORKSPACE = PANES.length;
const MAX_TOTAL = Number(process.env.MAX_SESSIONS ?? 30);
const IDLE_MS = 5 * 60_000;

const g = globalThis as unknown as { __plsSessions?: Map<string, PaneSession>; __plsReaper?: NodeJS.Timeout };
const sessions = (g.__plsSessions ??= new Map());

if (!g.__plsReaper) {
  g.__plsReaper = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) if (!s.busy && now - s.lastUsed > IDLE_MS) void closeSession(s.wsId, s.pane);
  }, 30_000);
  g.__plsReaper.unref?.();
}

export class SessionLimitError extends Error {}

export function isPane(v: unknown): v is PaneId {
  return typeof v === "string" && (PANES as readonly string[]).includes(v);
}

export async function getSession(wsId: string, pane: PaneId): Promise<PaneSession> {
  const key = `${wsId}:${pane}`;
  const hit = sessions.get(key);
  if (hit) return hit;
  if (sessions.size >= MAX_TOTAL) throw new SessionLimitError("session.limitTotal");
  if ([...sessions.values()].filter((s) => s.wsId === wsId).length >= MAX_PER_WORKSPACE) throw new SessionLimitError("session.limitWorkspace");

  const role = quoteIdent(`ws_${wsId}`);
  const client = newClient(`pls:${wsId}:${pane}`);
  const s: PaneSession = {
    key, wsId, pane, client, pid: 0, status: "idle", busy: false, lastUsed: Date.now(), notices: [], tags: [],
    psql: { expanded: "off", timing: false, nullStr: "", vars: {}, lastSql: null, lastError: null },
  };
  const conn = (client as unknown as { connection: { on: (e: string, f: (m: { status?: string; text?: string }) => void) => void } }).connection;
  // ReadyForQuery carries the transaction status: I = idle, T = in a transaction block, E = failed transaction.
  conn.on("readyForQuery", (m) => {
    s.status = m.status === "I" ? "idle" : m.status === "T" ? "in_transaction" : m.status === "E" ? "in_error" : "unknown";
  });
  // node-pg keeps only the first word of the tag; psql prints all of it.
  conn.on("commandComplete", (m) => {
    if (m.text) s.tags.push(m.text);
  });
  client.on("notice", (n) => s.notices.push(`${n.severity ?? "NOTICE"}: ${n.message}`));
  client.on("error", () => {
    sessions.delete(key);
  });
  client.on("end", () => {
    if (sessions.get(key) === s) sessions.delete(key);
  });
  await client.connect();
  await client.query(
    `SET ROLE ${role}; SET search_path = ${role}; SET statement_timeout = '${LIMITS.statementTimeout}'; SET idle_in_transaction_session_timeout = '10min'`,
  );
  const who = (await client.query("SELECT pg_backend_pid() AS pid, current_database() AS db, current_user AS usr, session_user AS login")).rows[0];
  s.pid = who.pid;
  // psql sets a few variables on connect
  s.psql.vars = { DBNAME: who.db, USER: who.usr, LOGIN_ROLE: who.login, PORT: String(process.env.PGPORT ?? 5432) };
  sessions.set(key, s);
  return s;
}

export function peekSession(wsId: string, pane: PaneId) {
  return sessions.get(`${wsId}:${pane}`) ?? null;
}

export function listSessions(wsId: string) {
  return [...sessions.values()].filter((s) => s.wsId === wsId);
}

export async function closeSession(wsId: string, pane: PaneId) {
  const s = sessions.get(`${wsId}:${pane}`);
  if (!s) return;
  sessions.delete(s.key);
  await s.client.end().catch(() => {});
}

export async function closeAllSessions(wsId: string) {
  await Promise.all(listSessions(wsId).map((s) => closeSession(wsId, s.pane)));
}
