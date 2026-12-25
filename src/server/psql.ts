import "server-only";
import type pg from "pg";
import type { PaneSession } from "./sessions";
import type { OutputBlock } from "@/lib/types";

// psql meta-commands, emulated by the app. Each one runs ordinary catalog queries in the learner's session —
// exactly what psql does — and the queries are returned as `hidden` so the learner can read them (psql -E).
// Output follows psql's layout and English wording; the browser renders it like a psql terminal.

export type MetaResult = {
  blocks?: OutputBlock[];
  messages?: string[];
  error?: string;
  hidden: string[];
  rerun?: { sql: string; expanded?: boolean; gset?: string | null }; // \g, \gx, \gset on the query buffer
  watch?: number; // \watch n on the query buffer
  closeSession?: boolean; // \q
  reconnect?: boolean; // \c to the same database: a fresh session
};

type Ctx = { session: PaneSession; lang: "en" | "ja"; database: string };

const NUMERIC_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700]);

// ── argument parsing (psql: whitespace separated, '...' and "..." quoted) ──
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    let tok = "";
    while (i < line.length && !/\s/.test(line[i])) {
      const q = line[i];
      if (q === "'" || q === '"') {
        let j = i + 1;
        let body = "";
        while (j < line.length) {
          if (line[j] === q && line[j + 1] === q) (body += q, (j += 2));
          else if (line[j] === q) break;
          else body += line[j++];
        }
        // single quotes are removed; double quotes are kept (they matter in patterns)
        tok += q === "'" ? body : `"${body}"`;
        i = j + 1;
      } else tok += line[i++];
    }
    out.push(tok);
  }
  return out;
}

// ── name patterns (psql's processSQLNamePattern, simplified) ──
// "orders", "ord*", "ws_*.orders", "\"MixedCase\"": unquoted parts fold to lower case, * → .*, ? → .
function patternParts(pattern: string): string[] {
  const parts: string[] = [""];
  let inQuote = false;
  for (const ch of pattern) {
    if (ch === '"') inQuote = !inQuote;
    else if (ch === "." && !inQuote) parts.push("");
    else parts[parts.length - 1] += inQuote ? `\u0000${ch}` : ch;
  }
  return parts.map((p) => {
    let re = "";
    for (let k = 0; k < p.length; k++) {
      if (p[k] === "\u0000") {
        re += p[++k].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        continue;
      }
      const ch = p[k];
      if (ch === "*") re += ".*";
      else if (ch === "?") re += ".";
      else if (/[$()|[\]{}^+\\]/.test(ch)) re += `\\${ch}`;
      else re += ch.toLowerCase();
    }
    return re;
  });
}

function nameFilter(
  client: pg.Client,
  pattern: string | undefined,
  o: { schemaCol: string; nameCol: string; visible?: string; system: boolean },
): string {
  const lit = (s: string) => client.escapeLiteral(s);
  if (!pattern) {
    const user = `${o.schemaCol} <> 'pg_catalog'\n      AND ${o.schemaCol} <> 'information_schema'\n      AND ${o.schemaCol} !~ '^pg_toast'`;
    const vis = o.visible ? `\n      AND ${o.visible}` : "";
    return o.system ? (o.visible ? o.visible : "true") : `${user}${vis}`;
  }
  const parts = patternParts(pattern);
  if (parts.length === 1) {
    const vis = o.visible ? `\n      AND ${o.visible}` : "";
    return `${o.nameCol} OPERATOR(pg_catalog.~) ${lit(`^(${parts[0]})$`)} COLLATE pg_catalog.default${vis}`;
  }
  const [schema, name] = parts.slice(-2);
  const conds: string[] = [];
  if (name && name !== ".*") conds.push(`${o.nameCol} OPERATOR(pg_catalog.~) ${lit(`^(${name})$`)} COLLATE pg_catalog.default`);
  if (schema && schema !== ".*") conds.push(`${o.schemaCol} OPERATOR(pg_catalog.~) ${lit(`^(${schema})$`)} COLLATE pg_catalog.default`);
  return conds.length ? conds.join("\n      AND ") : "true";
}

async function query(ctx: Ctx, hidden: string[], sql: string) {
  hidden.push(sql.trim());
  const r = await ctx.session.client.query({ text: sql, rowMode: "array" });
  const fields = (r.fields ?? []) as { name: string; dataTypeID: number }[];
  return { columns: fields.map((f) => f.name), numeric: fields.map((f) => NUMERIC_OIDS.has(f.dataTypeID)), rows: (r.rows ?? []) as unknown[][] };
}

function block(title: string | undefined, q: { columns: string[]; numeric: boolean[]; rows: unknown[][] }, footer?: string[]): OutputBlock {
  return { title, columns: q.columns, rows: q.rows, numeric: q.numeric, footer };
}

// ── \d family: list relations ──
const KIND_LETTERS: Record<string, string[]> = { t: ["r", "p"], i: ["i", "I"], v: ["v"], m: ["m"], s: ["S"], E: ["f"] };

