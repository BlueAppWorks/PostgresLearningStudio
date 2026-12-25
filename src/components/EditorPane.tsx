"use client";
import { useRef } from "react";
import { useLang } from "@/i18n/LangProvider";
import { statementAt } from "@/lib/sqltext";
import type { TxStatus } from "@/lib/types";

// A plain SQL editor bound to one session.
//   Ctrl+Enter        runs the statement under the cursor (or the selection)
//   Ctrl+Shift+Enter  runs everything
export function EditorPane(props: {
  pane: string;
  sql: string;
  onChange: (sql: string) => void;
  onRun: (sql: string) => void;
  onCancel: () => void;
  onClose?: () => void;
  running: boolean;
  waiting: boolean;
  txStatus: TxStatus;
  active: boolean;
  onFocus: () => void;
  watching?: number;
  onStopWatch?: () => void;
}) {
  const { t } = useLang();
  const ref = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lines = props.sql.split("\n").length;

  const runCurrent = () => {
    const el = ref.current;
    if (!el) return;
    const selected = el.value.slice(el.selectionStart, el.selectionEnd);
    if (selected.trim()) return props.onRun(selected);
    const s = statementAt(el.value, el.selectionStart);
    if (!s) return;
    // show which statement ran: select it for a moment, then put the cursor after it
    el.focus();
    el.setSelectionRange(s.from, s.to);
    setTimeout(() => el.setSelectionRange(s.to, s.to), 450);
    props.onRun(s.text);
  };
  const runAll = () => {
    const el = ref.current;
    if (el && el.value.trim()) props.onRun(el.value);
  };

  return (
    <div className={`pane${props.active ? " active" : ""}`} onMouseDown={props.onFocus}>
      <div className="pane-head">
        <b>{t("editor.session", { pane: props.pane.toUpperCase() })}</b>
        <span className={`tx tx-${props.txStatus}`}>{t(`tx.${props.txStatus}`)}</span>
        <div className="sp" />
        {props.watching && (
          <span className="watching">
            ⟳ {t("editor.watching", { n: props.watching })}
            <button className="small" onClick={props.onStopWatch}>
              {t("editor.stopWatch")}
            </button>
          </span>
        )}
        {props.running ? (
          <>
            <span className={`muted${props.waiting ? " waiting-text" : ""}`}>{props.waiting ? t("editor.waiting") : t("editor.running")}</span>
            <button className="small" onClick={props.onCancel}>
              {t("editor.cancel")}
            </button>
          </>
        ) : (
          <>
            <button className="small ghost" onClick={runAll} title="Ctrl+Shift+Enter">
              {t("editor.runAll")}
            </button>
            <button className="run" onClick={runCurrent} title="Ctrl+Enter">
              ▶ {t("editor.run")}
            </button>
          </>
        )}
        {props.onClose && (
          <button className="small ghost" onClick={props.onClose} title={t("editor.closeSession")}>
            ✕
          </button>
        )}
      </div>
      <div className="code">
        <div className="gutter" ref={gutterRef}>
          {Array.from({ length: lines }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
        <textarea
          ref={ref}
          value={props.sql}
          spellCheck={false}
          placeholder={t("editor.placeholder")}
          onChange={(e) => props.onChange(e.target.value)}
          onScroll={(e) => {
            if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              if (props.running) return;
              if (e.shiftKey) runAll();
              else runCurrent();
            }
            if (e.key === "Tab") {
              e.preventDefault();
              const el = e.currentTarget;
              const s = el.selectionStart;
              const v = el.value;
              props.onChange(v.slice(0, s) + "  " + v.slice(el.selectionEnd));
              requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
            }
          }}
        />
      </div>
      <div className="pane-hint">{t("editor.keys")}</div>
    </div>
  );
}
