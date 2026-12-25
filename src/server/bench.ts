import "server-only";
import type pg from "pg";
import { withApp } from "./db";
import { benchSchemaOf, checkTarget, connectWorker, ensureSchema, targetById, withMonitor, type BenchTarget } from "./benchTargets";
import type { Workspace } from "./workspace";
import { BUILTIN, evalExpr, mixLabel, parseScript, ScriptError, type BenchCommand } from "@/lib/benchscript";

// A pgbench-like load generator inside the app. Each client is one Postgres connection driven from this
// Node process; a client picks a script by weight, runs it, records the latency, and repeats until the time
// is up. It only ever touches the learner's own bench_<id> schema.
//
// Not pgbench: latencies include this process's own overhead, so compare runs with each other, not with pgbench.

export const BENCH_LIMITS = { maxClients: 32, maxSeconds: 600, maxScale: 100, maxConcurrentRuns: Number(process.env.MAX_BENCH_RUNS ?? 2) };
const HIST_MAX_MS = 200;

export type MixItem = { name: string; weight: number; body: string };
export type RunParams = {
  label: string;
  clients: number;
  seconds: number;
  mix: { name: string; weight: number }[];
  synchronousCommit: "on" | "off";
  targetId?: string;
};

export type LiveRun = {
  runId: number;
  wsId: string;
  params: RunParams & { scale: number };
  startedAt: number;
  sec: number;
  status: "running" | "done" | "failed" | "cancelled";
  error?: string;
  progress: { sec: number; tps: number; latAvg: number; latP95: number; failures: number }[];
  events: { sec: number; kind: string; detail?: string }[];
  cancel: boolean;
};

type InitState = { status: "running" | "done" | "failed"; scale: number; step: string; error?: string; startedAt: number; targetId: string };

const g = globalThis as unknown as { __plsRuns?: Map<string, LiveRun>; __plsInit?: Map<string, InitState> };
const runs = (g.__plsRuns ??= new Map());
const inits = (g.__plsInit ??= new Map());

export function liveRun(wsId: string) {
  return runs.get(wsId) ?? null;
}
export function initState(wsId: string) {
  return inits.get(wsId) ?? null;
}

const benchClient = (ws: Workspace, t: BenchTarget, tag: string, timeout = "30s") => connectWorker(ws, t, tag, timeout);

// ── initialization (pgbench -i, with server-side data generation) ──
export async function scaleOf(ws: Workspace, t: BenchTarget = targetById("learning")): Promise<number | null> {
  // The app role cannot read the learner's tables; pgbench_branches has one row per scale unit and is
  // analyzed by the initialization, so pg_class.reltuples is the scale.
  return withMonitor(t, async (c) => {
    const r = await c.query(
      `SELECT c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'pgbench_branches'
         AND EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)`,
      [benchSchemaOf(ws, t)],
    );
    const n = Number(r.rows[0]?.reltuples ?? 0);
    return n > 0 ? Math.round(n) : null;
  }).catch(() => null);
}

