import { handle } from "@/server/api";
import { listSchemas, previewTable, requireSchema } from "@/server/browse";
import { snapshot } from "@/server/catalog";
import { withApp } from "@/server/db";
import { getViewer } from "@/server/viewer";
import { requireWorkspace } from "@/server/workspace";

export const dynamic = "force-dynamic";

// Object browser of the editor.
//   GET /api/browse                          → schemas the learner's role may use
//   GET /api/browse?schema=s                 → relations of one schema (same shape as the workspace snapshot)
//   GET /api/browse?schema=s&table=t         → the first rows of a table / view
export async function GET(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const q = new URL(req.url).searchParams;
    const schema = q.get("schema");
    const table = q.get("table");
    if (schema && table) return previewTable(ws, schema, table);
    return withApp(async (c) => {
      if (!schema) return { ok: true, schemas: await listSchemas(c, ws), workspace: ws.schema };
      await requireSchema(c, ws, schema);
      return { ok: true, schema, catalog: await snapshot(c, schema) };
    });
  });
}