async function listRelations(ctx: Ctx, h: string[], letters: string, plus: boolean, system: boolean, pattern?: string): Promise<MetaResult> {
  const kinds = [...new Set([...letters].flatMap((l) => KIND_LETTERS[l] ?? []))];
  const showIdx = letters.includes("i");
  const sql = `SELECT n.nspname as "Schema",
  c.relname as "Name",
  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'i' THEN 'index' WHEN 'S' THEN 'sequence' WHEN 't' THEN 'TOAST table' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index' END as "Type",
  pg_catalog.pg_get_userbyid(c.relowner) as "Owner"${showIdx ? `,\n  c2.relname as "Table"` : ""}${
    plus
      ? `,
  CASE c.relpersistence WHEN 'p' THEN 'permanent' WHEN 't' THEN 'temporary' WHEN 'u' THEN 'unlogged' END as "Persistence",
  am.amname as "Access method",
  pg_catalog.pg_size_pretty(pg_catalog.pg_table_size(c.oid)) as "Size",
  pg_catalog.obj_description(c.oid, 'pg_class') as "Description"`
      : ""
  }
FROM pg_catalog.pg_class c
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam${showIdx ? `\n     LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid\n     LEFT JOIN pg_catalog.pg_class c2 ON i.indrelid = c2.oid` : ""}
WHERE c.relkind IN (${kinds.map((k) => `'${k}'`).join(",")})
      AND ${nameFilter(ctx.session.client, pattern, { schemaCol: "n.nspname", nameCol: "c.relname", visible: "pg_catalog.pg_table_is_visible(c.oid)", system })}
ORDER BY 1,2;`;
  const q = await query(ctx, h, sql);
  if (!q.rows.length) return { hidden: h, messages: [pattern ? `Did not find any relation named "${pattern}".` : "Did not find any relations."] };
  return { hidden: h, blocks: [block("List of relations", q)] };
}