export function startInit(ws: Workspace, scale: number, targetId?: string) {
  const target = targetById(targetId);
  if (inits.get(ws.wsId)?.status === "running") throw new Error("bench.initRunning");
  if (runs.get(ws.wsId)?.status === "running") throw new Error("bench.runRunning");
  const s = Math.max(1, Math.min(BENCH_LIMITS.maxScale, Math.floor(scale)));
  const state: InitState = { status: "running", scale: s, step: "tables", startedAt: Date.now(), targetId: target.id };
  inits.set(ws.wsId, state);
  void (async () => {
    let c: pg.Client | null = null;
    try {
      await ensureSchema(ws, target);
      c = await benchClient(ws, target, "bench-init", "30min");
      await c.query(`DROP TABLE IF EXISTS pgbench_accounts, pgbench_branches, pgbench_tellers, pgbench_history`);
      await c.query(`CREATE TABLE pgbench_branches (bid int NOT NULL, bbalance int, filler char(88)) WITH (fillfactor = 100)`);
      await c.query(`CREATE TABLE pgbench_tellers (tid int NOT NULL, bid int, tbalance int, filler char(84)) WITH (fillfactor = 100)`);
      await c.query(`CREATE TABLE pgbench_accounts (aid int NOT NULL, bid int, abalance int, filler char(84)) WITH (fillfactor = 100)`);
      await c.query(`CREATE TABLE pgbench_history (tid int, bid int, aid int, delta int, mtime timestamp, filler char(22))`);
      state.step = "data";
      await c.query(`INSERT INTO pgbench_branches (bid, bbalance) SELECT bid, 0 FROM generate_series(1, $1::int) bid`, [s]);
      await c.query(`INSERT INTO pgbench_tellers (tid, bid, tbalance) SELECT tid, (tid - 1) / 10 + 1, 0 FROM generate_series(1, $1::int * 10) tid`, [s]);
      for (let b = 1; b <= s; b++) {
        state.step = `data ${b}/${s}`;
        await c.query(
          `INSERT INTO pgbench_accounts (aid, bid, abalance, filler) SELECT aid, (aid - 1) / 100000 + 1, 0, '' FROM generate_series(($1::int - 1) * 100000 + 1, $1::int * 100000) aid`,
          [b],
        );
      }
      state.step = "vacuum";
      await c.query(`VACUUM (ANALYZE) pgbench_branches, pgbench_tellers, pgbench_accounts, pgbench_history`);
      state.step = "keys";
      await c.query(`ALTER TABLE pgbench_branches ADD PRIMARY KEY (bid)`);
      await c.query(`ALTER TABLE pgbench_tellers ADD PRIMARY KEY (tid)`);
      await c.query(`ALTER TABLE pgbench_accounts ADD PRIMARY KEY (aid)`);
      state.status = "done";
      state.step = "done";
    } catch (e) {
      state.status = "failed";
      state.error = (e as Error).message;
    } finally {
      await c?.end().catch(() => {});
    }
  })();
  return state;
}

// ── scripts ──
export async function resolveMix(ws: Workspace, mix: { name: string; weight: number }[]): Promise<MixItem[]> {
  const user = await withApp((c) => c.query("SELECT name, body FROM pls_meta.bench_scripts WHERE ws_id = $1", [ws.wsId]));
  const userMap = new Map(user.rows.map((r) => [r.name as string, r.body as string]));
  const items: MixItem[] = [];
  for (const m of mix) {
    const w = Math.floor(Number(m.weight));
    if (!(w > 0)) continue;
    const body = BUILTIN[m.name]?.body ?? userMap.get(m.name);
    if (!body) throw new ScriptError(`Unknown script ${m.name}`);
    items.push({ name: m.name, weight: Math.min(w, 1000), body });
  }
  if (!items.length) throw new ScriptError("Choose at least one script with a weight above 0.");
  return items;
}

async function serverInfo(t: BenchTarget): Promise<Record<string, string>> {
  return withMonitor(t, async (c) => {
    const r = await c.query(
      `SELECT name, setting, unit FROM pg_settings WHERE name IN
       ('server_version', 'shared_buffers', 'max_connections', 'checkpoint_timeout', 'max_wal_size', 'work_mem', 'synchronous_commit', 'wal_level', 'effective_cache_size')`,
    );
    const out: Record<string, string> = {};
    for (const row of r.rows) {
      let v = row.setting as string;
      if (row.unit === "8kB") v = `${Math.round((Number(v) * 8) / 1024)}MB`;
      else if (row.unit === "kB") v = `${Math.round(Number(v) / 1024)}MB`;
      else if (row.unit) v = `${v}${row.unit}`;
      out[row.name] = v;
    }
    return out;
  });
}

async function checkpointCount(c: pg.ClientBase): Promise<number> {
  // PostgreSQL 17+: pg_stat_checkpointer; before that: pg_stat_bgwriter
  try {
    const r = await c.query("SELECT (num_timed + num_requested)::bigint AS n FROM pg_stat_checkpointer");
    return Number(r.rows[0].n);
  } catch {
    const r = await c.query("SELECT (checkpoints_timed + checkpoints_req)::bigint AS n FROM pg_stat_bgwriter");
    return Number(r.rows[0].n);
  }
}

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))];
}

