// One-time setup of the learning database, run by an administrator.
//
//   1. as the admin user: create the app role (pls_app, LOGIN CREATEROLE, member of pg_monitor)
//      and the learning database (pls, owned by pls_app); create extensions in it
//   2. as pls_app: create the pls_meta schema and the marker row (sql/admin/meta.sql)
//
// Reads .env.local (see .env.example). On Snowflake Postgres, run it with the admin role's credentials
// (PG_ADMIN_USER=snowflake_admin) and PGHOST set to the instance host.
import { readFileSync, existsSync } from "node:fs";
import pg from "pg";

if (existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}
const env = (k, d) => process.env[k] ?? d;
const host = env("PGHOST", "localhost");
const port = Number(env("PGPORT", 5432));
const db = env("PGDATABASE", "pls");
const appUser = env("PGUSER", "pls_app");
const appPassword = env("PGPASSWORD");
const ssl = env("PGSSLMODE", "require") === "disable" ? false : { rejectUnauthorized: false };
if (!appPassword) throw new Error("PGPASSWORD (the password to give the app role) is not set");
if (!/^[a-z_][a-z0-9_]*$/.test(appUser) || !/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error("PGUSER / PGDATABASE must be simple lower-case names");

async function connect(user, password, database) {
  const c = new pg.Client({ host, port, user, password, database, ssl });
  await c.connect();
  return c;
}

const admin = await connect(env("PG_ADMIN_USER", "postgres"), env("PG_ADMIN_PASSWORD"), env("PG_ADMIN_DATABASE", "postgres"));
const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [appUser]);
const pw = admin.escapeLiteral(appPassword);
if (role.rowCount) {
  await admin.query(`ALTER ROLE ${appUser} LOGIN CREATEROLE PASSWORD ${pw}`);
  console.log(`role ${appUser}: updated`);
} else {
  await admin.query(`CREATE ROLE ${appUser} LOGIN CREATEROLE PASSWORD ${pw}`);
  console.log(`role ${appUser}: created`);
}
// A non-superuser admin (Snowflake Postgres: snowflake_admin) must be able to SET ROLE to the new role
// before it can make it the owner of a database (PostgreSQL 16+).
try {
  await admin.query(`GRANT ${appUser} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`);
} catch {
  await admin.query(`GRANT ${appUser} TO CURRENT_USER`).catch(() => {});
}
// pg_monitor: read every session's wait events and pg_stat_statements (Insights)
try {
  await admin.query(`GRANT pg_monitor TO ${appUser}`);
  console.log(`role ${appUser}: pg_monitor granted`);
} catch (e) {
  console.log(`role ${appUser}: could not grant pg_monitor (${e.message}) — recording Insights in a workspace will see less`);
}
const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);
if (!exists.rowCount) {
  await admin.query(`CREATE DATABASE ${db} OWNER ${appUser}`);
  console.log(`database ${db}: created`);
}
await admin.end();

const adminDb = await connect(env("PG_ADMIN_USER", "postgres"), env("PG_ADMIN_PASSWORD"), db);
for (const ext of ["pg_stat_statements", "pg_hint_plan"]) {
  try {
    await adminDb.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    console.log(`extension ${ext}: ok`);
  } catch (e) {
    console.log(`extension ${ext}: not available (${e.message}) — the related lessons fall back`);
  }
}
await adminDb.end();

const app = await connect(appUser, appPassword, db);
await app.query(readFileSync("sql/admin/meta.sql", "utf8"));
const v = await app.query("SELECT version(), current_database() AS db");
console.log(`pls_meta: ok (${v.rows[0].db})`);
console.log(v.rows[0].version);
await app.end();
console.log("Ready.");
