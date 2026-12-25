---
slug: transactions
order: 6
category: PostgreSQL の内部
level: intermediate
panes: a, b
visual: sessions, tuples
---

# トランザクションとロック

2 つのセッションを並べて、それぞれに何が見えるか、だれがだれを待つか、デッドロック、分離レベルを体験します。

## 準備

```sql
DROP TABLE IF EXISTS account;
CREATE TABLE account (id int PRIMARY KEY, owner text NOT NULL, balance int NOT NULL);
INSERT INTO account VALUES (1, 'Alice', 1000), (2, 'Bob', 1000), (3, 'Carol', 1000);
```

## だれに何が見えるか {#visibility focus=account}

セッション A がコミットせずに行を更新します。セッション B には何が見えるでしょうか？

```sql a
BEGIN;
UPDATE account SET balance = balance - 100 WHERE id = 1;
SELECT ctid, xmin, xmax, * FROM account;
```

```sql b
SELECT ctid, xmin, xmax, * FROM account;
```

A には自分が書いた新しい版（900、新しい ctid）が見えます。B には古い版（1000）が見え、その xmax には A のトランザクション ID が入っています。「まだ終わっていないトランザクションが更新中」という意味です。コミットしていない変更は、ほかからは見えません。

## ロック待ち {#wait focus=account}

B が同じ行を更新しようとします。そのあと A がコミットします。

> B は待たされます（セッションの欄を見てください）

```sql b
UPDATE account SET balance = balance + 1 WHERE id = 1;
```

> B が進みます

```sql a
COMMIT;
```

B は Lock:transactionid、つまりテーブルではなく A のトランザクションそのものを待っていました。A がコミットするとすぐ、B は A の書いた最新の版を読み直して更新しました（READ COMMITTED の動き）。残高は 901 です。

## デッドロック {#deadlock focus=account}

それぞれが 1 行ずつロックし、次に相手の行を欲しがります。順番に実行してください。

```sql a
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 1;
```

```sql b
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 2;
```

> A は B を待つ

```sql a
UPDATE account SET balance = balance + 10 WHERE id = 2;
```

> B は A を待つ：輪ができる

```sql b
UPDATE account SET balance = balance + 10 WHERE id = 1;
```

```sql a
ROLLBACK;
```

```sql b
ROLLBACK;
```

deadlock_timeout（既定 1 秒）の後に PostgreSQL は待ちの関係を調べ、輪を見つけると片方を「deadlock detected」で取り消します。もう片方は進みます。取り消された側は ROLLBACK するまで失敗状態（プロンプトが =!>）です。どこでも同じ順番で行を更新すれば、これは避けられます。

## REPEATABLE READ {#isolation focus=account}

A が REPEATABLE READ で Carol の残高を読み、その間に B が変更します。

```sql a
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT balance FROM account WHERE id = 3;
```

```sql b
UPDATE account SET balance = balance + 500 WHERE id = 3;
```

> まだ 1000？

```sql a
SELECT balance FROM account WHERE id = 3;
```

```sql a
COMMIT;
SELECT balance FROM account WHERE id = 3;
```

REPEATABLE READ では、トランザクション全体が最初の問い合わせのときのスナップショットを使います。そのため B が 1500 をコミットした後も、A には 1000 が見え続けました。既定の READ COMMITTED では文ごとに新しいスナップショットを取るので、1500 が見えていたはずです。

## ACCESS EXCLUSIVE {#exclusive focus=account}

A がいちばん強いテーブルロックを取ります。VACUUM FULL や多くの ALTER TABLE が取るロックです。B は読むことさえできるでしょうか？

```sql a
BEGIN;
LOCK TABLE account IN ACCESS EXCLUSIVE MODE;
```

> B は SELECT でも待たされる

```sql b
SELECT count(*) FROM account;
```

```sql a
ROLLBACK;
```

PostgreSQL では、ふつうの読み書きは互いを止めません。しかし ACCESS EXCLUSIVE は SELECT も含めてすべてとぶつかります。本番で長い DDL や VACUUM FULL を流すと、こうしてアプリケーションが止まります。その後ろに並んだ問い合わせも、すべて待たされます。
