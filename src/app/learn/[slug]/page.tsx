"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { EditorPane } from "@/components/EditorPane";
import { PlanTree, type PlanJson } from "@/components/PlanTree";
import { ResultHistory, type HistoryEntry } from "@/components/ResultHistory";
import { ScenarioAnimation } from "@/components/ScenarioAnimation";
import { SchemaDiagram } from "@/components/SchemaDiagram";
import { SessionPanel } from "@/components/SessionPanel";
import { api, useStudio } from "@/components/StudioContext";
import { TableAnimation, type TableEvent } from "@/components/TableAnimation";
import { TupleView } from "@/components/TupleView";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";
import type { Lesson, Move, StepImage, Visual } from "@/lessons/types";
import type { CatalogSnapshot, RunResponse, SessionInfo, StatementResult, TableStats, TxStatus } from "@/lib/types";

type Pane = "a" | "b";
type PaneState = { sql: string; running: boolean; history: HistoryEntry[]; txStatus: TxStatus };
let histSeq = 1;
const ANIMATED = new Set(["insert", "update", "delete", "vacuum", "cluster", "truncate"]);

export default function LessonPage() {
  const { slug } = useParams<{ slug: string }>();
  const { t } = useLang();
  // Lessons are Markdown files under lessons/<pack>/, served by /api/lessons.
  const [lesson, setLesson] = useState<Lesson | null | "missing">(null);
  useEffect(() => {
    void fetch(`/api/lessons?slug=${encodeURIComponent(slug)}`)
      .then((r) => r.json())
      .then((j: { ok: boolean; lesson?: Lesson }) => setLesson(j.ok && j.lesson ? j.lesson : "missing"))
      .catch(() => setLesson("missing"));
  }, [slug]);
  if (lesson === null) return <div className="center muted">…</div>;
  if (lesson === "missing")
    return (
      <div className="center">
        <Link href="/learn">{t("learn.back")}</Link>
      </div>
    );
  return (
    <WorkspaceGate>
      <LessonPlayer key={lesson.slug} lesson={lesson} />
    </WorkspaceGate>
  );
}

// Slides / screenshots placed with the lesson file: one at a time, click to open the full size.
function SlideView({ images }: { images: StepImage[] }) {
  const [i, setI] = useState(0);
  const img = images[Math.min(i, images.length - 1)];
  return (
    <figure className="ls-slide">
      <a href={img.src} target="_blank" rel="noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={img.src} alt={img.alt} />
      </a>
      {(images.length > 1 || img.alt) && (
        <figcaption>
          {images.length > 1 && (
            <span className="slide-nav">
              <button className="small" disabled={i === 0} onClick={() => setI(i - 1)}>
                ‹
              </button>
              {i + 1} / {images.length}
              <button className="small" disabled={i >= images.length - 1} onClick={() => setI(i + 1)}>
                ›
              </button>
            </span>
          )}
          {img.alt && <span className="muted">{img.alt}</span>}
        </figcaption>
      )}
    </figure>
  );
}

// tables the lesson's setup creates: if one is missing, the setup runs automatically
function requiredTables(l: Lesson) {
  return [...l.setup.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/gi)].map((m) => m[1].toLowerCase());
}

