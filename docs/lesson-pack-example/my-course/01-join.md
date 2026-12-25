---
order: 1
category: 第 3 章 結合
level: basic
panes: a
visual: schema, plan
---

# 結合のいろいろ

INNER JOIN と LEFT JOIN の違いを、2 つの小さな表で確かめます。

## 準備

```sql
DROP TABLE IF EXISTS ex_dept, ex_emp;
CREATE TABLE ex_dept (id int PRIMARY KEY, name text);
CREATE TABLE ex_emp (id int PRIMARY KEY, name text, dept_id int REFERENCES ex_dept);
INSERT INTO ex_dept VALUES (1, '営業'), (2, '開発'), (3, '総務');
INSERT INTO ex_emp VALUES (1, '佐藤', 1), (2, '鈴木', 2), (3, '高橋', NULL);
```

## INNER JOIN {#inner focus=ex_emp}

両方に相手がいる行だけが出ます。

```sql
SELECT e.name, d.name AS dept
FROM ex_emp e JOIN ex_dept d ON d.id = e.dept_id;
```

部署のない高橋さんと、だれもいない総務は出てきません。

## LEFT JOIN {#left}

左の表（ex_emp）の行はすべて残します。

![講義スライド p.43 LEFT JOIN](images/left-join.svg)

```sql
SELECT e.name, d.name AS dept
FROM ex_emp e LEFT JOIN ex_dept d ON d.id = e.dept_id;
```

高橋さんの dept は NULL になります。
