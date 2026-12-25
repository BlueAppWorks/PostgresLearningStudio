"use client";
import { useEffect, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import type { Text } from "@/lessons/types";

// Fixed storyboards for what cannot be drawn from a query result (file rewrites, transaction ID wraparound).
// Each scenario is a list of frames with a caption; a seek bar lets the learner step through them.

export type Scenario = "vacuum" | "vacuumFull" | "cluster" | "freeze";
type S = "live" | "dead" | "free" | "new" | "hit";

const CAPTIONS: Record<Scenario, Text[]> = {
  vacuum: [
    { en: "Dead row versions are scattered over the pages.", ja: "dead な行の版が、ページのあちこちに残っている。" },
    { en: "VACUUM reads the pages one by one and finds the dead versions.", ja: "VACUUM がページを順に読み、dead な版を見つける。" },
    { en: "Their space becomes free and is recorded in the free space map (FSM). Readers and writers are not blocked.", ja: "その場所を空きにして、空き領域マップ（FSM）に記録する。読み書きは止めない。" },
    { en: "The next INSERT reuses a free slot. The file keeps its size.", ja: "次の INSERT は空いた場所を再利用する。ファイルの大きさは変わらない。" },
  ],
  vacuumFull: [
    { en: "After VACUUM: the old file still has 3 pages, mostly empty.", ja: "VACUUM の後：古いファイルは 3 ページのまま、中はほとんど空。" },
    { en: "VACUUM FULL takes an ACCESS EXCLUSIVE lock: every query on the table waits, even SELECT.", ja: "VACUUM FULL は ACCESS EXCLUSIVE ロックを取る。SELECT も含め、このテーブルへの問い合わせはすべて待つ。" },
    { en: "It copies only the live rows into a new file (a new filenode).", ja: "有効な行だけを、新しいファイル（新しい filenode）に写す。" },
    { en: "The old file is deleted and the lock released: 3 pages became 1.", ja: "古いファイルを消してロックを外す。3 ページが 1 ページになった。" },
  ],
  cluster: [
    { en: "The index on k is sorted; the table is in arrival order (correlation ≈ 0).", ja: "k のインデックスは k の順、テーブルは入った順でばらばら（correlation ≈ 0）。" },
    { en: "A range search on k (10 ≤ k ≤ 40) has to visit both pages.", ja: "k の範囲検索（10 ≤ k ≤ 40）は、両方のページを読みに行く。" },
    { en: "CLUSTER rewrites the table in index order into a new file (exclusive lock, like VACUUM FULL).", ja: "CLUSTER はインデックスの順に新しいファイルへ書き直す（VACUUM FULL と同じ排他ロック）。" },
    { en: "The same range now sits in one page (correlation = 1). Later updates do not keep this order.", ja: "同じ範囲が 1 ページにまとまる（correlation = 1）。この並びは、その後の更新では保たれない。" },
  ],
  freeze: [
    { en: "Transaction IDs live on a 32-bit circle. Half of it (about 2.1 billion) is the past, the other half the future.", ja: "トランザクション ID は 32 ビットの輪の上にある。今から前の半分（約 21 億）が過去、後ろの半分が未来。" },
    { en: "Time goes on. An old row's xmin drifts towards the far side of the circle…", ja: "時間がたつと、古い行の xmin は輪の反対側に近づいていく…" },
    { en: "…and past it, the row would look as if it was written in the future: invisible. This is wraparound.", ja: "…越えると、その行は「未来に書かれた行」に見えて見えなくなる。これが周回（wraparound）問題。" },
    { en: "VACUUM FREEZE marks old rows frozen: visible to everyone, never compared again. relfrozenxid moves forward.", ja: "VACUUM FREEZE は古い行を凍結する。すべてから見え、もう比べられない。relfrozenxid が前に進む。" },
  ],
};

function Page({ x, y, slots, label, dim }: { x: number; y: number; slots: (S | null)[]; label?: string; dim?: boolean }) {
  return (
    <g transform={`translate(${x},${y})`} opacity={dim ? 0.25 : 1} className="sc-move">
      <rect width={92} height={slots.length * 15 + 10} rx={6} className="sc-page" />
      {slots.map((s, i) =>
        s ? <rect key={i} x={6} y={5 + i * 15} width={80} height={12} rx={3} className={`sc-slot sc-${s}`} /> : null,
      )}
      {label && (
        <text x={46} y={slots.length * 15 + 26} textAnchor="middle" className="sc-text">
          {label}
        </text>
      )}
    </g>
  );
}

function VacuumFrame({ f }: { f: number }) {
  const base: S[][] = [
    ["live", "dead", "live", "dead", "dead", "live"],
    ["dead", "live", "dead", "dead", "live", "dead"],
    ["live", "dead", "dead", "live", "dead", "dead"],
  ];
  const pages = base.map((p, pi) =>
    p.map((s, si): S => {
      if (f >= 2 && s === "dead") return pi === 0 && si === 1 && f >= 3 ? "new" : "free";
      if (f === 1 && s === "dead") return "hit";
      return s;
    }),
  );
  return (
    <svg viewBox="0 0 420 170" className="sc-svg">
      {pages.map((p, i) => (
        <Page key={i} x={30 + i * 120} y={20} slots={p} label={`page ${i}`} />
      ))}
      {f === 1 && <rect x={24} y={12} width={346} height={108} rx={8} className="sc-scan" />}
      <text x={210} y={160} textAnchor="middle" className="sc-text">
        file: 3 pages (24 kB)
      </text>
    </svg>
  );
}

function VacuumFullFrame({ f }: { f: number }) {
  const old: (S | null)[][] = [
    ["live", "free", "live", "free", "free", "live"],
    ["free", "live", "free", "free", "live", "free"],
    ["live", "free", "free", "live", "free", "free"],
  ];
  const packed: (S | null)[] = f >= 2 ? ["new", "new", "new", "new", "new", "new"] : [null, null, null, null, null, null];
  return (
    <svg viewBox="0 0 420 190" className="sc-svg">
      <text x={20} y={16} className="sc-text">
        filenode 16384
      </text>
      {old.map((p, i) => (
        <Page key={i} x={20 + i * 100} y={24} slots={p} dim={f >= 3} />
      ))}
      {f >= 1 && f <= 2 && (
        <g>
          <rect x={150} y={150} width={130} height={24} rx={12} className="sc-lock" />
          <text x={215} y={166} textAnchor="middle" className="sc-lock-text">
            🔒 ACCESS EXCLUSIVE
          </text>
        </g>
      )}
      {f >= 2 && (
        <g>
          <text x={330} y={16} className="sc-text">
            filenode 16391
          </text>
          <Page x={320} y={24} slots={packed} />
          <path d="M 300 70 L 316 70" className="sc-arrow" markerEnd="url(#sc-arrow)" />
        </g>
      )}
      {f >= 3 && (
        <text x={150} y={170} textAnchor="middle" className="sc-text">
          3 pages → 1 page
        </text>
      )}
      <defs>
        <marker id="sc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0 0 L10 5 L0 10 z" className="sc-arrow-head" />
        </marker>
      </defs>
    </svg>
  );
}

function ClusterFrame({ f }: { f: number }) {
  const random = [42, 7, 88, 15, 63, 3, 71, 29, 94, 50, 11, 36];
  const sorted = [...random].sort((a, b) => a - b);
  const rows = f >= 2 ? sorted : random;
  const inRange = (k: number) => k >= 10 && k <= 40;
  const box = (k: number, i: number) => {
    const page = Math.floor(i / 6);
    const x = 30 + page * 120;
    const y = 24 + (i % 6) * 22;
    const hit = (f === 1 || f === 3) && inRange(k);
    return (
      <g key={k} style={{ transform: `translate(${x}px, ${y}px)` }} className="sc-move">
        <rect width={90} height={18} rx={4} className={`sc-slot ${hit ? "sc-hit" : "sc-live"}`} />
        <text x={45} y={13} textAnchor="middle" className="sc-key">
          k = {k}
        </text>
      </g>
    );
  };
  return (
    <svg viewBox="0 0 420 190" className="sc-svg">
      <text x={30} y={14} className="sc-text">
        {f >= 2 ? "table (new file)" : "table"}
      </text>
      {rows.map(box)}
      <text x={290} y={14} className="sc-text">
        index on k
      </text>
      {sorted.map((k, i) => (
        <g key={k} transform={`translate(290, ${20 + i * 13})`}>
          <rect width={100} height={11} rx={3} className={`sc-slot ${(f === 1 || f === 3) && inRange(k) ? "sc-hit" : "sc-idx"}`} />
          <text x={50} y={9} textAnchor="middle" className="sc-key small">
            {k}
          </text>
        </g>
      ))}
      {f === 2 && (
        <g>
          <rect x={60} y={166} width={130} height={20} rx={10} className="sc-lock" />
          <text x={125} y={180} textAnchor="middle" className="sc-lock-text">
            🔒 ACCESS EXCLUSIVE
          </text>
        </g>
      )}
    </svg>
  );
}

function FreezeFrame({ f }: { f: number }) {
  const cx = 150;
  const cy = 92;
  const R = 66;
  const now = [0, 30, 70, 70][f]; // degrees the current xid has advanced
  const rows = [
    { a: -40, label: "xmin 100" },
    { a: -95, label: "xmin 50" },
    { a: -130, label: "xmin 10" },
  ];
  const pt = (deg: number, r = R) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
  };
  const [nx, ny] = pt(now);
  const [lx, ly] = pt(now, R + 16); // label outside the ring
  const arc = (from: number, to: number) => {
    const [x1, y1] = pt(from);
    const [x2, y2] = pt(to);
    return `M ${cx} ${cy} L ${x1} ${y1} A ${R} ${R} 0 ${Math.abs(to - from) > 180 ? 1 : 0} 1 ${x2} ${y2} Z`;
  };
  const frozen = f >= 3;
  return (
    <svg viewBox="0 0 420 190" className="sc-svg">
      <path d={arc(now - 180, now)} className="sc-past" />
      <path d={arc(now, now + 180)} className="sc-future" />
      <circle cx={cx} cy={cy} r={R} className="sc-ring" />
      <line x1={cx} y1={cy} x2={nx} y2={ny} className="sc-now" />
      <text x={lx} y={ly + 4} textAnchor="middle" className="sc-text strong">
        now
      </text>
      {rows.map((r, i) => {
        // more than half the circle behind "now": the row would look like it comes from the future
        const danger = !frozen && now - r.a > 180;
        const [x, y] = frozen ? [300, 60 + i * 26] : pt(r.a);
        return (
          <g key={i} style={{ transform: `translate(${x}px, ${y}px)` }} className="sc-move">
            <circle r={6} className={frozen ? "sc-frozen" : danger ? "sc-danger" : "sc-row"} />
            <text x={10} y={4} className={`sc-text${danger ? " danger" : ""}`}>
              {frozen ? `❄ ${r.label} (frozen)` : r.label}
            </text>
          </g>
        );
      })}
      <text x={cx - 60} y={180} className="sc-text">
        past ≈ 2^31
      </text>
      <text x={cx + 20} y={180} className="sc-text muted-svg">
        future ≈ 2^31
      </text>
      {frozen && (
        <text x={300} y={40} className="sc-text strong">
          relfrozenxid → now
        </text>
      )}
    </svg>
  );
}

