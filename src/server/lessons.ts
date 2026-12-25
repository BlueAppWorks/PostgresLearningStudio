import "server-only";
import { join } from "node:path";
import { loadLibrary, type Library } from "@/lessons/load.ts";

// Lesson packs are read from ./lessons (copied next to the standalone server at build time) and from any extra
// directories in LESSON_DIRS (separated by ","). Adding a pack = adding a folder of Markdown files and deploying.
function roots(): string[] {
  const extra = (process.env.LESSON_DIRS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [join(process.cwd(), "lessons"), ...extra];
}

const g = globalThis as unknown as { __plsLessons?: Library };

export function library(): Library {
  // Re-read on every request while developing, so edits to the files show up at once.
  if (process.env.NODE_ENV !== "production") return loadLibrary(roots());
  if (!g.__plsLessons) {
    g.__plsLessons = loadLibrary(roots());
    for (const e of g.__plsLessons.errors) console.error(`[lessons] ${e}`);
    for (const w of g.__plsLessons.warnings) console.warn(`[lessons] ${w}`);
    console.log(`[lessons] ${g.__plsLessons.lessons.length} lessons in ${g.__plsLessons.packs.length} packs`);
  }
  return g.__plsLessons;
}
