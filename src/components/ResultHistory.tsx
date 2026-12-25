"use client";
import { Fragment, useEffect, useRef, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import { transcript } from "@/lib/psqlformat";
import type { OutputBlock, RunResponse, StatementResult } from "@/lib/types";

// Results as a psql terminal: every run is appended below the previous ones, newest at the bottom.
// A statement with rows has a small "table" button that opens the rows as a grid right under it.

export type HistoryEntry = { id: number; response: RunResponse };

function Grid({ b, nullStr }: { b: OutputBlock; nullStr?: string }) {
  return (
    <div className="grid-wrap hist-grid">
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
    </div>
  );
}

const lineClass = (l: string) =>
  /^\S+[=*!-]> /.test(l) ? "p-prompt" : /^ERROR: /.test(l) ? "p-err" : /^(\*{9} QUERY|\*{26})/.test(l) ? "p-hidden-mark" : undefined;

function Statement({ r, db, echoHidden, keyPrefix }: { r: StatementResult; db: string; echoHidden: boolean; keyPrefix: string }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const lines = transcript(r, db, { echoHidden });
  const blocks: OutputBlock[] = r.blocks ?? (r.columns.length ? [{ columns: r.columns, rows: r.rows, numeric: r.numeric ?? r.columns.map(() => false) }] : []);
  return (
    <div className="hist-stmt">
      {blocks.length > 0 && blocks.some((b) => b.rows.length) && (
        <button className={`hist-table-btn${open ? " on" : ""}`} onClick={() => setOpen((o) => !o)} title={t("hist.tableHint")}>
          ▦ {t("hist.table")}
        </button>
      )}
      <pre className="psql-lines">
        {lines.map((l, i) => (
          <span key={`${keyPrefix}-${i}`} className={lineClass(l)}>
            {l}
            {"\n"}
          </span>
        ))}
      </pre>
      {open && blocks.map((b, i) => <Grid key={i} b={b} nullStr={r.display?.nullStr} />)}
    </div>
  );
}

export function ResultHistory({ entries, db, onClear }: { entries: HistoryEntry[]; db: string; onClear: () => void }) {
  const { t } = useLang();
  const [echoHidden, setEchoHidden] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const last = entries.at(-1)?.id;
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: "smooth" });
  }, [last, echoHidden]);
  const hiddenCount = entries.reduce((a, e) => a + e.response.results.reduce((b, r) => b + (r.hidden?.length ?? 0), 0), 0);

  return (
    <div className="result hist">
      <div className="result-tools">
        <label className="inline echo-hidden" title={t("result.echoHiddenHint")}>
          <input type="checkbox" checked={echoHidden} onChange={(e) => setEchoHidden(e.target.checked)} /> -E {t("result.echoHidden")}
          {hiddenCount > 0 && <span className="badge">{hiddenCount}</span>}
        </label>
        <div className="sp" />
        <button className="small ghost" onClick={onClear} disabled={!entries.length}>
          {t("hist.clear")}
        </button>
      </div>
      <div className="psql-term hist-term" ref={ref}>
        {!entries.length && <div className="hist-empty">{t("hist.empty")}</div>}
        {entries.map((e) => (
          <Fragment key={e.id}>
            {e.response.issues?.length ? (
              <pre className="psql-lines">
                {e.response.issues.map((i, k) => (
                  <span key={k} className="p-err">
                    {i.line ? `${t("error.line", { line: i.line })}: ` : ""}
                    {t(i.key, { detail: i.detail ?? "" })}
                    {"\n"}
                  </span>
                ))}
              </pre>
            ) : !e.response.results?.length && e.response.error ? (
              <pre className="psql-lines">
                <span className="p-err">
                  {/^(guard|session)\./.test(e.response.error) ? t(e.response.error) : e.response.error}
                  {"\n"}
                </span>
              </pre>
            ) : (
              e.response.results.map((r, i) => <Statement key={i} r={r} db={db} echoHidden={echoHidden} keyPrefix={`${e.id}-${i}`} />)
            )}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
