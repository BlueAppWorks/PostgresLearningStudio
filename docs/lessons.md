# Writing lessons

Lessons are Markdown files. Put a folder of them under `lessons/` and deploy: the folder appears as a new group
in the Lessons menu. No code changes are needed.

```
lessons/
  builtin/                  ← the lessons that come with the app
    pack.ja.md / pack.en.md   (optional) title and description of the pack
    01-sql-basics.ja.md
    01-sql-basics.en.md
  my-course/                ← your pack: a book, a lecture, community material…
    pack.md
    01-join.md
    02-aggregate.md
```

A complete example is in [`docs/lesson-pack-example/my-course`](lesson-pack-example/my-course).
Check files before deploying:

```
npm run lessons:check                         # everything under lessons/
node scripts/check-lessons.mjs path/to/packs  # another folder that holds pack folders
```

It lists the packs and lessons it found and exits with 1 when a file cannot be read (handy in CI).
Files that cannot be read are skipped by the app, and listed at the bottom of the Lessons page.

## Keeping a pack in its own repository

A pack is just a folder, so it can live in your own GitHub repository:

- copy or `git submodule add https://github.com/<you>/<repo> lessons/<repo>` before deploying, or
- set `LESSON_DIRS` (comma-separated directories that hold pack folders) in `app.yml` → `environment_variables`
  and include those directories in the upload.

Slugs (the URL `/learn/<slug>`) must be unique across all packs; a duplicate is skipped and reported.

## Pack file (optional)

`pack.md` (or `pack.ja.md` and `pack.en.md`):

```markdown
---
title: 講義「はじめての PostgreSQL」演習
order: 10                              # packs are listed by order (built-in = 0)
author: 講師名
url: https://github.com/<you>/<repo>
license: CC BY 4.0
---

One or two sentences shown under the pack title.
```

Without it, the folder name is the title.

## Lesson file

One file per lesson and language: `NN-slug.ja.md` and `NN-slug.en.md`. A single `NN-slug.md` is used for both
languages. The `NN-` prefix only sorts the files; the slug is the rest of the name (or `slug:` in the front matter).

````markdown
---
order: 1                 # number shown on the card and order inside the pack
category: 第 3 章 結合    # lessons with the same category are listed together
level: basic             # basic | intermediate
panes: a                 # a, or "a, b" for two sessions side by side
visual: schema, plan     # what the left side shows (see below)
---

# 結合のいろいろ

The summary: the paragraph(s) after the title, shown on the lesson card.

## 準備

```sql
DROP TABLE IF EXISTS ex_dept, ex_emp;
CREATE TABLE ex_dept (id int PRIMARY KEY, name text);
```

## INNER JOIN {#inner focus=ex_emp}

The goal: text before the first SQL block, shown before running.

```sql
SELECT ... ;
```

The explanation: text after the last SQL block, shown after running ("what just happened").
````

- `## 準備` (or `## Setup`, or any heading with `{setup}`) is the setup. It runs when the lesson starts and the
  tables it creates are missing, and with "Reset lesson". Make it re-runnable (`DROP … IF EXISTS`, `IF NOT EXISTS`).
  Use table names of your own (a prefix such as `ex_`): every lesson runs in the learner's workspace schema.
- Every other `##` heading is a step. Attributes in `{…}` at the end of the heading are optional:
  `#id` (stable id), `focus=<table>` (highlight it in the pictures), `visual="plan"` (visuals for this step only).
- Fenced blocks marked `sql` (or `psql`) are what runs; the editor shows them as written. psql meta-commands such as
  `\d` work. Several blocks in one step become a sequence of moves with ▶ buttons; mark the session with
  `sql a` / `sql b` when `panes: a, b`.
- A blockquote right before a block is that move's note: `> B は待たされます`.
- Text: paragraphs are separated by blank lines; line breaks inside a paragraph are joined.
  Other Markdown (lists, bold, links) is shown as plain text.

### Slides and screenshots

Images from a lecture or a book can be shown beside a step, above the diagrams. Either way works:

- **Place files**: put them in a folder named after the lesson's slug, named after the step number (or the step id):
  ```
  my-course/
    01-join.ja.md
    join/
      1.png        ← step 1
      2.png        ← step 2
      2-b.png      ← a second image for step 2 (shown with ‹ ›)
      3.en.png     ← step 3, English only (3.ja.png: Japanese only)
  ```
- **Write it in the step**: a line `![caption](images/left-join.png)`. The path is relative to the pack folder;
  the caption is shown under the image.

png, jpg, webp, gif and svg are served, only from inside the pack folder. Clicking an image opens it full size.
Add `visual=none` to a step heading (`## … {visual=none}`) to show only the images.

### Visuals

| value | shows |
|---|---|
| `schema` | the schema diagram (follows the tables the SQL creates) |
| `tuples` | heap tuples drawn from `SELECT ctid, xmin, xmax, …` results |
| `sessions` | the sessions of panes A/B: transaction ids, locks, waits |
| `plan` | the last `EXPLAIN (ANALYZE, FORMAT JSON)` as a tree |
| `compare` | the last two plans side by side |
| `scenario:vacuum`, `scenario:vacuumFull`, `scenario:cluster`, `scenario:freeze` | fixed storyboard animations |
| `none` | nothing (only the step's images, if any) |

### Japanese and English

When both `.ja.md` and `.en.md` exist they must have the same steps and the same SQL (the Japanese file's SQL is
used; `lessons:check` warns about differences). Only the text differs. With one file, both languages show it.
