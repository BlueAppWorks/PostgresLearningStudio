// Lesson files: one Markdown file per lesson and language (docs/lessons.md describes the format).
// Pure functions only (no Node or Next imports), so scripts/check-lessons.mjs can use this file directly.
import type { Lesson, Move, Step, Text, Visual } from "./types";

export type ParsedLesson = {
  lang: "ja" | "en" | null; // null: one file used for both languages
  slug: string;
  order: number;
  category: string;
  level: "basic" | "intermediate";
  panes: ("a" | "b")[];
  visual: Visual[];
  title: string;
  summary: string;
  setup: string;
  steps: { id: string; title: string; goal: string; explain: string; visual?: Visual[]; focus?: string; images: { alt: string; path: string }[]; moves: { pane: "a" | "b"; sql: string; note?: string }[] }[];
};

/** `![alt](path)` on a line of its own: an image (slide, screenshot) shown beside the step. */
const IMAGE_LINE = /^\s*!\[([^\]]*)\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)\s*$/;
function takeImages(lines: string[]): { alt: string; path: string }[] {
  const out: { alt: string; path: string }[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = IMAGE_LINE.exec(lines[i]);
    if (m) {
      out.unshift({ alt: m[1], path: m[2] });
      lines.splice(i, 1);
    }
  }
  return out;
}

export class LessonFormatError extends Error {}

const SCENARIOS = new Set(["vacuum", "vacuumFull", "cluster", "freeze"]);
const PLAIN_VISUALS = new Set(["schema", "tuples", "sessions", "plan", "compare"]);

export function parseVisuals(list: string, where: string): Visual[] {
  if (list.trim() === "none") return [];
  return list
    .split(/[,\s]+/)
    .filter(Boolean)
    .map((v) => {
      if (PLAIN_VISUALS.has(v)) return v as Visual;
      const m = /^scenario:(\w+)$/.exec(v);
      if (m && SCENARIOS.has(m[1])) return { scenario: m[1] as "vacuum" };
      throw new LessonFormatError(`${where}: unknown visual "${v}" (use ${[...PLAIN_VISUALS].join(", ")}, scenario:${[...SCENARIOS].join("|")})`);
    });
}

export function visualsToString(v: Visual[]): string {
  if (!v.length) return "none";
  return v.map((x) => (typeof x === "string" ? x : `scenario:${x.scenario}`)).join(", ");
}

/** Front matter: `key: value` lines between `---` lines. Values are plain strings (no nesting). */
export function frontMatter(src: string): { meta: Record<string, string>; body: string } {
  const text = src.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]] = kv[2].replace(/^["'](.*)["']$/, "$1").trim();
  }
  return { meta, body: text.slice(m[0].length) };
}

const isWide = (c: string | undefined) => !!c && /[　-鿿＀-￯]/.test(c);

/** Paragraph text: lines are joined (no space between Japanese characters), paragraphs keep a blank line. */
function joinText(lines: string[]): string {
  const paras: string[] = [];
  let cur = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (cur) paras.push(cur);
      cur = "";
      continue;
    }
    cur = !cur ? line : isWide(cur.at(-1)) && isWide(line[0]) ? cur + line : `${cur} ${line}`;
  }
  if (cur) paras.push(cur);
  return paras.join("\n\n");
}

function headingAttrs(h: string): { text: string; attrs: Record<string, string>; flags: Set<string> } {
  const m = /^(.*?)\s*\{([^}]*)\}\s*$/.exec(h);
  const attrs: Record<string, string> = {};
  const flags = new Set<string>();
  if (!m) return { text: h.trim(), attrs, flags };
  for (const tok of m[2].match(/\S+="[^"]*"|\S+/g) ?? []) {
    if (tok.startsWith("#")) attrs.id = tok.slice(1);
    else if (tok.includes("=")) {
      const [k, ...v] = tok.split("=");
      attrs[k] = v.join("=").replace(/^"(.*)"$/, "$1");
    } else flags.add(tok);
  }
  return { text: m[1].trim(), attrs, flags };
}

