import "server-only";
import type pg from "pg";
import { newClient, quoteIdent, withApp } from "./db";
import type { Workspace } from "./workspace";
import { FIX_TICK, SCENARIOS, TICKS, TICK_SEC, TRIGGER_TICK, type Recording, type ScenarioId, type Session, type Tick } from "@/insights/defs";

// Insights recorder: really causes a performance problem in the learner's workspace and samples the
// statistics views — pg_stat_activity every second, the rest every 10 seconds — for 5 minutes.
// Only this workspace's sessions (application_name 'pls:<ws>:...') and tables are shown, except database-wide
// counters (pg_stat_database, checkpoints, WAL, pg_stat_io), which include everyone's activity.

const MAX_RUNS = Number(process.env.MAX_INSIGHT_RUNS ?? 1);
const CACHE_MAX_MB = Number(process.env.CACHE_SCENARIO_MAX_MB ?? 1024);

type Snap = {
  at: number;
  db: { xact: number; read: number; hit: number; tempFiles: number; tempBytes: number };
  ckpt: { req: number; timed: number };
  wal: { bytes: number; full: number } | null;
  io: { reads: number; hits: number; evictions: number } | null;
  tables: Record<string, { live: number; dead: number; seqScan: number; seqRead: number; idxScan: number; vacuums: number; heapRead: number }>;
};
type Sample = { at: number; sessions: (Session & { xminAge: number | null })[] };

type Ctx = {
  ws: Workspace;
  rec: Recording;
  stop: boolean;
  fixed: boolean;
  tick: number;
  txCount: number;
  workers: pg.Client[];
  extra: pg.Client[];
  culprit: pg.Client | null;
  culpritPid: number | null;
  texts: Record<string, string>; // outputs of VACUUM VERBOSE / EXPLAIN ANALYZE for the views
  samples: Sample[];
  lastSample?: Sample | null;
  base: Snap | null;
  prev: Snap | null;
  tempPerTick: number[];
};

type ServerScenario = {
  prepare: (c: pg.Client, ctx: Ctx, step: (s: string) => void) => Promise<void>;
  clients: number;
  sessionSql?: string; // run once on each worker connection
  tx: (c: pg.Client, k: number, ctx: Ctx) => Promise<void>; // one transaction of worker k
  trigger?: (ctx: Ctx) => Promise<void>;
  fix: (ctx: Ctx) => Promise<void>;
  autoFixAt?: number;
  periodic?: (ctx: Ctx) => Promise<void>; // every 3 ticks
  signals: (ctx: Ctx, cur: Snap, prev: Snap, tick: Partial<Tick>) => Record<string, boolean>;
  focus: (ctx: Ctx, cur: Snap, tick: Partial<Tick>) => Tick["focus"];
};

const rnd = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmtBytes = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} kB` : `${Math.round(b)} B`);
const si = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${Math.round(n / 1e3)} k` : Math.round(n).toLocaleString("en-US"));

async function wsClient(ctx: Ctx, tag: string, timeout = "6min") {
  const c = newClient(`pls:${ctx.ws.wsId}:${tag}`);
  await c.connect();
  c.on("error", () => {});
  await c.query(`SET ROLE ${quoteIdent(ctx.ws.role)}; SET search_path = ${quoteIdent(ctx.ws.schema)}; SET statement_timeout = '${timeout}'; SET idle_in_transaction_session_timeout = '6min'`);
  return c;
}

async function terminateCulprit(ctx: Ctx) {
  if (ctx.culpritPid) await withApp((c) => c.query("SELECT pg_terminate_backend($1)", [ctx.culpritPid])).catch(() => {});
  ctx.culprit = null;
}

