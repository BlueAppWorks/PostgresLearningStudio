"use client";
import { useEffect, useMemo, useState } from "react";
import { useLang } from "@/i18n/LangProvider";

// EXPLAIN (ANALYZE, FORMAT JSON) drawn as a tree. The animation follows execution order: children before their
// parent (post-order), so the deepest nodes light up first and rows flow upwards along the edges.
// Edge width ~ actual rows (log scale); node fill ~ the node's own share of the total time (one-hue sequential ramp).

type PNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Alias?: string;
  "Index Name"?: string;
  "Join Type"?: string;
  Strategy?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Actual Total Time"?: number;
  "Plan Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Filter?: string;
  "Index Cond"?: string;
  "Hash Cond"?: string;
  "Join Filter"?: string;
  "Recheck Cond"?: string;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  "Parent Relationship"?: string;
  Plans?: PNode[];
};
export type PlanJson = { Plan: PNode; "Planning Time"?: number; "Execution Time"?: number }[];

type Laid = { n: PNode; id: number; x: number; y: number; depth: number; self: number; children: Laid[] };

const NW = 176;
const NH = 70;
const GX = 18;
const GY = 46;
const RAMP = ["#e8f1fb", "#cfe3f7", "#a9cdef", "#7cb2e4", "#4f92d6", "#2a62b8"]; // light → dark, one hue

function layout(root: PNode) {
  let leaf = 0;
  let id = 0;
  const nodes: Laid[] = [];
  const walk = (n: PNode, depth: number): Laid => {
    const children = (n.Plans ?? []).map((c) => walk(c, depth + 1));
    const total = (n["Actual Total Time"] ?? 0) * (n["Actual Loops"] ?? 1);
    const childTime = (n.Plans ?? []).reduce((a, c) => a + (c["Actual Total Time"] ?? 0) * (c["Actual Loops"] ?? 1), 0);
    const x = children.length ? (children[0].x + children[children.length - 1].x) / 2 : leaf++ * (NW + GX);
    const l: Laid = { n, id: id++, x, y: depth * (NH + GY), depth, self: Math.max(0, total - childTime), children };
    nodes.push(l);
    return l;
  };
  const root_ = walk(root, 0);
  // execution order: post-order (children first)
  const order: number[] = [];
  const post = (l: Laid) => {
    l.children.forEach(post);
    order.push(l.id);
  };
  post(root_);
  return { nodes, root: root_, width: Math.max(1, leaf) * (NW + GX) - GX, height: Math.max(...nodes.map((n) => n.y)) + NH, order };
}

function label(n: PNode) {
  const rel = n["Relation Name"] ? ` on ${n["Relation Name"]}${n.Alias && n.Alias !== n["Relation Name"] ? ` ${n.Alias}` : ""}` : "";
  const idx = n["Index Name"] ? ` using ${n["Index Name"]}` : "";
  const jt = n["Join Type"] && n["Join Type"] !== "Inner" ? ` (${n["Join Type"]})` : "";
  const strat = n.Strategy && n["Node Type"] === "Aggregate" ? `${n.Strategy} ` : "";
  return `${strat}${n["Node Type"]}${jt}${idx}${rel}`;
}

