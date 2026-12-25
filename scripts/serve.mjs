// Starts the standalone Next.js server for App Runtime.
// The standalone server listens on $HOSTNAME:$PORT. In a container HOSTNAME may be the pod's host name, which
// would bind only that interface, and PORT may be unset (Next.js would then use 3000 while the probe checks 8080).
// PORT/HOSTNAME cannot be set in app.yml (reserved), so set safe defaults here.
import net from "node:net";

process.env.PORT ||= "8080";
process.env.HOSTNAME = "0.0.0.0";

// Serverless App Runtime can bind a Snowflake Postgres instance (app.yml postgres_instances, name PLSPG) and pass
// its connection details as PLSPG_HOST / PLSPG_PORT / PLSPG_SSLROOTCERT. Prefer them over the static PGHOST.
if (process.env.PLSPG_HOST) {
  process.env.PGHOST = process.env.PLSPG_HOST;
  if (process.env.PLSPG_PORT) process.env.PGPORT = process.env.PLSPG_PORT;
  if (process.env.PLSPG_SSLROOTCERT) process.env.PGSSL_CA = process.env.PLSPG_SSLROOTCERT;
}
console.log(`[serve] starting on ${process.env.HOSTNAME}:${process.env.PORT}; postgres ${process.env.PGHOST ?? "(unset)"}:${process.env.PGPORT ?? 5432}`);

// Connectivity diagnostic, printed once at startup: serverless egress goes through HTTPS_PROXY (no DNS for
// outside hosts), so check that the proxy accepts CONNECT to the Postgres host (src/server/proxySocket.ts).
const host = process.env.PGHOST;
const proxyRaw = process.env.HTTPS_PROXY ?? process.env.https_proxy;
if (host && proxyRaw) {
  const p = new URL(proxyRaw.includes("://") ? proxyRaw : `http://${proxyRaw}`);
  const sock = net.connect({ host: p.hostname, port: Number(p.port || 80), timeout: 5000 });
  const target = `${host}:${process.env.PGPORT ?? 5432}`;
  sock.on("connect", () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  sock.once("data", (d) => (console.log(`[diag] proxy CONNECT -> ${d.toString("latin1").split("\r\n")[0]}`), sock.destroy()));
  sock.on("timeout", () => (console.log("[diag] proxy timeout"), sock.destroy()));
  sock.on("error", (e) => console.log(`[diag] proxy error: ${e.code}`));

  // Through the tunnel: (a) send a Postgres SSLRequest and expect 'S'; (b) start TLS directly (ALPN postgresql).
  const tunnel = (label, after) => {
    const t = net.connect({ host: p.hostname, port: Number(p.port || 80), timeout: 8000 });
    t.on("connect", () => t.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    t.once("data", () => after(t));
    t.on("timeout", () => (console.log(`[diag] ${label}: timeout`), t.destroy()));
    t.on("error", (e) => console.log(`[diag] ${label}: error ${e.code ?? e.message}`));
  };
  tunnel("sslrequest", (t) => {
    t.once("data", (d) => (console.log(`[diag] sslrequest: reply ${JSON.stringify(d.toString("latin1").slice(0, 20))}`), t.destroy()));
    t.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]));
  });
  const tlsmod = await import("node:tls");
  tunnel("directtls", (t) => {
    const s = tlsmod.connect({ socket: t, servername: host, ALPNProtocols: ["postgresql"], rejectUnauthorized: false });
    s.on("secureConnect", () => (console.log(`[diag] directtls: handshake ok alpn=${s.alpnProtocol}`), s.destroy()));
    s.on("error", (e) => console.log(`[diag] directtls: error ${e.code ?? e.message}`));
  });
}

await import(new URL("../.next/standalone/server.js", import.meta.url).href);

// Startup self-check: call our own API over loopback (raw socket, so no proxy) and log whether the database is
// reachable and how many lessons were loaded. The public URL sits behind Snowflake sign-in, so this is the way
// to see it in the logs (snow app events).
function selfGet(path, report) {
  const s = net.connect({ host: "127.0.0.1", port: Number(process.env.PORT), timeout: 30000 });
  let body = "";
  s.on("connect", () => s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
  s.on("data", (d) => (body += d.toString("utf8")));
  s.on("end", () => {
    try {
      report(JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)));
    } catch {
      console.log(`[selfcheck] ${path}: unexpected response: ${body.split("\r\n")[0]}`);
    }
  });
  s.on("timeout", () => (console.log(`[selfcheck] ${path}: timeout`), s.destroy()));
  s.on("error", (e) => console.log(`[selfcheck] ${path}: error ${e.code}`));
}
setTimeout(() => {
  selfGet("/api/status", (j) => console.log(`[selfcheck] db ok=${j.ok} ${j.database ? j.database.version : ""} ${j.error ?? ""}`));
  selfGet("/api/lessons", (j) => console.log(`[selfcheck] lessons ${j.lessons?.length ?? "?"} in ${j.packs?.length ?? "?"} packs, ${j.errors?.length ?? "?"} file errors`));
}, 3000);