function blockingTree(sessions: Session[]): [string, string][] {
  const blocked = sessions.filter((s) => s.blockedBy.length);
  if (!blocked.length) return [];
  const blockers = new Set(blocked.flatMap((s) => s.blockedBy));
  const roots = sessions.filter((s) => blockers.has(s.pid) && !s.blockedBy.length);
  const fmt = (s: Session) => `${s.pid}  ${s.state === "active" ? `${s.wet ?? "CPU"}:${s.we ?? ""}` : s.state}  ${s.age !== null ? `${Math.round(s.age)}s` : ""}  ${s.q}`;
  const lines: [string, string][] = [];
  for (const r of roots) {
    lines.push(["root", fmt(r)]);
    const kids = sessions.filter((s) => s.blockedBy.includes(r.pid));
    kids.slice(0, 4).forEach((k, i) => lines.push(["", `${i === Math.min(kids.length, 4) - 1 && kids.length <= 4 ? "└─" : "├─"} ${fmt(k)}`]));
    if (kids.length > 4) lines.push(["", `└─ +${kids.length - 4}`]);
    const second = sessions.filter((s) => s.blockedBy.length && !s.blockedBy.includes(r.pid) && s.blockedBy.some((b) => kids.some((k) => k.pid === b)));
    if (second.length) lines.push(["", `    └─ +${second.length} (Lock:tuple)`]);
  }
  return lines;
}

const tableBars = (cur: Snap, f: (t: Snap["tables"][string]) => number, label: (v: number) => string, sub: (t: Snap["tables"][string]) => string, hl: string) => {
  const items = Object.entries(cur.tables)
    .map(([name, t]) => [name, f(t), label(f(t)), sub(t), name === hl] as [string, number, string, string, boolean])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  return { kind: "bars" as const, items };
};

