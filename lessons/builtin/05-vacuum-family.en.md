---
slug: vacuum-family
order: 5
category: Inside PostgreSQL
level: intermediate
panes: a
visual: scenario:vacuum
---

# VACUUM FULL, CLUSTER and FREEZE

Three relatives of VACUUM: rewrite the table, reorder it, and protect it from transaction ID wraparound.

## Setup

```sql
DROP TABLE IF EXISTS vac_demo;
CREATE TABLE vac_demo (id int PRIMARY KEY, k int NOT NULL, pad text) WITH (autovacuum_enabled = off);
INSERT INTO vac_demo SELECT i, (random() * 100000)::int, repeat('x', 100) FROM generate_series(1, 20000) i;
-- keep one row in ten: 90% of the table becomes dead
DELETE FROM vac_demo WHERE id % 10 <> 0;
```

## A bloated table {#bloated focus=vac_demo}

90% of vac_demo was deleted. Check its size, its file (filenode) and its dead rows.

```sql
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode,
       n_live_tup, n_dead_tup
FROM pg_stat_user_tables WHERE relid = 'vac_demo'::regclass;
```

2,000 live rows, 18,000 dead ones, and the file still holds all of them. filenode is the name of the file on disk; remember it.

## VACUUM {#vacuum focus=vac_demo}

Plain VACUUM: what happens to the size?

```sql
VACUUM vac_demo;
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode,
       n_live_tup, n_dead_tup
FROM pg_stat_user_tables WHERE relid = 'vac_demo'::regclass;
```

Dead rows are gone (n_dead_tup = 0) but the size and the file are the same. VACUUM works inside the existing pages and does not block reads or writes. It can only cut empty pages at the very end of the file.

## VACUUM FULL {#full visual="scenario:vacuumFull" focus=vac_demo}

Rewrite the table with VACUUM FULL. Compare the size and the filenode.

```sql
VACUUM FULL vac_demo;
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode
FROM pg_class WHERE oid = 'vac_demo'::regclass;
```

VACUUM FULL copied the live rows into a brand-new file (a new filenode) and dropped the old one, so the size shrank to about a tenth. While it runs it holds an ACCESS EXCLUSIVE lock: nobody can even SELECT from the table. Plan it like maintenance downtime.

## CLUSTER {#cluster visual="scenario:cluster" focus=vac_demo}

Rewrite the table in the order of an index and compare the correlation statistic of column k.

```sql
ANALYZE vac_demo;
SELECT attname, correlation FROM pg_stats
WHERE schemaname = current_schema() AND tablename = 'vac_demo' AND attname = 'k';
CREATE INDEX IF NOT EXISTS vac_demo_k_idx ON vac_demo (k);
CLUSTER vac_demo USING vac_demo_k_idx;
ANALYZE vac_demo;
SELECT attname, correlation FROM pg_stats
WHERE schemaname = current_schema() AND tablename = 'vac_demo' AND attname = 'k';
```

k was random, so its correlation with the physical order was near 0. CLUSTER rewrote the table sorted by k (like VACUUM FULL, with the same exclusive lock), so the correlation is now 1: range scans on k read far fewer pages. The order is not maintained afterwards.

## FREEZE {#freeze visual="scenario:freeze" focus=vac_demo}

Check how old the table's transaction IDs are, freeze them, and check again.

```sql
SHOW autovacuum_freeze_max_age;
SELECT age(relfrozenxid) AS table_xid_age FROM pg_class WHERE oid = 'vac_demo'::regclass;
VACUUM (FREEZE, VERBOSE) vac_demo;
SELECT age(relfrozenxid) AS table_xid_age FROM pg_class WHERE oid = 'vac_demo'::regclass;
SELECT id, xmin, age(xmin) FROM vac_demo ORDER BY id LIMIT 3;
```

Transaction IDs are 32-bit and wrap around after about 4 billion, so a row's xmin must not get older than about 2 billion transactions. Freezing marks rows as “visible to everyone”, so their xmin is no longer compared. The xmin value stays (PostgreSQL 9.4+ keeps it for debugging) but a flag in the row header says it is frozen, and the table's age (relfrozenxid) drops to nearly 0. Autovacuum does this on its own before autovacuum_freeze_max_age.
