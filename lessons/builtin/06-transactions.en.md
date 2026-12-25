---
slug: transactions
order: 6
category: Inside PostgreSQL
level: intermediate
panes: a, b
visual: sessions, tuples
---

# Transactions and locks

Two sessions side by side: what each one sees, who waits for whom, a deadlock, and isolation levels.

## Setup

```sql
DROP TABLE IF EXISTS account;
CREATE TABLE account (id int PRIMARY KEY, owner text NOT NULL, balance int NOT NULL);
INSERT INTO account VALUES (1, 'Alice', 1000), (2, 'Bob', 1000), (3, 'Carol', 1000);
```

## Who sees what {#visibility focus=account}

Session A updates a row without committing. What does session B see?

```sql a
BEGIN;
UPDATE account SET balance = balance - 100 WHERE id = 1;
SELECT ctid, xmin, xmax, * FROM account;
```

```sql b
SELECT ctid, xmin, xmax, * FROM account;
```

A sees its own new version (900, at a new ctid). B still sees the old version (1000) — and its xmax is A's transaction id: “being updated by a transaction that has not finished”. Uncommitted changes are invisible to others.

## Lock wait {#wait focus=account}

B tries to update the same row. Then A commits.

> B waits — look at the sessions panel

```sql b
UPDATE account SET balance = balance + 1 WHERE id = 1;
```

> B continues

```sql a
COMMIT;
```

B waited on Lock:transactionid — on A's transaction itself, not on the table. As soon as A committed, B updated the row that A had written (READ COMMITTED re-reads the latest version), so the balance is 901.

## Deadlock {#deadlock focus=account}

Each session locks one row and then wants the other's. Run the moves in order.

```sql a
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 1;
```

```sql b
BEGIN;
UPDATE account SET balance = balance - 10 WHERE id = 2;
```

> A waits for B

```sql a
UPDATE account SET balance = balance + 10 WHERE id = 2;
```

> B waits for A: a cycle

```sql b
UPDATE account SET balance = balance + 10 WHERE id = 1;
```

```sql a
ROLLBACK;
```

```sql b
ROLLBACK;
```

After deadlock_timeout (1 s by default) PostgreSQL checks the wait graph, finds the cycle and cancels one transaction with “deadlock detected”; the other one continues. Its transaction is now failed (prompt =!>) until ROLLBACK. Updating rows in the same order everywhere avoids this.

## REPEATABLE READ {#isolation focus=account}

A reads Carol's balance in REPEATABLE READ while B changes it.

```sql a
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT balance FROM account WHERE id = 3;
```

```sql b
UPDATE account SET balance = balance + 500 WHERE id = 3;
```

> still 1000?

```sql a
SELECT balance FROM account WHERE id = 3;
```

```sql a
COMMIT;
SELECT balance FROM account WHERE id = 3;
```

In REPEATABLE READ the whole transaction uses the snapshot taken at its first query, so A kept seeing 1000 although B had committed 1500. In the default READ COMMITTED each statement takes a new snapshot and would have seen 1500.

## ACCESS EXCLUSIVE {#exclusive focus=account}

A takes the strongest table lock — the one VACUUM FULL and many ALTER TABLEs take. Can B even read?

```sql a
BEGIN;
LOCK TABLE account IN ACCESS EXCLUSIVE MODE;
```

> B waits even for a SELECT

```sql b
SELECT count(*) FROM account;
```

```sql a
ROLLBACK;
```

Ordinary reads and writes never block each other in PostgreSQL, but ACCESS EXCLUSIVE conflicts with everything, including SELECT. A long-running DDL or VACUUM FULL in production stops the application this way — and every query queued behind it waits too.