// ── \d NAME: describe ──
async function describe(ctx: Ctx, h: string[], plus: boolean, system: boolean, pattern: string): Promise<MetaResult> {
  const c = ctx.session.client;
  const found = await query(
    ctx,
    h,
    `SELECT c.oid,
  n.nspname,
  c.relname,
  c.relkind
FROM pg_catalog.pg_class c
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE ${nameFilter(c, pattern, { schemaCol: "n.nspname", nameCol: "c.relname", visible: "pg_catalog.pg_table_is_visible(c.oid)", system: true })}
ORDER BY 2, 3;`,
  );
  if (!found.rows.length) return { hidden: h, error: `Did not find any relation named "${pattern}".` };
  const blocks: OutputBlock[] = [];
  for (const [oid, nsp, rel, kind] of found.rows as [number, string, string, string][]) {
    const name = `${nsp}.${rel}`;
    const kindName: Record<string, string> = { r: "Table", p: "Partitioned table", v: "View", m: "Materialized view", i: "Index", I: "Partitioned index", S: "Sequence", f: "Foreign table", c: "Composite type", t: "TOAST table" };
    const title = `${kindName[kind] ?? "Relation"} "${name}"`;
    if (kind === "S") {
      const q = await query(
        ctx,
        h,
        `SELECT pg_catalog.format_type(seqtypid, NULL) AS "Type",
       seqstart AS "Start",
       seqmin AS "Minimum",
       seqmax AS "Maximum",
       seqincrement AS "Increment",
       CASE WHEN seqcycle THEN 'yes' ELSE 'no' END AS "Cycles?",
       seqcache AS "Cache"
FROM pg_catalog.pg_sequence
WHERE seqrelid = '${oid}';`,
      );
      const owned = await query(
        ctx,
        h,
        `SELECT pg_catalog.quote_ident(nspname) || '.' || pg_catalog.quote_ident(relname) || '.' || pg_catalog.quote_ident(attname)
FROM pg_catalog.pg_class c
INNER JOIN pg_catalog.pg_depend d ON c.oid = d.refobjid
INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
INNER JOIN pg_catalog.pg_attribute a ON (a.attrelid = c.oid AND a.attnum = d.refobjsubid)
WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
 AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
 AND d.objid = '${oid}'
 AND d.deptype IN ('a', 'i');`,
      );
      blocks.push(block(title, q, owned.rows.length ? [`Owned by: ${owned.rows[0][0]}`] : undefined));
      continue;
    }
    if (kind === "i" || kind === "I") {
      const q = await query(
        ctx,
        h,
        `SELECT a.attname AS "Column",
  pg_catalog.format_type(a.atttypid, a.atttypmod) AS "Type",
  CASE WHEN a.attnum <= i.indnkeyatts THEN 'yes' ELSE 'no' END AS "Key?",
  pg_catalog.pg_get_indexdef(a.attrelid, a.attnum, TRUE) AS "Definition"
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_index i ON i.indexrelid = a.attrelid
WHERE a.attrelid = '${oid}' AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum;`,
      );
      const info = await query(
        ctx,
        h,
        `SELECT i.indisunique, i.indisprimary, i.indisvalid, am.amname, c2.relname, n2.nspname
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
JOIN pg_catalog.pg_am am ON am.oid = c.relam
JOIN pg_catalog.pg_class c2 ON c2.oid = i.indrelid
JOIN pg_catalog.pg_namespace n2 ON n2.oid = c2.relnamespace
WHERE i.indexrelid = '${oid}';`,
      );
      const [uniq, prim, valid, am, tbl, tns] = info.rows[0] as [boolean, boolean, boolean, string, string, string];
      const f = `${prim ? "primary key, " : uniq ? "unique, " : ""}${am}, for table "${tns}.${tbl}"${valid ? "" : ", invalid"}`;
      blocks.push(block(title, q, [f]));
      continue;
    }
    // tables, views, materialized views
    const cols = await query(
      ctx,
      h,
      `SELECT a.attname AS "Column",
  pg_catalog.format_type(a.atttypid, a.atttypmod) AS "Type",
  (SELECT c.collname FROM pg_catalog.pg_collation c, pg_catalog.pg_type t
   WHERE c.oid = a.attcollation AND t.oid = a.atttypid AND a.attcollation <> t.typcollation) AS "Collation",
  CASE WHEN a.attnotnull THEN 'not null' ELSE '' END AS "Nullable",
  CASE WHEN a.attidentity = 'a' THEN 'generated always as identity'
       WHEN a.attidentity = 'd' THEN 'generated by default as identity'
       WHEN a.attgenerated = 's' THEN 'generated always as (' || pg_catalog.pg_get_expr(d.adbin, d.adrelid, true) || ') stored'
       ELSE pg_catalog.pg_get_expr(d.adbin, d.adrelid, true) END AS "Default"${
         plus
           ? `,
  CASE a.attstorage WHEN 'p' THEN 'plain' WHEN 'e' THEN 'external' WHEN 'm' THEN 'main' WHEN 'x' THEN 'extended' END AS "Storage",
  pg_catalog.col_description(a.attrelid, a.attnum) AS "Description"`
           : ""
       }
FROM pg_catalog.pg_attribute a
LEFT JOIN pg_catalog.pg_attrdef d ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
WHERE a.attrelid = '${oid}' AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum;`,
    );
    const footer: string[] = [];
    if (kind === "r" || kind === "p" || kind === "m") {
      const idx = await query(
        ctx,
        h,
        `SELECT c2.relname, i.indisprimary, i.indisunique, i.indisvalid,
  pg_catalog.pg_get_indexdef(i.indexrelid, 0, true),
  con.contype
FROM pg_catalog.pg_class c, pg_catalog.pg_class c2, pg_catalog.pg_index i
  LEFT JOIN pg_catalog.pg_constraint con ON (conrelid = i.indrelid AND conindid = i.indexrelid AND contype IN ('p','u','x'))
WHERE c.oid = '${oid}' AND c.oid = i.indrelid AND i.indexrelid = c2.oid
ORDER BY i.indisprimary DESC, c2.relname;`,
      );
      if (idx.rows.length) {
        footer.push("Indexes:");
        for (const [iname, prim, uniq, valid, def, contype] of idx.rows as [string, boolean, boolean, boolean, string, string | null][]) {
          const using = def.replace(/^.* USING /, "");
          const label = prim ? "PRIMARY KEY, " : uniq ? (contype === "u" ? "UNIQUE CONSTRAINT, " : "UNIQUE, ") : "";
          footer.push(`    "${iname}" ${label}${using}${valid ? "" : " INVALID"}`);
        }
      }
      const checks = await query(
        ctx,
        h,
        `SELECT r.conname, pg_catalog.pg_get_constraintdef(r.oid, true)
FROM pg_catalog.pg_constraint r
WHERE r.conrelid = '${oid}' AND r.contype = 'c'
ORDER BY 1;`,
      );
      if (checks.rows.length) {
        footer.push("Check constraints:");
        for (const [n, d] of checks.rows as [string, string][]) footer.push(`    "${n}" ${d}`);
      }
      const fks = await query(
        ctx,
        h,
        `SELECT conname, pg_catalog.pg_get_constraintdef(r.oid, true) as condef
FROM pg_catalog.pg_constraint r
WHERE r.conrelid = '${oid}' AND r.contype = 'f'
ORDER BY conname;`,
      );
      if (fks.rows.length) {
        footer.push("Foreign-key constraints:");
        for (const [n, d] of fks.rows as [string, string][]) footer.push(`    "${n}" ${d}`);
      }
      const refs = await query(
        ctx,
        h,
        `SELECT conname, conrelid::pg_catalog.regclass AS ontable,
       pg_catalog.pg_get_constraintdef(oid, true) AS condef
FROM pg_catalog.pg_constraint c
WHERE confrelid = '${oid}' AND contype = 'f'
ORDER BY conname;`,
      );
      if (refs.rows.length) {
        footer.push("Referenced by:");
        for (const [n, t, d] of refs.rows as [string, string, string][]) footer.push(`    TABLE "${t}" CONSTRAINT "${n}" ${d}`);
      }
      const trg = await query(
        ctx,
        h,
        `SELECT t.tgname, pg_catalog.pg_get_triggerdef(t.oid, true)
FROM pg_catalog.pg_trigger t
WHERE t.tgrelid = '${oid}' AND NOT t.tgisinternal
ORDER BY 1;`,
      );
      if (trg.rows.length) {
        footer.push("Triggers:");
        for (const [, d] of trg.rows as [string, string][]) footer.push(`    ${d.replace(/^CREATE (CONSTRAINT )?TRIGGER /, "")}`);
      }
      if (plus) {
        const am = await query(ctx, h, `SELECT am.amname FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam WHERE c.oid = '${oid}';`);
        if (am.rows[0]?.[0]) footer.push(`Access method: ${am.rows[0][0]}`);
      }
    }
    if ((kind === "v" || kind === "m") && plus) {
      const def = await query(ctx, h, `SELECT pg_catalog.pg_get_viewdef('${oid}'::pg_catalog.oid, true);`);
      footer.push("View definition:", ...String(def.rows[0][0]).split("\n"));
    }
    blocks.push(block(title, cols, footer.length ? footer : undefined));
  }
  return { hidden: h, blocks: blocks.map((b) => ({ ...b, noRowCount: true })) };
}