const SERVER: Record<ScenarioId, ServerScenario> = {
  // ── row lock contention
  lock: {
    clients: 8,
    autoFixAt: 20,
    prepare: async (c) => {
      await c.query(`DROP TABLE IF EXISTS ins_accounts;
        CREATE TABLE ins_accounts (id int PRIMARY KEY, balance int NOT NULL);
        INSERT INTO ins_accounts SELECT i, 1000 FROM generate_series(1, 1000) i;`);
    },
    tx: async (c) => {
      await c.query({ name: "lock_tx", text: "UPDATE ins_accounts SET balance = balance + $1 WHERE id = $2", values: [rnd(-500, 500), rnd(1, 50)] });
    },
    trigger: async (ctx) => {
      const c = await wsClient(ctx, "culprit");
      ctx.culprit = c;
      ctx.culpritPid = (await c.query("SELECT pg_backend_pid() AS p")).rows[0].p;
      await c.query("BEGIN");
      await c.query("UPDATE ins_accounts SET balance = balance - 500 WHERE id = 42");
      // ...and nothing more: idle in transaction
    },
    fix: terminateCulprit,
    signals: (ctx, cur, prev, t) => {
      const s = t.sessions ?? [];
      // a few short lock waits are normal with 8 writers on 50 rows; a pile-up is not
      const waiters = s.filter((x) => x.wet === "Lock").length >= 3;
      return { waiters, idleTx: s.some((x) => x.state.startsWith("idle in transaction") && (x.age ?? 0) > 20), notGranted: waiters };
    },
    focus: (ctx, cur, t) => {
      // same threshold as the "waiters" signal: momentary waits between writers are not a blocking tree
      const lines = (t.sessions ?? []).filter((x) => x.wet === "Lock").length >= 3 ? blockingTree(t.sessions ?? []) : [];
      return { kind: "tree", lines: lines.length ? lines : [["", ctx.fixed ? "@ins.tree.done" : "@ins.tree.none"]] };
    },
  },

  // ── VACUUM does not work (old snapshot)
  idle: {
    clients: 4,
    prepare: async (c) => {
      await c.query(`DROP TABLE IF EXISTS ins_orders;
        CREATE TABLE ins_orders (id int PRIMARY KEY, status int NOT NULL, total int NOT NULL) WITH (autovacuum_enabled = off);
        INSERT INTO ins_orders SELECT i, 0, (random() * 10000)::int FROM generate_series(1, 20000) i;`);
      // VACUUM cannot run inside the implicit transaction of a multi-statement query: send it on its own.
      await c.query("VACUUM ANALYZE ins_orders");
    },
    tx: async (c) => {
      await c.query({ name: "idle_tx", text: "UPDATE ins_orders SET status = status + 1 WHERE id = $1", values: [rnd(1, 20000)] });
    },
    trigger: async (ctx) => {
      const c = await wsClient(ctx, "culprit");
      ctx.culprit = c;
      ctx.culpritPid = (await c.query("SELECT pg_backend_pid() AS p")).rows[0].p;
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await c.query("SELECT sum(total) FROM ins_orders");
    },
    fix: terminateCulprit,
    // Plays the role of autovacuum on a fixed rhythm, and keeps its VERBOSE output for the view.
    periodic: async (ctx) => {
      const c = ctx.extra[0];
      if (!c) return;
      const lines: string[] = [];
      const h = (n: { message?: string; severity?: string }) => lines.push(`${n.severity ?? "INFO"}:  ${n.message}`);
      c.on("notice", h);
      await c.query("VACUUM (VERBOSE) ins_orders").catch((e) => lines.push(`ERROR:  ${(e as Error).message}`));
      c.removeListener("notice", h);
      ctx.texts["VACUUM VERBOSE"] = lines.join("\n");
    },
    signals: (ctx, cur, prev, t) => {
      const m = (ctx.texts["VACUUM VERBOSE"] ?? "").match(/(\d+) are dead but not yet removable/);
      // a few rows updated during the VACUUM itself are always "not yet removable"; thousands are the symptom
      const notRemovable = !!m && Number(m[1]) > 2000;
      const dead = cur.tables["ins_orders"]?.dead ?? 0;
      const xminOld = (ctx.lastSample?.sessions ?? []).some((s) => (s.xminAge ?? 0) > 1000);
      return { notRemovable, deadStuck: notRemovable && dead >= (prev.tables["ins_orders"]?.dead ?? 0), xminOld };
    },
    focus: (ctx, cur) => tableBars(cur, (t) => t.dead, si, (t) => `vacuum_count ${t.vacuums}`, "ins_orders"),
  },

  // ── does not fit in the cache
  cache: {
    clients: 9, // 6 lookups + 3 report
    prepare: async (c, ctx, step) => {
      const sb = await c.query("SELECT setting::bigint * 8192 AS b FROM pg_settings WHERE name = 'shared_buffers'");
      const target = Math.min(CACHE_MAX_MB * 1e6, Math.max(64e6, Number(sb.rows[0].b) * 1.5));
      const rows = Math.round(target / 520);
      ctx.rec.notes.push(`shared_buffers = ${fmtBytes(Number(sb.rows[0].b))}; ins_events ≈ ${fmtBytes(target)} (${si(rows)} rows)${target >= CACHE_MAX_MB * 1e6 ? " — capped by CACHE_SCENARIO_MAX_MB" : ""}`);
      await c.query(`DROP TABLE IF EXISTS ins_hot; CREATE TABLE ins_hot (id int PRIMARY KEY, v text NOT NULL);
        INSERT INTO ins_hot SELECT i, md5(i::text) FROM generate_series(1, 50000) i;`);
      const have = await c.query("SELECT count(*)::bigint AS n FROM pg_class WHERE relname = 'ins_events' AND relnamespace = current_schema()::regnamespace");
      const size = Number(have.rows[0].n) ? Number((await c.query("SELECT pg_relation_size('ins_events') AS s")).rows[0].s) : 0;
      if (Math.abs(size - target) > target * 0.3) {
        await c.query("DROP TABLE IF EXISTS ins_events; CREATE TABLE ins_events (id bigint PRIMARY KEY, ts timestamptz NOT NULL, payload text NOT NULL)");
        const chunk = 100_000;
        for (let s = 0; s < rows; s += chunk) {
          step(`ins_events ${Math.round((s / rows) * 100)}%`);
          await c.query("INSERT INTO ins_events SELECT g, now() - g * interval '1 second', repeat(md5(g::text), 14) FROM generate_series($1::bigint + 1, $2::bigint) g", [s, Math.min(rows, s + chunk)]);
        }
      }
      step("analyze");
      await c.query("ANALYZE ins_hot; ANALYZE ins_events; SELECT count(*) FROM ins_hot;");
      (ctx as Ctx & { eventRows?: number }).eventRows = rows;
    },
    tx: async (c, k, ctx) => {
      if (k < 6) {
        await c.query({ name: "hot", text: "SELECT v FROM ins_hot WHERE id = $1", values: [rnd(1, 50000)] });
        return;
      }
      if (ctx.tick < TRIGGER_TICK || ctx.fixed) {
        await sleep(200);
        return;
      }
      const n = (ctx as Ctx & { eventRows?: number }).eventRows ?? 1_000_000;
      const ids = Array.from({ length: 300 }, () => rnd(1, n));
      await c.query({ name: "report", text: "SELECT count(*), max(ts) FROM ins_events WHERE id = ANY ($1::bigint[])", values: [ids] });
    },
    fix: async () => {},
    signals: (ctx, cur, prev, t) => {
      const ev = (cur.tables["ins_events"]?.heapRead ?? 0) - (prev.tables["ins_events"]?.heapRead ?? 0);
      const reads = cur.io && prev.io ? cur.io.reads - prev.io.reads : 0;
      const ev2 = cur.io && prev.io ? cur.io.evictions - prev.io.evictions : 0;
      return { hitDrop: (t.kpi?.hit ?? 100) < 97, bigReads: ev > 1000, evictions: reads > 1000 && ev2 > reads * 0.3 };
    },
    focus: (ctx, cur) => {
      const base = ctx.base!;
      return {
        kind: "bars",
        items: Object.entries(cur.tables)
          .map(([name, x]) => {
            const v = x.heapRead - (base.tables[name]?.heapRead ?? 0);
            return [name, v, si(v), "heap_blks_read", name === "ins_events"] as [string, number, string, string, boolean];
          })
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3),
      };
    },
  },

  // ── sorts spill to disk
  temp: {
    clients: 6, // 2 OLTP + 4 report
    prepare: async (c) => {
      await c.query(`DROP TABLE IF EXISTS ins_sales, ins_sku;
        CREATE TABLE ins_sales (customer_id int NOT NULL, sku int NOT NULL, total int NOT NULL);
        INSERT INTO ins_sales SELECT (random() * 100000)::int, (random() * 5000)::int, (random() * 10000)::int FROM generate_series(1, 300000);
        CREATE TABLE ins_sku (sku int PRIMARY KEY, price int NOT NULL);
        INSERT INTO ins_sku SELECT i, i FROM generate_series(1, 5000) i;
        ANALYZE ins_sales; ANALYZE ins_sku;`);
    },
    tx: async (c, k, ctx) => {
      if (k < 2) {
        await c.query({ name: "sku", text: "SELECT price FROM ins_sku WHERE sku = $1", values: [rnd(1, 5000)] });
        return;
      }
      if (ctx.tick < TRIGGER_TICK) {
        await sleep(200);
        return;
      }
      const want = ctx.fixed ? "64MB" : "64kB";
      const cc = c as pg.Client & { _wm?: string };
      if (cc._wm !== want) {
        await c.query(`SET work_mem = '${want}'`);
        cc._wm = want;
      }
      await c.query("SELECT customer_id, sum(total) AS s, rank() OVER (ORDER BY sum(total) DESC) FROM ins_sales GROUP BY 1 LIMIT 10");
    },
    fix: async () => {},
    periodic: async (ctx) => {
      const c = ctx.extra[0];
      if (!c || ctx.tick < TRIGGER_TICK) return;
      await c.query(`SET work_mem = '${ctx.fixed ? "64MB" : "64kB"}'`);
      const r = await c.query("EXPLAIN (ANALYZE, BUFFERS) SELECT customer_id, sum(total) FROM ins_sales GROUP BY 1 ORDER BY 2 DESC LIMIT 10").catch(() => null);
      if (r) ctx.texts["EXPLAIN ANALYZE"] = `-- work_mem = ${ctx.fixed ? "64MB" : "64kB"}\n${r.rows.map((x) => x["QUERY PLAN"]).join("\n")}`;
    },
    signals: (ctx, cur, prev) => {
      const grow = cur.db.tempBytes - prev.db.tempBytes > 0;
      return { tempGrow: grow, tempStmt: grow, externalSort: /external|Disk:|Batches: [2-9]/.test(ctx.texts["EXPLAIN ANALYZE"] ?? "") && !ctx.fixed };
    },
    focus: (ctx) => {
      const per: number[] = [];
      ctx.tempPerTick.forEach((b, i) => (per[Math.floor(i / 6)] = (per[Math.floor(i / 6)] ?? 0) + b));
      return { kind: "bars", items: per.map((b, m) => [`${m}:00–`, b, fmtBytes(b), "", m === per.length - 1] as [string, number, string, string, boolean]) };
    },
  },

  // ── missing index
  seq: {
    clients: 8, // 2 OLTP + 6 history lookups
    // Without parallel query each lookup is one plain Seq Scan on the CPU, as in the lesson's story
    // (parallel workers would split seq_tup_read and add IPC waits).
    sessionSql: "SET max_parallel_workers_per_gather = 0",
    prepare: async (c) => {
      await c.query(`DROP TABLE IF EXISTS ins_orders2;
        CREATE TABLE ins_orders2 (id int PRIMARY KEY, customer_id int NOT NULL, total int NOT NULL, created_at timestamptz NOT NULL);
        INSERT INTO ins_orders2 SELECT i, (random() * 20000)::int, (random() * 10000)::int, now() - i * interval '1 minute' FROM generate_series(1, 400000) i;
        ANALYZE ins_orders2; SELECT count(*) FROM ins_orders2;`);
    },
    tx: async (c, k, ctx) => {
      if (k < 2 || ctx.tick < TRIGGER_TICK) {
        await c.query({ name: "pk", text: "SELECT total FROM ins_orders2 WHERE id = $1", values: [rnd(1, 400000)] });
        if (k >= 2) await sleep(50);
        return;
      }
      await c.query({ name: "hist", text: "SELECT id, total, created_at FROM ins_orders2 WHERE customer_id = $1", values: [rnd(1, 20000)] });
    },
    fix: async (ctx) => {
      const c = ctx.extra[0];
      if (c) await c.query("CREATE INDEX CONCURRENTLY IF NOT EXISTS ins_orders2_customer_idx ON ins_orders2 (customer_id)");
    },
    signals: (ctx, cur, prev, t) => {
      const a = cur.tables["ins_orders2"];
      const b = prev.tables["ins_orders2"];
      const scans = a && b ? a.seqScan - b.seqScan : 0;
      const rows = a && b ? a.seqRead - b.seqRead : 0;
      const full = scans > 0 && rows / scans > (a?.live ?? 1) * 0.8;
      return { fullScans: full, cpuHigh: full && (t.aas?.cpu ?? 0) > 1 && (t.kpi?.hit ?? 0) > 99 };
    },
    focus: (ctx, cur) => ({
      kind: "bars",
      items: Object.entries(cur.tables)
        .map(([name, x]) => {
          const per = x.seqScan ? x.seqRead / x.seqScan : 0;
          return [name, per, `${si(per)} rows / scan`, `seq_scan ${x.seqScan.toLocaleString("en-US")} · idx_scan ${x.idxScan.toLocaleString("en-US")} · n_live_tup ${si(x.live)}`, name === "ins_orders2"] as [string, number, string, string, boolean];
        })
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3),
    }),
  },

  // ── checkpoint storm
  ckpt: {
    clients: 4,
    prepare: async (c) => {
      await c.query(`DROP TABLE IF EXISTS ins_load, ins_load_unlogged;
        CREATE TABLE ins_load (id bigint, payload text);
        CREATE UNLOGGED TABLE ins_load_unlogged (id bigint, payload text);`);
    },
    tx: async (c, k, ctx) => {
      if (ctx.tick < TRIGGER_TICK) {
        await sleep(300);
        return;
      }
      const table = ctx.fixed ? "ins_load_unlogged" : "ins_load";
      await c.query(`INSERT INTO ${table} SELECT g, repeat(md5(g::text), 6) FROM generate_series(1, 2000) g`);
      await sleep(15);
    },
    fix: async () => {},
    // keeps the disk usage bounded; the WAL has been written already
    periodic: async (ctx) => {
      const c = ctx.extra[0];
      if (c) await c.query("TRUNCATE ins_load, ins_load_unlogged").catch(() => {});
    },
    signals: (ctx, cur, prev) => ({
      requested: cur.ckpt.req > prev.ckpt.req || (ctx.base ? cur.ckpt.req - ctx.base.ckpt.req > 0 && !ctx.fixed && ctx.tick >= TRIGGER_TICK : false),
      walFast: !!(cur.wal && prev.wal && cur.wal.bytes - prev.wal.bytes > 50e6),
      buffersFull: !!(cur.wal && prev.wal && cur.wal.full > prev.wal.full),
    }),
    focus: (ctx, cur) => {
      const b = ctx.base!;
      const req = cur.ckpt.req - b.ckpt.req;
      const timed = cur.ckpt.timed - b.ckpt.timed;
      return {
        kind: "bars",
        max: Math.max(4, req, timed),
        items: [
          ["num_requested", req, String(req), "WAL reached max_wal_size", true],
          ["num_timed", timed, String(timed), "checkpoint_timeout", false],
        ],
      };
    },
  },
};

