---
slug: plans
order: 7
category: 性能
level: intermediate
panes: a
visual: plan
---

# 実行計画とヒント

EXPLAIN ANALYZE を「深いところから順に実行される木」として読み、インデックス、ヒント、プランナーの設定で計画を変えてみます。

## 準備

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

インデックスなしで、1 人の顧客の注文を探します。

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT * FROM plan_orders WHERE customer_id = 42;
```

ノードは 1 つです。Seq Scan が 200,000 行すべてを読み、ほとんどを捨てました（Rows Removed by Filter）。Buffers は触れた 8 kB のページの数です。

## インデックスを足す {#index visual="compare"}

customer_id にインデックスを作り、同じ問い合わせを流します。

```sql
CREATE INDEX IF NOT EXISTS plan_orders_customer_idx ON plan_orders (customer_id);
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT * FROM plan_orders WHERE customer_id = 42;
```

計画は 2 段になり、下から順に動きます。Bitmap Index Scan がインデックスで該当する行の位置を集め、Bitmap Heap Scan がそのページだけを読みます。左の計画と、時間と Buffers を比べてください。

## 結合 {#join}

注文と顧客を結合し、絞り込んで集計します。ノードが動く順番を見てください。

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

葉のノードから動きます。2 つのスキャンが結合（たいていは Hash Join：小さい方をハッシュ表に読み込み、もう一方がそれを引く）に行を渡し、結合が一番上の集計に渡します。矢印は行が上に流れる向きです。

## pg_hint_plan {#hint visual="compare"}

結合をヒントなしで流し、次にインデックスを使う Nested Loop を指示するヒントつきで流します。

> ヒントなし

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

> ヒントあり

```sql
/*+ Leading((c o)) NestLoop(c o) IndexScan(o plan_orders_customer_idx) */
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT c.region, count(*) AS orders, sum(o.amount) AS amount
FROM plan_orders o JOIN plan_customers c ON c.id = o.customer_id
WHERE c.region = 'Tokyo' AND o.ordered_at >= date '2026-10-01'
GROUP BY c.region;
```

pg_hint_plan は文の先頭の /*+ … */ コメントを読み、プランナーの選択を縛ります。結合の順番（Leading）、結合の方法（NestLoop）、スキャンの方法（IndexScan）です。実行時間と buf を比べてください。この例では、指示した計画の方が遅く、読むページもずっと多くなります。Nested Loop が顧客 1 人ごとにインデックスを引くためです。ふだんはプランナー自身の選択がたいてい正しく、ヒントは統計が実態とずれてプランナーが間違える場面のためのものです。2 つの計画が同じなら、このサーバーでは pg_hint_plan が読み込まれていません。次のステップで、組み込みの代わりの方法を見ます。

## プランナーの設定 {#guc visual="compare"}

拡張なしで、このセッションだけ結合の方法を止めて比べます。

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

enable_* の設定は方法を禁止するのではなく、とても高くつくように見せかけて、プランナーにほかを選ばせます。特定のテーブルではなくセッション全体に効くので、ヒントより大ざっぱな道具です。実験には向きますが、本番で使うことはまれです。
