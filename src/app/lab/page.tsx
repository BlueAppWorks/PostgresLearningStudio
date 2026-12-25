"use client";
import Link from "next/link";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";
import { SCENARIOS } from "@/insights/defs";

// DBA Lab: choose a scenario first (the list will grow), then open it.
export default function LabPage() {
  const { t, pick } = useLang();
  return (
    <WorkspaceGate>
      <div className="learn-list">
        <span className="eyebrow">{t("ins.eyebrow")}</span>
        <h2>{t("ins.title")}</h2>
        <p className="muted">{t("ins.lead")}</p>
        <div className="lesson-cards">
          {SCENARIOS.map((s, i) => (
            <Link key={s.id} href={`/lab/${s.id}`} className="lesson-card">
              <span className="no lab">{i + 1}</span>
              <span className="body">
                <b>{pick(s.title)}</b>
                <span className="muted">{pick(s.sub)}</span>
                <span className="meta">
                  <span>{s.reading.map((r) => r[0].split(" ")[0]).slice(0, 3).join(" · ")}</span>
                </span>
              </span>
            </Link>
          ))}
        </div>
      </div>
    </WorkspaceGate>
  );
}
