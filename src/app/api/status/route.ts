import { handle } from "@/server/api";
import { marker } from "@/server/db";
import { getViewer } from "@/server/viewer";
import { findWorkspace } from "@/server/workspace";

export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const m = await marker();
    const viewer = await getViewer({ create: true });
    const workspace = m.ok && viewer ? await findWorkspace(viewer) : null;
    return {
      ok: m.ok,
      database: m.ok ? { name: m.database, version: m.version } : null,
      error: m.ok ? undefined : m.reason,
      viewer: viewer ? { name: viewer.name, source: viewer.source } : null,
      workspace: workspace ? { schema: workspace.schema, createdAt: workspace.createdAt } : null,
    };
  });
}
