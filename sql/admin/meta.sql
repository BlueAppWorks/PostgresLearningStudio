-- Postgres Learning Studio: metadata schema. Run as the app role (pls_app) in the learning database.
-- scripts/setup-db.mjs runs this file; it is idempotent.

CREATE SCHEMA IF NOT EXISTS pls_meta;
REVOKE ALL ON SCHEMA pls_meta FROM PUBLIC;

-- The marker. The app refuses to run learner SQL in a database without this row,
-- so pointing PGDATABASE at a production database by mistake does nothing.
CREATE TABLE IF NOT EXISTS pls_meta.installation (
    id          int PRIMARY KEY CHECK (id = 1),
    product     text NOT NULL CHECK (product = 'postgres-learning-studio'),
    schema_ver  int  NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO pls_meta.installation (id, product, schema_ver)
VALUES (1, 'postgres-learning-studio', 1)
ON CONFLICT (id) DO NOTHING;

-- One workspace per learner: a NOLOGIN role ws_<id>, a schema ws_<id> and a schema bench_<id>.
CREATE TABLE IF NOT EXISTS pls_meta.workspaces (
    ws_id        text PRIMARY KEY CHECK (ws_id ~ '^[a-z0-9]{6,16}$'),
    viewer_key   text NOT NULL UNIQUE,
    display_name text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now()
);

-- Benchmark scripts registered by learners (built-in scripts live in sql/bench/).
CREATE TABLE IF NOT EXISTS pls_meta.bench_scripts (
    script_id   bigserial PRIMARY KEY,
    ws_id       text NOT NULL REFERENCES pls_meta.workspaces(ws_id) ON DELETE CASCADE,
    name        text NOT NULL,
    kind        text NOT NULL CHECK (kind IN ('write', 'read')),
    body        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (ws_id, name)
);

CREATE TABLE IF NOT EXISTS pls_meta.bench_runs (
    run_id      bigserial PRIMARY KEY,
    ws_id       text NOT NULL REFERENCES pls_meta.workspaces(ws_id) ON DELETE CASCADE,
    label       text NOT NULL,
    params      jsonb NOT NULL,
    server_info jsonb,
    status      text NOT NULL DEFAULT 'running',
    summary     jsonb,
    started_at  timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
);

-- One row per second of a run.
CREATE TABLE IF NOT EXISTS pls_meta.bench_progress (
    run_id      bigint NOT NULL REFERENCES pls_meta.bench_runs(run_id) ON DELETE CASCADE,
    sec         int    NOT NULL,
    tps         numeric NOT NULL,
    lat_avg_ms  numeric,
    lat_p95_ms  numeric,
    failures    int NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, sec)
);

-- Latency histogram of a run (1 ms buckets up to 200 ms; the last bucket collects the rest).
CREATE TABLE IF NOT EXISTS pls_meta.bench_latency (
    run_id   bigint NOT NULL REFERENCES pls_meta.bench_runs(run_id) ON DELETE CASCADE,
    bucket   int    NOT NULL,
    n        bigint NOT NULL,
    PRIMARY KEY (run_id, bucket)
);

CREATE TABLE IF NOT EXISTS pls_meta.bench_events (
    run_id   bigint NOT NULL REFERENCES pls_meta.bench_runs(run_id) ON DELETE CASCADE,
    sec      int    NOT NULL,
    kind     text   NOT NULL,
    detail   text
);
