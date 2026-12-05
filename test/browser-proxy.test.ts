import assert from "node:assert/strict";
import http, { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { startGuardProxy, type GuardProxy } from "../src/tools/browser-proxy.ts";

const servers: Server[] = [];
const proxies: GuardProxy[] = [];
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((p) => p.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
});

async function target(host: string): Promise<number> {
  const server = createServer((_, res) => res.end("target reached"));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, host, r));
  return (server.address() as AddressInfo).port;
}

async function proxy(isBlocked?: (address: string) => boolean) {
  const p = await startGuardProxy(isBlocked);
  proxies.push(p);
  return new URL(p.url);
}

/** A plain HTTP request through the proxy, as Chromium sends one: the whole address as the path. */
const viaProxy = (p: URL, url: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    http.get({ host: p.hostname, port: p.port, path: url, headers: { host: URL.canParse(url) ? new URL(url).host : "example.test" } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    }).on("error", reject);
  });

/** A CONNECT through the proxy, then one request down the tunnel. Resolves to the proxy's status line and what came back. */
const tunnel = (p: URL, host: string, port: number): Promise<{ status: string; body: string }> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(Number(p.port), p.hostname, () => socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    let seen = "";
    let sent = false;
    socket.on("data", (d) => {
      seen += d;
      if (!sent && seen.includes("\r\n\r\n") && seen.startsWith("HTTP/1.1 200")) {
        sent = true;
        seen = "";
        socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on("close", () => resolve({ status: sent ? "200" : seen.split("\r\n")[0]!.split(" ")[1]!, body: sent ? seen : "" }));
    socket.on("error", reject);
  });

test("refuses a plain request and a tunnel to a private address, by number and by name", async () => {
  const port = await target("127.0.0.1");
  const p = await proxy();
  assert.equal((await viaProxy(p, `http://127.0.0.1:${port}/`)).status, 403);
  assert.equal((await viaProxy(p, `http://localhost:${port}/`)).status, 403);
  assert.equal((await viaProxy(p, `http://[::1]:${port}/`)).status, 403);
  assert.equal((await viaProxy(p, `http://169.254.169.254/`)).status, 403);
  for (const host of ["127.0.0.1", "localhost", "::1", "10.0.0.5"]) assert.equal((await tunnel(p, host, port)).status, "403", host);
});

test("refuses what is not a plain http request or a well-formed tunnel", async () => {
  const p = await proxy();
  assert.equal((await viaProxy(p, "https://example.com/")).status, 403);
  assert.equal((await viaProxy(p, "/relative")).status, 400);
  assert.equal((await tunnel(p, "example.com", 0)).status, "403");
  assert.equal((await tunnel(p, "example.com", 70000)).status, "403");
});

test("passes a request and a tunnel to an address the check allows", async () => {
  const port = await target("127.0.0.1");
  const p = await proxy(() => false);
  assert.deepEqual(await viaProxy(p, `http://127.0.0.1:${port}/`), { status: 200, body: "target reached" });
  const tunneled = await tunnel(p, "127.0.0.1", port);
  assert.equal(tunneled.status, "200");
  assert.match(tunneled.body, /target reached/);
});

test("judges each address on its own: only the blocked one is refused", async () => {
  const blockedPort = await target("127.0.0.2");
  const okPort = await target("127.0.0.1");
  const p = await proxy((a) => a === "127.0.0.2");
  assert.equal((await viaProxy(p, `http://127.0.0.2:${blockedPort}/`)).status, 403);
  assert.equal((await viaProxy(p, `http://127.0.0.1:${okPort}/`)).status, 200);
  assert.equal((await tunnel(p, "127.0.0.2", blockedPort)).status, "403");
  assert.equal((await tunnel(p, "127.0.0.1", okPort)).status, "200");
});
