import "server-only";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";

// Serverless App Runtime has no DNS for outside hosts: egress goes through an HTTP proxy (HTTPS_PROXY), which
// lets through only the hosts allowed by the service's external access integration. node-pg connects with
// plain TCP, so here it gets a socket-like stream that opens an HTTP CONNECT tunnel through the proxy first.
// pg then speaks the Postgres protocol (SSLRequest, TLS upgrade) inside the tunnel as usual.

function proxyUrl(): URL | null {
  const raw = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!raw) return null;
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    return null;
  }
}

function bypassed(host: string): boolean {
  const list = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = host.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  return list.some((p) => p === "*" || h === p || h.endsWith(p.startsWith(".") ? p : `.${p}`));
}

class TunnelSocket extends Duplex {
  private inner: net.Socket | null = null;
  private noDelay = true;
  private keepAlive: [boolean, number] | null = null;
  private readonly proxy: URL;

  constructor(proxy: URL) {
    super();
    this.proxy = proxy;
  }

  connect(port: number, host: string): this {
    const p = this.proxy;
    const secure = p.protocol === "https:";
    const pport = Number(p.port || (secure ? 443 : 80));
    const sock: net.Socket = secure ? tls.connect({ host: p.hostname, port: pport, servername: p.hostname }) : net.connect({ host: p.hostname, port: pport });
    this.inner = sock;
    sock.setNoDelay(this.noDelay);
    const auth = p.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString("base64")}\r\n` : "";
    sock.once(secure ? "secureConnect" : "connect", () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    });
    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 16384) this.destroy(new Error("proxy: response header too long"));
        return;
      }
      sock.off("data", onHead);
      const status = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      if (!/^HTTP\/1\.[01] 2\d\d/.test(status)) {
        this.destroy(Object.assign(new Error(`proxy refused CONNECT ${host}:${port}: ${status}`), { code: "EPROXY" }));
        return;
      }
      const rest = head.subarray(end + 4);
      sock.on("data", (d: Buffer) => {
        if (!this.push(d)) sock.pause();
      });
      sock.on("end", () => this.push(null));
      if (rest.length) this.push(rest);
      if (this.keepAlive) sock.setKeepAlive(...this.keepAlive);
      this.emit("connect");
      this.emit("ready");
    };
    sock.on("data", onHead);
    sock.on("error", (e) => this.destroy(e));
    sock.on("close", () => this.destroy());
    return this;
  }

  _read(): void {
    this.inner?.resume();
  }
  _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    if (!this.inner) return cb(new Error("not connected"));
    this.inner.write(chunk, cb);
  }
  _final(cb: (e?: Error | null) => void): void {
    if (this.inner) this.inner.end(cb);
    else cb();
  }
  _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    this.inner?.destroy();
    cb(err);
  }
  setNoDelay(v = true): this {
    this.noDelay = v;
    this.inner?.setNoDelay(v);
    return this;
  }
  setKeepAlive(enable = false, delay = 0): this {
    this.keepAlive = [enable, delay];
    this.inner?.setKeepAlive(enable, delay);
    return this;
  }
  ref(): this {
    this.inner?.ref();
    return this;
  }
  unref(): this {
    this.inner?.unref();
    return this;
  }
}

/** pg ClientConfig.stream for `host`, or undefined when no proxy applies (local development). */
export function proxyStream(host: string | undefined): (() => Duplex) | undefined {
  const p = proxyUrl();
  if (!p || !host || bypassed(host)) return undefined;
  return () => new TunnelSocket(p);
}
