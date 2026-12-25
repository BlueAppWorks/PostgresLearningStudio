"use client";
import { useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import type { Relation, SchemaInfo } from "@/lib/types";

// Database → schemas → relations. Schemas on the session's search_path are marked and opened by the editor;
// a schema with many relations gets a filter box.

const FILTER_FROM = 12;
const KIND_ICON: Record<Relation["kind"], string> = { table: "▦", view: "◇", matview: "◆" };

export function ObjectTree({
  database,
  schemas,
  relations,
  searchPath,
  open,
  onToggle,
  schema,
  table,
  onSelectSchema,
  onSelectTable,
}: {
  database: string;
  schemas: SchemaInfo[];
  /** relations of the opened schemas (missing = still loading) */
  relations: Record<string, Relation[] | undefined>;
  searchPath: string[];
  open: Set<string>;
  onToggle: (schema: string) => void;
  schema: string | null;
  table: string | null;
  onSelectSchema: (schema: string) => void;
  onSelectTable: (schema: string, table: string) => void;
}) {
  const { t } = useLang();
  const [filter, setFilter] = useState<Record<string, string>>({});
  // search_path first, in its order; the others after
  const ordered = [...schemas].sort((a, b) => {
    const ia = searchPath.indexOf(a.name);
    const ib = searchPath.indexOf(b.name);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) || a.name.localeCompare(b.name);
  });
  return (
    <nav className="otree" aria-label={t("tree.title")}>
      <div className="otree-db" title={t("tree.database")}>
        <span className="otree-icon">⛁</span> {database}
      </div>
      <ul>
        {ordered.map((s) => {
          const isOpen = open.has(s.name);
          const rels = relations[s.name];
          const f = (filter[s.name] ?? "").toLowerCase();
          const list = rels?.filter((r) => !f || r.name.toLowerCase().includes(f)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
          const onPath = searchPath.includes(s.name);
          return (
            <li key={s.name} className={`otree-schema${schema === s.name ? " on" : ""}`}>
              <div className="otree-row">
                <button className="otree-caret" aria-expanded={isOpen} onClick={() => onToggle(s.name)}>
                  {isOpen ? "▾" : "▸"}
                </button>
                <button className="otree-name" onClick={() => onSelectSchema(s.name)} title={t("tree.showEr")}>
                  {s.name}
                </button>
                {s.own && <span className="otree-tag own">{t(s.own === "workspace" ? "tree.own" : "tree.bench")}</span>}
                {onPath && (
                  <span className="otree-tag path" title={t("tree.searchPathHint")}>
                    path
                  </span>
                )}
                <span className="otree-count">{s.relations}</span>
              </div>
              {isOpen && (
                <div className="otree-children">
                  {(rels?.length ?? 0) >= FILTER_FROM && (
                    <input
                      className="otree-filter"
                      placeholder={t("tree.filter")}
                      value={filter[s.name] ?? ""}
                      onChange={(e) => setFilter((x) => ({ ...x, [s.name]: e.target.value }))}
                    />
                  )}
                  {!rels && <div className="otree-empty muted">…</div>}
                  {rels && !rels.length && <div className="otree-empty muted">{t("tree.empty")}</div>}
                  <ul>
                    {list?.map((r) => (
                      <li key={r.name}>
                        <button
                          className={`otree-rel rel-kind-${r.kind}${schema === s.name && table === r.name ? " on" : ""}`}
                          onClick={() => onSelectTable(s.name, r.name)}
                          title={`${s.name}.${r.name}`}
                        >
                          <span className="otree-icon">{KIND_ICON[r.kind]}</span>
                          {r.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