export function ScenarioAnimation({ scenario }: { scenario: Scenario }) {
  const { pick, t } = useLang();
  const frames = CAPTIONS[scenario];
  const [f, setF] = useState(0);
  const [playing, setPlaying] = useState(true);
  useEffect(() => {
    setF(0);
    setPlaying(true);
  }, [scenario]);
  useEffect(() => {
    if (!playing) return;
    if (f >= frames.length - 1) {
      setPlaying(false);
      return;
    }
    const id = setTimeout(() => setF((x) => x + 1), 2600);
    return () => clearTimeout(id);
  }, [f, playing, frames.length]);
  const Frame = { vacuum: VacuumFrame, vacuumFull: VacuumFullFrame, cluster: ClusterFrame, freeze: FreezeFrame }[scenario];
  return (
    <div className="scenario">
      <div className="sc-head">
        <b>{t(`scenario.${scenario}`)}</b>
        <span className="muted">{t("scenario.fixed")}</span>
      </div>
      <Frame f={f} />
      <div className="sc-caption">{pick(frames[f])}</div>
      <div className="sc-controls">
        <button
          className="sc-play"
          onClick={() => {
            if (f >= frames.length - 1) setF(0);
            setPlaying((p) => !p || f >= frames.length - 1);
          }}
        >
          {playing ? "❚❚" : "▶"}
        </button>
        <input type="range" min={0} max={frames.length - 1} value={f} onChange={(e) => (setPlaying(false), setF(Number(e.target.value)))} />
        <span className="muted">
          {f + 1} / {frames.length}
        </span>
      </div>
    </div>
  );
}