/** Parses one lesson file. `file` is used for messages and for the slug when the front matter has none. */
export function parseLesson(src: string, file: string): ParsedLesson {
  const { meta, body } = frontMatter(src);
  const base = file.split(/[\\/]/).pop()!.replace(/\.md$/, "");
  const langFromName = /\.(ja|en)$/.exec(base)?.[1] as "ja" | "en" | undefined;
  const slug = meta.slug || base.replace(/\.(ja|en)$/, "").replace(/^\d+[-_]/, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new LessonFormatError(`${file}: slug "${slug}" must be lower-case letters, digits and "-"`);
  const panes = (meta.panes ?? "a").split(/[,\s]+/).filter(Boolean) as ("a" | "b")[];
  if (!panes.length || panes.some((p) => p !== "a" && p !== "b") || panes[0] !== "a") throw new LessonFormatError(`${file}: panes must be "a" or "a, b"`);
  const level = (meta.level ?? "basic") as "basic" | "intermediate";
  if (level !== "basic" && level !== "intermediate") throw new LessonFormatError(`${file}: level must be basic or intermediate`);

  const out: ParsedLesson = {
    lang: (meta.lang as "ja" | "en") ?? langFromName ?? null,
    slug,
    order: Number(meta.order ?? 999),
    category: meta.category ?? "",
    level,
    panes,
    visual: parseVisuals(meta.visual ?? "schema", file),
    title: "",
    summary: "",
    setup: "",
    steps: [],
  };

  // Walk the body: "# title", summary, "## Setup", "## <step>" sections, fenced ```sql blocks.
  type Section = { kind: "intro" | "setup" | "step"; head?: ReturnType<typeof headingAttrs>; lines: string[]; blocks: { info: string; code: string; note: string[]; textBefore: string[] }[]; after: string[] };
  const sections: Section[] = [{ kind: "intro", lines: [], blocks: [], after: [] }];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sec = sections[sections.length - 1];
    const fence = /^(`{3,}|~{3,})\s*(.*)$/.exec(line);
    if (fence) {
      const close = fence[1];
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(close)) code.push(lines[i++]);
      const info = fence[2].trim();
      if (/^(sql|psql)\b/i.test(info)) {
        // A blockquote right before the block is the move's note.
        const pending = sec.blocks.length ? sec.after : sec.lines;
        const note: string[] = [];
        while (pending.length && (pending[pending.length - 1].trim() === "" || pending[pending.length - 1].startsWith(">"))) {
          const l = pending.pop()!;
          if (l.startsWith(">")) note.unshift(l.replace(/^>\s?/, ""));
        }
        sec.blocks.push({ info, code: code.join("\n"), note, textBefore: [] });
      } else (sec.blocks.length ? sec.after : sec.lines).push(line, ...code, close);
      continue;
    }
    const h1 = /^#\s+(.*)$/.exec(line);
    if (h1 && sec.kind === "intro" && !out.title) {
      out.title = h1[1].trim();
      continue;
    }
    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      const head = headingAttrs(h2[1]);
      const isSetup = head.flags.has("setup") || /^(setup|準備)$/i.test(head.text);
      sections.push({ kind: isSetup ? "setup" : "step", head, lines: [], blocks: [], after: [] });
      continue;
    }
    (sec.blocks.length ? sec.after : sec.lines).push(line);
  }

  if (!out.title) throw new LessonFormatError(`${file}: the first heading "# <title>" is missing`);
  out.summary = joinText(sections[0].lines);
  let n = 0;
  for (const sec of sections.slice(1)) {
    if (sec.kind === "setup") {
      out.setup = sec.blocks.map((b) => b.code).join("\n");
      continue;
    }
    n++;
    const where = `${file}: step "${sec.head!.text}"`;
    const images = [...takeImages(sec.lines), ...takeImages(sec.after)];
    if (!sec.blocks.length) throw new LessonFormatError(`${where} has no \`\`\`sql block`);
    const moves = sec.blocks.map((b) => {
      const pane = (/\b(a|b)\b/.exec(b.info.replace(/^(sql|psql)/i, ""))?.[1] ?? "a") as "a" | "b";
      if (!panes.includes(pane)) throw new LessonFormatError(`${where}: pane ${pane} is not in "panes"`);
      const note = joinText(b.note);
      return { pane, sql: b.code, ...(note ? { note } : {}) };
    });
    out.steps.push({
      id: sec.head!.attrs.id ?? `step${n}`,
      title: sec.head!.text,
      goal: joinText(sec.lines),
      explain: joinText(sec.after),
      ...(sec.head!.attrs.visual ? { visual: parseVisuals(sec.head!.attrs.visual, where) } : {}),
      ...(sec.head!.attrs.focus ? { focus: sec.head!.attrs.focus } : {}),
      images,
      moves,
    });
  }
  if (!out.steps.length) throw new LessonFormatError(`${file}: no steps ("## <step title>" sections)`);
  return out;
}

