---
slug: rls
order: 8
category: セキュリティ
level: intermediate
panes: a
visual: schema
---

# 行レベルセキュリティ

テナントごとに自分の行だけが見えるようにする。すべての問い合わせが WHERE を忘れずに書くのではなく、データベースが強制する。

## 準備

```sql
DROP TABLE IF EXISTS rls_docs;
CREATE TABLE rls_docs (id int PRIMARY KEY, tenant text NOT NULL, title text NOT NULL);
INSERT INTO rls_docs VALUES
  (1, 'acme', 'Acme price list'), (2, 'acme', 'Acme roadmap'),
  (3, 'globex', 'Globex contract'), (4, 'globex', 'Globex invoices');
```

## RLS なし {#before focus=rls_docs}

セッションの設定で「私は acme」と名乗ってから、テーブルを読みます。

```sql
SET app.tenant = 'acme';
SELECT current_setting('app.tenant') AS me;
SELECT * FROM rls_docs ORDER BY id;
```

app.tenant は、どのセッションでも設定できる独自の設定です（アプリケーションなら接続直後に設定します）。まだ何もこれを見ていないので、acme にも globex の文書が見えています。

## ENABLE とポリシー {#policy focus=rls_docs}

RLS を有効にし、tenant と app.tenant を比べるポリシーを足して、もう一度読みます。

```sql
ALTER TABLE rls_docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rls_docs
  USING (tenant = current_setting('app.tenant', true));
SELECT * FROM rls_docs ORDER BY id;
```

まだ 4 行見えます。あなたはテーブルの所有者で、所有者は（スーパーユーザーと同じく）既定では行レベルセキュリティを素通りします。実際のシステムでは、アプリケーションは所有者とは別のロールで接続します。あるいは所有者自身にも適用させます（次のステップ）。

## FORCE {#force focus=rls_docs}

ポリシーを所有者にも適用させ、テナントを切り替えます。

```sql
ALTER TABLE rls_docs FORCE ROW LEVEL SECURITY;
SELECT * FROM rls_docs ORDER BY id;
SET app.tenant = 'globex';
SELECT * FROM rls_docs ORDER BY id;
RESET app.tenant;
SELECT count(*) FROM rls_docs;
```

これで、どの問い合わせにもポリシーが条件として足されます。acme には 2 行、globex にはもう 2 行が見え、テナントを設定していなければ何も見えません（current_setting(…, true) が NULL を返し、NULL = tenant は真にならないため）。問い合わせ自体は何も変えていません。

## ほかのテナントの行を書く {#check focus=rls_docs}

acme として、globex の行を入れてみます。

```sql
SET app.tenant = 'acme';
INSERT INTO rls_docs VALUES (10, 'acme', 'Acme memo');
INSERT INTO rls_docs VALUES (11, 'globex', 'sneaky');
```

1 つめの INSERT は成功し、2 つめは「new row violates row-level security policy」で失敗しました。WITH CHECK のないポリシーは、新しい行にも USING の式を使うので、読めない行は書けません。ポリシーはコマンドごと（FOR SELECT / INSERT / UPDATE / DELETE）にも作れます。

## ポリシーはどこにあるか {#catalog focus=rls_docs}

カタログでポリシーを見ます。

```sql
SELECT policyname, cmd, roles, qual, with_check FROM pg_policies WHERE tablename = 'rls_docs';
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'rls_docs'::regclass;
```

pg_policies には各ポリシーの式が、pg_class には RLS の有効化と FORCE の有無が記録されています。問い合わせの行が「消えた」ように見えたら、まずこの 2 つを確かめます。
