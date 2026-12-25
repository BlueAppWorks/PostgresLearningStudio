import "server-only";
import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";

// Who is using the app. If App Runtime passes the signed-in Snowflake user in a request header
// (VIEWER_HEADER, to be confirmed on App Runtime), that name is used. Otherwise each browser gets its own id
// in a cookie: the workspace then belongs to the browser, not to the person.
export type Viewer = { key: string; name: string | null; source: "header" | "cookie" };

const COOKIE = "pls_vid";

export async function getViewer(opts: { create?: boolean } = {}): Promise<Viewer | null> {
  const h = await headers();
  const headerName = (process.env.VIEWER_HEADER ?? "sf-context-current-user").toLowerCase();
  const user = h.get(headerName);
  if (user && user.trim()) return { key: `sf:${user.trim().toUpperCase()}`, name: user.trim(), source: "header" };

  const jar = await cookies();
  let id = jar.get(COOKIE)?.value;
  if (!id || !/^[a-f0-9]{32}$/.test(id)) {
    if (!opts.create) return null;
    id = randomBytes(16).toString("hex");
    // cookies().set works in Route Handlers (the only place that calls this with create: true)
    jar.set(COOKIE, id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 60 * 60 * 24 * 365, path: "/" });
  }
  return { key: `c:${id}`, name: null, source: "cookie" };
}
