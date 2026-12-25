---
slug: objects
order: 2
category: SQL の基本
level: basic
panes: a
visual: schema
---

# インデックス、ビュー、シーケンス

テーブルのまわりのオブジェクト。インデックス、ビュー、マテリアライズドビュー、シーケンスと、それぞれのふるまい。

## 準備

```sql
DROP MATERIALIZED VIEW IF EXISTS ob_daily_mv;
DROP VIEW IF EXISTS ob_daily;
DROP TABLE IF EXISTS ob_tickets, ob_sales;
DROP SEQUENCE IF EXISTS ob_ticket_seq;
CREATE TABLE ob_sales (id int PRIMARY KEY, day date NOT NULL, amount int NOT NULL);
INSERT INTO ob_sales SELECT i, date '2026-11-01' + (i % 30), 100 + (i * 37) % 900 FROM generate_series(1, 3000) i;
```

## CREATE INDEX {#index focus=ob_sales}

day にインデックスを作り、テーブルの定義を見ます。

```sql
CREATE INDEX ob_sales_day_idx ON ob_sales (day);
\d ob_sales
```

インデックスはテーブルとは別の構造（B-tree）で、テーブルと常に同期されます。day に IX の印がつきました。day での検索が速くなる代わりに、INSERT や UPDATE のたびに少し手間がかかります。いつ使われるかはレッスン「実行計画とヒント」で見ます。

## ビュー {#view focus=ob_daily}

日ごとの合計のビューを作ります。図のリネージの矢印を見てください。

```sql
CREATE VIEW ob_daily AS
  SELECT day, count(*) AS orders, sum(amount) AS total FROM ob_sales GROUP BY day;
SELECT * FROM ob_daily ORDER BY day LIMIT 5;
```

ビューは問い合わせだけを保存し、データは持ちません。ビューを SELECT するたびに ob_sales への問い合わせが実行されるので、常に最新です。破線の矢印は、ob_daily が ob_sales を読むことを表しています。

## マテリアライズドビュー {#matview focus=ob_daily_mv}

同じ結果を保存し、売上を 1 件足して、REFRESH の前と後でビューとマテリアライズドビューを比べます。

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

マテリアライズドビューは作った時点の結果を保存したので、REFRESH で計算し直すまで新しい売上が入りませんでした。読むのは小さなテーブルと同じくらい軽い代わりに、古くなります。一意インデックスがあれば REFRESH … CONCURRENTLY で、読む側を止めずに更新できます。

## シーケンスと IDENTITY {#sequence focus=ob_tickets}

シーケンスから番号を取り、次に IDENTITY の列に行の番号を振らせます。

```sql
CREATE SEQUENCE ob_ticket_seq START 100;
SELECT nextval('ob_ticket_seq'), nextval('ob_ticket_seq');
CREATE TABLE ob_tickets (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text);
INSERT INTO ob_tickets (note) VALUES ('first'), ('second') RETURNING id, note;
\ds
```

nextval は、同時に動くセッションどうしでも同じ番号を 2 度返しません。ロールバックしたトランザクションが使った番号も戻らないので、番号が飛ぶのは正常です。GENERATED … AS IDENTITY は列のためのシーケンスを作って持ちます（\ds に出ます）。行に番号を振る標準のやり方です。
