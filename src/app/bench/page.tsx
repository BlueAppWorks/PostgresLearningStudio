"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LineChart, type Series } from "@/components/LineChart";
import { api, useStudio } from "@/components/StudioContext";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";

// Categorical slots in fixed order, validated with the dataviz palette checker (all pairs, light surface).
// A run keeps its slot while it stays selected: color follows the run, not its position.
const COLORS = ["#2a62b8", "#29B5E8", "#F2A33A", "#CB2F5F"];
const LETTERS = ["A", "B", "C", "D"];

type Summary = { tps: number; latAvg: number; latP95: number; latP99: number; latStddev: number; failures: number; checkpoints: number; transactions: number; error?: string };
type RunRow = {
  runId: number;
  label: string;
  params: { clients: number; seconds: number; scale: number; synchronousCommit: string; mix: { name: string; weight: number }[] };
  serverInfo: Record<string, string>;
  status: string;
  summary: Summary | null;
  startedAt: string;
};
type Script = { id?: number; name: string; kind: "write" | "read"; body: string; builtin: boolean };
type Overview = {
  ok: boolean;
  limits: { maxClients: number; maxSeconds: number; maxScale: number };
  scale: number | null;
  targets: { id: string; label: string; kind: "learning" | "external"; host: string | null }[];
  target: string;
  init: { status: string; scale: number; step: string; error?: string } | null;
  builtin: Script[];
  scripts: Script[];
  runs: RunRow[];
  live: { runId: number; status: string; sec: number; seconds: number; error?: string } | null;
};
type RunData = {
  runId: number;
  label: string;
  status: string;
  params: RunRow["params"];
  serverInfo: Record<string, string>;
  summary: Summary | null;
  progress: { sec: number; tps: number; lat: number; p95: number }[];
  histogram: [number, number][];
  events: { sec: number; kind: string }[];
};

export default function BenchPage() {
  return (
    <WorkspaceGate>
      <Bench />
    </WorkspaceGate>
  );
}

