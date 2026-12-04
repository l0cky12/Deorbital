import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// The desktop shell learns what waits on the person only by watching the chat page's own poll of
// GET /api/notifications (desktop/src/observer.js). This runs the page's poll timer, its refreshNotifications
// and its api helper, with the observer in front of fetch, and checks the observer sees the poll.
const ROOT = join(import.meta.dirname, "..");
const PAGE = readFileSync(join(ROOT, "src", "web", "chat.html"), "utf8");
const OBSERVER = readFileSync(join(ROOT, "desktop", "src", "observer.js"), "utf8");

/** The source from `open` at `from` to its matching `close`, skipping strings, templates and comments. */
function balanced(src: string, from: number, open: string, close: string): string {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; src[i] !== c; i++) if (src[i] === "\\") i++;
    } else if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
    } else if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i) + 1;
    } else if (c === open) {
      depth++;
    } else if (c === close && --depth === 0) {
      return src.slice(from, i + 1);
    }
  }
  throw new Error(`no matching ${close}`);
}

function fn(name: string): string {
  const at = PAGE.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(at > 0, `the page has function ${name}`);
  return PAGE.slice(at, PAGE.indexOf("{", at)) + balanced(PAGE, PAGE.indexOf("{", at), "{", "}");
}

const timers = [...PAGE.matchAll(/setInterval\(/g)].map((m) => balanced(PAGE, m.index + "setInterval".length, "(", ")"));

type Call = { url: string; method: string };
function page(list: unknown[]) {
  const calls: Call[] = [];
  const ticks: (() => void)[] = [];
  const ctx: Record<string, unknown> = {
    URL,
    location: { href: "http://127.0.0.1:3000/", origin: "http://127.0.0.1:3000", assign() {} },
    fetch: async (url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method ?? "GET" });
      return new Response(JSON.stringify(url === "/api/notifications" ? list : {}), { headers: { "Content-Type": "application/json" } });
    },
    setInterval: (f: () => void) => ticks.push(f),
  };
  ctx.window = ctx;
  runInNewContext(OBSERVER, ctx);
  const stubs = "let notes = []; let notesKey = null; const renderNotifications = () => {}; const renderBots = () => {}; const refreshWaiting = async () => {};";
  runInNewContext(`${stubs}\n${fn("api")}\n${fn("refreshNotifications")}\n${timers.map((t) => `setInterval${t};`).join("\n")}`, ctx);
  return { calls, ticks, read: () => (ctx.__deorbitalWaiting as () => string[] | null)() };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("each tick of the chat page's poll timer sends the GET /api/notifications the desktop shell watches", async () => {
  const list = [
    { key: "approval:7", kind: "needs_approval" },
    { key: "question:3", kind: "question" },
    { key: "job_done:2", kind: "job_done" },
  ];
  const p = page(list);
  assert.equal(p.read(), null, "nothing is read before the page polls");
  assert.ok(p.ticks.length > 0, "the page starts a poll timer");

  for (const tick of p.ticks) tick();
  await settle();
  assert.deepEqual(
    p.calls.filter((c) => c.url === "/api/notifications"),
    [{ url: "/api/notifications", method: "GET" }],
  );
  assert.deepEqual([...(p.read() ?? [])], ["approval:7", "question:3"]);

  for (const tick of p.ticks) tick();
  await settle();
  assert.equal(p.calls.filter((c) => c.url === "/api/notifications").length, 2, "the next tick polls again");
});