// ── sampling ──
async function sampleActivity(ctx: Ctx): Promise<Sample> {
  const r = await withApp((c) =>
    c.query(
      `SELECT pid, application_name AS app, state, wait_event_type AS wet, wait_event AS we,
              extract(epoch FROM now() - coalesce(xact_start, query_start))::float8 AS age,
              left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS q, pg_blocking_pids(pid) AS blocked_by, age(backend_xmin) AS xmin_age
       FROM pg_stat_activity
       WHERE application_name LIKE $1 AND pid <> pg_backend_pid() AND backend_type = 'client backend'
       ORDER BY pid`,
      [`pls:${ctx.ws.wsId}:%`],
    ),
  );
  return {
    at: Date.now(),
    sessions: r.rows.map((x) => ({
      pid: x.pid,
      app: String(x.app).split(":").slice(2).join(":"),
      state: x.state ?? "",
      wet: x.wet,
      we: x.we,
      age: x.state === "idle" ? null : x.age,
      q: x.q ?? "",
      blockedBy: (x.blocked_by ?? []).map(Number),
      xminAge: x.xmin_age === null ? null : Number(x.xmin_age),
    })),
  };
}

async function snapshot(ctx: Ctx): Promise<Snap> {
  return withApp(async (c) => {
    const db = (await c.query("SELECT xact_commit + xact_rollback AS x, blks_read, blks_hit, temp_files, temp_bytes FROM pg_stat_database WHERE datname = current_database()")).rows[0];
    let ckpt = { req: 0, timed: 0 };
    try {
      const k = (await c.query("SELECT num_requested AS r, num_timed AS t FROM pg_stat_checkpointer")).rows[0];
      ckpt = { req: Number(k.r), timed: Number(k.t) };
    } catch {
      const k = (await c.query("SELECT checkpoints_req AS r, checkpoints_timed AS t FROM pg_stat_bgwriter").catch(() => ({ rows: [{ r: 0, t: 0 }] }))).rows[0];
      ckpt = { req: Number(k.r), timed: Number(k.t) };
    }
    const wal = await c.query("SELECT wal_bytes, wal_buffers_full FROM pg_stat_wal").then((r) => ({ bytes: Number(r.rows[0].wal_bytes), full: Number(r.rows[0].wal_buffers_full) })).catch(() => null);
    const io = await c
      .query("SELECT sum(reads)::float8 AS r, sum(hits)::float8 AS h, sum(evictions)::float8 AS e FROM pg_stat_io WHERE backend_type = 'client backend' AND object = 'relation' AND context = 'normal'")
      .then((r) => ({ reads: Number(r.rows[0].r ?? 0), hits: Number(r.rows[0].h ?? 0), evictions: Number(r.rows[0].e ?? 0) }))
      .catch(() => null);
    const t = await c.query(
      `SELECT s.relname, s.n_live_tup, s.n_dead_tup, s.seq_scan, s.seq_tup_read, coalesce(s.idx_scan, 0) AS idx_scan, s.vacuum_count + s.autovacuum_count AS vac, coalesce(io.heap_blks_read, 0) AS hr
       FROM pg_stat_user_tables s JOIN pg_statio_user_tables io USING (relid) WHERE s.schemaname = $1`,
      [ctx.ws.schema],
    );
    const tables: Snap["tables"] = {};
    for (const r of t.rows)
      tables[r.relname] = { live: Number(r.n_live_tup), dead: Number(r.n_dead_tup), seqScan: Number(r.seq_scan), seqRead: Number(r.seq_tup_read), idxScan: Number(r.idx_scan), vacuums: Number(r.vac), heapRead: Number(r.hr) };
    return {
      at: Date.now(),
      db: { xact: Number(db.x), read: Number(db.blks_read), hit: Number(db.blks_hit), tempFiles: Number(db.temp_files), tempBytes: Number(db.temp_bytes) },
      ckpt,
      wal,
      io,
      tables,
    };
  });
}

