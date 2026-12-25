// SQL text helpers shared by the server (guard, execution) and the browser (preview).
// Not a parser: a small lexer that knows strings, quoted identifiers, dollar quotes and comments,
// enough to split statements like psql does and to read the shape of simple DML.

export const LIMITS = {
  maxLines: 1000,
  maxChars: 200_000,
  maxStatements: 200,
  maxRows: 1000,
  statementTimeout: "30s",
} as const;

export type Statement = {
  text: string; // original text, trimmed
  code: string; // same length as text; string contents and comments replaced by spaces
  line: number; // 1-based line where the statement starts
  meta?: boolean; // a psql meta-command line such as \dt orders*
  terminator?: string; // a meta-command that ended this query, such as \gx or \watch 2
  from?: number; // offsets in the editor text (after \r\n → \n)
  to?: number;
};

// The statement the cursor is in (or right after), for Ctrl+Enter: like a SQL client's "run current statement".
export function statementAt(src: string, cursor: number): { text: string; from: number; to: number } | null {
  const text = src.replace(/\r\n/g, "\n");
  const all = splitStatements(text);
  if (!all.length) return null;
  // in a statement (including its ";")
  let hit = all.find((s) => s.from! <= cursor && cursor <= s.to!);
  if (!hit) {
    // after a statement on the same line (e.g. the cursor just after ";"), else the next one, else the last one
    const before = [...all].reverse().find((s) => s.to! <= cursor);
    const sameLine = before && !text.slice(before.to!, cursor).includes("\n");
    hit = sameLine ? before : (all.find((s) => s.from! >= cursor) ?? before ?? all[0]);
  }
  return { text: text.slice(hit.from!, hit.to!), from: hit.from!, to: hit.to! };
}

// Masks string/comment contents with spaces so regexes on `code` can be mapped back to `text` by index.
function mask(src: string): string {
  const out = src.split("");
  let i = 0;
  const n = src.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "-" && next === "-") {
      const end = src.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
    } else if (ch === "/" && next === "*") {
      let depth = 1;
      let k = i + 2;
      while (k < n && depth > 0) {
        if (src[k] === "/" && src[k + 1] === "*") (depth++, (k += 2));
        else if (src[k] === "*" && src[k + 1] === "/") (depth--, (k += 2));
        else k++;
      }
      blank(i, k);
      i = k;
    } else if (ch === "'") {
      const escapes = i > 0 && /[eE]/.test(src[i - 1]) && (i < 2 || !/\w/.test(src[i - 2]));
      let k = i + 1;
      while (k < n) {
        if (escapes && src[k] === "\\") k += 2;
        else if (src[k] === "'" && src[k + 1] === "'") k += 2;
        else if (src[k] === "'") break;
        else k++;
      }
      blank(i + 1, Math.min(k, n));
      i = k + 1;
    } else if (ch === '"') {
      const k = src.indexOf('"', i + 1);
      i = k < 0 ? n : k + 1; // identifiers stay readable
    } else if (ch === "$") {
      const m = src.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (m && (i === 0 || !/[\w$]/.test(src[i - 1]))) {
        const tag = m[0];
        const end = src.indexOf(tag, i + tag.length);
        const stop = end < 0 ? n : end;
        blank(i + tag.length, stop);
        i = end < 0 ? n : end + tag.length;
      } else i++;
    } else i++;
  }
  return out.join("");
}

