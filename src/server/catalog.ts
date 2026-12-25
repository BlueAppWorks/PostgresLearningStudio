import "server-only";
import type { PoolClient } from "pg";
import type { CatalogSnapshot, TableStats } from "@/lib/types";

// The schema diagram follows the catalog, not the SQL text: after every run the workspace schema is read again
// and the browser animates the difference. Any way of writing DDL is therefore followed.
const SNAPSHOT_SQL = `
WITH rel AS (
  SELECT c.oid, c.relname, c.relkind
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm')
)
SELECT json_build_object(
  'relations', COALESCE((SELECT json_agg(json_build_object(
      'name', r.relname,
      'kind', CASE r.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' ELSE 'table' END,
      'columns', COALESCE((SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'notNull', a.attnotnull) ORDER BY a.attnum)
                  FROM pg_attribute a WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]'),
      'pk', COALESCE((SELECT json_agg(a.attname) FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
                  WHERE k.conrelid = r.oid AND k.contype = 'p'), '[]'),
      'indexes', COALESCE((SELECT json_agg(json_build_object(
                     'name', ic.relname, 'unique', i.indisunique, 'primary', i.indisprimary,
                     'columns', (SELECT COALESCE(json_agg(a.attname ORDER BY x.ord), '[]') FROM unnest(i.indkey::int2[]) WITH ORDINALITY x(attnum, ord)
                                 JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = x.attnum)) ORDER BY ic.relname)
                  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = r.oid), '[]'),
      'fks', COALESCE((SELECT json_agg(json_build_object(
                     'name', k.conname,
                     'columns', (SELECT json_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)),
                     'refTable', (SELECT rc.relname FROM pg_class rc WHERE rc.oid = k.confrelid),
                     'refColumns', (SELECT json_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = k.confrelid AND a.attnum = ANY (k.confkey))))
                  FROM pg_constraint k WHERE k.conrelid = r.oid AND k.contype = 'f'), '[]'),
      'sources', COALESCE((SELECT json_agg(DISTINCT src.relname)
                  FROM pg_rewrite rw
                  JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = rw.oid AND d.refclassid = 'pg_class'::regclass
                  JOIN pg_class src ON src.oid = d.refobjid
                  WHERE rw.ev_class = r.oid AND d.refobjid <> r.oid AND r.relkind IN ('v', 'm')), '[]')
    ) ORDER BY r.relname) FROM rel r), '[]')
) AS snap`;

const STATS_SQL = `
SELECT s.relname AS name, s.n_live_tup AS live, s.n_dead_tup AS dead,
       s.n_tup_ins AS ins, s.n_tup_upd AS upd, s.n_tup_hot_upd AS hot, s.n_tup_del AS del,
       s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze, s.vacuum_count, s.autovacuum_count,
       -- relpages * block size, not pg_relation_size(): that one takes a lock and would wait behind a learner's
       -- ACCESS EXCLUSIVE lock (LOCK TABLE, VACUUM FULL), freezing the app's own diagram refresh.
       c.relpages::bigint * current_setting('block_size')::int AS bytes, c.relpages AS pages, age(c.relfrozenxid) AS xid_age
FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
WHERE s.schemaname = $1`;

export async function snapshot(c: PoolClient, schema: string): Promise<CatalogSnapshot> {
  const r = await c.query(SNAPSHOT_SQL, [schema]);
  return r.rows[0].snap as CatalogSnapshot;
}

export async function tableStats(c: PoolClient, schema: string): Promise<Record<string, TableStats>> {
  const r = await c.query(STATS_SQL, [schema]);
  const out: Record<string, TableStats> = {};
  for (const row of r.rows) {
    out[row.name] = {
      live: Number(row.live),
      dead: Number(row.dead),
      ins: Number(row.ins),
      upd: Number(row.upd),
      hot: Number(row.hot),
      del: Number(row.del),
      lastVacuum: (row.last_vacuum ?? row.last_autovacuum)?.toISOString?.() ?? null,
      lastAnalyze: (row.last_analyze ?? row.last_autoanalyze)?.toISOString?.() ?? null,
      bytes: Number(row.bytes),
      pages: Number(row.pages),
      xidAge: Number(row.xid_age),
    };
  }
  return out;
}
