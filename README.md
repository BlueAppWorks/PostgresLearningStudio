# Postgres Learning Studio

Learn how PostgreSQL works by watching it. A browser-based studio with a SQL editor, lessons, a pgbench-like benchmark and a DBA Lab, running on **Snowflake App Runtime** (Next.js) against **Snowflake Postgres**.

> This is version 2, a rebuild of the original SPCS + Flask Native App. The v1 source is still in this repository's history.

## Features

- **SQL Editor** — psql-style results stacked per statement, `Ctrl+Enter` runs the statement under the cursor, transactions that span runs (`BEGIN` … `COMMIT`), and a set of psql meta-commands (`\d`, `\dt`, `\x`, …). On the left: an object tree (database → schemas → tables), a per-schema ER diagram you can rearrange by dragging, and a table preview (first rows / column definitions). Statements are animated on the diagram and the tables; turn that off to use it as a plain editor.
- **Lessons** — Markdown files under `lessons/<pack>/`. Drop a folder in and deploy, and it shows up in the menu. See [docs/lessons.md](docs/lessons.md).
- **Benchmark Studio** — a pgbench-like engine inside the app (not pgbench itself). Built-in TPC-B-like scripts plus your own, mixed by weight. Compare up to four runs: TPS per second, latency distribution and cumulative curve, p95 and standard deviation, and jitter around checkpoints. Extra targets are registered by an administrator ([docs/bench-targets.md](docs/bench-targets.md)).
- **DBA Lab** — teaching material, not live monitoring. Each scenario creates a common problem on purpose (row-lock pile-up, VACUUM blocked by an old snapshot, cache misses, sorts spilling to disk, a missing index, frequent checkpoints), records the statistics views every 10 s for five minutes, and lets you replay the timeline with wait events, sessions and "what this column means" notes, followed by a short quiz.

Each learner gets a dedicated role and schema, and learner SQL runs only there.

## Run locally

Requires Node.js 22+ and Docker.

```sh
cp .env.example .env.local
npm install
npm run db:local      # PostgreSQL in Docker on port 55432 (set PLS_PG_PORT to change the host port)
npm run db:setup      # database pls, role pls_app, metadata schema
npm run dev           # http://localhost:3000
```

On Windows, if the port is reserved (`netsh interface ipv4 show excludedportrange protocol=tcp`), use another host port, for example `PLS_PG_PORT=54432` for `db:local` and `PGPORT=54432` for the other commands.

## Deploy to Snowflake App Runtime

Requires Snowflake CLI 3.26+.

1. One-time setup (network rules, secrets, EAI, optionally a new Postgres instance):
   ```sh
   node scripts/snowflake-setup.mjs --connection <connection> --warehouse <WH> [--create-instance]
   ```
2. Copy `app.example.yml` to `app.yml` and fill in the `<...>` values (`app.yml` is git-ignored).
3. Deploy:
   ```sh
   snow app deploy -c <connection> --warehouse <WH>
   ```

Notes:

- The app keeps editor sessions, benchmark runs and DBA Lab recordings in memory, so it runs as exactly one instance on a managed compute pool.
- Serverless App Runtime cannot connect to Snowflake Postgres yet ([limitations](https://docs.snowflake.com/en/developer-guide/snowflake-app-runtime/limitations)).

## Layout

| Path | What |
|---|---|
| `src/app/` | pages and API routes (Next.js App Router) |
| `src/server/` | Postgres sessions, the benchmark engine, DBA Lab recorder |
| `src/components/` | editor, ER diagram, charts |
| `lessons/` | lesson packs (Markdown) |
| `public/samples/insights/` | recorded DBA Lab samples (`node scripts/record-sample.mjs <id>`) |
| `scripts/` | DB and Snowflake setup, lesson checker, server launcher |
| `sql/admin/` | SQL run by the setup scripts |
| `docker/` | local PostgreSQL |