// ── the command table ──
type Handler = (ctx: Ctx, args: string[], h: string[], flags: { plus: boolean; system: boolean; cmd: string }) => Promise<MetaResult>;

const UNSUPPORTED: Record<string, { en: string; ja: string }> = {
  "!": { en: "runs a shell command on the client machine", ja: "クライアントのマシンでシェルを動かすコマンドです" },
  i: { en: "reads a file from the client machine", ja: "クライアントのマシンのファイルを読むコマンドです" },
  ir: { en: "reads a file from the client machine", ja: "クライアントのマシンのファイルを読むコマンドです" },
  include: { en: "reads a file from the client machine", ja: "クライアントのマシンのファイルを読むコマンドです" },
  o: { en: "writes output to a file on the client machine", ja: "結果をクライアントのファイルに書くコマンドです" },
  out: { en: "writes output to a file on the client machine", ja: "結果をクライアントのファイルに書くコマンドです" },
  copy: { en: "copies between a table and a file on the client machine", ja: "テーブルとクライアントのファイルの間でコピーするコマンドです" },
  e: { en: "opens an external editor", ja: "外部のエディターを開くコマンドです" },
  edit: { en: "opens an external editor", ja: "外部のエディターを開くコマンドです" },
  ef: { en: "opens an external editor", ja: "外部のエディターを開くコマンドです" },
  ev: { en: "opens an external editor", ja: "外部のエディターを開くコマンドです" },
  password: { en: "changes a role's password", ja: "ロールのパスワードを変えるコマンドです" },
  cd: { en: "changes the client's working directory", ja: "クライアントの作業ディレクトリを変えるコマンドです" },
  setenv: { en: "sets a client environment variable", ja: "クライアントの環境変数を設定するコマンドです" },
  getenv: { en: "reads a client environment variable", ja: "クライアントの環境変数を読むコマンドです" },
  gexec: { en: "executes every result value as a statement", ja: "結果の値をそのまま SQL として実行するコマンドです" },
  lo_import: { en: "reads a file from the client machine", ja: "クライアントのファイルを読むコマンドです" },
  lo_export: { en: "writes a file on the client machine", ja: "クライアントのファイルに書くコマンドです" },
};

const relationCmd =
  (letters: string): Handler =>
  (ctx, args, h, f) =>
    listRelations(ctx, h, letters, f.plus, f.system, args[0]);

