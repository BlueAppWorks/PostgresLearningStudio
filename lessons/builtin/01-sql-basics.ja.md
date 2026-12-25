---
slug: sql-basics
order: 1
category: SQL の基本
level: basic
panes: a
visual: schema
---

# テーブルと行

CREATE TABLE、INSERT、SELECT、UPDATE、DELETE、TRUNCATE。それぞれがテーブルに何をするか。

## 準備

```sql
DROP TABLE IF EXISTS lb_members;
```

## CREATE TABLE {#create focus=lb_members}

主キー、NOT NULL の列、既定値を持つテーブルを作ります。図に現れる様子を見てください。

```sql
CREATE TABLE lb_members (
  id     int PRIMARY KEY,
  name   text NOT NULL,
  city   text,
  joined date DEFAULT current_date
);
\d lb_members
```

主キーは一意のインデックス（lb_members_pkey）を作ります。図の PK の印がそれです。NOT NULL と DEFAULT は列の定義の一部で、\d では Nullable と Default の欄に出ます。

## INSERT {#insert focus=lb_members}

1 つの文で 3 行を入れて、読み出します。

```sql
INSERT INTO lb_members (id, name, city) VALUES
  (1, 'Sato', 'Tokyo'), (2, 'Suzuki', 'Osaka'), (3, 'Takahashi', 'Tokyo');
SELECT * FROM lb_members;
```

joined を指定しなかったので、DEFAULT（今日の日付）が入りました。psql の INSERT 0 3 は「3 行を挿入した」という意味です（0 は今は使われない OID の名残）。

## SELECT と GROUP BY {#select focus=lb_members}

絞り込み、並べ替え、都市ごとの件数を出します。

```sql
SELECT name FROM lb_members WHERE city = 'Tokyo' ORDER BY name;
SELECT city, count(*) AS members FROM lb_members GROUP BY city ORDER BY members DESC;
```

WHERE はグループにする前に行を絞り、GROUP BY は都市ごとに 1 行にまとめ、ORDER BY は結果を並べます。ORDER BY がなければ、行の順番は保証されません。

## UPDATE {#update focus=lb_members}

1 人の都市を変えます。左の表の動きを見てください。

```sql
UPDATE lb_members SET city = 'Nagoya' WHERE id = 2;
SELECT * FROM lb_members ORDER BY id;
```

WHERE に合う行だけが変わります（UPDATE 1）。WHERE を書かなければ全行が変わるので、WHERE から書く習慣を。内部では行の新しい版が書かれています（レッスン「MVCC と VACUUM」）。

## DELETE と TRUNCATE {#delete focus=lb_members}

DELETE で一部の行を消し、TRUNCATE でテーブルを空にします。

```sql
DELETE FROM lb_members WHERE city = 'Tokyo';
SELECT count(*) FROM lb_members;
TRUNCATE lb_members;
SELECT count(*) FROM lb_members;
```

DELETE は行を 1 行ずつ消し、dead な版を VACUUM のために残します。WHERE を使えます。TRUNCATE はテーブルのファイルをまるごと捨てて作り直します。速く dead な行も残りませんが、ACCESS EXCLUSIVE ロックを取り、WHERE は使えません。
