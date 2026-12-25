// One-time Snowflake setup for Postgres Learning Studio on App Runtime.
//
//   node scripts/snowflake-setup.mjs --connection <snow connection> --warehouse <WH> [--create-instance]
//
// Creates (idempotent where possible):
//   POSTGRES_LEARNING_STUDIO_ADMIN.CONFIG       network rules, network policy, secrets
//   POSTGRES_LEARNING_STUDIO_PG                 a dedicated Snowflake Postgres instance (only with --create-instance; billed while running)
//   inside Postgres                             database pls, role pls_app, pls_meta (scripts/setup-db.mjs)
//   POSTGRES_LEARNING_STUDIO_EAI                egress to the instance only
//   POSTGRES_LEARNING_STUDIO_APPS.PUBLIC        where the Application Service is created
//
// Passwords are never printed or written to the project. The admin password that Snowflake shows only once
// is stored as the secret POSTGRES_LEARNING_STUDIO_ADMIN.CONFIG.PG_ADMIN_CREDENTIALS, and the raw result of
// CREATE POSTGRES INSTANCE is kept in %USERPROFILE%/.pls-setup/ (outside the project) as a fallback.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const CONN = arg("connection", "default");
const WH = arg("warehouse", "MY_WH");
const ROLE = arg("role", "ACCOUNTADMIN");
const CREATE = process.argv.includes("--create-instance");
const ADMIN_DB = "POSTGRES_LEARNING_STUDIO_ADMIN";
const CFG = `${ADMIN_DB}.CONFIG`;
const INSTANCE = "POSTGRES_LEARNING_STUDIO_PG";
const EAI = "POSTGRES_LEARNING_STUDIO_EAI";
const APPS_DB = "POSTGRES_LEARNING_STUDIO_APPS";

function sql(q, { quiet = false } = {}) {
  const r = spawnSync("snow", ["sql", "-c", CONN, "--role", ROLE, "--warehouse", WH, "--format", "json", "-q", q], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    const msg = (r.stdout + r.stderr).split("\n").filter((l) => !/pydantic|warn/i.test(l)).join("\n");
    throw new Error(`snow sql failed: ${q.slice(0, 80)}…\n${msg}`);
  }
  const out = r.stdout.trim();
  if (!quiet) console.log(`  ✓ ${q.split("\n")[0].slice(0, 100)}`);
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}
const lit = (s) => `'${String(s).replaceAll("'", "''")}'`;
const lower = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]));

console.log(`connection ${CONN}, warehouse ${WH}`);
const who = lower(sql("SELECT CURRENT_ROLE() AS role, CURRENT_ACCOUNT() AS account, CURRENT_REGION() AS region", { quiet: true })[0]);
console.log(`role ${who.role}, account ${who.account}, region ${who.region}`);

// 1. ingress: App Runtime's egress ranges + this machine (for the one-time Postgres setup)
const cidrs = sql("SELECT value:ipv4_prefix::STRING AS cidr FROM TABLE(FLATTEN(INPUT => PARSE_JSON(SYSTEM$GET_SNOWFLAKE_EGRESS_IP_RANGES())))", { quiet: true }).map((r) => lower(r).cidr);
const myIp = (await (await fetch("https://checkip.amazonaws.com")).text()).trim();
console.log(`egress ranges: ${cidrs.length}, this machine: ${myIp}`);
sql(`CREATE DATABASE IF NOT EXISTS ${ADMIN_DB}`);
sql(`CREATE SCHEMA IF NOT EXISTS ${CFG}`);
const ingress = [...cidrs, `${myIp}/32`].map(lit).join(", ");
sql(`CREATE NETWORK RULE IF NOT EXISTS ${CFG}.PG_INGRESS_RULE TYPE = IPV4 MODE = POSTGRES_INGRESS VALUE_LIST = (${ingress})`);
sql(`ALTER NETWORK RULE ${CFG}.PG_INGRESS_RULE SET VALUE_LIST = (${ingress})`);
sql(`CREATE NETWORK POLICY IF NOT EXISTS POSTGRES_LEARNING_STUDIO_PG_POLICY ALLOWED_NETWORK_RULE_LIST = ('${CFG}.PG_INGRESS_RULE') COMMENT = 'Who may connect to the Postgres Learning Studio instance'`);

