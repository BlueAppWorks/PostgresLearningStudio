"use client";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

// A small SVG line chart: one y-axis, recessive grid, 2px lines, a crosshair with a tooltip on hover,
// optional vertical event markers (checkpoints).

export type Series = { key: string; name: string; color: string; points: [number, number][] };

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const fmt = (v: number) => (v >= 1000 ? Math.round(v).toLocaleString() : v >= 10 ? Math.round(v).toString() : v.toFixed(1));

export function LineChart(props: {
  series: Series[];
  height: number;
  xMax?: number;
  xFormat?: (x: number) => string;
  yLabel?: string;
  unit?: string;
  markers?: { x: number; label: string }[];
  smooth?: boolean;
  hideY?: boolean;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(800);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.getBoundingClientRect().width || 800));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = props.height;
  const L = props.hideY ? 8 : 52;
  const R = 12;
  const T = 14;
  const B = 24;
  const xMax = props.xMax ?? Math.max(1, ...props.series.flatMap((s) => s.points.map((p) => p[0])));
  const yMax = niceMax(Math.max(0, ...props.series.flatMap((s) => s.points.map((p) => p[1]))) * 1.05);
  const fx = (x: number) => L + ((w - L - R) * x) / xMax;
  const fy = (y: number) => T + (H - T - B) * (1 - y / yMax);
  const xf = props.xFormat ?? ((x: number) => String(x));

  const ticksX = useMemo(() => {
    const n = 6;
    return Array.from({ length: n + 1 }, (_, i) => Math.round((xMax * i) / n));
  }, [xMax]);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const x = ((e.clientX - box.left - L) / (box.width - L - R)) * xMax;
    setHover(x < 0 || x > xMax ? null : Math.round(x));
  };

  const near = (s: Series, x: number) => {
    let best: [number, number] | null = null;
    for (const p of s.points) if (!best || Math.abs(p[0] - x) < Math.abs(best[0] - x)) best = p;
    return best;
  };

  return (
    <div className="lchart">
      <svg
        ref={ref}
        width="100%"
        height={H}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        {[0, 1, 2, 3, 4].map((k) => {
          const y = T + ((H - T - B) * k) / 4;
          return (
            <g key={k}>
              <line x1={L} x2={w - R} y1={y} y2={y} className="grid-line" />
              {!props.hideY && (
                <text x={L - 6} y={y + 4} textAnchor="end" className="axis-text">
                  {fmt(yMax * (1 - k / 4))}
                </text>
              )}
            </g>
          );
        })}
        {ticksX.map((x) => (
          <text key={x} x={fx(x)} y={H - 6} textAnchor="middle" className="axis-text">
            {xf(x)}
          </text>
        ))}
        {props.markers?.map((m, i) => (
          <g key={i}>
            <line x1={fx(m.x)} x2={fx(m.x)} y1={T} y2={H - B} className="marker-line" />
            <text x={fx(m.x) + 4} y={T + 9} className="axis-text">
              {m.label}
            </text>
          </g>
        ))}
        {props.series.map((s) => (
          <polyline
            key={s.key}
            points={s.points.map((p) => `${fx(p[0]).toFixed(1)},${fy(p[1]).toFixed(1)}`).join(" ")}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {hover !== null && (
          <g>
            <line x1={fx(hover)} x2={fx(hover)} y1={T} y2={H - B} className="crosshair" />
            {props.series.map((s) => {
              const p = near(s, hover);
              return p ? <circle key={s.key} cx={fx(p[0])} cy={fy(p[1])} r={4} fill={s.color} stroke="#fff" strokeWidth={2} /> : null;
            })}
          </g>
        )}
      </svg>
      {hover !== null && (
        <div className="tooltip" style={{ left: Math.min(fx(hover) + 12, w - 180) }}>
          <div className="tt-x">{xf(hover)}</div>
          {props.series.map((s) => {
            const p = near(s, hover);
            return (
              <div key={s.key} className="tt-row">
                <i style={{ background: s.color }} />
                <span>{s.name}</span>
                <b>
                  {p ? fmt(p[1]) : "—"} {props.unit}
                </b>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
