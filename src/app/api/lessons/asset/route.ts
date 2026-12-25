import { readFileSync } from "node:fs";
import { IMAGE_TYPES, packFile } from "@/lessons/load.ts";
import { library } from "@/server/lessons";

export const dynamic = "force-dynamic";

// GET /api/lessons/asset?pack=<id>&file=<path inside the pack folder> → an image of a lesson (slides, screenshots).
// Only image files inside a loaded pack folder are served.
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const dir = library().dirs[q.get("pack") ?? ""];
  const full = dir ? packFile(dir, q.get("file") ?? "") : null;
  if (!full) return new Response("not found", { status: 404 });
  const type = IMAGE_TYPES[full.split(".").pop()!.toLowerCase()];
  return new Response(readFileSync(full), {
    headers: {
      "Content-Type": type,
      "Cache-Control": process.env.NODE_ENV === "production" ? "public, max-age=3600" : "no-store",
      // an SVG opened on its own must not run scripts
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
