import { handle } from "@/server/api";
import { BENCH_LIMITS, cancelRun, initState, liveRun, scaleOf, startInit, startRun } from "@/server/bench";
import { listTargets, targetById } from "@/server/benchTargets";
import { withApp } from "@/server/db";
import { getViewer } from "@/server/viewer";
import { HttpError, requireWorkspace } from "@/server/workspace";
import { BUILTIN, parseScript, ScriptError } from "@/lib/benchscript";

export const dynamic = "force-dynamic";

// Overview: tables, scripts, past runs and what is running now.
export async function GET(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const target = targetById(new URL(req.url).searchParams.get("target") ?? undefined);
    const [scale, scripts, list] = await Promise.all([
      scaleOf(ws, target).catch(() => null),
      withApp((c) => c.query("SELECT script_id, name, kind, body FROM pls_meta.bench_scripts WHERE ws_id = $1 ORDER BY name", [ws.wsId])),
      withApp((c) =>
        c.query(
          "SELECT run_id, label, params, server_info, status, summary, started_at, finished_at FROM pls_meta.bench_runs WHERE ws_id = $1 ORDER BY run_id DESC LIMIT 50",
          [ws.wsId],
        ),
      ),
    ]);
    const live = liveRun(ws.wsId);
    return {
      ok: true,
      limits: BENCH_LIMITS,
      targets: listTargets().map((t) => ({ id: t.id, label: t.label, kind: t.kind, host: t.kind === "external" ? t.host : null })),
      target: target.id,
      scale,
      init: initState(ws.wsId),
      builtin: Object.entries(BUILTIN).map(([name, s]) => ({ name, kind: s.kind, body: s.body, builtin: true })),
      scripts: scripts.rows.map((r) => ({ id: Number(r.script_id), name: r.name, kind: r.kind, body: r.body, builtin: false })),
      runs: list.rows.map((r) => ({
        runId: Number(r.run_id),
        label: r.label,
        params: r.params,
        serverInfo: r.server_info,
        status: r.status,
        summary: r.summary,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      })),
      live: live ? { runId: live.runId, status: live.status, sec: live.sec, seconds: live.params.seconds, error: live.error } : null,
    };
  });
}

type Body =
  | { action: "init"; scale: number; targetId?: string }
  | { action: "run"; label: string; clients: number; seconds: number; mix: { name: string; weight: number }[]; synchronousCommit: "on" | "off"; targetId?: string }
  | { action: "cancel" }
  | { action: "saveScript"; name: string; kind: "write" | "read"; body: string }
  | { action: "deleteScript"; id: number }
  | { action: "deleteRun"; runId: number };

export async function POST(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const b = (await req.json()) as Body;
    try {
      switch (b.action) {
        case "init":
          return { ok: true, init: startInit(ws, Number(b.scale), b.targetId) };
        case "run": {
          const r = await startRun(ws, {
            label: String(b.label ?? ""),
            clients: Number(b.clients),
            seconds: Number(b.seconds),
            mix: Array.isArray(b.mix) ? b.mix.map((m) => ({ name: String(m.name), weight: Number(m.weight) })) : [],
            synchronousCommit: b.synchronousCommit === "off" ? "off" : "on",
            targetId: typeof b.targetId === "string" ? b.targetId : undefined,
          });
          return { ok: true, runId: r.runId };
        }
        case "cancel":
          cancelRun(ws.wsId);
          return { ok: true };
        case "saveScript": {
          const name = String(b.name ?? "").trim();
          if (!/^[A-Za-z][\w-]{0,39}$/.test(name) || name in BUILTIN) throw new HttpError(400, "bench.badName");
          const body = String(b.body ?? "");
          if (body.length > 20_000) throw new HttpError(400, "bench.tooLong");
          parseScript(body); // validate
          await withApp((c) =>
            c.query(
              `INSERT INTO pls_meta.bench_scripts (ws_id, name, kind, body) VALUES ($1, $2, $3, $4)
               ON CONFLICT (ws_id, name) DO UPDATE SET kind = EXCLUDED.kind, body = EXCLUDED.body`,
              [ws.wsId, name, b.kind === "read" ? "read" : "write", body],
            ),
          );
          return { ok: true };
        }
        case "deleteScript":
          await withApp((c) => c.query("DELETE FROM pls_meta.bench_scripts WHERE ws_id = $1 AND script_id = $2", [ws.wsId, Number(b.id)]));
          return { ok: true };
        case "deleteRun":
          if (liveRun(ws.wsId)?.runId === Number(b.runId) && liveRun(ws.wsId)?.status === "running") throw new HttpError(409, "bench.runRunning");
          await withApp((c) => c.query("DELETE FROM pls_meta.bench_runs WHERE ws_id = $1 AND run_id = $2", [ws.wsId, Number(b.runId)]));
          return { ok: true };
        default:
          throw new HttpError(400, "bad_request");
      }
    } catch (e) {
      if (e instanceof ScriptError) return { ok: false, error: e.message };
      if (e instanceof HttpError) throw e;
      const msg = (e as Error).message;
      if (msg.startsWith("bench.")) return { ok: false, error: msg };
      throw e;
    }
  });
}
