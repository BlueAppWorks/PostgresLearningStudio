import { handle } from "@/server/api";
import { liveRun } from "@/server/bench";
import { fixRecording, getRecording, startRecording, stopRecording } from "@/server/insights";
import { getViewer } from "@/server/viewer";
import { HttpError, requireWorkspace } from "@/server/workspace";
import { SCENARIOS, type ScenarioId } from "@/insights/defs";

export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    return { ok: true, recording: getRecording(ws.wsId), schema: ws.schema };
  });
}

// { action: "start", scenario } | { action: "fix" } | { action: "stop" }
export async function POST(req: Request) {
  return handle(async () => {
    const ws = await requireWorkspace(await getViewer());
    const b = (await req.json()) as { action?: string; scenario?: string };
    try {
      if (b.action === "start") {
        if (!SCENARIOS.some((s) => s.id === b.scenario)) throw new HttpError(400, "bad_request");
        if (liveRun(ws.wsId)?.status === "running") return { ok: false, error: "insights.benchRunning" };
        return { ok: true, recording: await startRecording(ws, b.scenario as ScenarioId) };
      }
      if (b.action === "fix") {
        await fixRecording(ws.wsId, "you");
        return { ok: true };
      }
      if (b.action === "stop") {
        stopRecording(ws.wsId);
        return { ok: true };
      }
      throw new HttpError(400, "bad_request");
    } catch (e) {
      const m = (e as Error).message;
      if (m.startsWith("insights.")) return { ok: false, error: m };
      throw e;
    }
  });
}
