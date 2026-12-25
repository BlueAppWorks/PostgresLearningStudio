---
slug: plans
order: 7
category: Performance
level: intermediate
panes: a
visual: plan
---

# Execution plans and hints

Read EXPLAIN ANALYZE as a tree executed from the deepest node up, then change the plan with an index, a hint and planner settings.

## Setup

```sql
DROP TABLE IF EXISTS plan_orders, plan_customers;
CREATE TABLE plan_customers (id int PRIMARY KEY, region text NOT NULL, name text NOT NULL);
INSERT INTO plan_customers
SELECT i, (ARRAY['Tokyo','Osaka','Nagoya','Fukuoka','Sapporo'])[1 + i % 5], 'customer ' || i FROM generate_series(1, 2000) i;
CREATE TABLE plan_orders (id int PRIMARY KEY, customer_id int NOT NULL REFERENCES plan_customers, amount int NOT NULL, ordered_at date NOT NULL);
INSERT INTO plan_orders
SELECT i, 1 + (i * 7919) % 2000, (random() * 10000)::int, date '2026-01-01' + (i % 300) FROM generate_series(1, 200000) i;
ANALYZE plan_customers, plan_orders;
```

## Seq Scan {#seq}

Find the orders of one customer without an index.

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT * FROM plan_orders WHERE customer_id = 42;
```

One node: Seq Scan read all 200,000 rows and threw away almost all of them (Rows Removed by Filter). Buffers shows how many 8 kB pages it touched.

## Add an index {#index visual="compare"}

Create an index on customer_id and run the same query.

```sql
CREATE INDEX IF NOT EXISTS plan_orders_customer_idx ON plan_orders (customer_id);
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT * FROM plan_orders WHERE customer_id = 42;
```

Now the plan has two levels and runs from the bottom up: Bitmap Index Scan finds the matching row positions in the index, then Bitmap Heap Scan reads only those pages. Compare the time and the buffers with the plan on the left.

## A join {#join}

Join orders and customers, filter and aggregate. Watch the order in which the nodes run.

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

Leaves run first: the two scans feed the join (usually a Hash Join: the smaller side is loaded into a hash table, the other side probes it), and the join feeds the aggregate at the top. The arrows carry rows upwards.

## pg_hint_plan {#hint visual="compare"}

Run the join without a hint, then with a hint that forces a nested loop over the index.

> without a hint

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

> with a hint

```sql
/*+ Leading((c o)) NestLoop(c o) IndexScan(o plan_orders_customer_idx) */
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

pg_hint_plan reads the /*+ … */ comment at the head of the statement and constrains the planner: join order (Leading), join method (NestLoop) and scan method (IndexScan). Compare the execution time and the buffers: here the forced plan is slower and touches far more pages, because the nested loop probes the index once per customer. The planner's own choice is usually right — hints are for the cases where statistics mislead it. If the two plans are identical, pg_hint_plan is not loaded on this server; the next step shows the built-in alternative.

## Planner settings {#guc visual="compare"}

Without an extension: switch join methods off for this session and compare.

```sql
SET enable_hashjoin = off;
SET enable_mergejoin = off;
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
RESET enable_hashjoin;
RESET enable_mergejoin;
```

enable_* settings do not forbid a method, they make it look extremely expensive, so the planner picks something else. They act on the whole session rather than on one table, which makes them a blunter tool than hints — good for experiments, rarely for production.
