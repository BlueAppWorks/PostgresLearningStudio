---
slug: sql-basics
order: 1
category: SQL basics
level: basic
panes: a
visual: schema
---

# Tables and rows

CREATE TABLE, INSERT, SELECT, UPDATE, DELETE and TRUNCATE — and what each one does to the table.

## Setup

```sql
DROP TABLE IF EXISTS lb_members;
```

## CREATE TABLE {#create focus=lb_members}

Create a table with a primary key, a NOT NULL column and a default. Watch it appear in the diagram.

```sql
CREATE TABLE lb_members (
  id     int PRIMARY KEY,
  name   text NOT NULL,
  city   text,
  joined date DEFAULT current_date
);
\d lb_members
```

The primary key created a unique index (lb_members_pkey) — that is the PK mark in the diagram. NOT NULL and DEFAULT are part of each column's definition; \d shows them in the Nullable and Default columns.

## INSERT {#insert focus=lb_members}

Add three rows in one statement, then read them back.

```sql
INSERT INTO lb_members (id, name, city) VALUES
  (1, 'Sato', 'Tokyo'), (2, 'Suzuki', 'Osaka'), (3, 'Takahashi', 'Tokyo');
SELECT * FROM lb_members;
```

joined was not given, so the DEFAULT (today) was used. psql printed INSERT 0 3: 3 rows inserted (the 0 is a historical leftover, an OID that is no longer used).

## SELECT and GROUP BY {#select focus=lb_members}

Filter, sort and count per city.

```sql
SELECT name FROM lb_members WHERE city = 'Tokyo' ORDER BY name;
SELECT city, count(*) AS members FROM lb_members GROUP BY city ORDER BY members DESC;
```

WHERE filters rows before grouping, GROUP BY makes one row per city, ORDER BY sorts the result. Without ORDER BY the order of rows is not guaranteed.

## UPDATE {#update focus=lb_members}

Move one member to another city. Watch the table on the left.

```sql
UPDATE lb_members SET city = 'Nagoya' WHERE id = 2;
SELECT * FROM lb_members ORDER BY id;
```

Only rows matching WHERE change: UPDATE 1. Without WHERE every row would change — always write the WHERE first. Inside, PostgreSQL wrote a new version of the row (lesson “MVCC and VACUUM”).

## DELETE and TRUNCATE {#delete focus=lb_members}

Remove some rows with DELETE, then empty the table with TRUNCATE.

```sql
DELETE FROM lb_members WHERE city = 'Tokyo';
SELECT count(*) FROM lb_members;
TRUNCATE lb_members;
SELECT count(*) FROM lb_members;
```

DELETE removes rows one by one and leaves dead versions for VACUUM; it can use WHERE. TRUNCATE throws the whole table file away at once — fast and no dead rows, but it takes an ACCESS EXCLUSIVE lock and has no WHERE.
