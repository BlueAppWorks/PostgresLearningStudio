"use client";
import { useEffect, useRef, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import type { StatementResult, TableStats } from "@/lib/types";

// A heap page drawn from real data without pageinspect: the rows of SELECT ctid, xmin, xmax, * are placed at their
// item numbers. A missing item number between visible rows is a version nobody can see any more: dead (before VACUUM)
// or free space (after VACUUM). Which one is decided from n_dead_tup.

type Item = { page: number; item: number; xmin: string; xmax: string; values: string[] };

function parse(r: StatementResult): { items: Item[]; extra: string[] } | null {
  const ci = r.columns.indexOf("ctid");
  const xi = r.columns.indexOf("xmin");
  const ai = r.columns.indexOf("xmax");
  if (ci < 0 || xi < 0) return null;
  const extraIdx = r.columns.map((_, i) => i).filter((i) => i !== ci && i !== xi && i !== ai).slice(0, 3);
  const items: Item[] = [];
  for (const row of r.rows) {
    const m = String(row[ci]).match(/^\((\d+),(\d+)\)$/);
    if (!m) continue;
    items.push({ page: Number(m[1]), item: Number(m[2]), xmin: String(row[xi]), xmax: ai >= 0 ? String(row[ai]) : "0", values: extraIdx.map((i) => (row[i] === null ? "NULL" : String(row[i]))) });
  }
  return { items: items.sort((a, b) => a.page - b.page || a.item - b.item), extra: extraIdx.map((i) => r.columns[i]) };
}

const MAX_ITEMS = 28;

export function TupleView({ result, table, stats, label }: { result: StatementResult | null; table?: string; stats?: TableStats; label?: string }) {
  const { t } = useLang();
  const prev = useRef<Map<string, string>>(new Map());
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const parsed = result ? parse(result) : null;

  useEffect(() => {
    if (!parsed) return;
    const now = new Map(parsed.items.map((i) => [`${i.page},${i.item}`, i.xmin]));
    const f = new Set<string>();
    if (prev.current.size) for (const [k, x] of now) if (prev.current.get(k) !== x) f.add(k);
    prev.current = now;
    setFresh(f);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  if (!parsed || !parsed.items.length) return <div className="tuples muted pad">{t("tuples.empty")}</div>;
  const page = parsed.items[0].page;
  const onPage = parsed.items.filter((i) => i.page === page);
  const maxItem = Math.min(MAX_ITEMS, Math.max(...onPage.map((i) => i.item)));
  const byItem = new Map(onPage.map((i) => [i.item, i]));
  const gapState = stats && stats.dead === 0 ? "free" : "dead";
  const cols = 4 + parsed.extra.length;

  return (
    <div className="tuples">
      <div className="tuples-head">
        <b>
          {table ?? label ?? ""} · heap page {page}
        </b>
        <span className="muted">{t("tuples.source")}</span>
      </div>
      <div className="tuples-grid" style={{ gridTemplateColumns: `58px repeat(${cols - 1}, minmax(0, 1fr))` }}>
        <div className="th">ctid</div>
        {parsed.extra.map((c) => (
          <div key={c} className="th">
            {c}
          </div>
        ))}
        <div className="th">xmin</div>
        <div className="th">xmax</div>
        <div className="th" />
        {Array.from({ length: maxItem }, (_, k) => k + 1).map((n) => {
          const it = byItem.get(n);
          const key = `${page},${n}`;
          if (!it)
            return (
              <div key={n} className={`trow-t gap ${gapState}`} style={{ gridColumn: "1 / -1" }}>
                <span className="ctid">
                  ({page},{n})
                </span>
                <span className="gap-label">{t(gapState === "dead" ? "tuples.dead" : "tuples.free")}</span>
              </div>
            );
          const locked = it.xmax !== "0";
          return (
            <div key={n} className={`trow-t${fresh.has(key) ? " fresh" : ""}${locked ? " locked" : ""}`} style={{ gridColumn: "1 / -1" }}>
              <span className="ctid">
                ({page},{n})
              </span>
              {it.values.map((v, i) => (
                <span key={i} className="cell-t">
                  {v}
                </span>
              ))}
              <span className="cell-t mono">{it.xmin}</span>
              <span className="cell-t mono">{it.xmax}</span>
              <span className="badge-t">{locked ? t("tuples.locked", { x: it.xmax }) : fresh.has(key) ? t("tuples.new") : ""}</span>
            </div>
          );
        })}
      </div>
      <div className="legend-t">
        <span>
          <i className="lg live" />
          {t("tuples.lg.live")}
        </span>
        <span>
          <i className="lg fresh" />
          {t("tuples.lg.new")}
        </span>
        <span>
          <i className="lg dead" />
          {t("tuples.lg.dead")}
        </span>
        <span>
          <i className="lg free" />
          {t("tuples.lg.free")}
        </span>
        {stats && (
          <span className="stats">
            n_live_tup <b>{stats.live}</b> · n_dead_tup <b>{stats.dead}</b>
          </span>
        )}
      </div>
    </div>
  );
}
