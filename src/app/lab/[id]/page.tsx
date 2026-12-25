"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, useStudio } from "@/components/StudioContext";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";
import { fixTickOf, SCENARIOS, TICKS, TICK_SEC, TRIGGER_TICK, type Recording, type ScenarioDef, type ScenarioId, type Tick } from "@/insights/defs";

// Layout of the DBA Lab mock: scenario + time cursor → how to read it / what to do → KPIs →
// ① wait events (same for every scenario) → ② clues specific to the scenario → quiz.
// Everything is drawn from a real recording of this workspace.

const SERIES: [keyof Tick["aas"], string, string][] = [
  ["cpu", "CPU", "--s1"],
  ["lock", "Lock", "--s2"],
  ["lwlock", "LWLock", "--s3"],
  ["io", "IO", "--s4"],
  ["other", "IPC / other", "--s5"],
];
const CLS: Record<string, keyof Tick["aas"]> = { Lock: "lock", LWLock: "lwlock", IO: "io", CPU: "cpu" };
const clock = (i: number) => {
  const s = (i + 1) * TICK_SEC;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
// the moment an event happened (start of its 10-second tick)
const clockAt = (i: number) => `${Math.floor((i * TICK_SEC) / 60)}:${String((i * TICK_SEC) % 60).padStart(2, "0")}`;
const dur = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
const bytes = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} kB` : `${Math.round(b)} B`);
const si = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${Math.round(n / 1e3)} k` : Math.round(n).toLocaleString("en-US"));

export default function LabScenarioPage() {
  const { id } = useParams<{ id: string }>();
  const { t } = useLang();
  if (!SCENARIOS.some((s) => s.id === id))
    return (
      <div className="center">
        <Link href="/lab">{t("lab.back")}</Link>
      </div>
    );
  return (
    <WorkspaceGate>
      <Insights key={id} selected={id as ScenarioId} />
    </WorkspaceGate>
  );
}