const HANDLERS: Record<string, Handler> = {
  d: async (ctx, args, h, f) => (args[0] ? describe(ctx, h, f.plus, f.system, args[0]) : listRelations(ctx, h, "tvmsE", f.plus, f.system)),
  l: async (ctx, args, h, f) => {
    const q = await query(
      ctx,
      h,
      `SELECT d.datname as "Name",
       pg_catalog.pg_get_userbyid(d.datdba) as "Owner",
       pg_catalog.pg_encoding_to_char(d.encoding) as "Encoding",
       d.datcollate as "Collate",
       d.datctype as "Ctype",
       pg_catalog.array_to_string(d.datacl, E'\\n') AS "Access privileges"${
         f.plus
           ? `,
       CASE WHEN pg_catalog.has_database_privilege(d.datname, 'CONNECT')
            THEN pg_catalog.pg_size_pretty(pg_catalog.pg_database_size(d.datname))
            ELSE 'No Access' END as "Size"`
           : ""
       }
FROM pg_catalog.pg_database d
${args[0] ? `WHERE ${nameFilter(ctx.session.client, args[0], { schemaCol: "''", nameCol: "d.datname", system: true })}\n` : ""}ORDER BY 1;`,
    );
    return {
      hidden: h,
      blocks: [block("List of databases", q)],
      messages: [ctx.lang === "ja" ? `※ この学習用サンドボックスで使えるのは "${ctx.database}" だけです。` : `Note: only "${ctx.database}" can be used from this learning sandbox.`],
    };
  },
  dt: relationCmd("t"),
  di: relationCmd("i"),
  dv: relationCmd("v"),
  dm: relationCmd("m"),
  ds: relationCmd("s"),
  dE: relationCmd("E"),
  dn: async (ctx, args, h, f) => {
    const q = await query(
      ctx,
      h,
      `SELECT n.nspname AS "Name",
  pg_catalog.pg_get_userbyid(n.nspowner) AS "Owner"${f.plus ? `,\n  pg_catalog.array_to_string(n.nspacl, E'\\n') AS "Access privileges",\n  pg_catalog.obj_description(n.oid, 'pg_namespace') AS "Description"` : ""}
FROM pg_catalog.pg_namespace n
WHERE ${args[0] ? nameFilter(ctx.session.client, args[0], { schemaCol: "''", nameCol: "n.nspname", system: true }) : f.system ? "true" : "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'"}
ORDER BY 1;`,
    );
    return { hidden: h, blocks: [block("List of schemas", q)] };
  },
  df: async (ctx, args, h, f) => {
    const q = await query(
      ctx,
      h,
      `SELECT n.nspname as "Schema",
  p.proname as "Name",
  pg_catalog.pg_get_function_result(p.oid) as "Result data type",
  pg_catalog.pg_get_function_arguments(p.oid) as "Argument data types",
 CASE p.prokind WHEN 'a' THEN 'agg' WHEN 'w' THEN 'window' WHEN 'p' THEN 'proc' ELSE 'func' END as "Type"
FROM pg_catalog.pg_proc p
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE ${nameFilter(ctx.session.client, args[0], { schemaCol: "n.nspname", nameCol: "p.proname", visible: "pg_catalog.pg_function_is_visible(p.oid)", system: f.system })}
ORDER BY 1, 2, 4;`,
    );
    return { hidden: h, blocks: [block("List of functions", q)] };
  },
  dT: async (ctx, args, h, f) => {
    const q = await query(
      ctx,
      h,
      `SELECT n.nspname as "Schema",
  pg_catalog.format_type(t.oid, NULL) AS "Name",
  pg_catalog.obj_description(t.oid, 'pg_type') as "Description"
FROM pg_catalog.pg_type t
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE (t.typrelid = 0 OR (SELECT c.relkind = 'c' FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid))
  AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_type el WHERE el.oid = t.typelem AND el.typarray = t.oid)
  AND ${nameFilter(ctx.session.client, args[0], { schemaCol: "n.nspname", nameCol: "pg_catalog.format_type(t.oid, NULL)", visible: "pg_catalog.pg_type_is_visible(t.oid)", system: f.system })}
ORDER BY 1, 2;`,
    );
    return { hidden: h, blocks: [block("List of data types", q)] };
  },
  dx: async (ctx, args, h) => {
    const q = await query(
      ctx,
      h,
      `SELECT e.extname AS "Name", e.extversion AS "Version", n.nspname AS "Schema", c.description AS "Description"
FROM pg_catalog.pg_extension e LEFT JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
     LEFT JOIN pg_catalog.pg_description c ON c.objoid = e.oid AND c.classoid = 'pg_catalog.pg_extension'::pg_catalog.regclass
${args[0] ? `WHERE ${nameFilter(ctx.session.client, args[0], { schemaCol: "''", nameCol: "e.extname", system: true })}\n` : ""}ORDER BY 1;`,
    );
    return { hidden: h, blocks: [block("List of installed extensions", q)] };
  },
  du: async (ctx, args, h, f) => {
    const q = await query(
      ctx,
      h,
      `SELECT r.rolname AS "Role name",
  pg_catalog.concat_ws(', ',
    CASE WHEN r.rolsuper THEN 'Superuser' END,
    CASE WHEN NOT r.rolinherit THEN 'No inheritance' END,
    CASE WHEN r.rolcreaterole THEN 'Create role' END,
    CASE WHEN r.rolcreatedb THEN 'Create DB' END,
    CASE WHEN NOT r.rolcanlogin THEN 'Cannot login' END,
    CASE WHEN r.rolreplication THEN 'Replication' END,
    CASE WHEN r.rolbypassrls THEN 'Bypass RLS' END) AS "Attributes"
FROM pg_catalog.pg_roles r
WHERE ${args[0] ? nameFilter(ctx.session.client, args[0], { schemaCol: "''", nameCol: "r.rolname", system: true }) : f.system ? "true" : "r.rolname !~ '^pg_'"}
ORDER BY 1;`,
    );
    return { hidden: h, blocks: [block("List of roles", q)] };
  },
  dp: async (ctx, args, h) => {
    const q = await query(
      ctx,
      h,
      `SELECT n.nspname as "Schema",
  c.relname as "Name",
  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' END as "Type",
  pg_catalog.array_to_string(c.relacl, E'\\n') AS "Access privileges"
FROM pg_catalog.pg_class c
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','v','m','S','f','p')
  AND ${nameFilter(ctx.session.client, args[0], { schemaCol: "n.nspname", nameCol: "c.relname", visible: "pg_catalog.pg_table_is_visible(c.oid)", system: false })}
ORDER BY 1, 2;`,
    );
    return { hidden: h, blocks: [block("Access privileges", q)] };
  },
  dconfig: async (ctx, args, h) => {
    const q = await query(
      ctx,
      h,
      `SELECT s.name AS "Parameter", pg_catalog.current_setting(s.name) AS "Value"
FROM pg_catalog.pg_settings s
WHERE ${args[0] ? nameFilter(ctx.session.client, args[0], { schemaCol: "''", nameCol: "pg_catalog.lower(s.name)", system: true }) : "s.source <> 'default' AND s.setting IS DISTINCT FROM s.boot_val"}
ORDER BY 1;`,
    );
    return { hidden: h, blocks: [block(args[0] ? "List of configuration parameters" : "List of non-default configuration parameters", q)] };
  },
  sf: async (ctx, args, h) => {
    if (!args[0]) return { hidden: h, error: "\\sf: missing required argument" };
    const name = args.join(" ");
    const lit = ctx.session.client.escapeLiteral(name);
    const q = await query(ctx, h, `SELECT pg_catalog.pg_get_functiondef(${name.includes("(") ? `${lit}::pg_catalog.regprocedure` : `${lit}::pg_catalog.regproc`}::pg_catalog.oid);`);
    return { hidden: h, messages: String(q.rows[0][0]).split("\n") };
  },
  sv: async (ctx, args, h) => {
    if (!args[0]) return { hidden: h, error: "\\sv: missing required argument" };
    const lit = ctx.session.client.escapeLiteral(args[0]);
    const q = await query(ctx, h, `SELECT nspname, relname, relkind, pg_catalog.pg_get_viewdef(c.oid, true)\nFROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid\nWHERE c.oid = ${lit}::pg_catalog.regclass;`);
    const [nsp, rel, kind, def] = q.rows[0] as [string, string, string, string];
    if (kind !== "v" && kind !== "m") return { hidden: h, error: `"${args[0]}" is not a view` };
    return { hidden: h, messages: [`CREATE OR REPLACE ${kind === "m" ? "MATERIALIZED " : ""}VIEW ${nsp}.${rel} AS`, ...def.split("\n")] };
  },
  conninfo: async (ctx, _args, h) => {
    const q = await query(ctx, h, "SELECT current_database(), current_user, session_user, inet_server_port(), pg_backend_pid();");
    const [db, usr, login, port, pid] = q.rows[0] as [string, string, string, number, number];
    return {
      hidden: h,
      messages: [
        `You are connected to database "${db}" as user "${usr}" on port "${port ?? "?"}" (backend PID ${pid}).`,
        ctx.lang === "ja"
          ? `※ ログインしたのはアプリのロール "${login}" で、そこから SET ROLE で "${usr}" になっています。`
          : `Note: the app logs in as "${login}" and switches to "${usr}" with SET ROLE.`,
      ],
    };
  },
};

