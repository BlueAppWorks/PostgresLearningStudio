---
slug: psql
order: 3
category: Tools
level: basic
panes: a
visual: schema
---

# Explore a database with psql

Meta-commands such as \dt and \d are just queries on the system catalogs. See what they run.

## Setup

```sql
CREATE TABLE IF NOT EXISTS prod (prod_id integer PRIMARY KEY, prod_name text NOT NULL, price integer NOT NULL);
CREATE TABLE IF NOT EXISTS customer (customer_id integer PRIMARY KEY, customer_name text NOT NULL);
CREATE TABLE IF NOT EXISTS orders (order_id integer PRIMARY KEY, order_date timestamp DEFAULT now(), customer_id integer REFERENCES customer (customer_id), prod_id integer REFERENCES prod (prod_id), qty integer NOT NULL);
INSERT INTO prod VALUES (1,'みかん',50),(2,'りんご',70),(3,'メロン',100),(4,'バナナ',30),(5,'すいか',500) ON CONFLICT DO NOTHING;
INSERT INTO customer VALUES (1,'佐藤商事'),(2,'鈴木物産'),(3,'高橋商店'),(4,'藤原流通') ON CONFLICT DO NOTHING;
INSERT INTO orders VALUES (1,now(),1,1,10),(2,now(),2,2,5),(3,now(),3,3,8),(4,now(),2,1,3),(5,now(),3,2,4),(6,now(),1,4,20),(7,now(),4,5,2),(8,now(),2,3,6) ON CONFLICT DO NOTHING;
```

## List and describe {#list}

List the tables, then describe orders: columns, indexes and foreign keys.

```sql
\dt
\d orders
```

\dt lists the tables visible in your search_path (your workspace schema). \d orders shows what psql prints for a table: columns, then Indexes and Foreign-key constraints. The diagram on the left is drawn from the same catalogs.

## What psql runs (-E) {#hidden}

Describe customer, then tick “-E show hidden queries” in the result panel.

```sql
\d customer
```

Each meta-command is a handful of SELECTs on pg_class, pg_attribute, pg_index, pg_constraint… This is psql's -E (ECHO_HIDDEN). Copy one into the editor and run it yourself.

## \x and \timing {#display}

Turn on timing and expanded display, then query a few rows.

```sql
\timing on
\x
SELECT * FROM orders WHERE order_id <= 2;
\x off
```

Expanded display prints one column per line — handy for wide rows such as pg_stat_activity. \timing prints the time each statement took, measured by the client.

## Variables and \gset {#vars}

Store a query result in a variable and use it in the next query.

```sql
SELECT max(price) AS max_price FROM prod \gset
\echo :max_price
SELECT prod_name FROM prod WHERE price = :max_price;
```

\gset turns the columns of a one-row result into psql variables. :name inserts the value into the next statement as text, :'name' as a quoted literal.

## Watch it change {#watch}

Re-run a query every 2 seconds. Stop it with the button in the editor header.

```sql
SELECT now()::time(0) AS now, count(*) AS orders, sum(qty) AS qty FROM orders \watch 2
```

\watch is the simplest monitoring tool in psql. Open the Workspace in another tab and INSERT into orders: the count changes here.
