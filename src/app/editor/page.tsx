"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { EditorPane } from "@/components/EditorPane";
import { ObjectTree } from "@/components/ObjectTree";
import { TablePreview } from "@/components/TablePreview";
import { ResultHistory, type HistoryEntry } from "@/components/ResultHistory";
import { SchemaDiagram } from "@/components/SchemaDiagram";
import { SessionPanel } from "@/components/SessionPanel";
import { api, useStudio } from "@/components/StudioContext";
import { TableAnimation, type TableEvent } from "@/components/TableAnimation";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";
import { LIMITS } from "@/lib/sqltext";
import type { CatalogSnapshot, Relation, RunResponse, SchemaInfo, SessionInfo, TableStats, TxStatus } from "@/lib/types";

const PANES = ["a", "b", "c"] as const;
type Pane = (typeof PANES)[number];
type PaneState = { sql: string; running: boolean; history: HistoryEntry[]; txStatus: TxStatus };
let histSeq = 1;
const MAX_HISTORY = 200;

const START_SQL: Record<Pane, string> = {
  a: "SELECT * FROM orders;\n",
  b: "",
  c: "",
};

// per-viewer conveniences (may be unavailable: private window, blocked storage)
function readPref(key: string, fallback: boolean) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}
function writePref(key: string, v: boolean) {
  try {
    localStorage.setItem(key, v ? "1" : "0");
  } catch {
    /* ignore */
  }
}

const ANIMATED = new Set(["insert", "update", "delete", "vacuum", "cluster", "truncate"]);
const EVENT_MS = 2600;

export default function WorkspacePage() {
  return (
    <WorkspaceGate>
      <Workspace />
    </WorkspaceGate>
  );
}

