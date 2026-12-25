-- Prepare a PostgreSQL database as a benchmark target for Postgres Learning Studio.
-- Run as an administrator of that server, in the database the target points to.
--
-- 1. A user the app connects as (its password goes into a Snowflake secret, never into the app):
--      CREATE ROLE pls_bench LOGIN PASSWORD '<password>';
--      GRANT CREATE ON DATABASE <database> TO pls_bench;   -- the app creates one schema per learner
-- 2. The marker. Without this table the app refuses to run anything in this database,
--    so a production database cannot be benchmarked by mistake.

CREATE TABLE IF NOT EXISTS public.pls_bench_target (
    id         int PRIMARY KEY CHECK (id = 1),
    note       text NOT NULL DEFAULT 'This database may be used by Postgres Learning Studio benchmarks',
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.pls_bench_target (id) VALUES (1) ON CONFLICT DO NOTHING;
GRANT SELECT ON public.pls_bench_target TO PUBLIC;