function fillSql(sql: string, ws: Workspace) {
  return sql.replaceAll("{schema}", ws.schema).replaceAll("{ws}", ws.wsId).replaceAll("{role}", ws.role);
}

// a value as psql would print it (intervals come back from node-pg as objects)
function cell(x: unknown): string {
  if (x === null || x === undefined) return "";
  if (x instanceof Date) return x.toISOString().slice(11, 19);
  if (typeof x === "object") {
    const o = x as { toPostgres?: () => string };
    return typeof o.toPostgres === "function" ? o.toPostgres() : JSON.stringify(x);
  }
  return String(x);
}

const CLASS: Record<string, keyof Tick["aas"]> = { Lock: "lock", LWLock: "lwlock", IO: "io" };

async function buildTick(ctx: Ctx, def: ServerScenario, i: number, cur: Snap, prev: Snap): Promise<Tick> {
  const samples = ctx.samples.splice(0);
  ctx.lastSample = samples.at(-1) ?? null; // signals look at it after the buffer is emptied
  const aas = { cpu: 0, lock: 0, lwlock: 0, io: 0, other: 0 };
  const waits: Record<string, number> = {};
  for (const s of samples)
    for (const x of s.sessions) {
      if (x.state !== "active") continue;
      const cls = x.wet ? (CLASS[x.wet] ?? "other") : "cpu";
      aas[cls] += 1 / samples.length;
      const key = `${x.wet ?? "CPU"}:${x.we ?? "—"}`;
      waits[key] = (waits[key] ?? 0) + 1 / samples.length;
    }
  const last = samples.at(-1)?.sessions ?? [];
  const sessions: Session[] = last.map(({ xminAge: _x, ...s }) => s);
  const dRead = cur.db.read - prev.db.read;
  const dHit = cur.db.hit - prev.db.hit;
  ctx.tempPerTick.push(cur.db.tempBytes - prev.db.tempBytes);
  const own = Object.entries(cur.tables).sort((a, b) => b[1].dead - a[1].dead)[0];
  const base = ctx.base!;
  const tick: Partial<Tick> = {
    i,
    at: new Date(cur.at).toISOString(),
    aas,
    waits,
    sessions,
    kpi: {
      active: Object.values(aas).reduce((a, b) => a + b, 0),
      hit: dRead + dHit > 0 ? (100 * dHit) / (dRead + dHit) : null,
      tps: ctx.txCount / TICK_SEC,
      oldestXact: Math.max(0, ...last.filter((s) => s.state !== "idle").map((s) => s.age ?? 0)),
      dead: own ? own[1].dead : 0,
      deadRel: own ? own[0] : "",
      temp: cur.db.tempBytes - base.db.tempBytes,
      tempFiles: cur.db.tempFiles - base.db.tempFiles,
      req: cur.ckpt.req - base.ckpt.req,
      timed: cur.ckpt.timed - base.ckpt.timed,
    },
  };
  ctx.txCount = 0;
  const scen = SCENARIOS.find((s) => s.id === ctx.rec.scenario)!;
  const views: Tick["views"] = [];
  for (const v of scen.views) {
    const sql = fillSql(v.sql, ctx.ws);
    if (v.name === "VACUUM VERBOSE" || v.name === "EXPLAIN ANALYZE") {
      views.push({ name: v.name, sql, columns: [], rows: [], text: ctx.texts[v.name] ?? "" });
      continue;
    }
    try {
      const r = await withApp((c) => c.query({ text: sql, rowMode: "array" }));
      views.push({ name: v.name, sql, columns: r.fields.map((f) => f.name), rows: r.rows.map((row: unknown[]) => row.map(cell)) });
    } catch (e) {
      views.push({ name: v.name, sql, columns: [], rows: [], error: (e as Error).message });
    }
  }
  tick.views = views;
  tick.signals = def.signals(ctx, cur, prev, tick);
  tick.focus = def.focus(ctx, cur, tick);
  return tick as Tick;
}

