import { handle } from "@/server/api";
import { runInPane } from "@/server/exec";
import { isPane } from "@/server/sessions";
import { getViewer } from "@/server/viewer";
import { HttpError, requireWorkspace } from "@/server/workspace";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const body = (await req.json()) as { pane?: unknown; sql?: unknown; lang?: unknown };
    if (!isPane(body.pane) || typeof body.sql !== "string") throw new HttpError(400, "bad_request");
    return runInPane(ws, body.pane, body.sql, body.lang === "ja" ? "ja" : "en");
  });
}
