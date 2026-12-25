"use client";
import { useLang } from "@/i18n/LangProvider";
import type { SessionInfo } from "@/lib/types";

// Side-by-side state of the learner's sessions: transaction id, state, wait event, locks and who waits for whom.
export function SessionPanel({ sessions }: { sessions: SessionInfo[] }) {
  const { t } = useLang();
  if (!sessions.length) return <div className="sessions muted pad">{t("sessions.none")}</div>;
  const paneOf = (pid: number) => sessions.find((s) => s.pid === pid)?.pane;
  return (
    <div className="sessions">
      {sessions.map((s) => (
        <div key={s.pane} className={`sess tx-${s.txStatus}${s.blockedBy.length ? " blocked" : ""}`}>
          <div className="sess-head">
            <b>{t("editor.session", { pane: s.pane.toUpperCase() })}</b>
            <span className="mono muted">pid {s.pid}</span>
            <span className={`tx tx-${s.txStatus}`}>{t(`tx.${s.txStatus}`)}</span>
          </div>
          <div className="sess-line mono">
            {t("sessions.xid")} {s.xid ?? "—"} · {s.state ?? "—"}
            {s.waitEvent && <span className="wait"> · {s.waitEvent}</span>}
          </div>
          {s.blockedBy.length > 0 && (
            <div className="sess-wait">
              ⏳ {s.blockedBy.map((p) => (paneOf(p) ? t("sessions.waitsFor", { pane: paneOf(p)!.toUpperCase() }) : `pid ${p}`)).join(", ")}
            </div>
          )}
          {s.locks.length > 0 && (
            <div className="locks">
              {s.locks.slice(0, 6).map((l, i) => (
                <span key={i} className={`lock${l.granted ? "" : " waiting"}`} title={l.locktype}>
                  {l.relation ?? l.locktype}
                  {l.relation && l.locktype !== "relation" ? ` (${l.locktype})` : ""} · {l.mode.replace("Lock", "")}
                </span>
              ))}
              {s.locks.length > 6 && <span className="lock more">+{s.locks.length - 6}</span>}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
