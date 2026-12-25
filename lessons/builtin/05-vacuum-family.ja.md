---
slug: vacuum-family
order: 5
category: PostgreSQL の内部
level: intermediate
panes: a
visual: scenario:vacuum
---

# VACUUM FULL、CLUSTER、FREEZE

VACUUM の仲間を 3 つ。テーブルを書き直す、並べ直す、トランザクション ID の周回から守る。

## 準備

```sql
DROP TABLE IF EXISTS vac_demo;
CREATE TABLE vac_demo (id int PRIMARY KEY, k int NOT NULL, pad text) WITH (autovacuum_enabled = off);
INSERT INTO vac_demo SELECT i, (random() * 100000)::int, repeat('x', 100) FROM generate_series(1, 20000) i;
-- keep one row in ten: 90% of the table becomes dead
DELETE FROM vac_demo WHERE id % 10 <> 0;
```

## 肥大化したテーブル {#bloated focus=vac_demo}

vac_demo は 9 割の行が削除されています。大きさ、ファイル（filenode）、dead な行を確かめます。

```sql
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode,
       n_live_tup, n_dead_tup
FROM pg_stat_user_tables WHERE relid = 'vac_demo'::regclass;
```

有効な行は 2,000、dead な行は 18,000 で、ファイルはその全部を抱えたままです。filenode はディスク上のファイルの名前です。覚えておいてください。

## VACUUM {#vacuum focus=vac_demo}

ふつうの VACUUM で、大きさはどうなるでしょうか？

```sql
VACUUM vac_demo;
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode,
       n_live_tup, n_dead_tup
FROM pg_stat_user_tables WHERE relid = 'vac_demo'::regclass;
```

dead な行は消えました（n_dead_tup = 0）が、大きさもファイルも同じです。VACUUM は今あるページの中で片付けるだけで、読み書きを止めません。ファイルを縮められるのは、末尾が空のページになっている場合だけです。

## VACUUM FULL {#full visual="scenario:vacuumFull" focus=vac_demo}

VACUUM FULL でテーブルを書き直し、大きさと filenode を比べます。

```sql
VACUUM FULL vac_demo;
SELECT pg_size_pretty(pg_relation_size('vac_demo')) AS size,
       pg_relation_filenode('vac_demo') AS filenode
FROM pg_class WHERE oid = 'vac_demo'::regclass;
```

VACUUM FULL は有効な行だけを新しいファイル（新しい filenode）に写して、古いファイルを捨てました。大きさはおよそ 10 分の 1 になります。実行中は ACCESS EXCLUSIVE ロックを持つので、SELECT さえできません。メンテナンスの停止時間として計画するものです。

## CLUSTER {#cluster visual="scenario:cluster" focus=vac_demo}

インデックスの順にテーブルを書き直し、列 k の correlation（並びの相関）を比べます。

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

k はばらばらだったので、物理的な並びとの相関は 0 に近い値でした。CLUSTER は k の順に並べてテーブルを書き直したので（VACUUM FULL と同じく排他ロック付き）、相関は 1 になりました。k の範囲検索で読むページがずっと少なくなります。ただし、この並びはその後の更新では保たれません。

## FREEZE {#freeze visual="scenario:freeze" focus=vac_demo}

テーブルのトランザクション ID の古さを確かめ、凍結（freeze）して、もう一度確かめます。

```sql
SHOW autovacuum_freeze_max_age;
SELECT age(relfrozenxid) AS table_xid_age FROM pg_class WHERE oid = 'vac_demo'::regclass;
VACUUM (FREEZE, VERBOSE) vac_demo;
SELECT age(relfrozenxid) AS table_xid_age FROM pg_class WHERE oid = 'vac_demo'::regclass;
SELECT id, xmin, age(xmin) FROM vac_demo ORDER BY id LIMIT 3;
```

トランザクション ID は 32 ビットで、約 40 億で一周します。そのため、行の xmin がおよそ 20 億トランザクションより古くなってはいけません。凍結（freeze）は行に「すべてのトランザクションから見える」という印をつけ、xmin を比べなくてよくします。xmin の値は残りますが（9.4 以降は調査用に残す）、行のヘッダーの印で凍結済みとわかり、テーブルの古さ（relfrozenxid の age）は 0 近くまで下がります。autovacuum は autovacuum_freeze_max_age に達する前に、これを自動で行います。
