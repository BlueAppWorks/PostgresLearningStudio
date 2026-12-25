"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { useLang } from "@/i18n/LangProvider";
import type { CatalogSnapshot, Relation } from "@/lib/types";

// Draws the workspace schema as boxes (tables, views, materialized views), foreign keys as links between
// columns and view lineage as dashed arrows. Whatever changed since the previous snapshot is animated,
// so the picture follows the learner's DDL however it was written.

const W = 176; // box width
const GAP_X = 44;
const GAP_Y = 22;
const HEAD = 28;
const ROW = 20;
const MAX_ROWS = 10;
const PAD = 14;
const FLASH_MS = 1600;

type Changes = { rels: Set<string>; cols: Set<string>; marks: Set<string>; fks: Set<string>; lineage: Set<string> };
const empty = (): Changes => ({ rels: new Set(), cols: new Set(), marks: new Set(), fks: new Set(), lineage: new Set() });

function diff(prev: CatalogSnapshot | null, next: CatalogSnapshot): Changes {
  const ch = empty();
  if (!prev) return ch; // first load: no animation
  const old = new Map(prev.relations.map((r) => [r.name, r]));
  for (const r of next.relations) {
    const o = old.get(r.name);
    if (!o) {
      ch.rels.add(r.name);
      r.sources.forEach((s) => ch.lineage.add(`${s}>${r.name}`));
      r.fks.forEach((f) => ch.fks.add(`${r.name}.${f.name}`));
      continue;
    }
    const oc = new Set(o.columns.map((c) => c.name));
    r.columns.forEach((c) => !oc.has(c.name) && ch.cols.add(`${r.name}.${c.name}`));
    const oi = new Set(o.indexes.map((i) => i.name));
    r.indexes.forEach((i) => !oi.has(i.name) && i.columns.forEach((c) => ch.marks.add(`${r.name}.${c}`)));
    const opk = new Set(o.pk);
    r.pk.forEach((c) => !opk.has(c) && ch.marks.add(`${r.name}.${c}`));
    const of = new Set(o.fks.map((f) => f.name));
    r.fks.forEach((f) => {
      if (!of.has(f.name)) {
        ch.fks.add(`${r.name}.${f.name}`);
        f.columns.forEach((c) => ch.marks.add(`${r.name}.${c}`));
      }
    });
    const os = new Set(o.sources);
    r.sources.forEach((s) => !os.has(s) && ch.lineage.add(`${s}>${r.name}`));
  }
  return ch;
}

type Placed = { rel: Relation; x: number; y: number; h: number; col: number; dropping?: boolean };

function boxHeight(r: Relation) {
  const n = Math.min(r.columns.length, MAX_ROWS) + (r.columns.length > MAX_ROWS ? 1 : 0);
  return HEAD + n * ROW + 6;
}