// 2. the instance
let inst = sql(`SHOW POSTGRES INSTANCES LIKE '${INSTANCE}'`, { quiet: true });
let adminPassword = process.env.PG_ADMIN_PASSWORD;
if (!inst.length) {
  if (!CREATE) {
    console.log(`\nThe instance ${INSTANCE} does not exist. Re-run with --create-instance to create it (BURST_S, 10 GB, billed while running).`);
    process.exit(0);
  }
  const res = sql(
    `CREATE POSTGRES INSTANCE ${INSTANCE} COMPUTE_FAMILY = 'BURST_S' STORAGE_SIZE_GB = 10 AUTHENTICATION_AUTHORITY = POSTGRES POSTGRES_VERSION = 18 NETWORK_POLICY = 'POSTGRES_LEARNING_STUDIO_PG_POLICY' COMMENT = 'Postgres Learning Studio'`,
    { quiet: true },
  );
  // Keep the one-time result outside the project before anything else can fail.
  const dir = path.join(homedir(), ".pls-setup");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `postgres-instance-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(res, null, 2), { mode: 0o600 });
  console.log(`  ✓ CREATE POSTGRES INSTANCE ${INSTANCE} (one-time result kept in ${file})`);
  const rows = (Array.isArray(res) ? res : [res]).map(lower);
  console.log(`  result columns: ${Object.keys(rows[0] ?? {}).join(", ")}`);
  // access_roles is a JSON object { "snowflake_admin": "<password>", "application": "<password>" }; never print it
  try {
    const roles = JSON.parse(String(rows[0]?.access_roles ?? "{}"));
    if (roles.snowflake_admin) adminPassword = String(roles.snowflake_admin);
  } catch {}
  if (!adminPassword) {
    console.log("  ! could not find the snowflake_admin password in the result; see the file above, then re-run with PG_ADMIN_PASSWORD set.");
    process.exit(1);
  }
}
if (adminPassword) {
  sql(`CREATE SECRET IF NOT EXISTS ${CFG}.PG_ADMIN_CREDENTIALS TYPE = PASSWORD USERNAME = 'snowflake_admin' PASSWORD = ${lit(adminPassword)}`, { quiet: true });
  console.log(`  ✓ secret ${CFG}.PG_ADMIN_CREDENTIALS (snowflake_admin)`);
}
console.log("  waiting for the instance to be READY…");
let host = "";
for (let i = 0; i < 120; i++) {
  inst = sql(`SHOW POSTGRES INSTANCES LIKE '${INSTANCE}'`, { quiet: true }).map(lower);
  const st = String(inst[0]?.state ?? "");
  host = String(inst[0]?.host ?? "");
  if (/ready/i.test(st) && host) break;
  if (i % 6 === 0) console.log(`    state ${st}`);
  await new Promise((r) => setTimeout(r, 10000));
}
console.log(`  host ${host}`);

// pg_hint_plan for the plans lesson: preloaded per session, like the v1 instance (POSTGRES_LEARNING_STUDIO_DB)
const settings = String(inst[0]?.postgres_settings ?? "");
if (!settings.includes("pg_hint_plan")) {
  try {
    sql(`ALTER POSTGRES INSTANCE ${INSTANCE} SET POSTGRES_SETTINGS = '{"postgres:session_preload_libraries":"pg_hint_plan"}'`);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 10000));
      const s = sql(`SHOW POSTGRES INSTANCES LIKE '${INSTANCE}'`, { quiet: true }).map(lower)[0];
      if (/ready/i.test(String(s?.state))) break;
    }
  } catch (e) {
    console.log(`  ! could not preload pg_hint_plan: ${e.message.split("\n")[0]} — the hint step falls back to planner settings`);
  }
}

// 3. inside Postgres: database pls, role pls_app (CREATEROLE, pg_monitor), pls_meta
const appPassword = randomBytes(24).toString("base64url");
if (!adminPassword) {
  console.log("\nPG_ADMIN_PASSWORD is not set: skipping the Postgres setup. Set it to the snowflake_admin password and re-run.");
  process.exit(1);
}
const setup = spawnSync(process.execPath, ["scripts/setup-db.mjs"], {
  encoding: "utf8",
  env: { ...process.env, PGHOST: host, PGPORT: "5432", PGDATABASE: "pls", PGUSER: "pls_app", PGPASSWORD: appPassword, PGSSLMODE: "require", PG_ADMIN_USER: "snowflake_admin", PG_ADMIN_PASSWORD: adminPassword, PG_ADMIN_DATABASE: "postgres" },
});
console.log(setup.stdout.split("\n").map((l) => `    ${l}`).join("\n"));
if (setup.status !== 0) {
  console.log(setup.stderr);
  process.exit(1);
}

// 4. secret, egress, EAI, apps database
sql(`CREATE SECRET IF NOT EXISTS ${CFG}.PG_APP_CREDENTIALS TYPE = PASSWORD USERNAME = 'pls_app' PASSWORD = ${lit(appPassword)}`, { quiet: true });
sql(`ALTER SECRET ${CFG}.PG_APP_CREDENTIALS SET USERNAME = 'pls_app' PASSWORD = ${lit(appPassword)}`, { quiet: true });
console.log(`  ✓ secret ${CFG}.PG_APP_CREDENTIALS (pls_app)`);
sql(`CREATE NETWORK RULE IF NOT EXISTS ${CFG}.PG_EGRESS_RULE TYPE = HOST_PORT MODE = EGRESS VALUE_LIST = ('${host}:5432')`);
sql(`ALTER NETWORK RULE ${CFG}.PG_EGRESS_RULE SET VALUE_LIST = ('${host}:5432')`);
sql(`CREATE EXTERNAL ACCESS INTEGRATION IF NOT EXISTS ${EAI} ALLOWED_NETWORK_RULES = (${CFG}.PG_EGRESS_RULE) ENABLED = TRUE COMMENT = 'Postgres Learning Studio: its Snowflake Postgres instance only'`);
sql(`CREATE DATABASE IF NOT EXISTS ${APPS_DB}`);

console.log(`
Done. Fill in app.yml (do not commit these values):
  database:        ${APPS_DB}
  query_warehouse: ${WH}
  PGHOST:          ${host}
Then: snow app deploy -c ${CONN}`);