// ── recordings (one per workspace, kept in memory) ──
const g = globalThis as unknown as { __plsInsights?: Map<string, Ctx> };
const runs: Map<string, Ctx> = (g.__plsInsights ??= new Map<string, Ctx>());

export function getRecording(wsId: string): Recording | null {
  return runs.get(wsId)?.rec ?? null;
}

export async function startRecording(ws: Workspace, scenario: ScenarioId): Promise<Recording> {
  const cur = runs.get(ws.wsId);
  if (cur && (cur.rec.status === "preparing" || cur.rec.status === "recording")) throw new Error("insights.running");
  if ([...runs.values()].filter((c) => c.rec.status === "preparing" || c.rec.status === "recording").length >= MAX_RUNS) throw new Error("insights.busy");
  const def = SERVER[scenario];
  if (!def) throw new Error("bad scenario");
  const ctx: Ctx = {
    ws,
    rec: { scenario, status: "preparing", step: "", startedAt: null, fixAt: null, fixBy: null, ticks: [], notes: [] },
    stop: false,
    fixed: false,
    tick: 0,
    txCount: 0,
    workers: [],
    extra: [],
    culprit: null,
    culpritPid: null,
    texts: {},
    samples: [],
    base: null,
    prev: null,
    tempPerTick: [],
  };
  runs.set(ws.wsId, ctx);
  void run(ctx, def);
  return ctx.rec;
}

