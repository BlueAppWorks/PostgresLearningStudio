"use client";
import { useEffect, useState } from "react";
import { api } from "@/components/StudioContext";
import { useLang } from "@/i18n/LangProvider";
import type { Relation, TablePreview as Preview } from "@/lib/types";

// The table picked in the diagram or the tree: its first rows, or its column definitions.
export function TablePreview({ schema, relation, refresh, onClose }: { schema: string; relation: Relation; refresh: number; onClose: () => void }) {
  const { t } = useLang();
  const [tab, setTab] = useState<"data" | "columns">("data");
  const [data, setData] = useState<Preview | null>(null);

  useEffect(() => {
    let live = true;
    setData(null);
    void api<Preview>(`/api/browse?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(relation.name)}`).then((r) => live && setData(r));
    return () => {
      live = false;
    };
  }, [schema, relation.name, refresh]);

  const marks = (col: string) => {
    const m: string[] = [];
    if (relation.pk.includes(col)) m.push("PK");
    const fk = relation.fks.find((f) => f.columns.includes(col));
    if (fk) m.push(`FK → ${fk.refTable}`);
    const idx = relation.indexes.filter((i) => !i.primary && i.columns.includes(col));
    if (idx.some((i) => i.unique)) m.push("UQ");
    else if (idx.length) m.push("IX");
    return m;
  };

  return (
    <div className="tprev">
      <div className="tprev-head">
        <b>
          {schema}.{relation.name}
        </b>
        {relation.kind !== "table" && <span className="muted">{t(relation.kind === "view" ? "diagram.view" : "diagram.matview")}</span>}
        {data?.estimate != null && relation.kind !== "view" && <span className="muted">{t("preview.estimate", { n: data.estimate.toLocaleString() })}</span>}
        <span className="tabs-mini tprev-tabs">
          <button className={tab === "data" ? "on" : ""} onClick={() => setTab("data")}>
            {t("preview.data")}
          </button>
          <button className={tab === "columns" ? "on" : ""} onClick={() => setTab("columns")}>
            {t("preview.columns")}
          </button>
        </span>
        <button className="small ghost" onClick={onClose} aria-label={t("preview.close")}>
          ✕
        </button>
      </div>
      <div className="tprev-body">
        {tab === "columns" ? (
          <table className="tprev-table">
            <thead>
              <tr>
                <th>{t("preview.col")}</th>
                <th>{t("preview.type")}</th>
                <th>NOT NULL</th>
                <th>{t("preview.keys")}</th>
              </tr>
            </thead>
            <tbody>
              {relation.columns.map((c) => (
                <tr key={c.name}>
                  <td>{c.name}</td>
                  <td>{c.type}</td>
                  <td>{c.notNull ? "✓" : ""}</td>
                  <td>{marks(c.name).join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : !data ? (
          <div className="muted">…</div>
        ) : !data.ok ? (
          <div className="tprev-error">{t(`preview.err.${["denied", "locked", "timeout"].includes(data.error ?? "") ? data.error : "error"}` as "preview.err.error")}</div>
        ) : !data.rows.length ? (
          <div className="muted">{t("preview.noRows")}</div>
        ) : (
          <>
            <table className="tprev-table">
              <thead>
                <tr>
                  {data.columns.map((c, i) => (
                    <th key={i}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, i) => (
                  <tr key={i}>
                    {row.map((v, j) => (
                      <td key={j} className={v === null ? "null" : undefined}>
                        {v ?? "NULL"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {data.more && <div className="muted tprev-more">{t("preview.more", { n: data.rows.length })}</div>}
          </>
        )}
      </div>
    </div>
  );
}