// aliases
HANDLERS.z = HANDLERS.dp;
HANDLERS.dg = HANDLERS.du;
for (const combo of ["dti", "dit", "dtv", "dvt", "dtm", "dts", "dtvm", "dtvmsE"]) HANDLERS[combo] = relationCmd(combo.replace(/^d/, ""));

// ── help ──
const HELP: { section: { en: string; ja: string }; items: [string, { en: string; ja: string }][] }[] = [
  {
    section: { en: "General", ja: "一般" },
    items: [
      ["\\? ", { en: "show this help", ja: "このヘルプを表示" }],
      ["\\h [NAME]", { en: "link to the SQL command reference", ja: "SQL コマンドのリファレンスへのリンク" }],
      ["\\q", { en: "close this session", ja: "このセッションを閉じる" }],
      ["\\errverbose", { en: "show the last error in full detail", ja: "直前のエラーを詳しく表示" }],
      ["\\echo TEXT", { en: "print text", ja: "文字列を表示" }],
    ],
  },
  {
    section: { en: "Query buffer and execution", ja: "問い合わせの実行" },
    items: [
      ["\\g", { en: "run the last query again (or end a query with it)", ja: "直前の問い合わせをもう一度実行（文末に書いてもよい）" }],
      ["\\gx", { en: "same as \\g, in expanded display", ja: "\\g と同じで、縦表示（expanded）" }],
      ["\\gset [PREFIX]", { en: "store the one-row result into variables", ja: "1 行の結果を変数に入れる" }],
      ["\\watch [SEC]", { en: "run the last query every SEC seconds (default 2)", ja: "直前の問い合わせを SEC 秒ごとに繰り返す（既定 2 秒）" }],
    ],
  },
  {
    section: { en: "Informational  (options: S = show system objects, + = more detail)", ja: "情報の表示（S = システムのものも、+ = 詳しく）" },
    items: [
      ["\\d[S+]", { en: "list tables, views, materialized views, sequences", ja: "テーブル、ビュー、マテビュー、シーケンスの一覧" }],
      ["\\d[S+]  NAME", { en: "describe a table, view, sequence or index", ja: "テーブル、ビュー、シーケンス、インデックスの定義" }],
      ["\\dt[S+] [PATTERN]", { en: "list tables", ja: "テーブルの一覧" }],
      ["\\di[S+] [PATTERN]", { en: "list indexes", ja: "インデックスの一覧" }],
      ["\\dv[S+] [PATTERN]", { en: "list views", ja: "ビューの一覧" }],
      ["\\dm[S+] [PATTERN]", { en: "list materialized views", ja: "マテリアライズドビューの一覧" }],
      ["\\ds[S+] [PATTERN]", { en: "list sequences", ja: "シーケンスの一覧" }],
      ["\\dn[S+] [PATTERN]", { en: "list schemas", ja: "スキーマの一覧" }],
      ["\\df[S+] [PATTERN]", { en: "list functions", ja: "関数の一覧" }],
      ["\\dT[S+] [PATTERN]", { en: "list data types", ja: "データ型の一覧" }],
      ["\\dx     [PATTERN]", { en: "list extensions", ja: "拡張機能の一覧" }],
      ["\\du     [PATTERN]", { en: "list roles (\\dg is the same)", ja: "ロールの一覧（\\dg も同じ）" }],
      ["\\dp     [PATTERN]", { en: "list access privileges (\\z is the same)", ja: "アクセス権限の一覧（\\z も同じ）" }],
      ["\\dconfig [PATTERN]", { en: "list configuration parameters", ja: "設定パラメータの一覧" }],
      ["\\l[+]   [PATTERN]", { en: "list databases", ja: "データベースの一覧" }],
      ["\\sf FUNCNAME", { en: "show a function's definition", ja: "関数の定義を表示" }],
      ["\\sv VIEWNAME", { en: "show a view's definition", ja: "ビューの定義を表示" }],
    ],
  },
  {
    section: { en: "Formatting", ja: "表示の形式" },
    items: [
      ["\\x [on|off|auto]", { en: "toggle expanded output", ja: "縦表示（expanded）の切り替え" }],
      ["\\timing [on|off]", { en: "toggle timing of commands", ja: "実行時間の表示の切り替え" }],
      ["\\pset null STRING", { en: "set the string printed for NULL", ja: "NULL の表示を設定" }],
      ["\\pset expanded|timing", { en: "same as \\x / \\timing", ja: "\\x / \\timing と同じ" }],
    ],
  },
  {
    section: { en: "Connection", ja: "接続" },
    items: [
      ["\\c[onnect] [DBNAME]", { en: "reconnect (only the learning database)", ja: "つなぎ直す（学習用データベースだけ）" }],
      ["\\conninfo", { en: "show the current connection", ja: "いまの接続を表示" }],
    ],
  },
  {
    section: { en: "Variables", ja: "変数" },
    items: [
      ["\\set [NAME [VALUE]]", { en: "set a variable, or list all; use as :NAME, :'NAME', :\"NAME\"", ja: "変数を設定、または一覧。:NAME、:'NAME'、:\"NAME\" で使う" }],
      ["\\unset NAME", { en: "unset a variable", ja: "変数を消す" }],
    ],
  },
];

