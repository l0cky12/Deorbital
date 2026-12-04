import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { isNonPublicAddress } from "./public-net.ts";

/**
 * The only way the browser reaches the network when private addresses are not allowed. Chromium sends every request,
 * redirect hop and WebSocket through it, and it connects only to addresses `isBlocked` passes. The address that is
 * checked is the one connected to: one lookup per connection, and the check runs inside it, so a name cannot resolve
 * to a public address for the check and a private one for the connection.
 */
export type GuardProxy = { url: string; close(): Promise<void> };

const blocked = () => Object.assign(new Error("address is not public"), { code: "EBLOCKED" });
const HOP_BY_HOP = ["connection", "proxy-connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

export async function startGuardProxy(isBlocked: (address: string) => boolean = isNonPublicAddress): Promise<GuardProxy> {
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, options, (err, address, family) => {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (!err && list.some(isBlocked)) return cb(blocked(), "", 4);
      cb(err, address as string, family as number);
    });
  };
  const bare = (host: string): string => host.replace(/^\[|\]$/g, "");
  const literalBlocked = (host: string): boolean => net.isIP(host) !== 0 && isBlocked(host);

  const sockets = new Set<Duplex>();
  const track = (socket: Duplex): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = bare(url.hostname);
    if (url.protocol !== "http:" || literalBlocked(host)) {
      res.writeHead(403).end();
      return;
    }
    const headers = { ...req.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    const out = http.request({ host, port: url.port || 80, method: req.method, path: `${url.pathname}${url.search}`, headers, lookup, agent: false }, (upstream) => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(res);
    });
    out.on("error", (err) => {
      if (!res.headersSent) res.writeHead((err as { code?: unknown }).code === "EBLOCKED" ? 403 : 502);
      res.end();
    });
    track(req.socket);
    res.on("close", () => out.destroy());
    req.pipe(out);
  });

  server.on("connect", (req, client, head) => {
    track(client);
    const at = (req.url ?? "").lastIndexOf(":");
    const host = bare((req.url ?? "").slice(0, at));
    const port = Number((req.url ?? "").slice(at + 1));
    if (at < 1 || !Number.isInteger(port) || port < 1 || port > 65535 || literalBlocked(host)) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = net.connect({ host, port, lookup }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    track(upstream);
    upstream.on("error", (err) => client.end(`HTTP/1.1 ${(err as { code?: unknown }).code === "EBLOCKED" ? 403 : 502} Blocked\r\n\r\n`));
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
