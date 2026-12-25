import "server-only";
import { randomBytes } from "node:crypto";
import { quoteIdent, requireMarker, withApp } from "./db";
import { closeAllSessions } from "./sessions";
import { dropExternalSchemas } from "./benchTargets";
import type { Viewer } from "./viewer";

// A learner's workspace: NOLOGIN role ws_<id>, schema ws_<id> (lessons, free SQL) and schema bench_<id> (benchmark tables),
// all owned by that role. Learner SQL runs after SET ROLE ws_<id>, so Postgres itself keeps it out of
// pls_meta and other learners' schemas.
export type Workspace = { wsId: string; role: string; schema: string; benchSchema: string; displayName: string | null; createdAt: string };

function shape(row: { ws_id: string; display_name: string | null; created_at: Date }): Workspace {
  return {
    wsId: row.ws_id,
    role: `ws_${row.ws_id}`,
    schema: `ws_${row.ws_id}`,
    benchSchema: `bench_${row.ws_id}`,
    displayName: row.display_name,
    createdAt: row.created_at.toISOString(),
  };
}

export async function findWorkspace(viewer: Viewer): Promise<Workspace | null> {
  await requireMarker();
  return withApp(async (c) => {
    const r = await c.query("UPDATE pls_meta.workspaces SET last_used_at = now() WHERE viewer_key = $1 RETURNING ws_id, display_name, created_at", [viewer.key]);
    return r.rows[0] ? shape(r.rows[0]) : null;
  });
}

export async function requireWorkspace(viewer: Viewer | null): Promise<Workspace> {
  if (!viewer) throw new HttpError(401, "no_viewer");
  const ws = await findWorkspace(viewer);
  if (!ws) throw new HttpError(409, "no_workspace");
  return ws;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function createWorkspace(viewer: Viewer, withSample: boolean): Promise<Workspace> {
  await requireMarker();
  const existing = await findWorkspace(viewer);
  if (existing) return existing;
  const wsId = randomBytes(5).toString("hex"); // 10 hex chars
  const role = quoteIdent(`ws_${wsId}`);
  const schema = role;
  const bench = quoteIdent(`bench_${wsId}`);
  return withApp(async (c) => {
    await c.query("BEGIN");
    try {
      const r = await c.query(
        "INSERT INTO pls_meta.workspaces (ws_id, viewer_key, display_name) VALUES ($1, $2, $3) RETURNING ws_id, display_name, created_at",
        [wsId, viewer.key, viewer.name],
      );
      await c.query(`CREATE ROLE ${role} NOLOGIN`);
      // PostgreSQL 16+: the creating role must be granted SET to use SET ROLE.
      await c.query("SAVEPOINT g");
      try {
        await c.query(`GRANT ${role} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`);
      } catch {
        await c.query("ROLLBACK TO SAVEPOINT g");
        await c.query(`GRANT ${role} TO CURRENT_USER`);
      }
      await c.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${role}`);
      await c.query(`CREATE SCHEMA ${bench} AUTHORIZATION ${role}`);
      if (withSample) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await c.query(`SET LOCAL search_path = ${schema}`);
        await c.query(SAMPLE_SQL);
      }
      await c.query("COMMIT");
      return shape(r.rows[0]);
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    }
  });
}

export async function deleteWorkspace(viewer: Viewer): Promise<boolean> {
  await requireMarker();
  const ws = await findWorkspace(viewer);
  if (!ws) return false;
  await closeAllSessions(ws.wsId);
  await dropExternalSchemas(ws);
  const role = quoteIdent(ws.role);
  await withApp(async (c) => {
    // End any leftover backends of this workspace (e.g. a running benchmark).
    await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name LIKE $1 AND pid <> pg_backend_pid()", [`pls:${ws.wsId}:%`]);
    await c.query("BEGIN");
    try {
      // The app role is a member WITH SET but INHERIT FALSE, so it drops the objects as the workspace role.
      await c.query(`SET LOCAL ROLE ${role}`);
      await c.query(`DROP SCHEMA IF EXISTS ${quoteIdent(ws.schema)} CASCADE`);
      await c.query(`DROP SCHEMA IF EXISTS ${quoteIdent(ws.benchSchema)} CASCADE`);
      await c.query(`DROP OWNED BY ${role}`);
      await c.query("RESET ROLE");
      await c.query(`DROP ROLE ${role}`);
      await c.query("DELETE FROM pls_meta.workspaces WHERE ws_id = $1", [ws.wsId]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    }
  });
  return true;
}

// Sample data based on the OSS-DB Standard Textbook (LPI-Japan) demo tables, as in v1.
const SAMPLE_SQL = `
CREATE TABLE prod (
  prod_id   integer PRIMARY KEY,
  prod_name text    NOT NULL,
  price     integer NOT NULL
);
CREATE TABLE customer (
  customer_id   integer PRIMARY KEY,
  customer_name text NOT NULL
);
CREATE TABLE orders (
  order_id    integer PRIMARY KEY,
  order_date  timestamp DEFAULT now(),
  customer_id integer REFERENCES customer (customer_id),
  prod_id     integer REFERENCES prod (prod_id),
  qty         integer NOT NULL
);
INSERT INTO prod VALUES (1,'みかん',50),(2,'りんご',70),(3,'メロン',100),(4,'バナナ',30),(5,'すいか',500);
INSERT INTO customer VALUES (1,'佐藤商事'),(2,'鈴木物産'),(3,'高橋商店'),(4,'藤原流通');
INSERT INTO orders VALUES
  (1,now(),1,1,10),(2,now(),2,2,5),(3,now(),3,3,8),(4,now(),2,1,3),
  (5,now(),3,2,4),(6,now(),1,4,20),(7,now(),4,5,2),(8,now(),2,3,6);
`;