export async function startRun(ws: Workspace, p: RunParams): Promise<LiveRun> {
  if (runs.get(ws.wsId)?.status === "running") throw new Error("bench.runRunning");
  if (inits.get(ws.wsId)?.status === "running") throw new Error("bench.initRunning");
  if ([...runs.values()].filter((r) => r.status === "running").length >= BENCH_LIMITS.maxConcurrentRuns) throw new Error("bench.busy");
  const target = targetById(p.targetId);
  await checkTarget(target);
  const scale = await scaleOf(ws, target);
  if (!scale) throw new Error("bench.noTables");
  const clients = Math.max(1, Math.min(BENCH_LIMITS.maxClients, Math.floor(p.clients)));
  const seconds = Math.max(5, Math.min(BENCH_LIMITS.maxSeconds, Math.floor(p.seconds)));
  const mix = await resolveMix(ws, p.mix);
  const parsed = mix.map((m) => ({ ...m, commands: parseScript(m.body) }));
  const totalWeight = parsed.reduce((a, m) => a + m.weight, 0);
  const params = { ...p, clients, seconds, scale, mix: parsed.map((m) => ({ name: m.name, weight: m.weight })), label: p.label?.trim() || mixLabel(parsed), targetId: target.id, targetLabel: target.label };
  const info = await serverInfo(target);
  const runId: number = await withApp(async (c) => {
    const r = await c.query("INSERT INTO pls_meta.bench_runs (ws_id, label, params, server_info) VALUES ($1, $2, $3, $4) RETURNING run_id", [ws.wsId, params.label, params, info]);
    return Number(r.rows[0].run_id);
  });
  const live: LiveRun = { runId, wsId: ws.wsId, params, startedAt: Date.now(), sec: 0, status: "running", progress: [], events: [], cancel: false };
  runs.set(ws.wsId, live);

  void (async () => {
    const conns: pg.Client[] = [];
    const hist = new Array(HIST_MAX_MS + 1).fill(0);
    let bucket: number[] = [];
    let failures = 0;
    let allLat: number[] = [];
    let total = 0;
    try {
      for (let i = 0; i < clients; i++) {
        const c = await benchClient(ws, target, `bench-${i + 1}`);
        if (p.synchronousCommit === "off") await c.query("SET synchronous_commit = off");
        conns.push(c);
      }
      const deadline = Date.now() + seconds * 1000;
      const pickScript = () => {
        let r = Math.random() * totalWeight;
        for (const m of parsed) if ((r -= m.weight) < 0) return m;
        return parsed[parsed.length - 1];
      };
      const runScript = async (c: pg.Client, clientId: number, commands: BenchCommand[]) => {
        const vars: Record<string, number> = { scale, client_id: clientId };
        for (const cmd of commands) {
          if (cmd.type === "set") vars[cmd.name] = evalExpr(cmd.expr, vars);
          else if (cmd.type === "sleep") await new Promise((r) => setTimeout(r, cmd.ms));
          else {
            const values = cmd.params.map((n) => {
              if (!(n in vars)) throw new ScriptError(`Undefined variable :${n}`);
              return vars[n];
            });
            // Named statements are prepared once per connection, like pgbench -M prepared.
            await c.query({ name: values.length || /^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(cmd.text) ? `s${hash(cmd.text)}` : undefined, text: cmd.text, values });
          }
        }
      };
      const worker = async (c: pg.Client, clientId: number) => {
        while (Date.now() < deadline && !live.cancel) {
          const s = pickScript();
          const t0 = performance.now();
          try {
            await runScript(c, clientId, s.commands);
            const ms = performance.now() - t0;
            bucket.push(ms);
            hist[Math.min(HIST_MAX_MS, Math.floor(ms))]++;
          } catch (e) {
            if (e instanceof ScriptError) throw e;
            failures++;
            await c.query("ROLLBACK").catch(() => {});
          }
        }
      };
      // One tick per second: aggregate the latencies of the last second, watch for checkpoints.
      let lastCp = await withMonitor(target, checkpointCount);
      const tick = setInterval(async () => {
        live.sec++;
        const lat = bucket;
        bucket = [];
        const f = failures;
        failures = 0;
        lat.sort((a, b) => a - b);
        total += lat.length;
        allLat = allLat.length < 200_000 ? allLat.concat(lat) : allLat;
        const row = {
          sec: live.sec,
          tps: lat.length,
          latAvg: lat.length ? Math.round((lat.reduce((a, b) => a + b, 0) / lat.length) * 100) / 100 : 0,
          latP95: Math.round(percentile(lat, 95) * 100) / 100,
          failures: f,
        };
        live.progress.push(row);
        try {
          await withApp(async (c) => {
            await c.query("INSERT INTO pls_meta.bench_progress (run_id, sec, tps, lat_avg_ms, lat_p95_ms, failures) VALUES ($1, $2, $3, $4, $5, $6)", [runId, row.sec, row.tps, row.latAvg, row.latP95, row.failures]);
            const cp = target.kind === "learning" ? await checkpointCount(c) : await withMonitor(target, checkpointCount);
            if (cp > lastCp) {
              live.events.push({ sec: row.sec, kind: "checkpoint" });
              await c.query("INSERT INTO pls_meta.bench_events (run_id, sec, kind) VALUES ($1, $2, 'checkpoint')", [runId, row.sec]);
            }
            lastCp = cp;
          });
        } catch {}
      }, 1000);
      try {
        await Promise.all(conns.map((c, i) => worker(c, i + 1)));
      } finally {
        clearInterval(tick);
      }
      allLat.sort((a, b) => a - b);
      const prog = live.progress.filter((x) => x.sec <= seconds);
      const tpsVals = prog.map((x) => x.tps);
      const mean = allLat.length ? allLat.reduce((a, b) => a + b, 0) / allLat.length : 0;
      const sd = allLat.length ? Math.sqrt(allLat.reduce((a, b) => a + (b - mean) ** 2, 0) / allLat.length) : 0;
      const summary = {
        transactions: total,
        tps: tpsVals.length ? Math.round((tpsVals.reduce((a, b) => a + b, 0) / tpsVals.length) * 10) / 10 : 0,
        latAvg: Math.round(mean * 100) / 100,
        latP95: Math.round(percentile(allLat, 95) * 100) / 100,
        latP99: Math.round(percentile(allLat, 99) * 100) / 100,
        latStddev: Math.round(sd * 100) / 100,
        failures: prog.reduce((a, x) => a + x.failures, 0),
        checkpoints: live.events.filter((e) => e.kind === "checkpoint").length,
      };
      live.status = live.cancel ? "cancelled" : "done";
      await withApp(async (c) => {
        await c.query("UPDATE pls_meta.bench_runs SET status = $2, summary = $3, finished_at = now() WHERE run_id = $1", [runId, live.status, summary]);
        const rows = hist.map((n, b) => [b, n]).filter(([, n]) => n > 0);
        if (rows.length)
          await c.query("INSERT INTO pls_meta.bench_latency (run_id, bucket, n) SELECT $1, b, n FROM unnest($2::int[], $3::bigint[]) AS x(b, n)", [runId, rows.map((r) => r[0]), rows.map((r) => r[1])]);
      });
    } catch (e) {
      live.status = "failed";
      live.error = (e as Error).message;
      await withApp((c) => c.query("UPDATE pls_meta.bench_runs SET status = 'failed', summary = $2, finished_at = now() WHERE run_id = $1", [runId, { error: live.error }])).catch(() => {});
    } finally {
      await Promise.all(conns.map((c) => c.end().catch(() => {})));
    }
  })();
  return live;
}

function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function cancelRun(wsId: string) {
  const r = runs.get(wsId);
  if (r && r.status === "running") r.cancel = true;
}