function Workspace() {
  const { t, lang } = useLang();
  const { generation, status } = useStudio();
  const [panes, setPanes] = useState<Pane[]>(["a"]);
  const [active, setActive] = useState<Pane>("a");
  const [state, setState] = useState<Record<Pane, PaneState>>(() =>
    Object.fromEntries(PANES.map((p) => [p, { sql: START_SQL[p], running: false, history: [], txStatus: "unknown" }])) as unknown as Record<Pane, PaneState>,
  );
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [stats, setStats] = useState<Record<string, TableStats>>({});
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [event, setEvent] = useState<TableEvent | null>(null);
  const queue = useRef<TableEvent[]>([]);
  const playing = useRef(false);
  const eventSeq = useRef(1);

  // ── object browser: schemas the learner may use, the schema drawn as ER, the table previewed ──
  const [schemas, setSchemas] = useState<SchemaInfo[]>([]);
  const [wsSchema, setWsSchema] = useState<string | null>(null);
  const [searchPath, setSearchPath] = useState<Partial<Record<Pane, string[]>>>({});
  const [openSchemas, setOpenSchemas] = useState<Set<string>>(new Set());
  const [relCache, setRelCache] = useState<Record<string, CatalogSnapshot>>({});
  const [viewSchema, setViewSchema] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ schema: string; table: string } | null>(null);
  const [previewTick, setPreviewTick] = useState(0);
  // "follow": the diagram jumps to what the SQL changed and plays the table animations (learning).
  // Off: the editor is left alone and the left side is a plain object browser.
  const [follow, setFollow] = useState(true);
  const [treeOpen, setTreeOpen] = useState(true);
  useEffect(() => {
    setFollow(readPref("pls:editor:follow", true));
    setTreeOpen(readPref("pls:editor:tree", true));
  }, []);
  const followRef = useRef(follow);
  followRef.current = follow;

  const patch = (p: Pane, v: Partial<PaneState>) => setState((s) => ({ ...s, [p]: { ...s[p], ...v } }));
  const watchRef = useRef<Partial<Record<Pane, { timer: ReturnType<typeof setTimeout>; count: number; seconds: number }>>>({});
  const [watching, setWatching] = useState<Partial<Record<Pane, number>>>({});
  const stopWatch = (p: Pane) => {
    const w = watchRef.current[p];
    if (w) clearTimeout(w.timer);
    delete watchRef.current[p];
    setWatching((s) => {
      const n = { ...s };
      delete n[p];
      return n;
    });
  };
  useEffect(() => () => Object.values(watchRef.current).forEach((w) => w && clearTimeout(w.timer)), []);

  const loadSchemas = useCallback(async () => {
    const r = await api<{ ok: boolean; schemas: SchemaInfo[]; workspace: string }>("/api/browse");
    if (!r.ok) return;
    setSchemas(r.schemas);
    setWsSchema(r.workspace);
    setViewSchema((v) => (v && r.schemas.some((s) => s.name === v) ? v : r.workspace));
    setOpenSchemas((o) => (o.size ? o : new Set([r.workspace])));
  }, []);
  const loadRelations = useCallback(async (schema: string) => {
    const r = await api<{ ok: boolean; catalog: CatalogSnapshot }>(`/api/browse?schema=${encodeURIComponent(schema)}`);
    if (r.ok) setRelCache((c) => ({ ...c, [schema]: r.catalog }));
  }, []);
  useEffect(() => {
    void loadSchemas();
  }, [generation, loadSchemas]);
  // relations of other schemas are read when they are opened or drawn
  const catalogOf = (schema: string | null): CatalogSnapshot | null => (!schema ? null : schema === wsSchema ? catalog : (relCache[schema] ?? null));
  useEffect(() => {
    if (!wsSchema) return;
    const need = new Set([...openSchemas, ...(viewSchema ? [viewSchema] : [])]);
    for (const s of need) if (s !== wsSchema && !relCache[s]) void loadRelations(s);
  }, [openSchemas, viewSchema, wsSchema, relCache, loadRelations]);

  const toggleSchema = (s: string) =>
    setOpenSchemas((o) => {
      const n = new Set(o);
      if (n.has(s)) n.delete(s);
      else n.add(s);
      return n;
    });
  const showSchema = (s: string) => {
    setViewSchema(s);
    setOpenSchemas((o) => new Set(o).add(s));
  };
  const selectTable = (schema: string, table: string) => {
    setViewSchema(schema);
    setOpenSchemas((o) => new Set(o).add(schema));
    setSelected((cur) => (cur?.schema === schema && cur.table === table ? null : { schema, table }));
    // the preview takes the panel from a running animation
    queue.current = [];
    setEvent(null);
  };

  // Initial catalog (and again after the workspace is re-created)
  useEffect(() => {
    void api<{ ok: boolean; catalog: CatalogSnapshot; stats: Record<string, TableStats> }>("/api/workspace").then((r) => {
      if (r.ok) {
        setCatalog(r.catalog);
        setStats(r.stats);
      }
    });
  }, [generation]);

  const pollSessions = useCallback(async () => {
    const r = await api<{ ok: boolean; sessions: SessionInfo[] }>("/api/sessions");
    if (r.ok) {
      setSessions(r.sessions);
      setState((s) => {
        const next = { ...s };
        for (const x of r.sessions) next[x.pane as Pane] = { ...next[x.pane as Pane], txStatus: x.txStatus };
        return next;
      });
    }
  }, []);

  // Poll the sessions quickly while something runs or a transaction is open (that is when locks matter).
  const anyRunning = PANES.some((p) => state[p].running);
  const anyTx = sessions.some((s) => s.txStatus !== "idle");
  useEffect(() => {
    const ms = anyRunning || anyTx ? 1000 : 5000;
    const id = setInterval(pollSessions, ms);
    return () => clearInterval(id);
  }, [anyRunning, anyTx, pollSessions]);

  const playNext = useCallback(() => {
    const next = queue.current.shift();
    if (!next) {
      playing.current = false;
      return;
    }
    playing.current = true;
    setEvent(next);
    setTimeout(playNext, EVENT_MS);
  }, []);

  const run = async (p: Pane, sql: string, fromWatch = false) => {
    if (!fromWatch) stopWatch(p);
    patch(p, { running: true });
    setActive(p);
    void pollSessions();
    const r = await api<RunResponse>("/api/run", { method: "POST", json: { pane: p, sql, lang } });
    // Append to the history; a watch iteration replaces its previous output instead of piling up.
    setState((s) => {
      const h = s[p].history;
      const entry = { id: histSeq++, response: r };
      const history = fromWatch && h.length ? [...h.slice(0, -1), entry] : [...h, entry].slice(-MAX_HISTORY);
      return { ...s, [p]: { ...s[p], running: false, history, txStatus: r.txStatus ?? "unknown" } };
    });
    // psql meta-commands: show the psql view; \watch: run the query again every n seconds
    const w = r.results?.find((x) => x.watch)?.watch;
    if (w && (fromWatch ? watchRef.current[p] : true)) {
      const count = fromWatch ? (watchRef.current[p]?.count ?? 0) + 1 : 1;
      if (count <= 100) {
        const timer = setTimeout(() => void run(p, w.sql, true), w.seconds * 1000);
        watchRef.current[p] = { timer, count, seconds: w.seconds };
        setWatching((s) => ({ ...s, [p]: w.seconds }));
      } else stopWatch(p);
    } else if (fromWatch) stopWatch(p);
    const changedCatalog = !!r.catalog && JSON.stringify(r.catalog) !== JSON.stringify(catalog);
    if (r.catalog) setCatalog(r.catalog);
    if (r.stats) setStats(r.stats);
    void pollSessions();
    // object browser: open the schemas this session sees, refresh counts and the other schemas' relations
    if (r.searchPath) {
      const sp = r.searchPath;
      setSearchPath((x) => ({ ...x, [p]: sp }));
      if (followRef.current) setOpenSchemas((o) => new Set([...o, ...sp]));
    }
    void loadSchemas();
    setRelCache({});
    setPreviewTick((n) => n + 1);
    if (!followRef.current) return;
    if (changedCatalog && wsSchema) setViewSchema(wsSchema);
    // Queue the animations, one per data-changing statement
    let lastTable = event?.table ?? null;
    for (const res of r.results ?? []) {
      if (res.error || !ANIMATED.has(res.analysis.kind)) continue;
      const a = res.analysis as { table?: string | null };
      const table = a.table ?? lastTable;
      if (!table) continue;
      lastTable = table;
      queue.current.push({
        id: eventSeq.current++,
        table,
        analysis: res.analysis,
        rowCount: res.rowCount,
        before: r.statsBefore?.[table],
        after: r.stats?.[table],
        uncommitted: r.txStatus !== "idle",
      });
    }
    if (!playing.current) playNext();
  };

  const cancel = (p: Pane) => void api("/api/sessions", { method: "POST", json: { pane: p, action: "cancel" } });
  const closePane = async (p: Pane) => {
    await api("/api/sessions", { method: "POST", json: { pane: p, action: "close" } });
    setPanes((ps) => ps.filter((x) => x !== p));
    patch(p, { history: [], txStatus: "unknown" });
    if (active === p) setActive("a");
    void pollSessions();
  };
  const addPane = () => {
    const free = PANES.find((p) => !panes.includes(p));
    if (free) {
      setPanes((ps) => [...ps, free].sort() as Pane[]);
      setActive(free);
    }
  };

  const waitingPane = (p: Pane) => sessions.some((s) => s.pane === p && s.blockedBy.length > 0);
  const relation = event ? catalog?.relations.find((r) => r.name === event.table) : undefined;
  const viewCatalog = catalogOf(viewSchema);
  const selRelation = selected ? catalogOf(selected.schema)?.relations.find((r) => r.name === selected.table) : undefined;
  const showEvent = follow && !!event && viewSchema === wsSchema;

  return (
    <div className="ws">
      <section className={`ws-vis${treeOpen ? " tree-open" : ""}`}>
        <aside className="ws-tree">
          <button
            className="small ghost ws-tree-toggle"
            onClick={() => {
              setTreeOpen(!treeOpen);
              writePref("pls:editor:tree", !treeOpen);
            }}
            title={t(treeOpen ? "tree.hide" : "tree.show")}
          >
            {treeOpen ? "«" : "»"}
          </button>
          {treeOpen && (
            <ObjectTree
              database={status?.database?.name ?? "pls"}
              schemas={schemas}
              relations={Object.fromEntries(schemas.map((s) => [s.name, catalogOf(s.name)?.relations as Relation[] | undefined]))}
              searchPath={searchPath[active] ?? (wsSchema ? [wsSchema] : [])}
              open={openSchemas}
              onToggle={toggleSchema}
              schema={viewSchema}
              table={selected?.schema === viewSchema ? selected.table : null}
              onSelectSchema={showSchema}
              onSelectTable={selectTable}
            />
          )}
        </aside>
        <div className="ws-vis-main">
          <div className="ws-vis-head">
            <h4>
              {t("ws.schema")}: <span className="ws-vis-schema">{viewSchema ?? "…"}</span>
            </h4>
            <label className="ws-follow inline" title={t("tree.followHint")}>
              <input
                type="checkbox"
                checked={follow}
                onChange={(e) => {
                  setFollow(e.target.checked);
                  writePref("pls:editor:follow", e.target.checked);
                  if (!e.target.checked) {
                    queue.current = [];
                    setEvent(null);
                  }
                }}
              />
              {t("tree.follow")}
            </label>
          </div>
          {viewSchema && (
            <SchemaDiagram
              key={viewSchema}
              catalog={viewCatalog}
              focus={showEvent ? event?.table : null}
              selected={selected?.schema === viewSchema ? selected.table : null}
              onSelect={(name) => selectTable(viewSchema, name)}
              layoutKey={`${status?.database?.name ?? "pls"}.${viewSchema === wsSchema ? "~workspace" : viewSchema}`}
            />
          )}
          {showEvent && event ? (
            <div className="ws-table">
              <TableAnimation event={{ ...event, after: stats[event.table] ?? event.after }} relation={relation} />
            </div>
          ) : (
            selected &&
            selRelation && (
              <div className="ws-table ws-preview">
                <TablePreview schema={selected.schema} relation={selRelation} refresh={previewTick} onClose={() => setSelected(null)} />
              </div>
            )
          )}
        </div>
      </section>
      <section className="ws-edit">
        <div className="panes" style={{ gridTemplateColumns: `repeat(${panes.length}, minmax(0, 1fr))` }}>
          {panes.map((p) => (
            <EditorPane
              key={p}
              pane={p}
              sql={state[p].sql}
              onChange={(sql) => patch(p, { sql })}
              onRun={(sql) => void run(p, sql)}
              onCancel={() => cancel(p)}
              onClose={p !== "a" ? () => void closePane(p) : undefined}
              running={state[p].running}
              waiting={waitingPane(p)}
              txStatus={state[p].txStatus}
              active={active === p}
              onFocus={() => setActive(p)}
              watching={watching[p]}
              onStopWatch={() => stopWatch(p)}
            />
          ))}
        </div>
        <div className="pane-bar">
          {panes.length < PANES.length && (
            <button className="small" onClick={addPane}>
              {t("editor.addSession")}
            </button>
          )}
          <span className="muted limits">{t("editor.limits", { lines: LIMITS.maxLines, rows: LIMITS.maxRows, timeout: LIMITS.statementTimeout })}</span>
        </div>
        <div className="ws-bottom">
          <div className="ws-result">
            <div className="tabs-mini">
              {panes.map((p) => (
                <button key={p} className={active === p ? "on" : ""} onClick={() => setActive(p)}>
                  {t("result.title")} · {p.toUpperCase()}
                </button>
              ))}
            </div>
            <ResultHistory entries={state[active].history} db={status?.database?.name ?? "pls"} onClear={() => patch(active, { history: [] })} />
          </div>
          <div className="ws-sessions">
            <h4>{t("sessions.title")}</h4>
            <SessionPanel sessions={sessions} />
          </div>
        </div>
      </section>
    </div>
  );
}
