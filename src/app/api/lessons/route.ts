import { json } from "@/server/api";
import { library } from "@/server/lessons";
import type { LessonSummary } from "@/lessons/types";

export const dynamic = "force-dynamic";

// GET /api/lessons            → packs and lesson summaries (no SQL), plus file errors
// GET /api/lessons?slug=<s>   → one lesson
export async function GET(req: Request) {
  const lib = library();
  const slug = new URL(req.url).searchParams.get("slug");
  if (slug) {
    const lesson = lib.lessons.find((l) => l.slug === slug);
    return lesson ? json({ ok: true, lesson }) : json({ ok: false, error: "not found" }, 404);
  }
  const lessons: LessonSummary[] = lib.lessons.map(({ slug, pack, no, category, title, summary, level, panes, steps }) => ({ slug, pack, no, category, title, summary, level, panes, steps: steps.length }));
  return json({ ok: true, packs: lib.packs, lessons, errors: lib.errors });
}
