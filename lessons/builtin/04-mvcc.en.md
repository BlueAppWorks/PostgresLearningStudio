---
slug: mvcc
order: 4
category: Inside PostgreSQL
level: basic
panes: a
visual: schema, tuples
---

# MVCC and VACUUM

UPDATE writes a new row version and DELETE leaves the old one behind. Watch the versions in the page, then let VACUUM clean up.

## Setup

```sql
DROP TABLE IF EXISTS mvcc_demo;
-- autovacuum is off for this table so the dead rows stay until we VACUUM
CREATE TABLE mvcc_demo (id int PRIMARY KEY, name text, amount int) WITH (autovacuum_enabled = off);
INSERT INTO mvcc_demo SELECT i, 'item ' || i, i * 100 FROM generate_series(1, 5) i;
```

## INSERT {#insert focus=mvcc_demo}

Add a row and look at the hidden columns every row has: ctid (page, item), xmin and xmax.

```sql
INSERT INTO mvcc_demo VALUES (6, 'item 6', 600);
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
```

Every row version records the transaction that created it (xmin). xmax = 0 means nobody has deleted or updated it. The new row went to the next free item in page 0: (0,6).

## UPDATE {#update focus=mvcc_demo}

Update one row and compare its ctid and xmin with before.

```sql
UPDATE mvcc_demo SET amount = amount + 1 WHERE id = 2;
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

id 2 moved: UPDATE did not change the row in place, it wrote a new version at (0,7) with a new xmin. The old version at (0,2) is still in the page but dead — no SELECT will ever see it again. n_dead_tup counts it.

## DELETE {#delete focus=mvcc_demo}

Delete a row. Does the space come back?

```sql
DELETE FROM mvcc_demo WHERE id = 4;
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

DELETE only sets xmax on the row: it becomes dead but keeps its space. Other transactions that started earlier may still need to see it — that is MVCC. Now there are two dead versions in the page.

## VACUUM {#vacuum focus=mvcc_demo}

Run VACUUM, then insert a row. Where does it go?

```sql
VACUUM (VERBOSE) mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
INSERT INTO mvcc_demo VALUES (7, 'item 7', 700);
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
```

VACUUM removed the dead versions and marked their items reusable (n_dead_tup = 0). The new row took one of the freed items instead of growing the table. VACUUM does not give the space back to the operating system — it keeps it for reuse.

## Bloat {#bloat visual="schema" focus=mvcc_demo}

Update every row twice in a bigger table, then VACUUM. Does the table shrink?

```sql
INSERT INTO mvcc_demo SELECT i, 'item ' || i, i FROM generate_series(100, 20099) i;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size;
UPDATE mvcc_demo SET amount = amount + 1;
UPDATE mvcc_demo SET amount = amount + 1;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size, n_live_tup, n_dead_tup FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
VACUUM mvcc_demo;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size, n_live_tup, n_dead_tup FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

Each full-table UPDATE leaves one dead version per row, so the file roughly triples. VACUUM makes the dead space reusable but the size stays: this is bloat. Shrinking the file needs VACUUM FULL — next lesson.