function Bench() {
  const { t } = useLang();
  const { generation } = useStudio();
  const [tab, setTab] = useState<"compare" | "runs" | "scripts">("compare");
  const [ov, setOv] = useState<Overview | null>(null);
  const [slots, setSlots] = useState<(number | null)[]>([null, null, null, null]);
  const [data, setData] = useState<RunData[]>([]);
  const [showNew, setShowNew] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const [targetId, setTargetId] = useState("learning");
  const targetRef = useRef("learning");
  targetRef.current = targetId;
  const load = useCallback(async () => {
    const r = await api<Overview>(`/api/bench?target=${encodeURIComponent(targetRef.current)}`);
    if (r.ok) setOv(r);
    return r;
  }, []);
  useEffect(() => {
    void load().then((r) => {
      // Preselect the latest runs
      if (r.ok && r.runs.length) setSlots((s) => (s.some((x) => x !== null) ? s : [...r.runs.slice(0, 2).map((x) => x.runId), null, null, null].slice(0, 4)));
    });
  }, [load, generation]);

  const busy = ov?.live?.status === "running" || ov?.init?.status === "running";
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(load, 1500);
    return () => clearInterval(id);
  }, [busy, load]);

  const selected = slots.filter((x): x is number => x !== null);
  const selKey = selected.join(",");
  const liveSelected = ov?.live?.status === "running" && selected.includes(ov.live.runId);
  useEffect(() => {
    if (!selKey) {
      setData([]);
      return;
    }
    const fetchData = () => api<{ ok: boolean; runs: RunData[] }>(`/api/bench/runs?ids=${selKey}`).then((r) => r.ok && setData(r.runs));
    void fetchData();
    if (!liveSelected) return;
    const id = setInterval(fetchData, 1000);
    return () => clearInterval(id);
  }, [selKey, liveSelected, ov?.live?.status]);

  const toggle = (runId: number) =>
    setSlots((s) => {
      const i = s.indexOf(runId);
      if (i >= 0) return s.map((x) => (x === runId ? null : x));
      const free = s.indexOf(null);
      if (free < 0) return s;
      const next = [...s];
      next[free] = runId;
      return next;
    });

  const post = async (body: unknown) => {
    const r = await api<{ ok: boolean; error?: string; runId?: number }>("/api/bench", { method: "POST", json: body });
    setMsg(r.ok ? null : t(r.error ?? "error"));
    await load();
    return r;
  };

  const startRun = async (body: unknown) => {
    const r = await post({ action: "run", ...(body as object) });
    if (r.ok && r.runId) {
      setShowNew(false);
      setTab("compare");
      setSlots((s) => {
        if (s.includes(r.runId!)) return s;
        const free = s.indexOf(null);
        const next = [...s];
        next[free >= 0 ? free : 3] = r.runId!;
        return next;
      });
    }
  };

  const latest = ov?.runs[0];
  return (
    <div className="bench">
      <div className="bench-top">
        <b className="bench-title">{t("bench.title")}</b>
        <div className="bench-tabs">
          {(["compare", "runs", "scripts"] as const).map((k) => (
            <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {t(`bench.tab.${k}`)}
            </button>
          ))}
        </div>
        <div className="sp" />
        {ov?.live?.status === "running" ? (
          <>
            <span className="live-dot" /> <span>{t("bench.running", { sec: ov.live.sec, total: ov.live.seconds })}</span>
            <button className="bench-btn ghost" onClick={() => post({ action: "cancel" })}>
              {t("bench.cancel")}
            </button>
          </>
        ) : (
          latest && (
            <span className="bench-params">
              scale {latest.params.scale} · {latest.params.clients} clients · {latest.params.seconds} s
            </span>
          )
        )}
        <button className="bench-btn" onClick={() => setShowNew(true)} disabled={ov?.live?.status === "running"}>
          {t("bench.newRun")}
        </button>
      </div>
      <div className="bench-note">{t("bench.disclaimer")}</div>
      {msg && <div className="bench-msg err">{msg}</div>}
      {ov && tab === "compare" && <Compare ov={ov} slots={slots} data={data} toggle={toggle} />}
      {ov && tab === "runs" && <Runs ov={ov} slots={slots} toggle={toggle} onDelete={(id) => post({ action: "deleteRun", runId: id }).then(() => setSlots((s) => s.map((x) => (x === id ? null : x))))} />}
      {ov && tab === "scripts" && <Scripts ov={ov} post={post} />}
      {ov && showNew && <NewRun ov={ov} onClose={() => setShowNew(false)} targetId={targetId} onTarget={(id) => (setTargetId(id), (targetRef.current = id), void load())} onInit={(scale) => post({ action: "init", scale, targetId })} onStart={(b) => startRun({ ...(b as object), targetId })} />}
    </div>
  );
}

function mixText(mix: { name: string; weight: number }[]) {
  return mix.map((m) => `${m.name}@${m.weight}`).join(" ");
}

