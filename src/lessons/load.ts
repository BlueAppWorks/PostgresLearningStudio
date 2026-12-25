// Reads lesson packs from disk: every folder under a lessons directory is a pack, every *.md in it (other than
// pack*.md and README.md) is a lesson file. Used by the server (src/server/lessons.ts) and by
// scripts/check-lessons.mjs, so it imports Node modules and ./markdown.ts only.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { frontMatter, LessonFormatError, mergeLesson, parseLesson, type ParsedLesson } from "./markdown.ts";
import type { Lesson, Pack, StepImage } from "./types";

export type Library = { packs: Pack[]; lessons: Lesson[]; errors: string[]; warnings: string[]; dirs: Record<string, string> };

export const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml" };

/** URL the browser loads a pack file from (served by /api/lessons/asset). */
export function assetUrl(pack: string, rel: string) {
  return `/api/lessons/asset?pack=${encodeURIComponent(pack)}&file=${encodeURIComponent(rel)}`;
}

/** A path inside the pack folder, or null when it points outside it or is not an image. */
export function packFile(dir: string, rel: string): string | null {
  const full = resolve(dir, rel);
  const r = relative(resolve(dir), full);
  if (!r || r.startsWith("..") || r.includes(`..${sep}`)) return null;
  const ext = full.split(".").pop()!.toLowerCase();
  return IMAGE_TYPES[ext] && existsSync(full) && statSync(full).isFile() ? full : null;
}

/** Images of each step:
 *  - explicit `![alt](path)` lines in the step (path relative to the pack folder);
 *  - files placed in <pack>/<slug>/ named after the step number or id: 1.png, 01-a.png, inner.png …
 *    `x.en.png` / `x.ja.png` are used for that language only. */
function attachImages(lesson: Lesson, dir: string, pack: string, lib: Library) {
  const resolveList = (list: StepImage[], where: string) =>
    list.flatMap((i) => {
      if (/^https?:\/\//.test(i.src)) return [i];
      const full = packFile(dir, i.src);
      if (!full) {
        lib.warnings.push(`${where}: image "${i.src}" not found in the pack folder (png, jpg, webp, gif, svg)`);
        return [];
      }
      return [{ alt: i.alt, src: assetUrl(pack, relative(dir, full).split(sep).join("/")) }];
    });
  lesson.steps.forEach((s, i) => {
    if (s.images) s.images = { ja: resolveList(s.images.ja, `${pack}/${lesson.slug} step ${i + 1}`), en: resolveList(s.images.en, `${pack}/${lesson.slug} step ${i + 1}`) };
  });
  const folder = join(dir, lesson.slug);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) return;
  const files = readdirSync(folder).filter((f) => IMAGE_TYPES[f.split(".").pop()!.toLowerCase()]).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const f of files) {
    const stem = f.replace(/\.[^.]+$/, "");
    const langM = /\.(ja|en)$/.exec(stem);
    const key = stem.replace(/\.(ja|en)$/, "");
    const num = /^(\d+)(?:[-_].*)?$/.exec(key);
    const idx = num ? Number(num[1]) - 1 : lesson.steps.findIndex((s) => key === s.id || key.startsWith(`${s.id}-`) || key.startsWith(`${s.id}_`));
    const step = lesson.steps[idx];
    if (!step) {
      lib.warnings.push(`${pack}/${lesson.slug}/${f}: no step ${num ? `number ${num[1]}` : `with id "${key}"`}; image not used`);
      continue;
    }
    const image = { alt: "", src: assetUrl(pack, `${lesson.slug}/${f}`) };
    step.images ??= { ja: [], en: [] };
    if (!langM || langM[1] === "ja") step.images.ja.push(image);
    if (!langM || langM[1] === "en") step.images.en.push(image);
  }
  // an English-only image set falls back to the Japanese one and vice versa
  for (const s of lesson.steps) {
    if (!s.images) continue;
    if (!s.images.en.length) s.images.en = s.images.ja;
    if (!s.images.ja.length) s.images.ja = s.images.en;
  }
}

function readPack(dir: string, id: string): Pack {
  const read = (name: string) => (existsSync(join(dir, name)) ? frontMatter(readFileSync(join(dir, name), "utf8")) : null);
  const ja = read("pack.ja.md") ?? read("pack.md");
  const en = read("pack.en.md") ?? ja;
  const desc = (b?: string) => (b ?? "").trim().replace(/\n{3,}/g, "\n\n");
  return {
    id,
    title: { ja: ja?.meta.title ?? id, en: en?.meta.title ?? ja?.meta.title ?? id },
    description: { ja: desc(ja?.body), en: desc(en?.body ?? ja?.body) },
    author: ja?.meta.author,
    url: ja?.meta.url,
    license: ja?.meta.license,
    order: Number(ja?.meta.order ?? 100),
  };
}

/** `roots`: directories that hold pack folders (default: ./lessons). */
export function loadLibrary(roots: string[]): Library {
  const lib: Library = { packs: [], lessons: [], errors: [], warnings: [], dirs: {} };
  const slugs = new Map<string, string>();
  for (const root of roots) {
    if (!existsSync(root)) {
      lib.warnings.push(`${root}: not found`);
      continue;
    }
    const packDirs = readdirSync(root)
      .filter((d) => !d.startsWith(".") && statSync(join(root, d)).isDirectory())
      .sort();
    for (const id of packDirs) {
      const dir = join(root, id);
      const files = readdirSync(dir)
        .filter((f) => f.endsWith(".md") && statSync(join(dir, f)).isFile() && !/^pack(\.(ja|en))?\.md$/i.test(f) && !/^readme/i.test(f))
        .sort();
      if (!files.length) continue;
      const pack = readPack(dir, id);
      if (lib.packs.some((p) => p.id === id)) {
        lib.errors.push(`${dir}: a pack named "${id}" was already loaded; skipped`);
        continue;
      }
      // group the language files of each lesson by slug
      const bySlug = new Map<string, { parsed: ParsedLesson[]; names: string[] }>();
      for (const f of files) {
        try {
          const p = parseLesson(readFileSync(join(dir, f), "utf8"), `${id}/${f}`);
          const g = bySlug.get(p.slug) ?? { parsed: [], names: [] };
          g.parsed.push(p);
          g.names.push(f);
          bySlug.set(p.slug, g);
        } catch (e) {
          lib.errors.push(e instanceof LessonFormatError ? e.message : `${id}/${f}: ${(e as Error).message}`);
        }
      }
      let count = 0;
      for (const [slug, g] of bySlug) {
        const where = `${id}/${g.names.join(" + ")}`;
        if (g.parsed.length > 2 || new Set(g.parsed.map((p) => p.lang ?? "ja")).size !== g.parsed.length) {
          lib.errors.push(`${where}: more than one file for the same language of "${slug}"`);
          continue;
        }
        if (slugs.has(slug)) {
          lib.errors.push(`${where}: slug "${slug}" is already used by ${slugs.get(slug)}; skipped (set another "slug:")`);
          continue;
        }
        const { lesson, warnings } = mergeLesson(g.parsed, id, where);
        lib.warnings.push(...warnings);
        attachImages(lesson, dir, id, lib);
        slugs.set(slug, where);
        lib.lessons.push(lesson);
        count++;
      }
      if (count) {
        lib.packs.push(pack);
        lib.dirs[id] = dir;
      }
    }
  }
  lib.packs.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return lib;
}