function Insights({ selected }: { selected: ScenarioId }) {
  const { t, pick } = useLang();
  const { generation } = useStudio();
  const [rec, setRec] = useState<Recording | null>(null);
  const [cursor, setCursor] = useState<number | null>(null); // null = follow the latest tick
  const [playing, setPlaying] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [showSrc, setShowSrc] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    const r = await api<{ ok: boolean; recording: Recording | null }>("/api/insights");
    if (r.ok) setRec(r.recording);
  }, []);
  useEffect(() => {
    void load().then(() => undefined);
  }, [load, generation]);
  const live = rec?.status === "preparing" || rec?.status === "recording";
  useEffect(() => {
    if (!live) return;
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [live, load]);

  // Recorded samples are bundled with the app (public/insights/<id>.json): replay without putting load on the server.
  const [samples, setSamples] = useState<Partial<Record<ScenarioId, Recording | "none">>>({});
  const [source, setSource] = useState<"sample" | "mine">("sample");
  useEffect(() => {
    if (samples[selected]) return;
    void fetch(`/samples/insights/${selected}.json`, { cache: "force-cache" })
      .then((r) => (r.ok ? r.json() : "none"))
      .then((j) => setSamples((s) => ({ ...s, [selected]: j as Recording | "none" })))
      .catch(() => setSamples((s) => ({ ...s, [selected]: "none" })));
  }, [selected, samples]);

  const def = SCENARIOS.find((s) => s.id === selected)!;
  const own = rec && rec.scenario === selected ? rec : null;
  const sample = samples[selected] && samples[selected] !== "none" ? (samples[selected] as Recording) : null;
  const mine = live && own ? own : source === "mine" ? own : (sample ?? null);
  const ticks = mine?.ticks ?? [];
  const idx = ticks.length ? Math.min(cursor ?? ticks.length - 1, ticks.length - 1) : -1;
  const tick = idx >= 0 ? ticks[idx] : ticks.length ? ticks[0] : null;

  // replay whatever is shown (a bundled sample or the learner's own recording)
  const tickCount = ticks.length;
  useEffect(() => {
    if (!playing || tickCount < 2) return;
    const id = setInterval(() => {
      setCursor((c) => {
        const n = Math.max(c ?? -1, -1) + 1;
        if (n >= tickCount - 1) {
          setPlaying(false);
          return tickCount - 1;
        }
        return n;
      });
    }, 350);
    return () => clearInterval(id);
  }, [playing, tickCount]);

  const start = async () => {
    if (!window.confirm(t("ins.runConfirm"))) return;
    setMsg(null);
    setCursor(null);
    setSource("mine");
    const r = await api<{ ok: boolean; error?: string }>("/api/insights", { method: "POST", json: { action: "start", scenario: selected } });
    if (!r.ok) setMsg(t(r.error ?? "error"));
    await load();
  };
  const stop = async () => {
    await api("/api/insights", { method: "POST", json: { action: "stop" } });
    await load();
  };

  const anySignal = tick ? Object.values(tick.signals).some(Boolean) : false;
  const fixed = mine?.fixAt !== null && mine?.fixAt !== undefined && idx >= mine.fixAt;

  return (
    <div className="ins">
      <div className="ins-head">
        <div>
          <Link href="/lab" className="back-btn">
            ← {t("lab.back")}
          </Link>
          <span className="eyebrow"> · {t("ins.eyebrow")}</span>
          <h1>{pick(def.title)}</h1>
          <p className="muted">{pick(def.sub)}</p>
        </div>
        <span className="flag">{t("ins.flag")}</span>
      </div>
      {live && own === null && rec && <p className="note">⚠ {t("lab.otherRunning", { name: pick(SCENARIOS.find((s) => s.id === rec.scenario)!.title) })}</p>}

      <div className="story">
        <p>
          <b>{t("ins.story")}</b>
          {pick(def.story)}
          {def.instanceWide && <span className="iw">⚠ {pick(def.instanceWide)}</span>}
        </p>
        <div className="player">
          {live && own ? (
            own.status === "preparing" ? (
              <span className="muted">
                {t("ins.preparing")} {own.step}
              </span>
            ) : (
              <>
                <span className="rec-dot" /> {t("ins.recording")}
                <button className="btn" onClick={stop}>
                  {t("ins.stop")}
                </button>
              </>
            )
          ) : (
            <>
              <button className="btn primary" disabled={ticks.length < 2} onClick={() => (playing ? setPlaying(false) : (setCursor(0), setPlaying(true)))}>
                {playing ? "❚❚" : "▶"} {t("ins.replay")}
              </button>
              <div className="srcsel">
                <button className={source === "sample" ? "on" : ""} onClick={() => (setSource("sample"), setCursor(null))}>
                  {t("ins.src.sample")}
                </button>
                <button className={source === "mine" ? "on" : ""} disabled={!own} onClick={() => (setSource("mine"), setCursor(null))}>
                  {t("ins.src.mine")}
                </button>
              </div>
            </>
          )}
          <input
            type="range"
            min={0}
            max={Math.max(0, TICKS - 1)}
            value={Math.max(0, idx)}
            disabled={!ticks.length}
            onChange={(e) => {
              setPlaying(false);
              const v = Number(e.target.value);
              setCursor(v >= ticks.length - 1 ? null : v);
            }}
          />
          <span className="clock">{tick ? clock(idx) : "0:00"} / 5:00</span>
        </div>
        {msg && <p className="err">{msg}</p>}
        {mine?.error && <p className="err">{mine.error}</p>}
        <div className="srcnote">
          <span className="muted">{mine === sample && sample ? t("ins.sampleNote", { at: sample.startedAt?.slice(0, 10) ?? "" }) : own && mine === own ? t("ins.mineNote") : ""}</span>
          {!live && (
            <button className="src-toggle" onClick={start}>
              {t("ins.runMine")}
            </button>
          )}
        </div>
      </div>

      {!tick ? (
        <div className="card empty-card muted">{mine?.status === "preparing" ? t("ins.preparingLong") : t("ins.empty")}</div>
      ) : (
        <>
          <div className="tier">
            <Reading def={def} tick={tick} />
            <FixFlow def={def} rec={mine!} anySignal={anySignal} fixed={fixed} />
          </div>
          <Kpis tick={tick} baseTps={ticks[0]?.kpi.tps ?? 0} />
          <div className="sec">
            <h2>{t("ins.tier1")}</h2>
            <span>{t("ins.tier1sub")}</span>
          </div>
          <div className="tier">
            <AasChart ticks={ticks} idx={idx} fixAt={mine?.fixAt ?? null} fixBy={mine?.fixBy ?? null} showSrc={!!showSrc.aas} onSrc={() => setShowSrc((s) => ({ ...s, aas: !s.aas }))} />
            <SessionTiles tick={tick} />
            <ActivityTable tick={tick} />
          </div>
          <div className="sec">
            <h2>{t("ins.tier2")}</h2>
            <span>{t("ins.tier2sub")}</span>
          </div>
          <div className="tier">
            <div className="stack">
              <Focus def={def} tick={tick} />
              <HitChart ticks={ticks} idx={idx} />
            </div>
            <Waits def={def} ticks={ticks} idx={idx} />
            <div className="stack">
              {tick.views.map((v) => (
                <ViewCard key={v.name} v={v} at={clock(idx)} />
              ))}
            </div>
          </div>
          {mine?.notes.length ? <p className="note">{mine.notes.join(" · ")}</p> : null}
        </>
      )}

      <div className="sec">
        <h2>{t("ins.quiz")}</h2>
        <span>{t("ins.quizSub")}</span>
      </div>
      <Quizzes def={def} />
      <p className="note">{t("ins.footnote")}</p>
    </div>
  );
}