export function splitStatements(src: string): Statement[] {
  const text = src.replace(/\r\n/g, "\n");
  const code = mask(text);
  const result: Statement[] = [];
  let start = 0;
  // `to` is where the statement ends in the editor, including its ";" or its meta-command.
  const push = (end: number, terminator?: string, to = end) => {
    const raw = text.slice(start, end);
    const rawCode = code.slice(start, end);
    // Trim real whitespace only: a leading comment stays part of the statement, as psql sends it.
    // (pg_hint_plan reads its /*+ ... */ hint from the head of the statement.)
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    const t = raw.slice(lead, raw.length - trail);
    const c = rawCode.slice(lead, rawCode.length - trail);
    const line = text.slice(0, start + lead).split("\n").length;
    if (c.trim()) result.push({ text: t, code: c, line, from: start + lead, to, ...(terminator ? { terminator } : {}) });
    return line;
  };
  for (let i = 0; i < code.length; i++) {
    if (code[i] === ";") {
      push(i, undefined, i + 1);
      start = i + 1;
    } else if (code[i] === "\\") {
      // psql: a backslash outside quotes starts a meta-command that runs to the end of the line.
      const eol = text.indexOf("\n", i);
      const end = eol < 0 ? text.length : eol;
      const metaText = text.slice(i, end).trim();
      if (!code.slice(start, i).trim()) {
        // a meta-command on its own
        const line = text.slice(0, i).split("\n").length;
        result.push({ text: metaText, code: metaText, line, meta: true, from: i, to: end });
      } else {
        // "SELECT ... \gx": the meta-command ends (and acts on) the query before it
        push(i, metaText, end);
      }
      start = end;
      i = end - 1;
    }
  }
  push(code.length);
  return result;
}

