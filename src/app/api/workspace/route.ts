import { handle } from "@/server/api";
import { withApp } from "@/server/db";
import { snapshot, tableStats } from "@/server/catalog";
import { getViewer } from "@/server/viewer";
import { createWorkspace, deleteWorkspace, HttpError, requireWorkspace } from "@/server/workspace";

export const dynamic = "force-dynamic";

// The current catalog snapshot and table statistics of the workspace.
export async function GET() {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    return withApp(async (c) => ({ ok: true, catalog: await snapshot(c, ws.schema), stats: await tableStats(c, ws.schema) }));
  });
}

export async function POST(req: Request) {
  return handle(async () => {
    const viewer = await getViewer({ create: true });
    if (!viewer) throw new HttpError(401, "no_viewer");
    const body = (await req.json().catch(() => ({}))) as { sample?: boolean };
    const ws = await createWorkspace(viewer, body.sample !== false);
    return { ok: true, workspace: { schema: ws.schema, createdAt: ws.createdAt } };
  });
}

export async function DELETE() {
  return handle(async () => {
    const viewer = await getViewer();
    if (!viewer) throw new HttpError(401, "no_viewer");
    return { ok: await deleteWorkspace(viewer) };
  });
}
