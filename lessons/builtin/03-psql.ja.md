---
slug: psql
order: 3
category: ツール
level: basic
panes: a
visual: schema
---

# psql でデータベースを探検する

\dt や \d などのメタコマンドの正体は、システムカタログへの問い合わせです。裏で何が流れているかを見ます。

## 準備

```sql
CREATE TABLE IF NOT EXISTS prod (prod_id integer PRIMARY KEY, prod_name text NOT NULL, price integer NOT NULL);
CREATE TABLE IF NOT EXISTS customer (customer_id integer PRIMARY KEY, customer_name text NOT NULL);
CREATE TABLE IF NOT EXISTS orders (order_id integer PRIMARY KEY, order_date timestamp DEFAULT now(), customer_id integer REFERENCES customer (customer_id), prod_id integer REFERENCES prod (prod_id), qty integer NOT NULL);
INSERT INTO prod VALUES (1,'みかん',50),(2,'りんご',70),(3,'メロン',100),(4,'バナナ',30),(5,'すいか',500) ON CONFLICT DO NOTHING;
INSERT INTO customer VALUES (1,'佐藤商事'),(2,'鈴木物産'),(3,'高橋商店'),(4,'藤原流通') ON CONFLICT DO NOTHING;
INSERT INTO orders VALUES (1,now(),1,1,10),(2,now(),2,2,5),(3,now(),3,3,8),(4,now(),2,1,3),(5,now(),3,2,4),(6,now(),1,4,20),(7,now(),4,5,2),(8,now(),2,3,6) ON CONFLICT DO NOTHING;
```

## 一覧と定義 {#list}

テーブルの一覧を出し、orders の定義（列、インデックス、外部キー）を見ます。

```sql
\dt
\d orders
```

\dt は search_path（あなたの作業空間のスキーマ）で見えるテーブルの一覧です。\d orders は psql がテーブルについて出す内容、つまり列、Indexes、Foreign-key constraints を表示します。左の図も同じカタログから描いています。

## psql が裏で流す SQL（-E） {#hidden}

customer の定義を出してから、結果欄の「-E 裏の SQL を表示」にチェックを入れます。

```sql
\d customer
```

メタコマンドはどれも、pg_class、pg_attribute、pg_index、pg_constraint などへの SELECT を何本か流しているだけです。psql の -E（ECHO_HIDDEN）と同じ表示です。1 本をエディターに写して、自分で流してみてください。

## \x と \timing {#display}

実行時間と縦表示をオンにして、数行を表示します。

```sql
\timing on
\x
SELECT * FROM orders WHERE order_id <= 2;
\x off
```

縦表示（expanded）は 1 列を 1 行に並べます。pg_stat_activity のような横に長い行を見るときに便利です。\timing は、クライアント側で測った各文の実行時間を表示します。

## 変数と \gset {#vars}

問い合わせの結果を変数に入れ、次の問い合わせで使います。

```sql
SELECT max(price) AS max_price FROM prod \gset
\echo :max_price
SELECT prod_name FROM prod WHERE price = :max_price;
```

\gset は 1 行の結果の列を psql の変数にします。:name は値をそのまま、:'name' は引用符つきのリテラルとして、次の文に差し込みます。

## \watch で変化を見る {#watch}

問い合わせを 2 秒ごとに繰り返します。エディターの見出しのボタンで止めます。

```sql
SELECT now()::time(0) AS now, count(*) AS orders, sum(qty) AS qty FROM orders \watch 2
```

\watch は psql でいちばん手軽な監視の道具です。別のタブでワークスペースを開いて orders に INSERT すると、ここで件数が変わります。