// Layout that follows the links:
// - relations joined by foreign keys or view lineage form groups (connected components); each group gets its own
//   horizontal band, so its lines stay inside the band and never cross other groups;
// - inside a group, referenced tables / view sources go left and the ones pointing at them go right
//   (column = longest path from a root, clamped to the available columns);
// - each box is placed at the average height of its neighbours already placed, so links run nearly level;
// - unlinked relations are packed at the bottom, in the order they first appeared.
function layout(rels: Relation[], order: string[], cols: number): Map<string, Placed> {
  const byName = new Map(rels.map((r) => [r.name, r]));
  const names = order.filter((n) => byName.has(n));
  const rank = new Map(names.map((n, i) => [n, i]));
  // directed edges parent -> child (referenced table -> referencing table, source -> view)
  const parents = new Map<string, Set<string>>(names.map((n) => [n, new Set()]));
  const nbrs = new Map<string, Set<string>>(names.map((n) => [n, new Set()]));
  const addEdge = (from: string, to: string) => {
    if (from === to || !byName.has(from) || !byName.has(to)) return;
    parents.get(to)!.add(from);
    nbrs.get(from)!.add(to);
    nbrs.get(to)!.add(from);
  };
  for (const n of names) {
    const r = byName.get(n)!;
    r.fks.forEach((f) => addEdge(f.refTable, n));
    r.sources.forEach((s) => addEdge(s, n));
  }

  // longest path from a root (cycles are cut by the depth guard)
  const depth = new Map<string, number>();
  const depthOf = (n: string, guard = 0): number => {
    if (depth.has(n)) return depth.get(n)!;
    if (guard > names.length) return 0;
    const ps = [...parents.get(n)!];
    const d = ps.length ? Math.max(...ps.map((p) => depthOf(p, guard + 1) + 1)) : 0;
    depth.set(n, d);
    return d;
  };

  // groups, in order of their first member's appearance
  const seen = new Set<string>();
  const groups: string[][] = [];
  const singles: string[] = [];
  for (const n of names) {
    if (seen.has(n)) continue;
    const g: string[] = [];
    const stack = [n];
    seen.add(n);
    while (stack.length) {
      const x = stack.pop()!;
      g.push(x);
      for (const y of nbrs.get(x)!) if (!seen.has(y)) (seen.add(y), stack.push(y));
    }
    if (g.length === 1) singles.push(n);
    else groups.push(g.sort((a, b) => rank.get(a)! - rank.get(b)!));
  }

  const out = new Map<string, Placed>();
  const place = (name: string, col: number, y: number) => {
    const rel = byName.get(name)!;
    const h = boxHeight(rel);
    out.set(name, { rel, x: PAD + col * (W + GAP_X), y, h, col });
    return h;
  };
  const centre = (n: string) => {
    const p = out.get(n)!;
    return p.y + p.h / 2;
  };

  let top = PAD;
  for (const g of groups) {
    const byCol: string[][] = Array.from({ length: cols }, () => []);
    for (const n of g) byCol[Math.min(depthOf(n), cols - 1)].push(n);
    const bottoms = new Array(cols).fill(top);
    byCol.forEach((members, col) => {
      // order by the average position of already placed neighbours (barycentre), then by appearance
      const want = (n: string) => {
        const ys = [...nbrs.get(n)!].filter((m) => out.has(m)).map(centre);
        return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : null;
      };
      const items = members.map((n) => ({ n, w: want(n) })).sort((a, b) => (a.w ?? Infinity) - (b.w ?? Infinity) || rank.get(a.n)! - rank.get(b.n)!);
      for (const { n, w } of items) {
        const h = boxHeight(byName.get(n)!);
        const y = Math.max(bottoms[col], w === null ? bottoms[col] : Math.round(w - h / 2));
        place(n, col, y);
        bottoms[col] = y + h + GAP_Y;
      }
    });
    top = Math.max(...bottoms) + GAP_Y;
  }

  const heights = new Array(cols).fill(top);
  for (const n of singles) {
    const col = heights.indexOf(Math.min(...heights));
    heights[col] += place(n, col, heights[col]) + GAP_Y;
  }
  return out;
}

function rowY(p: Placed, column: string) {
  const i = p.rel.columns.findIndex((c) => c.name === column);
  const idx = i < 0 || i >= MAX_ROWS ? -1 : i;
  return idx < 0 ? p.y + HEAD / 2 : p.y + HEAD + idx * ROW + ROW / 2;
}

function link(a: Placed, ay: number, b: Placed, by: number) {
  if (Math.abs(a.x - b.x) < W * 0.6) {
    const x = a.x + W;
    const bulge = x + 30;
    return `M${x} ${ay} C ${bulge} ${ay}, ${bulge} ${by}, ${x} ${by}`;
  }
  const leftToRight = a.x < b.x;
  const x1 = leftToRight ? a.x + W : a.x;
  const x2 = leftToRight ? b.x : b.x + W;
  const mid = (x1 + x2) / 2;
  return `M${x1} ${ay} C ${mid} ${ay}, ${mid} ${by}, ${x2} ${by}`;
}

type Pos = Record<string, { x: number; y: number }>;
const DRAG_PX = 4;
/** with more relations than this, only the selected one and its neighbours are drawn */
export const FOCUS_LIMIT = 40;

function loadPos(key?: string): Pos {
  if (!key) return {};
  try {
    return JSON.parse(localStorage.getItem(`pls:er:${key}`) ?? "{}") as Pos;
  } catch {
    return {};
  }
}
function savePos(key: string | undefined, pos: Pos) {
  if (!key) return;
  try {
    if (Object.keys(pos).length) localStorage.setItem(`pls:er:${key}`, JSON.stringify(pos));
    else localStorage.removeItem(`pls:er:${key}`);
  } catch {
    /* storage unavailable: positions last until reload */
  }
}