export async function fixRecording(wsId: string, by: "you" | "auto" = "you") {
  const ctx = runs.get(wsId);
  if (!ctx || ctx.rec.status !== "recording" || ctx.fixed) return;
  ctx.fixed = true;
  ctx.rec.fixAt = ctx.tick;
  ctx.rec.fixBy = by;
  await SERVER[ctx.rec.scenario].fix(ctx).catch((e) => ctx.rec.notes.push(`fix: ${(e as Error).message}`));
}

export function stopRecording(wsId: string) {
  const ctx = runs.get(wsId);
  if (ctx) ctx.stop = true;
}

async function run(ctx: Ctx, def: ServerScenario) {
  const all: pg.Client[] = [];
  let sampler: NodeJS.Timeout | null = null;
  try {
    ctx.rec.step = "setup";
    const setup = await wsClient(ctx, "ins-setup", "30min");
    all.push(setup);
    await def.prepare(setup, ctx, (s) => (ctx.rec.step = s));
    await setup.end();
    ctx.rec.step = "connect";
    for (let k = 0; k < def.clients; k++) {
      const c = await wsClient(ctx, `ins-${k + 1}`);
      if (def.sessionSql) await c.query(def.sessionSql);
      all.push(c);
      ctx.workers.push(c);
    }
    const job = await wsClient(ctx, "ins-job", "6min");
    all.push(job);
    ctx.extra.push(job);

    ctx.base = await snapshot(ctx);
    ctx.prev = ctx.base;
    ctx.rec.status = "recording";
    ctx.rec.startedAt = new Date().toISOString();
    ctx.rec.step = "";

    sampler = setInterval(() => {
      sampleActivity(ctx).then((s) => ctx.samples.push(s)).catch(() => {});
    }, 1000);

    const loops = ctx.workers.map(async (c, k) => {
      while (!ctx.stop && ctx.tick < TICKS) {
        try {
          await def.tx(c, k, ctx);
          ctx.txCount++;
        } catch {
          await sleep(100);
        }
      }
    });

    const t0 = Date.now();
    for (let i = 0; i < TICKS && !ctx.stop; i++) {
      ctx.tick = i;
      if (i === TRIGGER_TICK && def.trigger) await def.trigger(ctx).catch((e) => ctx.rec.notes.push(`trigger: ${(e as Error).message}`));
      // The fix is part of the scenario: it runs at a fixed time, like everything else in the script.
      if (i === (def.autoFixAt ?? FIX_TICK) && !ctx.fixed) await fixRecording(ctx.ws.wsId, "auto");
      if (def.periodic && i % 3 === 0) await def.periodic(ctx).catch(() => {});
      const wait = t0 + (i + 1) * TICK_SEC * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      const cur = await snapshot(ctx);
      const tick = await buildTick(ctx, def, i, cur, ctx.prev!);
      ctx.rec.ticks.push(tick);
      ctx.prev = cur;
    }
    ctx.tick = TICKS;
    ctx.stop = true;
    ctx.rec.status = ctx.rec.ticks.length >= TICKS ? "done" : "stopped";
    await Promise.race([Promise.all(loops), sleep(3000)]);
  } catch (e) {
    ctx.rec.status = "failed";
    ctx.rec.error = (e as Error).message;
  } finally {
    ctx.stop = true;
    if (sampler) clearInterval(sampler);
    await terminateCulprit(ctx);
    // End every backend of this recording, including ones still waiting for a lock.
    await withApp((c) => c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name LIKE $1", [`pls:${ctx.ws.wsId}:ins-%`])).catch(() => {});
    await Promise.all(all.map((c) => c.end().catch(() => {})));
  }
}
