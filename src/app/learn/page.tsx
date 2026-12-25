"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { WorkspaceGate } from "@/components/WorkspaceGate";
import { useLang } from "@/i18n/LangProvider";
import type { LessonSummary, Pack } from "@/lessons/types";

type Catalog = { packs: Pack[]; lessons: LessonSummary[]; errors: string[] };

// The lesson catalog: packs (folders under lessons/), then the categories written in the lesson files.
export default function LearnPage() {
  const { t, pick } = useLang();
  const [cat, setCat] = useState<Catalog | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void fetch("/api/lessons")
      .then((r) => r.json())
      .then((j: Catalog & { ok: boolean }) => (j.ok ? setCat(j) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);

  return (
    <WorkspaceGate>
      <div className="learn-list">
        <h2>{t("learn.title")}</h2>
        <p className="muted">{t("learn.intro")}</p>
        {failed && <p className="error">{t("learn.loadFailed")}</p>}
        {!cat && !failed && <p className="muted">…</p>}
        {cat?.packs.map((p) => {
          const lessons = cat.lessons.filter((l) => l.pack === p.id).sort((a, b) => a.no - b.no);
          // categories in the order of their first lesson
          const cats: { key: string; title: LessonSummary["category"] }[] = [];
          for (const l of lessons) if (!cats.some((c) => c.key === l.category.ja)) cats.push({ key: l.category.ja, title: l.category });
          return (
            <section key={p.id} className="pack">
              {cat.packs.length > 1 && (
                <header className="pack-head">
                  <h3>{pick(p.title)}</h3>
                  {pick(p.description) && <p className="muted">{pick(p.description)}</p>}
                  {(p.author || p.url || p.license) && (
                    <p className="pack-meta muted">
                      {p.author}
                      {p.license && <> · {p.license}</>}
                      {p.url && (
                        <>
                          {" "}
                          ·{" "}
                          <a href={p.url} target="_blank" rel="noreferrer">
                            {p.url.replace(/^https?:\/\//, "")}
                          </a>
                        </>
                      )}
                    </p>
                  )}
                </header>
              )}
              {cats.map((c) => (
                <div key={c.key} className="cat">
                  {c.key && <h4 className="cat-title">{pick(c.title)}</h4>}
                  <div className="lesson-cards">
                    {lessons
                      .filter((l) => l.category.ja === c.key)
                      .map((l) => (
                        <Link key={l.slug} href={`/learn/${l.slug}`} className="lesson-card">
                          <span className="no">{l.no}</span>
                          <span className="body">
                            <b>{pick(l.title)}</b>
                            <span className="muted">{pick(l.summary)}</span>
                            <span className="meta">
                              <span className={`lvl lvl-${l.level}`}>{t(`learn.level.${l.level}`)}</span>
                              <span>{t("learn.steps", { n: l.steps })}</span>
                              {l.panes.length > 1 && <span>{t("learn.twoSessions")}</span>}
                            </span>
                          </span>
                        </Link>
                      ))}
                  </div>
                </div>
              ))}
            </section>
          );
        })}
        {cat && cat.errors.length > 0 && (
          <details className="lesson-errors">
            <summary>{t("learn.fileErrors", { n: cat.errors.length })}</summary>
            <ul>
              {cat.errors.map((e) => (
                <li key={e}>
                  <code>{e}</code>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </WorkspaceGate>
  );
}
