// Checks lesson files without starting the app: node scripts/check-lessons.mjs [dir ...]
// Each dir holds pack folders (default: ./lessons). Exit code 1 when a file cannot be read.
// Runs the TypeScript loader directly (Node 22.18+ strips types).
// (the loader is TypeScript: silence Node's notices about running it)
const emit = process.emitWarning;
process.emitWarning = (w, ...a) => (/MODULE_TYPELESS|strip|TypeScript/i.test(String(w) + String(a[0] ?? "")) ? undefined : emit.call(process, w, ...a));
const { loadLibrary } = await import("../src/lessons/load.ts");

const roots = process.argv.slice(2).length ? process.argv.slice(2) : ["lessons"];
const lib = loadLibrary(roots);
for (const p of lib.packs) {
  const ls = lib.lessons.filter((l) => l.pack === p.id).sort((a, b) => a.no - b.no);
  console.log(`${p.id}  "${p.title.ja}" / "${p.title.en}"  ${ls.length} lessons`);
  for (const l of ls) console.log(`  ${String(l.no).padStart(3)}  ${l.slug.padEnd(22)} ${l.steps.length} steps  [${l.category.ja}] ${l.title.ja} / ${l.title.en}`);
}
for (const w of lib.warnings) console.log(`warning: ${w}`);
for (const e of lib.errors) console.log(`error: ${e}`);
process.exit(lib.errors.length ? 1 : 0);