/** The relation and its direct neighbours (foreign keys either way, view sources and dependants). */
export function neighbourhood(rels: Relation[], name: string): Set<string> {
  const keep = new Set([name]);
  for (const r of rels) {
    if (r.name === name) {
      r.fks.forEach((f) => keep.add(f.refTable));
      r.sources.forEach((s) => keep.add(s));
    } else if (r.fks.some((f) => f.refTable === name) || r.sources.includes(name)) keep.add(r.name);
  }
  return keep;
}

export function SchemaDiagram({
  catalog,
  focus,
  selected,
  onSelect,
  layoutKey,
}: {
  catalog: CatalogSnapshot | null;
  focus?: string | null;
  /** highlighted by a click (opens the preview) */
  selected?: string | null;
  onSelect?: (name: string) => void;
  /** where dragged positions are remembered (per schema); without it they last until the page is left */
  layoutKey?: string;
}) {
  const { t } = useLang();
  const [pos, setPos] = useState<Pos>(() => loadPos(layoutKey));
  const drag = useRef<{ name: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const prevRef = useRef<CatalogSnapshot | null>(null);
  const orderRef = useRef<string[]>([]);
  const [changes, setChanges] = useState<Changes>(empty);
  const [ghosts, setGhosts] = useState<Placed[]>([]);
  const lastPlaced = useRef<Map<string, Placed>>(new Map());

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const cols = Math.max(2, Math.floor((width - PAD * 2 + GAP_X) / (W + GAP_X)));

  // Keep the order in which relations first appeared, so boxes do not jump around.
  if (catalog) {
    const names = new Set(catalog.relations.map((r) => r.name));
    const known = new Set(orderRef.current);
    const tables = catalog.relations.filter((r) => r.kind === "table" && !known.has(r.name)).map((r) => r.name);
    const views = catalog.relations.filter((r) => r.kind !== "table" && !known.has(r.name)).map((r) => r.name);
    orderRef.current = [...orderRef.current.filter((n) => names.has(n)), ...tables, ...views];
  }
  const many = !!catalog && catalog.relations.length > FOCUS_LIMIT;
  const shown = useMemo(() => {
    if (!catalog) return [];
    if (!many) return catalog.relations;
    const target = selected ?? focus;
    if (!target) return [];
    const keep = neighbourhood(catalog.relations, target);
    return catalog.relations.filter((r) => keep.has(r.name));
  }, [catalog, many, selected, focus]);
  const auto = useMemo(() => (catalog ? layout(shown, orderRef.current, cols) : new Map<string, Placed>()), [catalog, shown, cols]);
  // In focus mode (many relations) the picture changes with every selection, so dragged positions are not applied.
  const placed = useMemo(() => {
    if (many) return auto;
    const m = new Map<string, Placed>();
    for (const [n, p] of auto) m.set(n, pos[n] ? { ...p, x: pos[n].x, y: pos[n].y } : p);
    return m;
  }, [auto, pos, many]);

  const onPointerDown = (e: RPointerEvent, p: Placed) => {
    if (e.button !== 0) return;
    drag.current = { name: p.rel.name, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    if (many) return; // focus mode: click only
    if (!d.moved) setDragging(d.name);
    d.moved = true;
    setPos((ps) => ({ ...ps, [d.name]: { x: Math.max(0, Math.round(d.ox + dx)), y: Math.max(0, Math.round(d.oy + dy)) } }));
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    setDragging(null);
    if (d.moved) setPos((ps) => (savePos(layoutKey, ps), ps));
    else onSelect?.(d.name);
  };
  const resetLayout = () => {
    setPos({});
    savePos(layoutKey, {});
  };

  useEffect(() => {
    if (!catalog) return;
    const ch = diff(prevRef.current, catalog);
    const dropped = prevRef.current ? [...lastPlaced.current.values()].filter((p) => !catalog.relations.some((r) => r.name === p.rel.name)) : [];
    prevRef.current = catalog;
    lastPlaced.current = placed;
    setChanges(ch);
    if (dropped.length) setGhosts(dropped.map((d) => ({ ...d, dropping: true })));
    const timer = setTimeout(() => {
      setChanges(empty());
      setGhosts([]);
    }, FLASH_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog]);

  const all = [...placed.values(), ...ghosts.filter((g) => !placed.has(g.rel.name))];
  const height = Math.max(240, ...all.map((p) => p.y + p.h + PAD));
  const canvasWidth = Math.max(width, ...all.map((p) => p.x + W + PAD));

  const edges: { key: string; d: string; kind: "fk" | "lineage"; isNew: boolean }[] = [];
  for (const p of placed.values()) {
    for (const f of p.rel.fks) {
      const target = placed.get(f.refTable);
      if (!target) continue;
      const key = `${p.rel.name}.${f.name}`;
      edges.push({ key, kind: "fk", isNew: changes.fks.has(key), d: link(p, rowY(p, f.columns[0]), target, rowY(target, f.refColumns?.[0] ?? "")) });
    }
    for (const s of p.rel.sources) {
      const src = placed.get(s);
      if (!src) continue;
      const key = `${s}>${p.rel.name}`;
      edges.push({ key, kind: "lineage", isNew: changes.lineage.has(key), d: link(src, src.y + HEAD / 2, p, p.y + HEAD / 2) });
    }
  }

  const marksOf = (r: Relation, col: string) => {
    const m: string[] = [];
    if (r.pk.includes(col)) m.push("PK");
    if (r.fks.some((f) => f.columns.includes(col))) m.push("FK");
    const idx = r.indexes.filter((i) => !i.primary && i.columns.includes(col));
    if (idx.some((i) => i.unique)) m.push("UQ");
    else if (idx.length) m.push("IX");
    return m;
  };

  return (
    <div className="diagram" ref={wrapRef}>
      {catalog && catalog.relations.length === 0 && <div className="diagram-empty muted">{t("diagram.empty")}</div>}
      {!many && Object.keys(pos).length > 0 && (
        <button className="small diagram-reset" onClick={resetLayout}>
          {t("diagram.resetLayout")}
        </button>
      )}
      {many && (
        <div className={`diagram-many muted${shown.length ? " top" : ""}`}>{t("diagram.many", { n: catalog!.relations.length })}</div>
      )}
      <div className="diagram-canvas" style={{ height, width: canvasWidth }}>
        <svg className="edges" width={canvasWidth} height={height}>
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0 0 L10 5 L0 10 z" className="arrow-head" />
            </marker>
            <marker id="dot" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6">
              <circle cx="5" cy="5" r="4" className="dot" />
            </marker>
          </defs>
          {edges.map((e) => (
            <path
              key={e.key}
              d={e.d}
              pathLength={1}
              className={`edge edge-${e.kind}${e.isNew ? " edge-new" : ""}`}
              markerEnd={e.kind === "lineage" ? "url(#arrow)" : "url(#dot)"}
              markerStart={e.kind === "fk" ? "url(#dot)" : undefined}
            />
          ))}
        </svg>
        {all.map((p) => {
          const r = p.rel;
          const isNew = changes.rels.has(r.name);
          return (
            <div
              key={r.name}
              className={`rel rel-${r.kind}${isNew ? " rel-new" : ""}${p.dropping ? " rel-drop" : ""}${focus === r.name ? " rel-focus" : ""}${selected === r.name ? " rel-selected" : ""}${dragging === r.name ? " rel-dragging" : ""}`}
              style={{ transform: `translate(${p.x}px, ${p.y}px)`, width: W }}
              onPointerDown={p.dropping ? undefined : (e) => onPointerDown(e, p)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              title={onSelect ? t("diagram.hint") : undefined}
            >
              <div className="rel-head">
                <span className="rel-name">{r.name}</span>
                {r.kind !== "table" && <span className="rel-kind">{t(r.kind === "view" ? "diagram.view" : "diagram.matview")}</span>}
              </div>
              {r.columns.slice(0, MAX_ROWS).map((c) => {
                const marks = marksOf(r, c.name);
                const key = `${r.name}.${c.name}`;
                return (
                  <div key={c.name} className={`rel-col${changes.cols.has(key) ? " col-new" : ""}`}>
                    <span className="col-name">
                      {marks.map((m) => (
                        <b key={m} className={`mark mark-${m}${changes.marks.has(key) ? " mark-new" : ""}`}>
                          {m}
                        </b>
                      ))}
                      {c.name}
                    </span>
                    <em>{c.type.replace("character varying", "varchar").replace("timestamp without time zone", "timestamp")}</em>
                  </div>
                );
              })}
              {r.columns.length > MAX_ROWS && <div className="rel-col more">+{r.columns.length - MAX_ROWS}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
