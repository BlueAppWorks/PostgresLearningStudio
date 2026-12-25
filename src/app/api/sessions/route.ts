import { handle } from "@/server/api";
import { withApp } from "@/server/db";
import { closeSession, isPane, listSessions, peekSession } from "@/server/sessions";
import { getViewer } from "@/server/viewer";
import { HttpError, requireWorkspace } from "@/server/workspace";
import type { SessionInfo } from "@/lib/types";

export const dynamic = "force-dynamic";

// What each pane's session is doing right now: transaction id, state, wait event, locks, who blocks it.
export async function GET() {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const mine = listSessions(ws.wsId);
    if (!mine.length) return { ok: true, sessions: [] };
    const pids = mine.map((s) => s.pid);
    const rows = await withApp(async (c) => {
      const act = await c.query(
        `SELECT a.pid, a.state, a.backend_xid::text AS xid,
                CASE WHEN a.wait_event IS NULL THEN NULL ELSE a.wait_event_type || ':' || a.wait_event END AS wait,
                pg_blocking_pids(a.pid) AS blocked_by, left(a.query, 200) AS query
         FROM pg_stat_activity a WHERE a.pid = ANY ($1)`,
        [pids],
      );
      const locks = await c.query(
        `SELECT l.pid, l.locktype, l.mode, l.granted, c.relname
         FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
         WHERE l.pid = ANY ($1) AND NOT (l.locktype = 'relation' AND c.relnamespace = 'pg_catalog'::regnamespace)
           AND l.locktype <> 'virtualxid'
         ORDER BY l.granted DESC, c.relname NULLS LAST`,
        [pids],
      );
      return { act: act.rows, locks: locks.rows };
    });
    const sessions: SessionInfo[] = mine.map((s) => {
      const a = rows.act.find((r) => r.pid === s.pid);
      return {
        pane: s.pane,
        pid: s.pid,
        txStatus: s.status,
        busy: s.busy,
        xid: a?.xid ?? null,
        state: a?.state ?? null,
        waitEvent: a?.wait ?? null,
        blockedBy: (a?.blocked_by ?? []).map(Number),
        locks: rows.locks.filter((l) => l.pid === s.pid).map((l) => ({ relation: l.relname, mode: l.mode, granted: l.granted, locktype: l.locktype })),
        query: a?.query ?? null,
      };
    });
    return { ok: true, sessions };
  });
}

// { pane, action: "close" | "cancel" }
export async function POST(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const body = (await req.json()) as { pane?: unknown; action?: unknown };
    if (!isPane(body.pane)) throw new HttpError(400, "bad_request");
    if (body.action === "close") {
      await closeSession(ws.wsId, body.pane);
      return { ok: true };
    }
    if (body.action === "cancel") {
      const s = peekSession(ws.wsId, body.pane);
      if (s) await withApp((c) => c.query("SELECT pg_cancel_backend($1)", [s.pid]));
      return { ok: true };
    }
    throw new HttpError(400, "bad_request");
  });
}
