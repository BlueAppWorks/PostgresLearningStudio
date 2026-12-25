// Copies static assets and the files read at runtime next to .next/standalone/server.js. Runs after `npm run build`.
import { cpSync, existsSync } from "node:fs";

const out = ".next/standalone";
if (!existsSync(`${out}/server.js`)) {
  console.error(`${out}/server.js not found — is output: "standalone" set in next.config.ts?`);
  process.exit(1);
}
for (const [from, to] of [
  [".next/static", `${out}/.next/static`],
  ["public", `${out}/public`],
  ["sql", `${out}/sql`],
  ["lessons", `${out}/lessons`],
]) {
  if (existsSync(from)) cpSync(from, to, { recursive: true, force: true });
}
console.log(`standalone server ready: node ${out}/server.js`);
