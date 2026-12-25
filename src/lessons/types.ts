// Lessons: text, SQL and visuals in one place. The SQL shown is exactly the SQL that runs.
// They are written as Markdown files under lessons/<pack>/ (docs/lessons.md) and loaded by src/server/lessons.ts.
export type Text = { en: string; ja: string };

export type Visual =
  | "schema" // schema diagram (follows the catalog)
  | "tuples" // heap page drawn from SELECT ctid, xmin, xmax, ...
  | "sessions" // the sessions of panes A/B: transaction ids, locks, waits
  | "plan" // the last EXPLAIN (FORMAT JSON) as a tree, executed deepest first
  | "compare" // the last two plans side by side
  | { scenario: "vacuum" | "vacuumFull" | "cluster" | "freeze" }; // fixed storyboard animation

// One action: SQL to run in a pane. A step with several moves shows them in order (e.g. two sessions taking turns).
export type Move = { pane: "a" | "b"; sql: string; note?: Text };

export type Step = {
  id: string;
  title: Text;
  goal: Text; // shown before running
  moves: Move[];
  explain: Text; // "what just happened", shown after running
  visual?: Visual[]; // overrides the lesson's visuals for this step
  focus?: string; // table to highlight / draw
  images?: { ja: StepImage[]; en: StepImage[] }; // slides / screenshots shown beside the step
};

export type StepImage = { src: string; alt: string };

export type Lesson = {
  slug: string;
  pack: string; // folder under lessons/ the file came from
  no: number; // order inside the pack
  category: Text; // free text from the file; lessons with the same category are listed together
  title: Text;
  summary: Text;
  level: "basic" | "intermediate";
  panes: ("a" | "b")[];
  setup: string; // run by "Reset lesson" in pane A (only touches the lesson's own tables)
  visual: Visual[];
  steps: Step[];
};

export type Pack = { id: string; title: Text; description: Text; author?: string; url?: string; license?: string; order: number };

/** What the lesson list needs (no SQL). */
export type LessonSummary = Pick<Lesson, "slug" | "pack" | "no" | "category" | "title" | "summary" | "level" | "panes"> & { steps: number };