function Compare({ ov, slots, data, toggle }: { ov: Overview; slots: (number | null)[]; data: RunData[]; toggle: (id: number) => void }) {
  const { t } = useLang();
  const [mode, setMode] = useState<"tps" | "lat" | "both">("tps");
  const slotOf = (id: number) => slots.indexOf(id);
  const shown = data.filter((d) => slotOf(d.runId) >= 0).sort((a, b) => slotOf(a.runId) - slotOf(b.runId));
  const color = (id: number) => COLORS[slotOf(id)];
  const name = (id: number) => `Run ${LETTERS[slotOf(id)]}`;
  const xMax = Math.max(10, ...shown.map((d) => Math.max(d.params.seconds, d.progress.length)));
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

  const stats = (d: RunData) => {
    if (d.summary && d.status !== "running" && !d.summary.error) return { tps: d.summary.tps, p95: d.summary.latP95, sd: d.summary.latStddev };
    const p = d.progress;
    const tps = p.length ? p.reduce((a, x) => a + x.tps, 0) / p.length : 0;
    const lat = p.map((x) => x.lat);
    const mean = lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : 0;
    return { tps, p95: p.length ? Math.max(...p.map((x) => x.p95)) : 0, sd: lat.length ? Math.sqrt(lat.reduce((a, b) => a + (b - mean) ** 2, 0) / lat.length) : 0 };
  };

  const tpsSeries: Series[] = shown.map((d) => ({ key: String(d.runId), name: name(d.runId), color: color(d.runId), points: d.progress.map((p) => [p.sec, p.tps]) }));
  const latSeries: Series[] = shown.map((d) => ({ key: String(d.runId), name: name(d.runId), color: color(d.runId), points: d.progress.map((p) => [p.sec, p.lat]) }));
  const markers = shown.flatMap((d) => d.events.filter((e) => e.kind === "checkpoint").map((e) => ({ x: e.sec, label: `CP ${LETTERS[slotOf(d.runId)]}` })));

  const histRuns = shown.filter((d) => d.histogram.length).map((d) => ({ key: String(d.runId), name: name(d.runId), color: color(d.runId), histogram: d.histogram }));

  const jitter: Series[] = shown.flatMap((d) => {
    const cp = d.events.find((e) => e.kind === "checkpoint");
    if (!cp || !d.progress.length) return [];
    const avg = d.progress.reduce((a, p) => a + p.tps, 0) / d.progress.length || 1;
    const pts = d.progress.filter((p) => p.sec >= cp.sec - 20 && p.sec <= cp.sec + 40).map((p) => [p.sec - cp.sec + 20, (Math.abs(p.tps - avg) / avg) * 100] as [number, number]);
    return [{ key: String(d.runId), name: name(d.runId), color: color(d.runId), points: pts }];
  });
  const cpTimeout = shown[0]?.serverInfo?.checkpoint_timeout ?? "?";

  return (
    <div className="cmp">
      <aside className="cmp-side">
        <h4>{t("bench.compared")}</h4>
        {!ov.runs.length && <p className="muted">{t("bench.noRuns")}</p>}
        {ov.runs.length > 0 && <p className="muted small-note">{t("bench.pickHint")}</p>}
        {ov.runs.map((r) => {
          const i = slotOf(r.runId);
          const on = i >= 0;
          return (
            <button key={r.runId} className={`cmp-run${on ? " on" : ""}`} style={on ? { borderLeftColor: COLORS[i] } : undefined} onClick={() => toggle(r.runId)}>
              <span className="cb" style={{ background: on ? COLORS[i] : "transparent" }} />
              <span className="cmp-run-body">
                <b>
                  {on ? `Run ${LETTERS[i]}` : `#${r.runId}`} <span className="muted">· {r.label}</span>
                </b>
                <span className="spec">
                  <b className="tgt">{(r.params as { targetLabel?: string }).targetLabel ?? "Learning database"}</b>
                  <br />
                  PostgreSQL {String(r.serverInfo?.server_version ?? "").split(" ")[0]} · shared_buffers {r.serverInfo?.shared_buffers}
                  <br />
                  {r.params.clients} clients · {r.params.seconds} s · scale {r.params.scale}
                  <br />
                  {mixText(r.params.mix)}
                  {r.params.synchronousCommit === "off" && (
                    <>
                      <br />
                      synchronous_commit = off
                    </>
                  )}
                </span>
                <span className="clients">
                  {Array.from({ length: Math.min(r.params.clients, 16) }, (_, k) => (
                    <i key={k} style={{ background: on ? COLORS[i] : "#c9d3e0" }} />
                  ))}
                  {r.params.clients > 16 && <em>+{r.params.clients - 16}</em>}
                  {r.status !== "done" && <em className={`st st-${r.status}`}>{r.status}</em>}
                </span>
              </span>
            </button>
          );
        })}
      </aside>
      <section className="cmp-main">
        <div className="cards">
          {[0, 1, 2, 3].map((k) => {
            const d = shown.find((x) => slotOf(x.runId) === k);
            if (!d) return <div key={k} className="card-k empty" />;
            const s = stats(d);
            return (
              <div key={k} className="card-k" style={{ borderTopColor: COLORS[k] }}>
                <div className="k">{t("bench.avgTps", { name: `Run ${LETTERS[k]}` })}</div>
                <div className="v">
                  {Math.round(s.tps).toLocaleString()} <small>tps</small>
                  {d.status === "running" && <span className="live-dot" />}
                </div>
                <div className="s">
                  {t("bench.p95", { v: s.p95.toFixed(1) })} · {t("bench.stddev", { v: s.sd.toFixed(1) })}
                </div>
              </div>
            );
          })}
        </div>
        <div className="panel">
          <div className="hd">
            <b>{mode === "lat" ? t("bench.latOverTime") : t("bench.tpsOverTime")}</b>
            <div className="seg">
              {(["tps", "lat", "both"] as const).map((m) => (
                <button key={m} className={mode === m ? "on" : ""} onClick={() => setMode(m)}>
                  {t(`bench.seg.${m}`)}
                </button>
              ))}
            </div>
          </div>
          <Legend series={tpsSeries} />
          {mode !== "lat" && <LineChart series={tpsSeries} height={mode === "both" ? 170 : 290} xMax={xMax} xFormat={mmss} unit="tps" markers={markers} />}
          {mode === "both" && <div className="sub-title">{t("bench.latOverTime")}</div>}
          {mode !== "tps" && <LineChart series={latSeries} height={mode === "both" ? 140 : 290} xMax={xMax} xFormat={mmss} unit="ms" markers={markers} />}
        </div>
        <div className="bottom2">
          <div className="panel">
            <div className="hd">
              <b>{t("bench.latDist")}</b>
            </div>
            <LatencyBars runs={histRuns} />
          </div>
          <div className="panel">
            <div className="hd">
              <b>{t("bench.jitter")}</b>
              <span className="muted small-note">checkpoint_timeout = {cpTimeout}</span>
            </div>
            {jitter.length ? (
              <>
                <LineChart series={jitter} height={130} xMax={60} xFormat={(x) => `${x - 20 >= 0 ? "+" : ""}${x - 20}s`} unit="%" markers={[{ x: 20, label: t("bench.checkpoint") }]} />
                <div className="muted small-note">{t("bench.jitterHint")}</div>
              </>
            ) : (
              <p className="muted small-note pad">{t("bench.noCheckpoint", { v: cpTimeout })}</p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <div className="legend">
      {series.map((s) => (
        <span key={s.key}>
          <i style={{ background: s.color }} />
          {s.name}
        </span>
      ))}
    </div>
  );
}

function Runs({ ov, slots, toggle, onDelete }: { ov: Overview; slots: (number | null)[]; toggle: (id: number) => void; onDelete: (id: number) => void }) {
  const { t } = useLang();
  return (
    <div className="runs-wrap">
      <table className="grid runs">
        <thead>
          <tr>
            <th />
            <th>{t("bench.col.run")}</th>
            <th>{t("bench.target")}</th>
            <th>{t("bench.col.mix")}</th>
            <th>{t("bench.clients")}</th>
            <th>{t("bench.seconds")}</th>
            <th>scale</th>
            <th>sync</th>
            <th>TPS</th>
            <th>avg ms</th>
            <th>p95 ms</th>
            <th>p99 ms</th>
            <th>fail</th>
            <th>{t("bench.col.when")}</th>
            <th>{t("bench.col.status")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {ov.runs.map((r) => {
            const i = slots.indexOf(r.runId);
            return (
              <tr key={r.runId}>
                <td>
                  <input type="checkbox" checked={i >= 0} onChange={() => toggle(r.runId)} />
                  {i >= 0 && <i className="swatch" style={{ background: COLORS[i] }} />}
                </td>
                <td>
                  #{r.runId} {r.label}
                </td>
                <td>{(r.params as { targetLabel?: string }).targetLabel ?? "Learning database"}</td>
                <td className="mono">{mixText(r.params.mix)}</td>
                <td className="num">{r.params.clients}</td>
                <td className="num">{r.params.seconds}</td>
                <td className="num">{r.params.scale}</td>
                <td>{r.params.synchronousCommit}</td>
                <td className="num">{r.summary?.tps?.toLocaleString() ?? "—"}</td>
                <td className="num">{r.summary?.latAvg ?? "—"}</td>
                <td className="num">{r.summary?.latP95 ?? "—"}</td>
                <td className="num">{r.summary?.latP99 ?? "—"}</td>
                <td className="num">{r.summary?.failures ?? "—"}</td>
                <td>{new Date(r.startedAt).toLocaleString()}</td>
                <td title={r.summary?.error}>{r.status}</td>
                <td>
                  <button className="small ghost" onClick={() => onDelete(r.runId)}>
                    {t("bench.delete")}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Scripts({ ov, post }: { ov: Overview; post: (b: unknown) => Promise<{ ok: boolean }> }) {
  const { t } = useLang();
  const blank: Script = { name: "", kind: "read", body: "\\set aid random(1, 100000 * :scale)\nSELECT abalance FROM pgbench_accounts WHERE aid = :aid;\n", builtin: false };
  const [edit, setEdit] = useState<Script>(blank);
  const all = [...ov.builtin, ...ov.scripts];
  return (
    <div className="scripts">
      <aside className="scripts-list">
        <button className="small" onClick={() => setEdit(blank)}>
          {t("bench.newScript")}
        </button>
        {all.map((s) => (
          <button key={s.name} className={`script-item${edit.name === s.name ? " on" : ""}`} onClick={() => setEdit(s)}>
            <b>{s.name}</b>
            <span className="muted">
              {t(`bench.kind.${s.kind}`)}
              {s.builtin ? ` · ${t("bench.builtin")}` : ""}
            </span>
          </button>
        ))}
      </aside>
      <section className="script-edit">
        <div className="row">
          <label>
            {t("bench.scriptName")}
            <input value={edit.name} disabled={edit.builtin} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          </label>
          <label>
            {t("bench.scriptKind")}
            <select value={edit.kind} disabled={edit.builtin} onChange={(e) => setEdit({ ...edit, kind: e.target.value as "write" | "read" })}>
              <option value="write">{t("bench.kind.write")}</option>
              <option value="read">{t("bench.kind.read")}</option>
            </select>
          </label>
          <div className="sp" />
          {!edit.builtin && edit.id && (
            <button className="small ghost" onClick={() => post({ action: "deleteScript", id: edit.id }).then(() => setEdit(blank))}>
              {t("bench.delete")}
            </button>
          )}
          {!edit.builtin && (
            <button className="primary" onClick={() => post({ action: "saveScript", name: edit.name, kind: edit.kind, body: edit.body })}>
              {t("bench.save")}
            </button>
          )}
        </div>
        <div className="code">
          <textarea value={edit.body} readOnly={edit.builtin} spellCheck={false} onChange={(e) => setEdit({ ...edit, body: e.target.value })} />
        </div>
        <p className="muted small-note mono">{t("bench.scriptHelp")}</p>
      </section>
    </div>
  );
}

function NewRun({ ov, onClose, onInit, onStart, targetId, onTarget }: { ov: Overview; onClose: () => void; onInit: (scale: number) => void; onStart: (b: unknown) => void; targetId: string; onTarget: (id: string) => void }) {
  const { t } = useLang();
  const scripts = useMemo(() => [...ov.builtin, ...ov.scripts], [ov.builtin, ov.scripts]);
  const [weights, setWeights] = useState<Record<string, number>>({ "tpcb-like": 100 });
  const [clients, setClients] = useState(8);
  const [seconds, setSeconds] = useState(60);
  const [sync, setSync] = useState<"on" | "off">("on");
  const [label, setLabel] = useState("");
  const [scale, setScale] = useState(ov.scale ?? 10);
  const initRunning = ov.init?.status === "running";
  const mix = scripts.filter((s) => (weights[s.name] ?? 0) > 0).map((s) => ({ name: s.name, weight: weights[s.name] }));
  return (
    <div className="drawer-bg" onMouseDown={onClose}>
      <div className="drawer" onMouseDown={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <b>{t("bench.newRun")}</b>
          <button className="small ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <section>
          <h4>{t("bench.target")}</h4>
          <select value={targetId} onChange={(e) => onTarget(e.target.value)} className="target-select">
            {ov.targets.map((tg) => (
              <option key={tg.id} value={tg.id}>
                {tg.label}
                {tg.host ? " — " + tg.host : ""}
              </option>
            ))}
          </select>
          <p className="muted small-note">{t(ov.targets.length > 1 ? "bench.targetHint" : "bench.targetOnly")}</p>
        </section>
        <section>
          <h4>{t("bench.tables")}</h4>
          <div className="row">
            <span>{initRunning ? t("bench.initRunning", { step: ov.init?.step ?? "" }) : ov.scale ? t("bench.tablesScale", { n: ov.scale, rows: (ov.scale * 100000).toLocaleString() }) : t("bench.tablesNone")}</span>
            <div className="sp" />
            <label className="inline">
              {t("bench.scale")}
              <input type="number" min={1} max={ov.limits.maxScale} value={scale} onChange={(e) => setScale(Number(e.target.value))} />
            </label>
            <button className="small" disabled={initRunning} onClick={() => onInit(scale)}>
              {ov.scale ? t("bench.reinit") : t("bench.init")}
            </button>
          </div>
          {ov.init?.status === "failed" && <pre className="err">{ov.init.error}</pre>}
        </section>
        <section>
          <h4>{t("bench.mix")}</h4>
          <p className="muted small-note">{t("bench.mixHint")}</p>
          {scripts.map((s) => (
            <div key={s.name} className="mix-row">
              <span>
                <b>{s.name}</b> <span className="muted">{t(`bench.kind.${s.kind}`)}</span>
              </span>
              <input type="number" min={0} max={1000} value={weights[s.name] ?? 0} onChange={(e) => setWeights({ ...weights, [s.name]: Math.max(0, Number(e.target.value)) })} />
            </div>
          ))}
          <code className="mix-preview">{mixText(mix) || "—"}</code>
        </section>
        <section className="grid2">
          <label>
            {t("bench.clients")}
            <input type="number" min={1} max={ov.limits.maxClients} value={clients} onChange={(e) => setClients(Number(e.target.value))} />
          </label>
          <label>
            {t("bench.seconds")}
            <input type="number" min={5} max={ov.limits.maxSeconds} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} />
          </label>
          <label>
            {t("bench.syncCommit")}
            <select value={sync} onChange={(e) => setSync(e.target.value as "on" | "off")}>
              <option value="on">on</option>
              <option value="off">off</option>
            </select>
          </label>
          <label>
            {t("bench.label")}
            <input value={label} placeholder={t("bench.labelHint")} onChange={(e) => setLabel(e.target.value)} />
          </label>
        </section>
        <p className="muted small-note">{t("bench.limits", { clients: ov.limits.maxClients, seconds: ov.limits.maxSeconds, scale: ov.limits.maxScale })}</p>
        <button className="primary" disabled={!ov.scale || initRunning || !mix.length} onClick={() => onStart({ label, clients, seconds, synchronousCommit: sync, mix })}>
          ▶ {t("bench.start")}
        </button>
      </div>
    </div>
  );
}

// Latency distribution as grouped bars per latency band (one bar per run), with a cumulative view.
// One y-axis (% of transactions) in both views.
const BANDS: [number, number, string][] = [
  [0, 1, "<1"],
  [1, 2, "1–2"],
  [2, 5, "2–5"],
  [5, 10, "5–10"],
  [10, 20, "10–20"],
  [20, 50, "20–50"],
  [50, 100, "50–100"],
  [100, 200, "100–200"],
  [200, Infinity, "≥200"],
];

function LatencyBars({ runs }: { runs: { key: string; name: string; color: string; histogram: [number, number][] }[] }) {
  const { t } = useLang();
  const [cum, setCum] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const shares = runs.map((r) => {
    const total = r.histogram.reduce((a, [, n]) => a + n, 0) || 1;
    const per = BANDS.map(([lo, hi]) => (r.histogram.filter(([b]) => b >= lo && b < hi).reduce((a, [, n]) => a + n, 0) / total) * 100);
    let acc = 0;
    return cum ? per.map((v) => (acc += v)) : per;
  });
  // drop empty bands at the slow end
  let last = BANDS.length - 1;
  while (last > 2 && shares.every((s) => (cum ? s[last] - s[last - 1] : s[last]) < 0.05)) last--;
  const bands = BANDS.slice(0, last + 1);
  const W = 520;
  const H = 170;
  const L = 34;
  const B = 30;
  const T = 10;
  const R = 6;
  // round the top so the quarter ticks are whole numbers (0/20/40/60/80, 0/5/10/15/20 …)
  const top = Math.max(0, ...shares.flat());
  const step = top > 20 ? 20 : 4;
  const max = cum ? 100 : Math.max(4, Math.ceil(top / step) * step);
  const gw = (W - L - R) / bands.length;
  const bw = Math.max(3, Math.min(18, (gw - 8) / Math.max(1, runs.length) - 2));
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  return (
    <div className="latbars">
      <div className="seg small-seg">
        <button className={!cum ? "on" : ""} onClick={() => setCum(false)}>
          {t("bench.dist")}
        </button>
        <button className={cum ? "on" : ""} onClick={() => setCum(true)}>
          {t("bench.cum")}
        </button>
      </div>
      {!runs.length ? (
        <p className="muted small-note">{t("bench.noHist")}</p>
      ) : (
        <div className="lchart">
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" onPointerLeave={() => setHover(null)}>
            {[0, 0.25, 0.5, 0.75, 1].map((k) => (
              <g key={k}>
                <line x1={L} x2={W - R} y1={y(max * k)} y2={y(max * k)} className="grid-line" />
                <text x={L - 5} y={y(max * k) + 3.5} textAnchor="end" className="axis-text">
                  {Math.round(max * k)}%
                </text>
              </g>
            ))}
            {bands.map(([, , label], i) => {
              const gx = L + gw * i;
              const x0 = gx + (gw - (bw + 2) * runs.length) / 2;
              return (
                <g key={label} onPointerEnter={() => setHover(i)}>
                  <rect x={gx} y={T} width={gw} height={H - T - B} fill={hover === i ? "rgba(41,181,232,.08)" : "transparent"} />
                  {runs.map((r, k) => {
                    const v = shares[k][i];
                    return <rect key={r.key} x={x0 + k * (bw + 2)} y={y(v)} width={bw} height={Math.max(0, y(0) - y(v))} rx={2} fill={r.color} />;
                  })}
                  <text x={gx + gw / 2} y={H - 14} textAnchor="middle" className="axis-text">
                    {label}
                  </text>
                </g>
              );
            })}
            <text x={W - R} y={H - 2} textAnchor="end" className="axis-text">
              ms
            </text>
          </svg>
          {hover !== null && (
            <div className="tooltip" style={{ left: `min(${(((L + gw * (hover + 1)) / W) * 100).toFixed(1)}%, calc(100% - 170px))` }}>
              <div className="tt-x">{cum ? t("bench.cumAt", { ms: bands[hover][2] }) : `${bands[hover][2]} ms`}</div>
              {runs.map((r, k) => (
                <div key={r.key} className="tt-row">
                  <i style={{ background: r.color }} />
                  <span>{r.name}</span>
                  <b>{shares[k][hover].toFixed(1)} %</b>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <p className="muted small-note">{t(cum ? "bench.cumHint" : "bench.distHint")}</p>
    </div>
  );
}