/** Merges the Japanese and English files of one lesson (either may be missing). SQL and structure come from the
 *  first one given; the other one must have the same steps and moves. */
export function mergeLesson(files: ParsedLesson[], pack: string, where: string): { lesson: Lesson; warnings: string[] } {
  const warnings: string[] = [];
  const ja = files.find((f) => f.lang === "ja") ?? files.find((f) => f.lang === null) ?? files[0];
  const en = files.find((f) => f.lang === "en") ?? ja;
  const base = ja;
  const other = en === ja ? null : en;
  if (other) {
    if (other.steps.length !== base.steps.length) warnings.push(`${where}: ja has ${base.steps.length} steps, en has ${other.steps.length}`);
    base.steps.forEach((s, i) => {
      const o = other.steps[i];
      if (!o) return;
      if (o.moves.length !== s.moves.length) warnings.push(`${where}: step ${i + 1} has ${s.moves.length} moves in ja, ${o.moves.length} in en`);
      else if (o.moves.some((m, j) => m.sql.trim() !== s.moves[j].sql.trim())) warnings.push(`${where}: step ${i + 1}: SQL differs between ja and en (ja is used)`);
    });
  }
  const tx = (j: string, e: string | undefined): Text => ({ ja: j, en: e ?? j });
  const img = (i: { alt: string; path: string }) => ({ alt: i.alt, src: i.path }); // src is resolved by load.ts
  const steps: Step[] = base.steps.map((s, i) => {
    const o = other?.steps[i];
    const moves: Move[] = s.moves.map((m, j) => {
      const on = o?.moves[j]?.note;
      return { pane: m.pane, sql: m.sql, ...(m.note || on ? { note: tx(m.note ?? on ?? "", on ?? m.note) } : {}) };
    });
    return {
      id: s.id,
      title: tx(s.title, o?.title),
      goal: tx(s.goal, o?.goal),
      explain: tx(s.explain, o?.explain),
      moves,
      ...(s.images.length || o?.images.length ? { images: { ja: s.images.map(img), en: (o?.images.length ? o.images : s.images).map(img) } } : {}),
      ...(s.visual ? { visual: s.visual } : {}),
      ...(s.focus ? { focus: s.focus } : {}),
    };
  });
  return {
    warnings,
    lesson: {
      slug: base.slug,
      pack,
      no: base.order,
      category: tx(base.category, other?.category),
      title: tx(base.title, other?.title),
      summary: tx(base.summary, other?.summary),
      level: base.level,
      panes: base.panes,
      setup: base.setup,
      visual: base.visual,
      steps,
    },
  };
}

/** Writes a lesson back to Markdown in one language (used to convert the built-in lessons). */
export function lessonToMarkdown(l: Lesson, lang: "ja" | "en"): string {
  const p = (t: Text) => t[lang];
  const out: string[] = [
    "---",
    `slug: ${l.slug}`,
    `order: ${l.no}`,
    `category: ${p(l.category)}`,
    `level: ${l.level}`,
    `panes: ${l.panes.join(", ")}`,
    `visual: ${visualsToString(l.visual)}`,
    "---",
    "",
    `# ${p(l.title)}`,
    "",
    p(l.summary),
    "",
  ];
  if (l.setup) out.push(lang === "ja" ? "## 準備" : "## Setup", "", "```sql", l.setup, "```", "");
  for (const s of l.steps) {
    const attrs = [`#${s.id}`, s.visual ? `visual="${visualsToString(s.visual)}"` : "", s.focus ? `focus=${s.focus}` : ""].filter(Boolean).join(" ");
    out.push(`## ${p(s.title)} {${attrs}}`, "");
    if (p(s.goal)) out.push(p(s.goal), "");
    for (const m of s.moves) {
      if (m.note) out.push(...p(m.note).split("\n").map((x) => `> ${x}`.trimEnd()), "");
      out.push(l.panes.length > 1 ? `\`\`\`sql ${m.pane}` : "```sql", m.sql, "```", "");
    }
    if (p(s.explain)) out.push(p(s.explain), "");
  }
  return out.join("\n");
}
