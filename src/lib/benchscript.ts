// A pgbench-like script language — a small subset, enough for the built-in workloads and custom scripts:
//
//   \set name expression        integer arithmetic (+ - * / %, parentheses), random(lo, hi), :variables
//   \sleep n [ms|us|s]
//   any SQL, ended by ';'        :name is replaced by a bind parameter ($1, $2, ...)
//
// Predefined variables: :scale, :client_id. This is not pgbench: results are comparable between runs of
// this studio, not with numbers measured by pgbench.

export type BenchCommand =
  | { type: "set"; name: string; expr: Expr }
  | { type: "sleep"; ms: number }
  | { type: "sql"; text: string; params: string[] };

export type Expr =
  | { k: "num"; v: number }
  | { k: "var"; name: string }
  | { k: "bin"; op: string; a: Expr; b: Expr }
  | { k: "neg"; a: Expr }
  | { k: "call"; fn: string; args: Expr[] };

export class ScriptError extends Error {}

function parseExpr(src: string): Expr {
  const toks = src.match(/\d+|:[A-Za-z_]\w*|[A-Za-z_]\w*|[-+*/%(),]/g) ?? [];
  if (toks.join("") !== src.replace(/\s+/g, "")) throw new ScriptError(`Cannot read expression: ${src}`);
  let i = 0;
  const peek = () => toks[i];
  const take = () => toks[i++];
  const primary = (): Expr => {
    const t = take();
    if (t === undefined) throw new ScriptError(`Unexpected end of expression: ${src}`);
    if (t === "(") {
      const e = add();
      if (take() !== ")") throw new ScriptError(`Missing ) in: ${src}`);
      return e;
    }
    if (t === "-") return { k: "neg", a: primary() };
    if (/^\d+$/.test(t)) return { k: "num", v: Number(t) };
    if (t.startsWith(":")) return { k: "var", name: t.slice(1) };
    if (/^[A-Za-z_]/.test(t) && peek() === "(") {
      take();
      const args: Expr[] = [];
      if (peek() !== ")") {
        args.push(add());
        while (peek() === ",") (take(), args.push(add()));
      }
      if (take() !== ")") throw new ScriptError(`Missing ) in: ${src}`);
      if (!["random", "abs", "least", "greatest"].includes(t.toLowerCase())) throw new ScriptError(`Unknown function ${t}()`);
      return { k: "call", fn: t.toLowerCase(), args };
    }
    throw new ScriptError(`Unexpected "${t}" in: ${src}`);
  };
  const mul = (): Expr => {
    let e = primary();
    while (["*", "/", "%"].includes(peek())) e = { k: "bin", op: take(), a: e, b: primary() };
    return e;
  };
  const add = (): Expr => {
    let e = mul();
    while (["+", "-"].includes(peek())) e = { k: "bin", op: take(), a: e, b: mul() };
    return e;
  };
  const e = add();
  if (i !== toks.length) throw new ScriptError(`Unexpected "${toks[i]}" in: ${src}`);
  return e;
}

export function evalExpr(e: Expr, vars: Record<string, number>): number {
  switch (e.k) {
    case "num":
      return e.v;
    case "var":
      if (!(e.name in vars)) throw new ScriptError(`Undefined variable :${e.name}`);
      return vars[e.name];
    case "neg":
      return -evalExpr(e.a, vars);
    case "bin": {
      const a = evalExpr(e.a, vars);
      const b = evalExpr(e.b, vars);
      if (e.op === "+") return a + b;
      if (e.op === "-") return a - b;
      if (e.op === "*") return a * b;
      if (b === 0) throw new ScriptError("Division by zero");
      return e.op === "/" ? Math.trunc(a / b) : a % b;
    }
    case "call": {
      const args = e.args.map((x) => evalExpr(x, vars));
      if (e.fn === "random") {
        const [lo, hi] = args;
        return lo + Math.floor(Math.random() * (hi - lo + 1));
      }
      if (e.fn === "abs") return Math.abs(args[0]);
      if (e.fn === "least") return Math.min(...args);
      return Math.max(...args);
    }
  }
}

const NAMED = /(?<![:\w]):([A-Za-z_]\w*)/g;

export function parseScript(body: string): BenchCommand[] {
  const out: BenchCommand[] = [];
  let sql: string[] = [];
  const flushSql = () => {
    const text = sql.join("\n").trim().replace(/;\s*$/, "");
    sql = [];
    if (!text) return;
    const params: string[] = [];
    const bound = text.replace(NAMED, (_m, name: string) => {
      let i = params.indexOf(name);
      if (i < 0) i = params.push(name) - 1;
      return `$${i + 1}`;
    });
    out.push({ type: "sql", text: bound, params });
  };
  for (const raw of body.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!sql.length && (!line || line.startsWith("--"))) continue;
    if (!sql.length && line.startsWith("\\")) {
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^\\set\s+([A-Za-z_]\w*)\s+(.+)$/))) out.push({ type: "set", name: m[1], expr: parseExpr(m[2].trim()) });
      else if ((m = line.match(/^\\sleep\s+(\d+)\s*(ms|us|s)?$/))) out.push({ type: "sleep", ms: Number(m[1]) * (m[2] === "s" || !m[2] ? 1000 : m[2] === "us" ? 0.001 : 1) });
      else throw new ScriptError(`Unknown meta-command: ${line}`);
      continue;
    }
    sql.push(raw);
    if (/;\s*(--.*)?$/.test(line)) flushSql();
  }
  flushSql();
  if (!out.some((c) => c.type === "sql")) throw new ScriptError("The script has no SQL.");
  return out;
}

// The three built-in pgbench workloads, with the same SQL as pgbench.
export const BUILTIN: Record<string, { kind: "write" | "read"; body: string }> = {
  "tpcb-like": {
    kind: "write",
    body: `\\set aid random(1, 100000 * :scale)
\\set bid random(1, 1 * :scale)
\\set tid random(1, 10 * :scale)
\\set delta random(-5000, 5000)
BEGIN;
UPDATE pgbench_accounts SET abalance = abalance + :delta WHERE aid = :aid;
SELECT abalance FROM pgbench_accounts WHERE aid = :aid;
UPDATE pgbench_tellers SET tbalance = tbalance + :delta WHERE tid = :tid;
UPDATE pgbench_branches SET bbalance = bbalance + :delta WHERE bid = :bid;
INSERT INTO pgbench_history (tid, bid, aid, delta, mtime) VALUES (:tid, :bid, :aid, :delta, CURRENT_TIMESTAMP);
END;`,
  },
  "simple-update": {
    kind: "write",
    body: `\\set aid random(1, 100000 * :scale)
\\set bid random(1, 1 * :scale)
\\set tid random(1, 10 * :scale)
\\set delta random(-5000, 5000)
BEGIN;
UPDATE pgbench_accounts SET abalance = abalance + :delta WHERE aid = :aid;
SELECT abalance FROM pgbench_accounts WHERE aid = :aid;
INSERT INTO pgbench_history (tid, bid, aid, delta, mtime) VALUES (:tid, :bid, :aid, :delta, CURRENT_TIMESTAMP);
END;`,
  },
  "select-only": {
    kind: "read",
    body: `\\set aid random(1, 100000 * :scale)
SELECT abalance FROM pgbench_accounts WHERE aid = :aid;`,
  },
};

// "tpcb-like@70 select-only@30 my_read@10" — the same notation as pgbench's -b / -f script@weight
export function mixLabel(mix: { name: string; weight: number }[]) {
  return mix.map((m) => `${m.name}@${m.weight}`).join(" ");
}
