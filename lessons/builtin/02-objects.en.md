---
slug: objects
order: 2
category: SQL basics
level: basic
panes: a
visual: schema
---

# Indexes, views and sequences

The objects around a table: an index, a view, a materialized view and a sequence — and how each one behaves.

## Setup

```sql
DROP MATERIALIZED VIEW IF EXISTS ob_daily_mv;
DROP VIEW IF EXISTS ob_daily;
DROP TABLE IF EXISTS ob_tickets, ob_sales;
DROP SEQUENCE IF EXISTS ob_ticket_seq;
CREATE TABLE ob_sales (id int PRIMARY KEY, day date NOT NULL, amount int NOT NULL);
INSERT INTO ob_sales SELECT i, date '2026-11-01' + (i % 30), 100 + (i * 37) % 900 FROM generate_series(1, 3000) i;
```

## CREATE INDEX {#index focus=ob_sales}

Add an index on day and look at the table definition.

```sql
CREATE INDEX ob_sales_day_idx ON ob_sales (day);
\d ob_sales
```

An index is a separate structure (a B-tree) kept in sync with the table: day now has the IX mark. It speeds up searches on day and costs a little on every INSERT/UPDATE. Lesson “Execution plans and hints” shows when it is used.

## A view {#view focus=ob_daily}

Create a view of daily totals. Watch the lineage arrow in the diagram.

```sql
CREATE VIEW ob_daily AS
  SELECT day, count(*) AS orders, sum(amount) AS total FROM ob_sales GROUP BY day;
SELECT * FROM ob_daily ORDER BY day LIMIT 5;
```

A view stores only the query, no data. Each SELECT on it runs the query against ob_sales again, so it is always up to date. The dashed arrow shows that ob_daily reads ob_sales.

## A materialized view {#matview focus=ob_daily_mv}

Store the same result, add a sale, and compare the view with the materialized view before and after REFRESH.

```sql
CREATE MATERIALIZED VIEW ob_daily_mv AS
  SELECT day, count(*) AS orders, sum(amount) AS total FROM ob_sales GROUP BY day;
INSERT INTO ob_sales VALUES (99999, date '2026-11-01', 5000);
SELECT 'view' AS source, total FROM ob_daily WHERE day = date '2026-11-01'
UNION ALL
SELECT 'matview', total FROM ob_daily_mv WHERE day = date '2026-11-01';
REFRESH MATERIALIZED VIEW ob_daily_mv;
SELECT 'matview after refresh' AS source, total FROM ob_daily_mv WHERE day = date '2026-11-01';
```

The materialized view stored the result when it was created, so it missed the new sale until REFRESH recomputed it. Reading it is as cheap as reading a small table; the price is staleness. REFRESH … CONCURRENTLY (with a unique index) avoids blocking readers.

## Sequences and IDENTITY {#sequence focus=ob_tickets}

Take numbers from a sequence, then let an IDENTITY column number the rows for you.

```sql
CREATE SEQUENCE ob_ticket_seq START 100;
SELECT nextval('ob_ticket_seq'), nextval('ob_ticket_seq');
CREATE TABLE ob_tickets (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text);
INSERT INTO ob_tickets (note) VALUES ('first'), ('second') RETURNING id, note;
\ds
```

nextval never returns the same number twice, even across concurrent sessions, and numbers used by a rolled-back transaction are not given back — gaps are normal. GENERATED … AS IDENTITY creates and owns a sequence for the column (\ds lists it), the standard way to number rows.