// ── guard ──
// Fool-proofing, not a security boundary: the real boundary is the database (fixed by configuration)
// and the learner's own role. These checks stop the obvious ways to step outside the workspace by accident.
const BLOCKED: { re: RegExp; key: string }[] = [
  { re: /\b(SET|RESET)\s+(SESSION\s+|LOCAL\s+)?ROLE\b/i, key: "guard.role" },
  { re: /\bSESSION\s+AUTHORIZATION\b/i, key: "guard.role" },
  { re: /\b(CREATE|DROP|ALTER)\s+DATABASE\b/i, key: "guard.database" },
  { re: /\bALTER\s+SYSTEM\b/i, key: "guard.system" },
  { re: /\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b/i, key: "guard.roles" },
  { re: /\bdblink\w*\s*\(|\bpostgres_fdw\b|\bCREATE\s+SERVER\b/i, key: "guard.remote" },
  { re: /\bCOPY\b[\s\S]*\bPROGRAM\b/i, key: "guard.program" },
];

export type GuardIssue = { key: string; line?: number; detail?: string };

export function guard(src: string): { statements: Statement[]; issues: GuardIssue[] } {
  const issues: GuardIssue[] = [];
  const lines = src.split("\n").length;
  if (lines > LIMITS.maxLines) issues.push({ key: "guard.lines", detail: String(lines) });
  if (src.length > LIMITS.maxChars) issues.push({ key: "guard.chars" });
  const statements = splitStatements(src);
  if (statements.length > LIMITS.maxStatements) issues.push({ key: "guard.statements", detail: String(statements.length) });
  for (const s of statements) {
    if (s.meta) continue; // meta-commands are checked by the psql emulation itself
    for (const b of BLOCKED) if (b.re.test(s.code)) issues.push({ key: b.key, line: s.line });
    if (/\bset_config\s*\(\s*'role'/i.test(s.text)) issues.push({ key: "guard.role", line: s.line });
  }
  return { statements, issues };
}

// ── what a statement does (for the diagrams) ──
export type Analysis =
  | { kind: "insert"; table: string }
  | { kind: "update"; table: string; set: string; where: string | null }
  | { kind: "delete"; table: string; where: string | null }
  | { kind: "truncate"; table: string }
  | { kind: "vacuum"; table: string | null; full: boolean; freeze: boolean; analyze: boolean }
  | { kind: "cluster"; table: string | null }
  | { kind: "analyze"; table: string | null }
  | { kind: "explain"; analyze: boolean }
  | { kind: "ddl" }
  | { kind: "tx"; op: "begin" | "commit" | "rollback" | "savepoint" }
  | { kind: "select" }
  | { kind: "meta"; command: string }
  | { kind: "other" };

const IDENT = String.raw`((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?)`;

export function normalizeTable(name: string): string {
  const last = name.split(".").pop() ?? name;
  return last.startsWith('"') ? last.slice(1, -1) : last.toLowerCase();
}

function slice(s: Statement, m: RegExpMatchArray & { indices?: [number, number][] }, group: number): string | null {
  const r = m.indices?.[group];
  if (!r) return null;
  return s.text.slice(r[0], r[1]).trim().replace(/\s+/g, " ");
}

export function analyze(s: Statement): Analysis {
  if (s.meta) return { kind: "meta", command: s.text.split(/\s+/)[0] };
  const c = s.code.trim();
  let m: (RegExpMatchArray & { indices?: [number, number][] }) | null;
  if ((m = c.match(new RegExp(String.raw`^INSERT\s+INTO\s+${IDENT}`, "id")))) return { kind: "insert", table: normalizeTable(m[1]) };
  if ((m = c.match(new RegExp(String.raw`^DELETE\s+FROM\s+(?:ONLY\s+)?${IDENT}(?:\s+(?:AS\s+)?(?!WHERE\b|USING\b|RETURNING\b)\w+)?(?:\s+USING\s+[\s\S]+?)?(?:\s+WHERE\s+([\s\S]+?))?(?:\s+RETURNING\b[\s\S]*)?$`, "id"))))
    return { kind: "delete", table: normalizeTable(m[1]), where: slice(s, m, 2) };
  if ((m = c.match(new RegExp(String.raw`^UPDATE\s+(?:ONLY\s+)?${IDENT}(?:\s+(?:AS\s+)?(?!SET\b)\w+)?\s+SET\s+([\s\S]+?)(?:\s+FROM\s+[\s\S]+?)?(?:\s+WHERE\s+([\s\S]+?))?(?:\s+RETURNING\b[\s\S]*)?$`, "id"))))
    return { kind: "update", table: normalizeTable(m[1]), set: slice(s, m, 2) ?? "", where: slice(s, m, 3) };
  if ((m = c.match(new RegExp(String.raw`^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${IDENT}`, "i")))) return { kind: "truncate", table: normalizeTable(m[1]) };
  if ((m = c.match(new RegExp(String.raw`^VACUUM\b(?:\s*\(([^)]*)\))?((?:\s+(?:FULL|FREEZE|VERBOSE|ANALYZE))*)\s*${IDENT}?`, "i")))) {
    const opts = `${m[1] ?? ""} ${m[2] ?? ""}`.toUpperCase();
    return { kind: "vacuum", table: m[3] ? normalizeTable(m[3]) : null, full: /\bFULL\b/.test(opts), freeze: /\bFREEZE\b/.test(opts), analyze: /\bANALY[SZ]E\b/.test(opts) };
  }
  if ((m = c.match(new RegExp(String.raw`^CLUSTER\b(?:\s+VERBOSE)?\s*${IDENT}?`, "i")))) return { kind: "cluster", table: m[1] ? normalizeTable(m[1]) : null };
  if ((m = c.match(new RegExp(String.raw`^ANALY[SZ]E\b(?:\s+VERBOSE)?\s*${IDENT}?`, "i")))) return { kind: "analyze", table: m[1] ? normalizeTable(m[1]) : null };
  if (/^EXPLAIN\b/i.test(c)) return { kind: "explain", analyze: /^EXPLAIN\s*(\([^)]*\bANALY[SZ]E\b|ANALY[SZ]E\b)/i.test(c) };
  if (/^(BEGIN|START\s+TRANSACTION)\b/i.test(c)) return { kind: "tx", op: "begin" };
  if (/^(COMMIT|END)\b/i.test(c)) return { kind: "tx", op: "commit" };
  if (/^(ROLLBACK|ABORT)\b/i.test(c) && !/^ROLLBACK\s+TO\b/i.test(c)) return { kind: "tx", op: "rollback" };
  if (/^(SAVEPOINT|RELEASE|ROLLBACK\s+TO)\b/i.test(c)) return { kind: "tx", op: "savepoint" };
  if (/^(CREATE|ALTER|DROP|COMMENT|REFRESH)\b/i.test(c)) return { kind: "ddl" };
  if (/^(SELECT|WITH|TABLE|VALUES|SHOW)\b/i.test(c)) return { kind: "select" };
  return { kind: "other" };
}

// Statements whose rows are read with a cursor, so a huge result never reaches memory.
export function returnsRows(s: Statement): boolean {
  const c = s.code.trim();
  if (!/^(SELECT|WITH|TABLE|VALUES)\b/i.test(c)) return false;
  // SELECT ... INTO new_table creates a table: run it as a plain statement.
  return !/^SELECT\b(?:(?!\bFROM\b)[\s\S])*\bINTO\b/i.test(c);
}
