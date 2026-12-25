import { handle } from "@/server/api";
import { liveRun } from "@/server/bench";
import { withApp } from "@/server/db";
import { getViewer } from "@/server/viewer";
import { requireWorkspace } from "@/server/workspace";

export const dynamic = "force-dynamic";

// Time series, latency histogram and events of the chosen runs (?ids=1,2,3). The running one comes from memory.
export async function GET(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const ids = (new URL(req.url).searchParams.get("ids") ?? "")
      .split(",")
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 6);
    if (!ids.length) return { ok: true, runs: [] };
    const live = liveRun(ws.wsId);
    const data = await withApp(async (c) => {
      const runs = await c.query("SELECT run_id, label, params, server_info, status, summary FROM pls_meta.bench_runs WHERE ws_id = $1 AND run_id = ANY ($2)", [ws.wsId, ids]);
      const prog = await c.query("SELECT run_id, sec, tps::float8 AS tps, lat_avg_ms::float8 AS lat, lat_p95_ms::float8 AS p95 FROM pls_meta.bench_progress WHERE run_id = ANY ($1) ORDER BY run_id, sec", [ids]);
      const hist = await c.query("SELECT run_id, bucket, n::float8 AS n FROM pls_meta.bench_latency WHERE run_id = ANY ($1) ORDER BY run_id, bucket", [ids]);
      const ev = await c.query("SELECT run_id, sec, kind FROM pls_meta.bench_events WHERE run_id = ANY ($1) ORDER BY run_id, sec", [ids]);
      return { runs: runs.rows, prog: prog.rows, hist: hist.rows, ev: ev.rows };
    });
    return {
      ok: true,
      runs: ids
        .map((id) => {
          const r = data.runs.find((x) => Number(x.run_id) === id);
          if (!r) return null;
          const isLive = live && live.runId === id && live.status === "running";
          return {
            runId: id,
            label: r.label,
            params: r.params,
            serverInfo: r.server_info,
            status: isLive ? "running" : r.status,
            summary: r.summary,
            progress: isLive
              ? live.progress.map((p: { sec: number; tps: number; latAvg: number; latP95: number }) => ({ sec: p.sec, tps: p.tps, lat: p.latAvg, p95: p.latP95 }))
              : data.prog.filter((p) => Number(p.run_id) === id).map((p) => ({ sec: p.sec, tps: p.tps, lat: p.lat, p95: p.p95 })),
            histogram: data.hist.filter((h) => Number(h.run_id) === id).map((h) => [h.bucket, h.n]),
            events: isLive ? live.events : data.ev.filter((e) => Number(e.run_id) === id).map((e) => ({ sec: e.sec, kind: e.kind })),
          };
        })
        .filter(Boolean),
    };
  });
}