function LessonPlayer({ lesson }: { lesson: Lesson }) {
  const { t, pick, lang } = useLang();
  const { status } = useStudio();
  const [stepIdx, setStepIdx] = useState(0);
  const step = lesson.steps[stepIdx];
  const [panes, setPanes] = useState<Record<Pane, PaneState>>({
    // pane A starts "busy" until the first check (and the setup, if needed) is done
    a: { sql: "", running: true, history: [], txStatus: "unknown" },
    b: { sql: "", running: false, history: [], txStatus: "unknown" },
  });
  const [active, setActive] = useState<Pane>("a");
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [stats, setStats] = useState<Record<string, TableStats>>({});
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [tupleResult, setTupleResult] = useState<StatementResult | null>(null);
  const [plans, setPlans] = useState<{ label: string; plan: PlanJson }[]>([]);
  const [event, setEvent] = useState<TableEvent | null>(null);
  const [done, setDone] = useState<Set<number>>(new Set()); // moves run in this step
  const [ranStep, setRanStep] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const eventSeq = useRef(1);

  const patch = (p: Pane, v: Partial<PaneState>) => setPanes((s) => ({ ...s, [p]: { ...s[p], ...v } }));

  // Editors show the first move of each pane when the step changes
  useEffect(() => {
    const first = (p: Pane) => step.moves.find((m) => m.pane === p)?.sql ?? "";
    setPanes((s) => ({ a: { ...s.a, sql: first("a") }, b: { ...s.b, sql: first("b") } }));
    setDone(new Set());
    setRanStep(false);
    // A page drawn in an earlier step would mislead in a step that does not look at the rows.
    if (!step.moves.some((m) => /\bctid\b/.test(m.sql))) {
      setTupleResult(null);
      setEvent(null);
    }
  }, [step]);

  const pollSessions = useCallback(async () => {
    const r = await api<{ ok: boolean; sessions: SessionInfo[] }>("/api/sessions");
    if (r.ok) {
      setSessions(r.sessions);
      setPanes((s) => {
        const next = { ...s };
        for (const x of r.sessions) if (x.pane === "a" || x.pane === "b") next[x.pane] = { ...next[x.pane], txStatus: x.txStatus };
        return next;
      });
    }
  }, []);
  const anyRunning = panes.a.running || panes.b.running;
  const anyTx = sessions.some((s) => s.txStatus !== "idle");
  useEffect(() => {
    const id = setInterval(pollSessions, anyRunning || anyTx ? 1000 : 4000);
    return () => clearInterval(id);
  }, [anyRunning, anyTx, pollSessions]);

  const run = useCallback(
    // showInEditor: a step's ▶ button puts that move in the editor; Ctrl+Enter from the editor keeps the text as it is.
    async (p: Pane, sql: string, label?: string, showInEditor = false) => {
      patch(p, showInEditor ? { running: true, sql } : { running: true });
      setActive(p);
      void pollSessions();
      const r = await api<RunResponse>("/api/run", { method: "POST", json: { pane: p, sql, lang } });
      setPanes((s) => ({ ...s, [p]: { ...s[p], running: false, history: [...s[p].history, { id: histSeq++, response: r }].slice(-200), txStatus: r.txStatus ?? "unknown" } }));
      if (r.catalog) setCatalog(r.catalog);
      if (r.stats) setStats(r.stats);
      void pollSessions();
      const results = r.results ?? [];
      const tuple = [...results].reverse().find((x) => !x.error && x.columns.includes("ctid") && x.columns.includes("xmin"));
      if (tuple) setTupleResult(tuple);
      const newPlans = results.filter((x) => x.plan).map((x) => ({ label: label ?? pick(step.title), plan: x.plan as PlanJson }));
      if (newPlans.length) setPlans((ps) => [...ps, ...newPlans].slice(-6));
      const ev = [...results].reverse().find((x) => !x.error && ANIMATED.has(x.analysis.kind));
      if (ev) {
        const a = ev.analysis as { table?: string | null };
        const table = a.table ?? step.focus;
        if (table) setEvent({ id: eventSeq.current++, table, analysis: ev.analysis, rowCount: ev.rowCount, before: r.statsBefore?.[table], after: r.stats?.[table] });
      }
      return r;
    },
    [lang, pick, pollSessions, step],
  );

  const runMove = async (i: number, m: Move) => {
    setDone((d) => new Set(d).add(i));
    setRanStep(true);
    await run(m.pane, m.sql, m.note ? pick(m.note) : undefined, true);
  };

  const preparingRef = useRef(false);
  const prepare = useCallback(
    async (announce: boolean) => {
      // Only one setup at a time (a second one would close the session under the first).
      if (preparingRef.current) return;
      preparingRef.current = true;
      setPreparing(true);
      setMessage(null);
      patch("a", { running: true });
      // Close both sessions first: an open transaction would make DROP TABLE wait.
      await api("/api/sessions", { method: "POST", json: { pane: "a", action: "close" } });
      await api("/api/sessions", { method: "POST", json: { pane: "b", action: "close" } });
      const r = await api<RunResponse>("/api/run", { method: "POST", json: { pane: "a", sql: lesson.setup, lang } });
      if (r.catalog) setCatalog(r.catalog);
      if (r.stats) setStats(r.stats);
      setTupleResult(null);
      setPlans([]);
      setEvent(null);
      setPanes((s) => ({ a: { ...s.a, running: false, history: [], txStatus: "idle" }, b: { ...s.b, history: [], txStatus: "unknown" } }));
      setPreparing(false);
      preparingRef.current = false;
      setMessage(r.ok ? (announce ? t("learn.resetDone") : null) : (r.error ?? "error"));
      void pollSessions();
    },
    [lesson.setup, lang, pollSessions, t],
  );

  // First visit: load the catalog; run the setup if the lesson's tables are missing.
  const checked = useRef(false);
  useEffect(() => {
    if (checked.current) return;
    checked.current = true;
    void api<{ ok: boolean; catalog: CatalogSnapshot; stats: Record<string, TableStats> }>("/api/workspace").then((r) => {
      if (!r.ok) {
        patch("a", { running: false });
        return;
      }
      setCatalog(r.catalog);
      setStats(r.stats);
      const have = new Set(r.catalog.relations.map((x) => x.name));
      if (requiredTables(lesson).some((n) => !have.has(n))) void prepare(false);
      else patch("a", { running: false });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Leaving the lesson: do not leave a transaction (and its locks) open behind.
  const panesRef = useRef(panes);
  panesRef.current = panes;
  useEffect(
    () => () => {
      for (const p of ["a", "b"] as const)
        if (p === "b" || panesRef.current[p].txStatus === "in_transaction" || panesRef.current[p].txStatus === "in_error")
          void fetch("/api/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pane: p, action: "close" }), keepalive: true });
    },
    [],
  );

  const visuals: Visual[] = step.visual ?? lesson.visual;
  const multi = step.moves.length > 1 || lesson.panes.length > 1;
  const focusStats = step.focus ? stats[step.focus] : undefined;

  const renderVisual = (v: Visual, i: number) => {
    if (typeof v === "object") return <ScenarioAnimation key={i} scenario={v.scenario} />;
    switch (v) {
      case "schema":
        return (
          <div key={i} className="ls-schema">
            <SchemaDiagram catalog={catalog} focus={step.focus ?? event?.table} />
          </div>
        );
      case "tuples":
        return tupleResult ? (
          <TupleView key={i} result={tupleResult} table={step.focus} stats={focusStats} />
        ) : event ? (
          <TableAnimation key={i} event={{ ...event, after: stats[event.table] ?? event.after }} relation={catalog?.relations.find((r) => r.name === event.table)} />
        ) : (
          <div key={i} className="tuples muted pad">
            {t("tuples.empty")}
          </div>
        );
      case "sessions":
        return (
          <div key={i} className="ls-sessions">
            <h4>{t("sessions.title")}</h4>
            <SessionPanel sessions={sessions.filter((s) => s.pane === "a" || s.pane === "b")} />
          </div>
        );
      case "plan":
        return plans.length ? <PlanTree key={i} plan={plans[plans.length - 1].plan} title={plans[plans.length - 1].label} /> : <div key={i} className="muted pad">{t("plan.none")}</div>;
      case "compare": {
        const two = plans.slice(-2);
        if (two.length < 2) return plans.length ? <PlanTree key={i} plan={plans[plans.length - 1].plan} title={plans[plans.length - 1].label} /> : <div key={i} className="muted pad">{t("plan.none")}</div>;
        return (
          <div key={i} className="plan-compare">
            <PlanTree plan={two[0].plan} title={`① ${two[0].label}`} compact />
            <PlanTree plan={two[1].plan} title={`② ${two[1].label}`} compact />
          </div>
        );
      }
    }
  };

  const images = step.images?.[lang === "en" ? "en" : "ja"] ?? [];

  return (
    <div className="lesson">
      <section className="ls-vis">
        {images.length > 0 && <SlideView key={step.id} images={images} />}
        {visuals.map(renderVisual)}
      </section>
      <section className="ls-main">
        <div className="ls-top">
          <Link href="/learn" className="back-btn">
            ← {t("learn.backToList")}
          </Link>
          <b>
            {t("learn.lessonNo", { n: lesson.no })} · {pick(lesson.title)}
          </b>
          <div className="sp" />
          <button className="small" disabled={preparing} onClick={() => void prepare(true)}>
            ↺ {preparing ? t("learn.preparing") : t("learn.reset")}
          </button>
        </div>
        <div className="steps">
          {lesson.steps.map((s, i) => (
            <button key={s.id} className={i === stepIdx ? "cur" : i < stepIdx ? "done" : ""} onClick={() => setStepIdx(i)}>
              {i + 1} {pick(s.title)}
            </button>
          ))}
        </div>
        <div className="ls-text">
          <h4>{t("learn.stepOf", { n: stepIdx + 1, total: lesson.steps.length })}</h4>
          <b className="ls-title">{pick(step.title)}</b>
          <p className="ls-text">{pick(step.goal)}</p>
          {message && <p className="ls-msg">{message}</p>}
          {ranStep && (
            <div className="explain">
              <b>{t("learn.whatHappened")}</b>
              <p className="ls-text">{pick(step.explain)}</p>
              {stepIdx < lesson.steps.length - 1 && (
                <button className="primary small-primary" onClick={() => setStepIdx(stepIdx + 1)}>
                  {t("learn.next")} →
                </button>
              )}
            </div>
          )}
        </div>
        {multi && (
          <ol className="moves">
            {step.moves.map((m, i) => (
              <li key={i} className={done.has(i) ? "done" : ""}>
                <button className="move-run" disabled={panes[m.pane].running} onClick={() => void runMove(i, m)}>
                  ▶
                </button>
                <span className={`pane-tag pane-${m.pane}`}>{t("editor.session", { pane: m.pane.toUpperCase() })}</span>
                <code>{m.sql.split("\n").join(" ").slice(0, 90)}</code>
                {m.note && <em>{pick(m.note)}</em>}
              </li>
            ))}
          </ol>
        )}
        <div className="panes ls-panes" style={{ gridTemplateColumns: `repeat(${lesson.panes.length}, minmax(0, 1fr))` }}>
          {lesson.panes.map((p) => (
            <EditorPane
              key={p}
              pane={p}
              sql={panes[p].sql}
              onChange={(sql) => patch(p, { sql })}
              onRun={(sql) => {
                setRanStep(true);
                void run(p, sql);
              }}
              onCancel={() => void api("/api/sessions", { method: "POST", json: { pane: p, action: "cancel" } })}
              running={panes[p].running}
              waiting={sessions.some((s) => s.pane === p && s.blockedBy.length > 0)}
              txStatus={panes[p].txStatus}
              active={active === p}
              onFocus={() => setActive(p)}
            />
          ))}
        </div>
        <div className="ls-result">
          {lesson.panes.length > 1 && (
            <div className="tabs-mini">
              {lesson.panes.map((p) => (
                <button key={p} className={active === p ? "on" : ""} onClick={() => setActive(p)}>
                  {t("result.title")} · {p.toUpperCase()}
                </button>
              ))}
            </div>
          )}
          <ResultHistory entries={panes[active].history} db={status?.database?.name ?? "pls"} onClear={() => patch(active, { history: [] })} />
        </div>
      </section>
    </div>
  );
}
