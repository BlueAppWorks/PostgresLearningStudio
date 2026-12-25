// Renders results the way psql prints them (aligned format, expanded format, titles, footers, prompts).
import type { OutputBlock, PsqlDisplay, StatementResult, TxStatus } from "./types";

// East Asian wide characters take two cells in a terminal.
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;
export function strWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += WIDE.test(ch) || ch.codePointAt(0)! > 0xffff ? 2 : 1;
  return w;
}
const padEnd = (s: string, w: number) => s + " ".repeat(Math.max(0, w - strWidth(s)));
const padStart = (s: string, w: number) => " ".repeat(Math.max(0, w - strWidth(s))) + s;
const center = (s: string, w: number) => {
  const total = Math.max(0, w - strWidth(s));
  const left = Math.floor(total / 2);
  return " ".repeat(left) + s + " ".repeat(total - left);
};

function cellText(v: unknown, nullStr: string) {
  return v === null || v === undefined ? nullStr : String(v);
}

function aligned(b: OutputBlock, d: PsqlDisplay): string[] {
  const n = b.columns.length;
  const cells = b.rows.map((r) => r.map((v) => cellText(v, d.nullStr).split("\n")));
  const widths = b.columns.map((c, i) => Math.max(strWidth(c), ...cells.map((r) => Math.max(...r[i].map(strWidth)))));
  const out: string[] = [];
  const total = widths.reduce((a, w) => a + w + 3, -1);
  if (b.title) out.push(center(b.title, Math.max(total, strWidth(b.title))).trimEnd());
  out.push(b.columns.map((c, i) => ` ${center(c, widths[i])} `).join("|").trimEnd());
  out.push(widths.map((w) => "-".repeat(w + 2)).join("+"));
  for (const r of cells) {
    const h = Math.max(1, ...r.map((c) => c.length));
    for (let k = 0; k < h; k++) {
      const parts: string[] = [];
      for (let i = 0; i < n; i++) {
        const lines = r[i];
        const text = lines[k] ?? "";
        const more = k < lines.length - 1;
        const body = b.numeric[i] ? padStart(text, widths[i]) : padEnd(text, widths[i]);
        parts.push(` ${body}${more ? "+" : " "}`);
      }
      out.push(parts.join("|").trimEnd());
    }
  }
  return out;
}

function expanded(b: OutputBlock, d: PsqlDisplay): string[] {
  const out: string[] = [];
  if (b.title) out.push(b.title);
  if (!b.rows.length) return [...out, "(0 rows)"];
  const hw = Math.max(...b.columns.map(strWidth));
  const values = b.rows.map((r) => r.map((v) => cellText(v, d.nullStr).split("\n")));
  const dw = Math.max(1, ...values.flatMap((r) => r.flatMap((c) => c.map(strWidth))));
  values.forEach((r, i) => {
    const head = `-[ RECORD ${i + 1} ]`;
    const left = head + "-".repeat(Math.max(0, hw + 1 - strWidth(head)));
    out.push(`${left}+${"-".repeat(dw + 1)}`);
    r.forEach((lines, j) => {
      lines.forEach((line, k) => out.push(`${padEnd(k === 0 ? b.columns[j] : "", hw)} | ${line}${k < lines.length - 1 ? "+" : ""}`.trimEnd()));
    });
  });
  return out;
}

export function formatBlock(b: OutputBlock, d: PsqlDisplay, forceExpanded = false): string[] {
  let useExpanded = forceExpanded || d.expanded === "on";
  if (!useExpanded && d.expanded === "auto") useExpanded = Math.max(...aligned(b, d).map(strWidth)) > 120;
  const lines = useExpanded ? expanded(b, d) : aligned(b, d);
  if (!useExpanded && !b.noRowCount) lines.push(`(${b.rows.length} ${b.rows.length === 1 ? "row" : "rows"})`);
  if (b.footer?.length) lines.push(...b.footer);
  return lines;
}

const PROMPT_CHAR: Record<TxStatus, string> = { idle: "=", in_transaction: "*", in_error: "!", unknown: "=" };

// One statement as a psql transcript: prompt + statement, (hidden queries), output, timing.
export function transcript(r: StatementResult, db: string, opts: { echoHidden: boolean }): string[] {
  const d = r.display ?? { expanded: "off", timing: false, nullStr: "" };
  const pc = PROMPT_CHAR[r.txBefore ?? "idle"];
  const isMeta = r.analysis.kind === "meta";
  const stmt = isMeta ? r.sql : `${r.sql};`;
  const out: string[] = stmt.split("\n").map((l, i) => `${db}${i === 0 ? pc : "-"}> ${l}`);
  if (opts.echoHidden) for (const q of r.hidden ?? []) out.push("********* QUERY **********", ...q.split("\n"), "**************************", "");
  if (r.watch) out.push(`${new Date().toString().replace(/ GMT.*$/, "")} (every ${r.watch.seconds}s)`, "");
  for (const n of r.notices) out.push(n.replace(/^(\w+): /, "$1:  "));
  if (r.error) out.push(isMeta ? r.error : `ERROR:  ${r.error}`);
  if (r.blocks) {
    r.blocks.forEach((b, i) => {
      if (i > 0) out.push("");
      out.push(...formatBlock(b, d));
    });
  } else if (!r.error && r.columns.length) {
    out.push(...formatBlock({ columns: r.columns, rows: r.rows, numeric: r.numeric ?? r.columns.map(() => false) }, d, r.expandedOnce));
    if (r.truncated) out.push("(…the sandbox shows only the first rows)");
  } else if (!r.error && !isMeta && r.tag) out.push(r.tag);
  if (r.messages?.length) out.push(...r.messages);
  if (d.timing && !isMeta) out.push(`Time: ${r.ms.toFixed(3)} ms`);
  out.push("");
  return out;
}
