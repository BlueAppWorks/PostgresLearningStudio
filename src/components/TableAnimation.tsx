"use client";
import { useEffect, useRef, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import type { Analysis } from "@/lib/sqltext";
import type { Relation, TableStats } from "@/lib/types";

// A table drawn as an illustration: a fixed number of row slots, not the learner's data.
// What is real: the statement kind, its WHERE / SET text, the number of rows it touched and the
// live / dead counts from pg_stat_user_tables. The motion itself is fixed per statement kind.

export type TableEvent = {
  id: number;
  table: string;
  analysis: Analysis;
  rowCount: number | null;
  before?: TableStats;
  after?: TableStats;
  uncommitted?: boolean;
};

type Slot = { id: number; state: "live" | "dead" | "free"; fx?: "hit" | "new" | "vanish" | "freed" };

const BASE_LIVE = 6;
const MAX_SLOTS = 14;
const STEP_MS = 700;

let seq = 1;
const live = (fx?: Slot["fx"]): Slot => ({ id: seq++, state: "live", fx });

function initial(stats?: TableStats): Slot[] {
  const n = stats ? Math.min(BASE_LIVE, stats.live) : BASE_LIVE;
  const d = stats ? Math.min(stats.dead, 3) : 0;
  return [...Array.from({ length: n }, () => live()), ...Array.from({ length: d }, () => ({ id: seq++, state: "dead" as const }))];
}

// Which live slots stand for the rows the statement touched: proportional to rowCount / live rows, at least one.
function pick(slots: Slot[], rowCount: number | null, before?: TableStats): number[] {
  const liveIdx = slots.map((s, i) => (s.state === "live" ? i : -1)).filter((i) => i >= 0);
  if (!liveIdx.length || !rowCount) return [];
  const total = before?.live && before.live > 0 ? before.live : liveIdx.length;
  let k = Math.round((liveIdx.length * rowCount) / total);
  k = Math.max(1, Math.min(liveIdx.length, k));
  if (rowCount >= total) k = liveIdx.length;
  // spread the picks over the table
  const step = liveIdx.length / k;
  return Array.from({ length: k }, (_, j) => liveIdx[Math.floor(j * step + step / 2)]);
}

function place(slots: Slot[], add: Slot[]) {
  const out = [...slots];
  for (const s of add) {
    const free = out.findIndex((x) => x.state === "free");
    if (free >= 0) out[free] = s;
    else out.push(s);
  }
  return out.slice(-MAX_SLOTS);
}

export function TableAnimation({ event, relation }: { event: TableEvent | null; relation?: Relation }) {
  const { t } = useLang();
  const [slots, setSlots] = useState<Slot[]>(() => initial());
  const [caption, setCaption] = useState<string | null>(null);
  const tableRef = useRef<string | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    if (!event) return;
    timers.current.forEach(clearTimeout);
    timers.current = [];
    const later = (ms: number, f: () => void) => timers.current.push(setTimeout(f, ms));
    let start = slots;
    if (tableRef.current !== event.table) {
      start = initial(event.before ?? event.after);
      tableRef.current = event.table;
    }
    start = start.map((s) => ({ ...s, fx: undefined }));
    const a = event.analysis;
    switch (a.kind) {
      case "insert": {
        const n = Math.max(1, Math.min(event.rowCount ?? 1, 4));
        setCaption(t("anim.insert"));
        setSlots(place(start, Array.from({ length: n }, () => live("new"))));
        break;
      }
      case "delete": {
        const hits = pick(start, event.rowCount, event.before);
        setCaption(t("anim.delete"));
        setSlots(start.map((s, i) => (hits.includes(i) ? { ...s, fx: "hit" } : s)));
        later(STEP_MS * 1.4, () => setSlots((cur) => cur.map((s, i) => (hits.includes(i) ? { ...s, state: "dead", fx: "vanish" } : s))));
        break;
      }
      case "update": {
        const hits = pick(start, event.rowCount, event.before);
        setCaption(t("anim.update"));
        setSlots(start.map((s, i) => (hits.includes(i) ? { ...s, fx: "hit" } : s)));
        later(STEP_MS * 1.4, () =>
          setSlots((cur) => {
            const aged = cur.map((s, i) => (hits.includes(i) ? { ...s, state: "dead" as const, fx: "vanish" as const } : s));
            return place(aged, hits.map(() => live("new")));
          }),
        );
        break;
      }
      case "vacuum":
      case "cluster": {
        const full = a.kind === "cluster" || a.full;
        setCaption(t(full ? "anim.vacuumFull" : "anim.vacuum"));
        setSlots(start.map((s) => (s.state === "dead" ? { ...s, fx: "hit" } : s)));
        later(STEP_MS, () =>
          setSlots((cur) =>
            full
              ? cur.filter((s) => s.state === "live").map((s) => ({ ...s, fx: undefined }))
              : cur.map((s) => (s.state === "dead" ? { ...s, state: "free", fx: "freed" } : s)),
          ),
        );
        break;
      }
      case "truncate":
        setCaption(t("anim.truncate"));
        setSlots(start.map((s) => ({ ...s, fx: "vanish", state: "dead" })));
        later(STEP_MS, () => setSlots([]));
        break;
      default:
        break;
    }
    return () => timers.current.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event?.id]);

  if (!event) return null;
  const a = event.analysis;
  const where = a.kind === "update" || a.kind === "delete" ? a.where : null;
  const cols = (relation?.columns ?? []).slice(0, 4);
  const stats = event.after;

  return (
    <div className="tanim">
      <div className="tanim-head">
        <b>{t("table.title", { table: event.table })}</b>
        <span className="kind">{a.kind.toUpperCase()}</span>
        {event.rowCount !== null && <span className="count">{event.rowCount}</span>}
      </div>
      {(a.kind === "update" || a.kind === "delete") && (
        <div className="where">
          {a.kind === "update" && (
            <>
              <code className="kw">SET</code> <code>{a.set}</code>{" "}
            </>
          )}
          <code className="kw">{t("table.where")}</code> <code>{where ?? t("table.all")}</code>
        </div>
      )}
      <div className="tanim-grid" style={{ gridTemplateColumns: `repeat(${Math.max(cols.length, 3)}, 1fr)` }}>
        {(cols.length ? cols : [{ name: "…" }, { name: "…" }, { name: "…" }]).map((c, i) => (
          <div key={i} className="th">
            {c.name}
          </div>
        ))}
        {slots.map((s) => (
          <div key={s.id} className={`trow ${s.state}${s.fx ? ` fx-${s.fx}` : ""}`} style={{ gridColumn: `1 / -1` }}>
            {Array.from({ length: Math.max(cols.length, 3) }, (_, i) => (
              <span key={i} className="cell" />
            ))}
          </div>
        ))}
      </div>
      <div className="tanim-foot">
        {caption && <span className="caption">{caption}</span>}
        {stats && (
          <span className="stats">
            {t("table.live")} <b>{stats.live}</b> · {t("table.dead")} <b>{stats.dead}</b> · {t("table.lastVacuum")}{" "}
            <b>{stats.lastVacuum ? new Date(stats.lastVacuum).toLocaleTimeString() : t("table.never")}</b>
          </span>
        )}
      </div>
      <div className="tanim-note muted">{t("table.illustration")}</div>
    </div>
  );
}
