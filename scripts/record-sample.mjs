// Records one Insights scenario on a running dev server and saves it as a bundled sample:
//   node scripts/record-sample.mjs <scenario> [http://localhost:3210]
// Writes public/samples/insights/<scenario>.json with the workspace id replaced by "demo".
import { mkdirSync, writeFileSync } from "node:fs";

const id = process.argv[2];
const B = process.argv[3] ?? "http://localhost:3210";
if (!id) throw new Error("usage: node scripts/record-sample.mjs <lock|idle|cache|temp|seq|ckpt> [base url]");
let cookie = "";
async function call(path, body) {
  const r = await fetch(B + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return r.json();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await call("/api/status");
const ws = await call("/api/workspace", { sample: false });
const wsId = ws.workspace.schema.replace(/^ws_/, "");
const s = await call("/api/insights", { action: "start", scenario: id });
if (!s.ok) throw new Error(`start failed: ${s.error}`);
let step = "";
for (;;) {
  await sleep(5000);
  const r = (await call("/api/insights")).recording;
  if (r.status === "preparing" && r.step !== step) console.log(id, "preparing", (step = r.step));
  if (r.status === "recording" && r.ticks.length % 6 === 0) console.log(id, "tick", r.ticks.length);
  if (r.status === "preparing" || r.status === "recording") continue;
  console.log(id, r.status, r.error ?? "", "ticks", r.ticks.length, "fixAt", r.fixAt, "notes", JSON.stringify(r.notes));
  if (r.status !== "done") process.exit(1);
  const json = JSON.stringify(r).replaceAll(wsId, "demo");
  mkdirSync("public/samples/insights", { recursive: true });
  writeFileSync(`public/samples/insights/${id}.json`, json);
  console.log(`saved public/samples/insights/${id}.json (${Math.round(json.length / 1024)} kB)`);
  for (const t of r.ticks.filter((t) => [0, 3, 6, 12, 15, 16, 18, 21, 27].includes(t.i))) {
    const a = Object.entries(t.aas).map(([k, v]) => `${k}${v.toFixed(1)}`).join(" ");
    const w = Object.entries(t.waits).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(",");
    const sig = Object.entries(t.signals).filter(([, v]) => v).map(([k]) => k).join(",");
    const f = t.focus.kind === "tree" ? t.focus.lines.slice(0, 1).map((l) => l[1].slice(0, 50)).join("") : t.focus.items.map((x) => `${x[0]}:${x[2]}`).join(" ");
    const ve = t.views.filter((v) => v.error).map((v) => `${v.name}:${v.error}`).join(";");
    console.log(`  t${t.i} [${a}] tps=${t.kpi.tps.toFixed(0)} hit=${t.kpi.hit?.toFixed(1)} xact=${t.kpi.oldestXact.toFixed(0)} dead=${t.kpi.dead} temp=${t.kpi.temp} req=${t.kpi.req} | ${w} | sig[${sig}] | ${f}${ve ? " | VIEWERR " + ve : ""}`);
  }
  for (const v of r.ticks.at(-1).views) console.log(`  view ${v.name}: ${v.error ?? (v.text !== undefined ? v.text.split("\n").slice(0, 3).join(" ⏎ ") : `${v.rows.length} rows ${JSON.stringify(v.rows.slice(0, 2))}`)}`);
  break;
}
