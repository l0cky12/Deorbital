import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createHttpTool } from "../src/tools/http.ts";
import { HttpError } from "../src/web/http.ts";
import { createWebServer } from "../src/web/server.ts";
import { openDb } from "../src/db/open.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// Routines (#398) start runs nobody is watching, so only the owner's own page may make, pause or delete one. A bot's own API
// identity (its http_request tool, or a script run for it) has no session and no page mark, and is refused.

const BOT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const ROUTINES = [
  ["POST", `/api/bots/${BOT}/schedules`, { cron: "0 9 * * *", prompt: "Brief me." }],
  ["POST", `/api/bots/${BOT}/watches`, { url: "https://example.com", intervalMinutes: 10, prompt: "Tell me." }],
  ["POST", `/api/bots/${BOT}/triggers`, { name: "PRs", source: "github", prompt: "Review.", filter: { event: "pull_request" } }],
  ["PATCH", `/api/schedules/${ID}`, { enabled: false }],
  ["PATCH", `/api/watches/${ID}`, { enabled: false }],
  ["PATCH", `/api/triggers/${ID}`, { enabled: false }],
  ["DELETE", `/api/schedules/${ID}`, undefined],
  ["DELETE", `/api/watches/${ID}`, undefined],
  ["DELETE", `/api/triggers/${ID}`, undefined],
] as const;

let server: Server;
let base: string;
let calls: string[];

beforeEach(async () => {
  calls = [];
  const db = openDb(":memory:");
  const reach = (name: string) => (): unknown => {
    calls.push(name);
    throw new HttpError(418, "reached");
  };
  const stub = (api: string) => new Proxy({}, { get: (_t, method: string) => reach(`${api}.${method}`) });
  server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    schedules: stub("schedules"),
    watches: stub("watches"),
    triggers: stub("triggers"),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  } as never);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

test("a call with no page mark, from a script or a bot, is refused before any routine is touched", async () => {
  for (const [method, path, body] of ROUTINES) {
    const res = await send(method, path, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.match(((await res.json()) as { error: string }).error, /from the Deorbital page/);
  }
  assert.deepEqual(calls, []);
});

test("a request from another page or port is still refused, and the owner's own page gets through to the routines", async () => {
  for (const site of ["same-site", "cross-site", "none"]) assert.equal((await send("POST", ROUTINES[0][1], ROUTINES[0][2], { "Sec-Fetch-Site": site })).status, 403, site);
  assert.deepEqual(calls, []);
  for (const [method, path, body] of ROUTINES) {
    const res = await send(method, path, body, { "Sec-Fetch-Site": "same-origin" });
    assert.equal(res.status, 418, `${method} ${path} reached the routine code`);
  }
  assert.equal(calls.length, ROUTINES.length);
});

test("reading routines needs no page mark, and neither do run now and a trigger's signed event, which have their own checks", async () => {
  assert.equal((await fetch(`${base}/api/bots/${BOT}/schedules`)).status, 418);
  assert.equal((await send("POST", `/api/schedules/${ID}/run`, undefined)).status, 418);
  assert.equal((await send("POST", `/api/triggers/${ID}/event`, {})).status, 418);
});

test("a bot's http_request tool, allowed to reach this machine, is refused when it creates a routine, and cannot set the page mark", async () => {
  const tool = createHttpTool({ allowPrivateNetworks: true });
  const attempt = (headers?: Record<string, string>) =>
    tool.prepare({ method: "POST", url: base + ROUTINES[0][1], headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(ROUTINES[0][2]) });

  const plain = attempt();
  assert.ok(plain.ok);
  const answer = await plain.run();
  assert.ok(answer.ok && answer.status === 403, "the server refuses the bot's call");

  const forged = attempt({ "Sec-Fetch-Site": "same-origin" });
  assert.ok(!forged.ok && /sec-fetch-site/.test(forged.message), "the tool will not send the page's mark for the bot");
  assert.deepEqual(calls, []);
});
