---
slug: mvcc
order: 4
category: PostgreSQL の内部
level: basic
panes: a
visual: schema, tuples
---

# MVCC と VACUUM

UPDATE は行の新しい版を書き、DELETE は古い版を残します。ページの中の版を見て、VACUUM で片付けます。

## 準備

```sql
DROP TABLE IF EXISTS mvcc_demo;
-- autovacuum is off for this table so the dead rows stay until we VACUUM
CREATE TABLE mvcc_demo (id int PRIMARY KEY, name text, amount int) WITH (autovacuum_enabled = off);
INSERT INTO mvcc_demo SELECT i, 'item ' || i, i * 100 FROM generate_series(1, 5) i;
```

## INSERT {#insert focus=mvcc_demo}

1 行足して、どの行にもある隠れた列 ctid（ページ, 行番号）、xmin、xmax を見ます。

```sql
INSERT INTO mvcc_demo VALUES (6, 'item 6', 600);
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
```

行の版には、それを作ったトランザクションの番号（xmin）が入っています。xmax = 0 は、まだ誰も削除も更新もしていないという意味です。新しい行はページ 0 の次の空き (0,6) に入りました。

## UPDATE {#update focus=mvcc_demo}

1 行を更新し、ctid と xmin を前と比べます。

```sql
UPDATE mvcc_demo SET amount = amount + 1 WHERE id = 2;
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

id 2 の場所が変わりました。UPDATE は行をその場で書き換えず、新しい xmin を持つ新しい版を (0,7) に書きます。古い版 (0,2) はページに残ったまま dead になり、もうどの SELECT からも見えません。n_dead_tup がそれを数えています。

## DELETE {#delete focus=mvcc_demo}

1 行を削除します。場所は空くでしょうか？

```sql
DELETE FROM mvcc_demo WHERE id = 4;
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

DELETE は行に xmax を入れるだけです。行は dead になりますが、場所はそのままです。先に始まったほかのトランザクションには、まだその行が見えている必要があるかもしれないからです。これが MVCC です。ページの中の dead な版は 2 つになりました。

## VACUUM {#vacuum focus=mvcc_demo}

VACUUM を実行してから 1 行足します。どこに入るでしょうか？

```sql
VACUUM (VERBOSE) mvcc_demo;
SELECT n_live_tup, n_dead_tup, last_vacuum FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
INSERT INTO mvcc_demo VALUES (7, 'item 7', 700);
SELECT ctid, xmin, xmax, * FROM mvcc_demo;
```

VACUUM は dead な版を取り除き、その場所を再利用できる印をつけました（n_dead_tup = 0）。新しい行はテーブルを伸ばさず、空いた場所に入りました。VACUUM は場所を OS に返すのではなく、再利用のために取っておきます。

## 肥大化 {#bloat visual="schema" focus=mvcc_demo}

行を増やして全行を 2 回更新し、VACUUM します。テーブルは小さくなるでしょうか？

```sql
INSERT INTO mvcc_demo SELECT i, 'item ' || i, i FROM generate_series(100, 20099) i;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size;
UPDATE mvcc_demo SET amount = amount + 1;
UPDATE mvcc_demo SET amount = amount + 1;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size, n_live_tup, n_dead_tup FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
VACUUM mvcc_demo;
SELECT pg_size_pretty(pg_relation_size('mvcc_demo')) AS size, n_live_tup, n_dead_tup FROM pg_stat_user_tables WHERE relid = 'mvcc_demo'::regclass;
```

全行の UPDATE のたびに 1 行につき 1 つ dead な版が残るので、ファイルはおよそ 3 倍になります。VACUUM で dead な場所は再利用できるようになりますが、大きさは変わりません。これが肥大化（bloat）です。ファイルを小さくするには VACUUM FULL が要ります（次のレッスン）。
