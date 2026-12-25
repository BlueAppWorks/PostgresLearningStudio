---
slug: rls
order: 8
category: Security
level: intermediate
panes: a
visual: schema
---

# Row level security

Let each tenant see only its own rows — enforced by the database, not by every query remembering a WHERE.

## Setup

```sql
DROP TABLE IF EXISTS rls_docs;
CREATE TABLE rls_docs (id int PRIMARY KEY, tenant text NOT NULL, title text NOT NULL);
INSERT INTO rls_docs VALUES
  (1, 'acme', 'Acme price list'), (2, 'acme', 'Acme roadmap'),
  (3, 'globex', 'Globex contract'), (4, 'globex', 'Globex invoices');
```

## Without RLS {#before focus=rls_docs}

Say “I am acme” in a session setting, then read the table.

```sql
SET app.tenant = 'acme';
SELECT current_setting('app.tenant') AS me;
SELECT * FROM rls_docs ORDER BY id;
```

app.tenant is a custom setting any session may set (an application would set it right after connecting). Nothing uses it yet, so acme sees globex's documents too.

## ENABLE and a policy {#policy focus=rls_docs}

Turn RLS on and add a policy that compares tenant with app.tenant. Read again.

```sql
ALTER TABLE rls_docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rls_docs
  USING (tenant = current_setting('app.tenant', true));
SELECT * FROM rls_docs ORDER BY id;
```

Still four rows! You own the table, and the owner (like a superuser) bypasses row level security by default. In a real system the application connects as a different role than the owner — or the owner opts in, next step.

## FORCE {#force focus=rls_docs}

Make the policy apply to the owner too, then switch tenants.

```sql
ALTER TABLE rls_docs FORCE ROW LEVEL SECURITY;
SELECT * FROM rls_docs ORDER BY id;
SET app.tenant = 'globex';
SELECT * FROM rls_docs ORDER BY id;
RESET app.tenant;
SELECT count(*) FROM rls_docs;
```

Now every query gets the policy as an extra condition: acme sees 2 rows, globex sees the other 2, and with no tenant set nobody sees anything (current_setting(…, true) returns NULL, and NULL = tenant is never true). The queries themselves did not change.

## Writing other tenants' rows {#check focus=rls_docs}

As acme, try to insert a row for globex.

```sql
SET app.tenant = 'acme';
INSERT INTO rls_docs VALUES (10, 'acme', 'Acme memo');
INSERT INTO rls_docs VALUES (11, 'globex', 'sneaky');
```

The first INSERT worked, the second failed with “new row violates row-level security policy”. A policy without WITH CHECK uses its USING expression for new rows too, so a tenant cannot write rows it could not read. Policies can also be per command (FOR SELECT / INSERT / UPDATE / DELETE).

## Where policies live {#catalog focus=rls_docs}

Look at the policy in the catalog.

```sql
SELECT policyname, cmd, roles, qual, with_check FROM pg_policies WHERE tablename = 'rls_docs';
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'rls_docs'::regclass;
```

pg_policies shows each policy's expression; pg_class records whether RLS is enabled and forced. When a query seems to “lose” rows, check these two first.