function Reading({ def, tick }: { def: ScenarioDef; tick: Tick }) {
  const { t, pick } = useLang();
  return (
    <section className="card wide">
      <header>
        <div>
          <h2>{t("ins.reading")}</h2>
          <span className="sub">{t("ins.readingSub")}</span>
        </div>
      </header>
      <div className="reading">
        <div className="rrow">
          <div>{t("ins.col")}</div>
          <div>{t("ins.normal")}</div>
          <div>{t("ins.thisScenario")}</div>
          <div>{t("ins.meaning")}</div>
        </div>
        {def.reading.map(([col, a, b, m, key]) => {
          const on = !!tick.signals[key];
          return (
            <div key={col} className={`rrow${on ? " on" : ""}`}>
              <div>
                {on && <span className="now">{t("ins.now")}</span>}
                {col}
              </div>
              <div>{pick(a)}</div>
              <div className="bad">{pick(b)}</div>
              <div>{pick(m)}</div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function FixFlow({ def, rec, anySignal, fixed }: { def: ScenarioDef; rec: Recording; anySignal: boolean; fixed: boolean }) {
  const { t, pick } = useLang();
  const phase = fixed ? ["after", "prevent"] : anySignal ? ["diag", "act"] : [];
  return (
    <section className="card">
      <header>
        <div>
          <h2>{t("ins.fix")}</h2>
          <span className="sub">{t("ins.fixSub")}</span>
        </div>
      </header>
      <ol className="fix">
        {def.fix.map((f, j) => (
          <li key={j} className={phase.includes(f.phase) ? "on" : ""}>
            <div>
              <span className="tag">{t(`ins.phase.${f.phase}`)}</span>
              {/^(SELECT|CREATE|ALTER)/.test(pick(f.text)) ? <code>{pick(f.text)}</code> : pick(f.text)}
            </div>
            {f.action && (
              <div className="simrow">
                <span className={fixed ? "fixed-at" : ""}>
                  {fixed ? "✓ " : "⏱ "}
                  {t(fixed ? "ins.fixedAt" : "ins.fixPlanned", { at: clockAt(rec.fixAt ?? fixTickOf(def.id)), action: pick(f.action) })}
                </span>
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Kpis({ tick, baseTps }: { tick: Tick; baseTps: number }) {
  const { t } = useLang();
  const k = tick.kpi;
  // TPS is judged against the start of the recording (before the symptom)
  const r = baseTps > 0 ? k.tps / baseTps : 1;
  const tpsSt = r < 0.3 ? "crit" : r < 0.75 ? "warn" : "ok";
  const lvl = (v: number, w: number, c: number) => (v >= c ? "crit" : v >= w ? "warn" : "ok");
  const tiles: [string, string, string, string, string][] = [
    [t("ins.k.active"), "pg_stat_activity", k.active.toFixed(1), lvl(k.active, 2, 4), ""],
    [t("ins.k.hit"), "pg_stat_database Δ", k.hit === null ? "—" : `${k.hit.toFixed(1)} %`, k.hit === null ? "ok" : k.hit < 95 ? "crit" : k.hit < 99 ? "warn" : "ok", ""],
    [t("ins.k.tps"), t("ins.k.tpsSrc"), `${Math.round(k.tps).toLocaleString("en-US")} /s`, tpsSt, t("ins.k.tpsBase", { n: Math.round(baseTps).toLocaleString("en-US") })],
    [t("ins.k.xact"), "now() - xact_start", dur(k.oldestXact), lvl(k.oldestXact, 30, 120), ""],
    [t("ins.k.dead"), "pg_stat_user_tables", si(k.dead), lvl(k.dead, 2e4, 1e5), k.deadRel],
    [t("ins.k.temp"), "temp_bytes Δ", bytes(k.temp), lvl(k.temp, 1e7, 1e8), k.tempFiles ? `${k.tempFiles} files` : ""],
    [t("ins.k.ckpt"), "pg_stat_checkpointer Δ", `${k.req}`, lvl(k.req, 1, 3), `timed ${k.timed}`],
  ];
  return (
    <div className="kpis">
      {tiles.map(([label, src, v, st, note]) => (
        <div key={label} className="kpi">
          <span className="eyebrow">{label}</span>
          <span className="v">{v}</span>
          <span className={`status st-${st}`}>
            <i /> {t(`ins.st.${st}`)}
            {note && <span className="muted"> · {note}</span>}
          </span>
          <span className="src">{src}</span>
        </div>
      ))}
    </div>
  );
}

function AasChart({ ticks, idx, fixAt, fixBy, showSrc, onSrc }: { ticks: Tick[]; idx: number; fixAt: number | null; fixBy: string | null; showSrc: boolean; onSrc: () => void }) {
  const { t } = useLang();
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const W = 640, H = 230, L = 30, B = 22, R = 6, T = 14;
  const tot = ticks.map((d) => SERIES.reduce((a, [k]) => a + d.aas[k], 0));
  const ymax = Math.max(4, Math.ceil(Math.max(0, ...tot) / 2) * 2);
  const x = (i: number) => L + (i / (TICKS - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - v / ymax) * (H - T - B);
  const n = idx + 1;
  const paths = useMemo(() => {
    let base = new Array(ticks.length).fill(0);
    const out: { d: string; c: string }[] = [];
    for (const [k, , c] of SERIES) {
      const top = base.map((b, i) => b + ticks[i].aas[k]);
      if (ticks.slice(0, n).some((d) => d.aas[k] > 0.01)) {
        const up = top.slice(0, n).map((v, i) => `${x(i)},${y(v)}`).join(" L");
        const down = base.slice(0, n).map((v, i) => `${x(i)},${y(v)}`).reverse().join(" L");
        out.push({ d: `M${up} L${down} Z`, c });
      }
      base = top;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticks, n, ymax]);
  const ticksY = [0, 1, 2, 3, 4].map((k) => (ymax * k) / 4);
  const h = hover !== null && hover < ticks.length ? ticks[hover] : null;
  return (
    <section className="card">
      <header>
        <div>
          <h2>{t("ins.aas")}</h2>
          <span className="sub">{t("ins.aasSub")}</span>
        </div>
        <button className="src-toggle" onClick={onSrc}>
          {showSrc ? t("ins.hideSql") : t("ins.showSql")}
        </button>
      </header>
      {showSrc && (
        <pre className="code">{`SELECT coalesce(wait_event_type, 'CPU') AS wait_class, count(*)
FROM pg_stat_activity
WHERE state = 'active' AND application_name LIKE 'pls:<workspace>:%'
GROUP BY 1;   -- every second, averaged over 10 seconds`}</pre>
      )}
      <div className="legend">
        {SERIES.map(([k, l, c]) => (
          <span key={k}>
            <i style={{ background: `var(${c})` }} />
            {l}
          </span>
        ))}
      </div>
      <div className="chart">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          onPointerMove={(e) => {
            const r = svgRef.current!.getBoundingClientRect();
            const px = ((e.clientX - r.left) / r.width) * W;
            const i = Math.round(((px - L) / (W - L - R)) * (TICKS - 1));
            setHover(i >= 0 && i < n ? i : null);
          }}
          onPointerLeave={() => setHover(null)}
        >
          {ticksY.map((v) => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--grid)" />
              <text x={L - 6} y={y(v) + 3.5} textAnchor="end">
                {Number.isInteger(v) ? v : v.toFixed(1)}
              </text>
            </g>
          ))}
          {paths.map((p) => (
            <path key={p.c} d={p.d} fill={`var(${p.c})`} stroke="var(--surface)" strokeWidth={1} />
          ))}
          <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} stroke="var(--axis)" />
          <line x1={x(TRIGGER_TICK)} x2={x(TRIGGER_TICK)} y1={T} y2={H - B} stroke="var(--muted)" strokeDasharray="2 3" />
          <text x={x(TRIGGER_TICK) + 4} y={T - 3}>
            {t("ins.trigger")}
          </text>
          {fixAt !== null && fixAt < n && (
            <g>
              <line x1={x(fixAt)} x2={x(fixAt)} y1={T} y2={H - B} stroke="var(--ink)" strokeDasharray="2 3" strokeWidth={1.5} />
              <text x={x(fixAt) + 4} y={T - 3} style={{ fill: "var(--ink)", fontWeight: 600 }}>
                {t(fixBy === "auto" ? "ins.fixAuto" : "ins.fixMark")}
              </text>
            </g>
          )}
          <line x1={x(idx)} x2={x(idx)} y1={T} y2={H - B} stroke="var(--accent)" strokeWidth={1.5} />
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="var(--ink-2)" />}
          {[0, 9, 19, 29].map((i) => (
            <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? "start" : i === 29 ? "end" : "middle"}>
              {clock(i)}
            </text>
          ))}
        </svg>
        {h && (
          <div className="tip" style={{ left: `min(calc(${((x(hover!) / W) * 100).toFixed(1)}% + 12px), calc(100% - 170px))`, top: 10 }}>
            <b>{clock(hover!)}</b>
            {[...SERIES].reverse().map(([k, l, c]) => (
              <div key={k}>
                <span>
                  <i style={{ background: `var(${c})` }} />
                  {l}
                </span>
                <span>{h.aas[k].toFixed(1)}</span>
              </div>
            ))}
            <div className="tip-total">
              <span>{t("ins.total")}</span>
              <b>{SERIES.reduce((a, [k]) => a + h.aas[k], 0).toFixed(1)}</b>
            </div>
          </div>
        )}
      </div>
      <p className="small muted">{t("ins.aasNote")}</p>
    </section>
  );
}

function cls(s: Tick["sessions"][number]) {
  if (s.state.startsWith("idle in transaction")) return "itx";
  if (s.state !== "active") return "idle";
  return s.wet ? (CLS[s.wet] ?? "other") : "cpu";
}
const COLOR: Record<string, string> = { cpu: "--s1", lock: "--s2", lwlock: "--s3", io: "--s4", other: "--s5" };

function SessionTiles({ tick }: { tick: Tick }) {
  const { t } = useLang();
  const act = tick.sessions.filter((s) => s.state === "active").length;
  return (
    <section className="card">
      <header>
        <div>
          <h2>{t("ins.sessions")}</h2>
          <span className="sub">{t("ins.sessionsSub", { n: act })}</span>
        </div>
      </header>
      <div className="legend">
        {SERIES.map(([k, l, c]) => (
          <span key={k}>
            <i style={{ background: `var(${c})` }} />
            {l}
          </span>
        ))}
        <span>
          <i style={{ background: "var(--grid)" }} />
          idle
        </span>
        <span>
          <i style={{ background: "var(--crit)" }} />
          idle in transaction
        </span>
      </div>
      <div className="sess">
        {tick.sessions.map((s) => {
          const c = cls(s);
          const label = c === "itx" ? "idle in tx" : c === "idle" ? "idle" : s.we ?? "CPU";
          return (
            <div key={s.pid} className={`tile ${c === "itx" || c === "idle" ? c : ""}`} style={{ ["--c" as string]: `var(${COLOR[c] ?? "--grid"})` }} title={`${s.app} · ${s.q}`}>
              <b>{s.pid}</b>
              <span>{label}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ActivityTable({ tick }: { tick: Tick }) {
  const { t } = useLang();
  const rows = [...tick.sessions.filter((s) => s.state !== "idle").sort((a, b) => (b.age ?? 0) - (a.age ?? 0)), ...tick.sessions.filter((s) => s.state === "idle").slice(0, 2)];
  return (
    <section className="card">
      <header>
        <div>
          <h2 className="mono">pg_stat_activity</h2>
          <span className="sub">{t("ins.actSub")}</span>
        </div>
      </header>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {["pid", "app", "state", "wait_event_type", "wait_event", "xact_age", "query"].map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const c = cls(s);
              const counted = s.state === "active";
              const hlState = c === "itx" && (s.age ?? 0) > 20;
              return (
                <tr key={s.pid}>
                  <td className="r">{s.pid}</td>
                  <td>{s.app}</td>
                  <td className={hlState ? "hl" : ""}>{s.state}</td>
                  <td className={counted && s.wet ? "hl" : ""}>
                    {counted ? <span className="chip" style={{ ["--c" as string]: `var(${COLOR[c]})` }} /> : <span className="chip hollow" />}
                    {s.wet ?? (counted ? <span className="muted">NULL</span> : "")}
                  </td>
                  <td className={counted && s.wet ? "hl" : ""}>{s.we ?? ""}</td>
                  <td className={hlState ? "hl" : ""}>{s.age === null ? "" : dur(s.age)}</td>
                  <td>{s.q}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Focus({ def, tick }: { def: ScenarioDef; tick: Tick }) {
  const { pick, t } = useLang();
  const f = tick.focus;
  return (
    <section className="card">
      <header>
        <div>
          <h2>{pick(def.focusTitle)}</h2>
          <span className="sub mono">{def.focusSrc}</span>
        </div>
      </header>
      {f.kind === "tree" ? (
        <div className="tree">
          {f.lines.map(([c, l], i) => (
            <div key={i} className={c}>
              {l.startsWith("@") ? t(l.slice(1)) : l}
            </div>
          ))}
        </div>
      ) : (
        <div className="bars">
          {f.items.map(([l, v, txt, sub, hl]) => {
            const max = f.max ?? Math.max(1, ...f.items.map((x) => x[1]));
            return (
              <div key={l} className={`bar${hl ? " hlbar" : ""}`}>
                <span className="lbl" title={l}>
                  {l}
                </span>
                <div className="track">
                  <div className="fill" style={{ width: `${Math.min(100, Math.max(0.5, (v / max) * 100))}%` }} />
                </div>
                <span className="small num">
                  {txt}
                  {sub && <small>{sub}</small>}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function HitChart({ ticks, idx }: { ticks: Tick[]; idx: number }) {
  const { t } = useLang();
  const vals = ticks.slice(0, idx + 1).map((x) => x.kpi.hit);
  const nums = vals.filter((v): v is number => v !== null);
  const W = 520, H = 140, L = 34, B = 20, R = 8, T = 14;
  const lo = Math.min(95, Math.floor(Math.min(100, ...nums) / 5) * 5);
  const x = (i: number) => L + (i / (TICKS - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (100 - lo)) * (H - T - B);
  const pts = vals.map((v, i) => (v === null ? null : `${x(i)},${y(v)}`)).filter(Boolean);
  const last = nums.at(-1);
  return (
    <section className="card">
      <header>
        <div>
          <h2>{t("ins.hit")}</h2>
          <span className="sub">blks_hit ÷ (blks_hit + blks_read)</span>
        </div>
      </header>
      <div className="chart">
        <svg viewBox={`0 0 ${W} ${H}`}>
          {[lo, (lo + 100) / 2, 100].map((v) => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--grid)" />
              <text x={L - 6} y={y(v) + 3.5} textAnchor="end">
                {Math.round(v)}%
              </text>
            </g>
          ))}
          {pts.length > 1 && <path d={`M${pts.join(" L")}`} fill="none" stroke="var(--s1)" strokeWidth={2} strokeLinejoin="round" />}
          {last !== undefined && (
            <text x={x(idx) - 6} y={y(last) - 8} textAnchor="end" style={{ fill: "var(--ink)", fontWeight: 600 }}>
              {last.toFixed(1)}%
            </text>
          )}
        </svg>
      </div>
    </section>
  );
}

function Waits({ def, ticks, idx }: { def: ScenarioDef; ticks: Tick[]; idx: number }) {
  const { t, pick } = useLang();
  // the scenario's own wait events first, then anything else that was observed
  const keys = def.waits.map(([ty, ev]) => `${ty}:${ev}`);
  const seen = new Map<string, number>();
  ticks.slice(0, idx + 1).forEach((x) => Object.entries(x.waits).forEach(([k, v]) => seen.set(k, Math.max(seen.get(k) ?? 0, v))));
  const extra = [...seen.entries()].filter(([k, v]) => !keys.includes(k) && v >= 0.3).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  const max = Math.max(0.5, ...seen.values());
  const W = 140, H = 28;
  const sx = (i: number) => (i / (TICKS - 1)) * W;
  const sy = (v: number) => H - 2 - (v / max) * (H - 4);
  const row = (key: string, meaning?: string) => {
    const [ty, ev] = key.split(":");
    const c = CLS[ty] ?? (ty === "Client" ? null : "other");
    const series = ticks.slice(0, idx + 1).map((x) => x.waits[key] ?? 0);
    const now = c ? (ticks[idx]?.waits[key] ?? 0) : null;
    return (
      <tr key={key}>
        <td className="mono">{c ? <span className="chip" style={{ ["--c" as string]: `var(${COLOR[c]})` }} /> : <span className="chip hollow" />}{ty}</td>
        <td className="desc">
          <span className="mono">{ev}</span>
          {meaning && (
            <>
              <br />
              <span className="muted small">{meaning}</span>
            </>
          )}
        </td>
        <td>{c && series.length > 1 && <svg className="spark" viewBox={`0 0 ${W} ${H}`}><path d={`M${series.map((v, i) => `${sx(i).toFixed(1)},${sy(v).toFixed(1)}`).join(" L")}`} fill="none" stroke={`var(${COLOR[c]})`} strokeWidth={1.5} /></svg>}</td>
        <td className="r">{now === null ? "—" : now.toFixed(1)}</td>
      </tr>
    );
  };
  return (
    <section className="card">
      <header>
        <div>
          <h2>{t("ins.waits")}</h2>
          <span className="sub">{t("ins.waitsSub", { at: clock(idx) })}</span>
        </div>
      </header>
      <div className="tablewrap">
        <table className="plain">
          <thead>
            <tr>
              <th>{t("ins.wType")}</th>
              <th>wait_event</th>
              <th>{t("ins.wTrend")}</th>
              <th className="r">{t("ins.wNow")}</th>
            </tr>
          </thead>
          <tbody>
            {def.waits.map(([ty, ev, m]) => row(`${ty}:${ev}`, pick(m)))}
            {extra.map((k) => row(k, t("ins.observed")))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ViewCard({ v, at }: { v: Tick["views"][number]; at: string }) {
  const { t } = useLang();
  return (
    <section className="card">
      <header>
        <h2 className="mono">{v.name}</h2>
      </header>
      <pre className="code">{v.sql}</pre>
      {v.error ? (
        <p className="err">{v.error}</p>
      ) : v.text !== undefined ? (
        <pre className="code out">{v.text || t("ins.noOutput")}</pre>
      ) : (
        <>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  {v.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {v.rows.length ? (
                  v.rows.map((r, i) => (
                    <tr key={i}>
                      {r.map((c, j) => (
                        <td key={j} className={/^-?[\d.]+$/.test(c) ? "r" : ""}>
                          {c}
                        </td>
                      ))}
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={Math.max(1, v.columns.length)} className="muted">
                      {t("ins.zeroRows")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <span className="rowcount">{t("ins.rowsAt", { n: v.rows.length, at })}</span>
        </>
      )}
    </section>
  );
}

function Quizzes({ def }: { def: ScenarioDef }) {
  const { t, pick } = useLang();
  const [picked, setPicked] = useState<Record<string, number>>({});
  return (
    <div className="quizzes">
      {def.quiz.map((q, qi) => {
        const key = `${def.id}:${qi}`;
        const p = picked[key];
        return (
          <section key={key} className="card">
            <header>
              <h2>{qi ? t("ins.similar", { n: qi }) : t("ins.question")}</h2>
            </header>
            <div className="quiz">
              <p>{pick(q.q)}</p>
              {q.c.map((c, i) => (
                <button
                  key={i}
                  className={`choice${p === undefined ? "" : i === q.a ? " right" : i === p ? " wrong" : ""}`}
                  disabled={p !== undefined}
                  onClick={() => setPicked((s) => ({ ...s, [key]: i }))}
                >
                  <b>{"ABCD"[i]}</b>
                  <span>{pick(c)}</span>
                  {p !== undefined && i === q.a && <span className="ok-mark">✓ {t("ins.correct")}</span>}
                  {p === i && i !== q.a && <span className="ng-mark">✕ {t("ins.wrong")}</span>}
                </button>
              ))}
              {p !== undefined && (
                <>
                  <div className="ans">{pick(q.e)}</div>
                  <button
                    className="btn"
                    onClick={() =>
                      setPicked((s) => {
                        const n = { ...s };
                        delete n[key];
                        return n;
                      })
                    }
                  >
                    {t("ins.retry")}
                  </button>
                </>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