export function PlanTree({ plan, title, compact }: { plan: PlanJson; title?: string; compact?: boolean }) {
  const { t } = useLang();
  const root = plan?.[0]?.Plan;
  const L = useMemo(() => (root ? layout(root) : null), [root]);
  const [step, setStep] = useState(-1);
  const [playing, setPlaying] = useState(true);

  useEffect(() => {
    setStep(-1);
    setPlaying(true);
  }, [plan]);
  useEffect(() => {
    if (!L || !playing) return;
    if (step >= L.order.length) {
      setPlaying(false);
      return;
    }
    const id = setTimeout(() => setStep((s) => s + 1), step < 0 ? 300 : 650);
    return () => clearTimeout(id);
  }, [L, step, playing]);

  if (!L || !root) return <div className="muted pad">{t("plan.none")}</div>;
  const exec = plan[0]["Execution Time"];
  const totalSelf = L.nodes.reduce((a, n) => a + n.self, 0) || 1;
  const maxRows = Math.max(1, ...L.nodes.map((n) => (n.n["Actual Rows"] ?? 0) * (n.n["Actual Loops"] ?? 1)));
  const done = new Set(L.order.slice(0, Math.max(0, step)));
  const active = step >= 0 && step < L.order.length ? L.order[step] : -1;
  const scale = compact ? 0.82 : 1;

  const edges: { from: Laid; to: Laid }[] = [];
  L.nodes.forEach((p) => p.children.forEach((c) => edges.push({ from: c, to: p })));

  return (
    <div className="plan">
      <div className="plan-head">
        {title && <b>{title}</b>}
        {exec !== undefined && <span className="plan-time">{t("plan.exec", { ms: exec.toFixed(2) })}</span>}
        {plan[0]["Planning Time"] !== undefined && <span className="muted">{t("plan.planning", { ms: plan[0]["Planning Time"]!.toFixed(2) })}</span>}
        <div className="sp" />
        <button
          className="small"
          onClick={() => {
            setStep(-1);
            setPlaying(true);
          }}
        >
          ▶ {t("plan.replay")}
        </button>
      </div>
      <div className="plan-canvas-wrap">
        <div className="plan-canvas" style={{ width: L.width * scale, height: L.height * scale }}>
          <div style={{ transform: `scale(${scale})`, transformOrigin: "0 0", width: L.width, height: L.height, position: "relative" }}>
            <svg className="plan-edges" width={L.width} height={L.height}>
              {edges.map(({ from, to }) => {
                const rows = (from.n["Actual Rows"] ?? 0) * (from.n["Actual Loops"] ?? 1);
                const w = 1.5 + (Math.log10(rows + 1) / Math.log10(maxRows + 1)) * 7;
                const x1 = from.x + NW / 2;
                const y1 = from.y;
                const x2 = to.x + NW / 2;
                const y2 = to.y + NH;
                const on = done.has(from.id);
                return (
                  <g key={`${from.id}-${to.id}`}>
                    <path d={`M${x1} ${y1} C ${x1} ${y1 - GY / 2}, ${x2} ${y2 + GY / 2}, ${x2} ${y2}`} className={`plan-edge${on ? " on" : ""}`} strokeWidth={w} />
                    {on && (
                      <text x={(x1 + x2) / 2 + 6} y={(y1 + y2) / 2 + 4} className="plan-edge-label">
                        {rows.toLocaleString()} rows ↑
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {L.nodes.map((l) => {
              const n = l.n;
              const share = l.self / totalSelf;
              const fill = RAMP[Math.min(RAMP.length - 1, Math.floor(share * RAMP.length))];
              const dark = share * RAMP.length >= 4;
              const removed = n["Rows Removed by Filter"];
              const ord = L.order.indexOf(l.id) + 1;
              return (
                <div
                  key={l.id}
                  className={`plan-node${l.id === active ? " active" : ""}${done.has(l.id) ? " done" : ""}`}
                  style={{ left: l.x, top: l.y, width: NW, height: NH, background: done.has(l.id) || l.id === active ? fill : "#fff", color: dark && done.has(l.id) ? "#fff" : undefined }}
                  title={[n.Filter && `Filter: ${n.Filter}`, n["Index Cond"] && `Index Cond: ${n["Index Cond"]}`, n["Hash Cond"] && `Hash Cond: ${n["Hash Cond"]}`, n["Recheck Cond"] && `Recheck Cond: ${n["Recheck Cond"]}`, n["Join Filter"] && `Join Filter: ${n["Join Filter"]}`]
                    .filter(Boolean)
                    .join("\n")}
                >
                  <span className="plan-ord">{ord}</span>
                  <b className="plan-label">{label(n)}</b>
                  <span className="plan-stat">
                    {(n["Actual Rows"] ?? 0).toLocaleString()} rows{(n["Actual Loops"] ?? 1) > 1 ? ` × ${n["Actual Loops"]}` : ""} · {(n["Actual Total Time"] ?? 0).toFixed(2)} ms
                  </span>
                  <span className="plan-stat">
                    {removed ? `${t("plan.removed", { n: removed.toLocaleString() })} · ` : ""}
                    {n["Shared Hit Blocks"] !== undefined ? `buf ${((n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0)).toLocaleString()}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {!compact && <div className="plan-note muted">{t("plan.note")}</div>}
    </div>
  );
}