function helpLines(lang: "en" | "ja"): string[] {
  const out: string[] = [];
  for (const s of HELP) {
    out.push(s.section[lang]);
    for (const [cmd, d] of s.items) out.push(`  ${cmd.padEnd(24)} ${d[lang]}`);
    out.push("");
  }
  out.push(lang === "ja" ? "このサンドボックスでは使えないもの（クライアントのマシンやほかの DB に触れるため）" : "Not available in this sandbox (they reach the client machine or other databases)");
  out.push(`  ${Object.keys(UNSUPPORTED).map((k) => `\\${k}`).join(" ")}`);
  return out;
}

// psql variable interpolation in SQL: :name, :'name' (literal), :"name" (identifier). Unknown names stay as they are.
export function interpolate(sql: string, vars: Record<string, string>, client: pg.Client): string {
  if (!Object.keys(vars).length) return sql;
  return sql.replace(/(?<![:\w]):(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/g, (m, lit: string, ident: string, raw: string) => {
    const name = lit ?? ident ?? raw;
    if (!(name in vars)) return m;
    if (lit) return client.escapeLiteral(vars[name]);
    if (ident) return client.escapeIdentifier(vars[name]);
    return vars[name];
  });
}

// ── entry point ──
export async function runMeta(line: string, ctx: Ctx): Promise<MetaResult> {
  const h: string[] = [];
  const m = line.match(/^\\([A-Za-z!?]+)([S+]*)\s*(.*)$/s);
  if (!m) return { hidden: h, error: `invalid command ${line.split(/\s/)[0]}` };
  let cmd = m[1];
  let flags = m[2] ?? "";
  // \dt+ / \dtS+ etc. may also arrive as \dtS+ parsed into cmd "dtS" — split trailing S
  if (/^d[a-zA-Z]*S$/.test(cmd) && !HANDLERS[cmd]) {
    flags = `S${flags}`;
    cmd = cmd.slice(0, -1);
  }
  const plus = flags.includes("+");
  const system = flags.includes("S");
  const st = ctx.session.psql;
  // psql expands variables in meta-command arguments too (\echo :name)
  const args = tokenize(interpolate(m[3] ?? "", st.vars, ctx.session.client));
  const onoff = (v: string | undefined, cur: boolean) => (v === undefined ? !cur : /^(on|true|1|yes)$/i.test(v));

  try {
    if (UNSUPPORTED[cmd]) return { hidden: h, error: `\\${cmd}: ${UNSUPPORTED[cmd][ctx.lang]}${ctx.lang === "ja" ? "。この学習用サンドボックスでは使えません。" : ", which this learning sandbox does not allow."}` };
    switch (cmd) {
      case "?":
        return { hidden: h, messages: helpLines(ctx.lang) };
      case "h":
      case "help": {
        const words = args.join(" ").trim();
        const page = words ? `sql-${words.toLowerCase().replace(/[^a-z ]/g, "").split(/\s+/).slice(0, 3).join("")}.html` : "sql-commands.html";
        return { hidden: h, messages: [`${ctx.lang === "ja" ? "リファレンス" : "Reference"}: https://www.postgresql.org/docs/current/${page}`] };
      }
      case "q":
      case "quit":
        return { hidden: h, closeSession: true, messages: [ctx.lang === "ja" ? "セッションを閉じました。" : "Session closed."] };
      case "echo":
      case "qecho":
        return { hidden: h, messages: [args.join(" ")] };
      case "x":
        st.expanded = args[0] === "auto" ? "auto" : onoff(args[0], st.expanded === "on") ? "on" : "off";
        return { hidden: h, messages: [st.expanded === "auto" ? "Expanded display is used automatically." : `Expanded display is ${st.expanded}.`] };
      case "timing":
        st.timing = onoff(args[0], st.timing);
        return { hidden: h, messages: [`Timing is ${st.timing ? "on" : "off"}.`] };
      case "pset": {
        const [opt, val] = args;
        if (opt === "null") {
          st.nullStr = val ?? "";
          return { hidden: h, messages: [`Null display is "${st.nullStr}".`] };
        }
        if (opt === "expanded" || opt === "x") return runMeta(`\\x ${val ?? ""}`.trim(), ctx);
        if (opt === "timing") return runMeta(`\\timing ${val ?? ""}`.trim(), ctx);
        return { hidden: h, error: `\\pset: ${ctx.lang === "ja" ? "このサンドボックスで使える設定は null、expanded、timing です" : "supported options here are null, expanded and timing"}` };
      }
      case "set": {
        if (!args.length) return { hidden: h, messages: Object.entries(st.vars).map(([k, v]) => `${k} = '${v}'`) };
        if (!/^[A-Za-z_]\w*$/.test(args[0])) return { hidden: h, error: `\\set: invalid variable name: "${args[0]}"` };
        st.vars[args[0]] = args.slice(1).join("");
        return { hidden: h };
      }
      case "unset":
        if (args[0]) delete st.vars[args[0]];
        return { hidden: h };
      case "errverbose": {
        const e = st.lastError;
        if (!e) return { hidden: h, messages: ["There is no previous error."] };
        const lines = [`ERROR:  ${e.code ?? ""}: ${e.message}`];
        for (const [k, label] of [["detail", "DETAIL"], ["hint", "HINT"], ["where", "CONTEXT"], ["schema", "SCHEMA NAME"], ["table", "TABLE NAME"], ["column", "COLUMN NAME"], ["constraint", "CONSTRAINT NAME"], ["position", "POSITION"], ["routine", "LOCATION"]] as const)
          if (e[k]) lines.push(`${label}:  ${e[k]}${k === "routine" && e.file ? `, ${e.file}:${e.line}` : ""}`);
        return { hidden: h, messages: lines };
      }
      case "g":
      case "gx":
      case "gset":
        if (!st.lastSql) return { hidden: h, error: `\\${cmd}: ${ctx.lang === "ja" ? "直前の問い合わせがありません" : "query buffer is empty"}` };
        return { hidden: h, rerun: { sql: st.lastSql, expanded: cmd === "gx", gset: cmd === "gset" ? (args[0] ?? "") : null } };
      case "watch": {
        if (!st.lastSql) return { hidden: h, error: `\\watch: ${ctx.lang === "ja" ? "直前の問い合わせがありません" : "query buffer is empty"}` };
        const sec = Math.max(1, Math.min(60, Number(args.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? args.find((a) => a.startsWith("i="))?.slice(2) ?? 2)));
        return { hidden: h, rerun: { sql: st.lastSql }, watch: sec };
      }
      case "c":
      case "connect": {
        const target = args[0];
        if (args[1] && args[1] !== "-") return { hidden: h, error: `\\connect: ${ctx.lang === "ja" ? "このサンドボックスではユーザーを切り替えられません" : "changing the user is not allowed in this sandbox"}` };
        if (target && target !== "-" && target !== ctx.database)
          return {
            hidden: h,
            error:
              ctx.lang === "ja"
                ? `\\connect: このサンドボックスからつなげるのは学習用データベース "${ctx.database}" だけです（"${target}" にはつなげません）`
                : `\\connect: only the learning database "${ctx.database}" can be used from this sandbox (not "${target}")`,
          };
        return { hidden: h, reconnect: true, messages: [`You are now connected to database "${ctx.database}" as user "${st.vars.USER ?? ""}".`] };
      }
    }
    const handler = HANDLERS[cmd];
    if (!handler) return { hidden: h, error: `invalid command \\${cmd}\nTry \\? for help.` };
    return await handler(ctx, args, h, { plus, system, cmd });
  } catch (e) {
    return { hidden: h, error: (e as Error).message };
  }
}
