"use client";
import { useEffect, useRef, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import { transcript } from "@/lib/psqlformat";
import { LIMITS } from "@/lib/sqltext";
import type { OutputBlock, RunResponse, StatementResult } from "@/lib/types";

export type ResultMode = "grid" | "psql";

function Grid({ b, nullStr }: { b: OutputBlock; nullStr?: string }) {
  return (
    <div className="grid-wrap">
      {b.title && <div className="block-title">{b.title}</div>}
      <table className="grid">
        <thead>
          <tr>
            {b.columns.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.map((row, i) => (
            <tr key={i}>
              {row.map((v, j) => (
                <td key={j} className={v === null ? "null" : b.numeric[j] ? "num" : ""}>
                  {v === null ? nullStr || "NULL" : String(v)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {b.footer && <pre className="block-footer">{b.footer.join("\n")}</pre>}
    </div>
  );
}

function errorText(t: (k: string, v?: Record<string, string | number>) => string, e: string) {
  return /^(guard|session)\./.test(e) ? t(e) : e;
}

// psql view: the whole run as a psql terminal transcript
function PsqlView({ response, db, echoHidden }: { response: RunResponse; db: string; echoHidden: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const lines = response.results.flatMap((r) => transcript(r, db, { echoHidden }));
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [response]);
  return (
    <pre className="psql-term" ref={ref}>
      {lines.map((l, i) => {
        const cls = /^\S+[=*!-]> /.test(l) ? "p-prompt" : /^ERROR: /.test(l) ? "p-err" : /^(\*{9} QUERY|\*{26})/.test(l) ? "p-hidden-mark" : undefined;
        return (
          <span key={i} className={cls}>
            {l}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

export function ResultView({ response, mode, onMode, db }: { response: RunResponse | null; mode: ResultMode; onMode: (m: ResultMode) => void; db: string }) {
  const { t } = useLang();
  const [sel, setSel] = useState<number | null>(null);
  const [echoHidden, setEchoHidden] = useState(false);
  useEffect(() => setSel(null), [response]);

  const toolbar = (hiddenCount: number) => (
    <div className="result-tools">
      <div className="seg">
        <button className={mode === "grid" ? "on" : ""} onClick={() => onMode("grid")}>
          {t("result.mode.grid")}
        </button>
        <button className={mode === "psql" ? "on" : ""} onClick={() => onMode("psql")}>
          psql
        </button>
      </div>
      {mode === "psql" && (
        <label className="inline echo-hidden" title={t("result.echoHiddenHint")}>
          <input type="checkbox" checked={echoHidden} onChange={(e) => setEchoHidden(e.target.checked)} /> -E {t("result.echoHidden")}
          {hiddenCount > 0 && <span className="badge">{hiddenCount}</span>}
        </label>
      )}
    </div>
  );

  if (!response) return <div className="result muted pad">{t("result.empty")}</div>;
  if (response.issues?.length)
    return (
      <div className="result pad">
        {response.issues.map((i, k) => (
          <div key={k} className="err">
            {i.line ? `${t("error.line", { line: i.line })}: ` : ""}
            {t(i.key, { detail: i.detail ?? "" })}
          </div>
        ))}
      </div>
    );
  if (!response.results.length && response.error) return <div className="result pad err">{errorText(t, response.error)}</div>;
  const hiddenCount = response.results.reduce((a, r) => a + (r.hidden?.length ?? 0), 0);

  if (mode === "psql")
    return (
      <div className="result">
        {toolbar(hiddenCount)}
        <PsqlView response={response} db={db} echoHidden={echoHidden} />
      </div>
    );

  const idx = sel !== null && sel < response.results.length ? sel : response.results.length - 1;
  const r: StatementResult | undefined = response.results[idx];
  return (
    <div className="result">
      {toolbar(hiddenCount)}
      <div className="result-tabs">
        {response.results.map((x, i) => (
          <button key={i} className={`${i === idx ? "on" : ""}${x.error ? " bad" : ""}`} onClick={() => setSel(i)} title={x.sql}>
            {x.error ? "✕" : "✓"} {x.analysis.kind === "meta" ? x.sql.split(/\s+/)[0] : (x.command ?? x.sql.split(/\s+/)[0].toUpperCase())}
            {x.rowCount !== null && x.command !== "SELECT" ? ` ${x.rowCount}` : ""}
          </button>
        ))}
      </div>
      {r && (
        <div className="result-body">
          <div className="result-meta">
            <code className="stmt">{r.sql.length > 160 ? `${r.sql.slice(0, 160)}…` : r.sql}</code>
            <span>
              {r.blocks
                ? ""
                : r.command === "SELECT" || r.columns.length
                  ? r.truncated
                    ? t("result.truncated", { n: LIMITS.maxRows })
                    : t(r.rows.length === 1 ? "result.row1" : "result.rows", { n: r.rows.length })
                  : (r.tag ?? t("result.ok", { command: r.command ?? "", n: r.rowCount ?? "" }))}{" "}
              · {r.ms} ms
            </span>
          </div>
          {r.error && (
            <pre className="err">
              {r.errorCode ? `[${r.errorCode}] ` : ""}
              {errorText(t, r.error)}
            </pre>
          )}
          {r.notices.length > 0 && <pre className="notices">{r.notices.join("\n")}</pre>}
          {r.blocks ? r.blocks.map((b, i) => <Grid key={i} b={b} />) : r.columns.length > 0 && <Grid b={{ columns: r.columns, rows: r.rows, numeric: r.numeric ?? [] }} nullStr={r.display?.nullStr} />}
          {r.messages && r.messages.length > 0 && <pre className="messages">{r.messages.join("\n")}</pre>}
          {r.hidden && r.hidden.length > 0 && (
            <details className="hidden-sql">
              <summary>{t("result.hiddenSql", { n: r.hidden.length })}</summary>
              {r.hidden.map((q, i) => (
                <pre key={i}>{q}</pre>
              ))}
            </details>
          )}
        </div>
      )}
    </div>
  );
}
