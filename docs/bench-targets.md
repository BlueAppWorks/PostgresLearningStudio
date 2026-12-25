# Benchmark targets

Benchmark Studio runs in the learning database by default. An administrator can register other PostgreSQL
servers (Amazon RDS, Aurora, Cloud SQL, AlloyDB, another Snowflake Postgres instance, self-hosted …) so that
learners can run the same workload on each and compare.

Learners cannot type a host: only registered targets can be chosen, and only databases that contain the marker
table are used.

## 1. On the target server

Run [`sql/admin/bench-target.sql`](../sql/admin/bench-target.sql) in the target database as an administrator. It
creates the marker table `public.pls_bench_target`. Create a login role for the app (for example `pls_bench`) with
`CREATE` on the database: each learner gets the schema `pls_bench_<workspace>`.

Allow connections from Snowflake's egress IP ranges in the server's firewall / security group:

```sql
SELECT value:ipv4_prefix::STRING FROM TABLE(FLATTEN(INPUT => PARSE_JSON(SYSTEM$GET_SNOWFLAKE_EGRESS_IP_RANGES())));
```

## 2. In Snowflake (as ACCOUNTADMIN)

App Runtime has no outbound access except what the external access integration allows.

```sql
USE SCHEMA POSTGRES_LEARNING_STUDIO_ADMIN.CONFIG;

CREATE NETWORK RULE BENCH_RDS_EGRESS TYPE = HOST_PORT MODE = EGRESS
  VALUE_LIST = ('mydb.abc123.ap-northeast-1.rds.amazonaws.com:5432');

-- keep the existing rule and add the new one (SET replaces the whole list)
ALTER EXTERNAL ACCESS INTEGRATION POSTGRES_LEARNING_STUDIO_EAI
  SET ALLOWED_NETWORK_RULES = (PG_EGRESS_RULE, BENCH_RDS_EGRESS);

CREATE SECRET BENCH_RDS TYPE = PASSWORD USERNAME = 'pls_bench' PASSWORD = '<password>';
GRANT READ, USAGE ON SECRET BENCH_RDS TO ROLE <deploy role>;   -- not needed when deploying as ACCOUNTADMIN
```

## 3. In app.yml

Mount the secret and describe the target. The secret's mount name must be upper case; the app reads
`/secrets/<name>/username` and `/secrets/<name>/password`.

```yaml
secrets:
  - name: PG
    secret: POSTGRES_LEARNING_STUDIO_ADMIN.CONFIG.PG_APP_CREDENTIALS
  - name: BENCH_RDS
    secret: POSTGRES_LEARNING_STUDIO_ADMIN.CONFIG.BENCH_RDS

environment_variables:
  - name: BENCH_TARGETS
    value: '[{"id":"rds","label":"Amazon RDS db.m7g.large","host":"mydb.abc123.ap-northeast-1.rds.amazonaws.com","port":5432,"database":"bench","secret":"BENCH_RDS"}]'
```

`id` is lower case letters, digits and `_`. `sslmode` defaults to `require` (encrypted, certificate not verified).
Then `snow app deploy` again.

## Local development

`.env.local`:

```
BENCH_TARGETS=[{"id":"local2","label":"Docker PG (benchtarget)","host":"localhost","port":55432,"database":"benchtarget","sslmode":"disable"}]
BENCH_LOCAL2_USER=pls_bench
BENCH_LOCAL2_PASSWORD=...
```

## What is compared

Every run stores the target's label, `server_version` and key settings (`shared_buffers`, `max_connections`,
`checkpoint_timeout`, `max_wal_size`, `work_mem`, `synchronous_commit` …) next to its results, so the compare view
shows which server each line came from. The latency is measured from the app, so the network distance between
Snowflake and each server is part of it — compare servers in the same region.
