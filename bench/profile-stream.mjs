// Times one chat reply arriving in chat.html (the run() loop) in headless Chromium.
// Usage: npm run bench:stream [-- --runs 5]
// Starts a throwaway app and the fake OpenRouter from .cursor/skills/verify-deorbital/scripts on free ports with an
// empty data dir. Not part of `npm test`. Needs Chromium (`npx playwright install chromium`).
//
// Two kinds of scenario:
//   app    The page talks to the app, which asks the fake provider. Every bot has built-in tools, and the OpenRouter provider
//          does not stream when a bot has tools (src/providers/openrouter.ts), so the page gets the whole reply in one event.
//   stream The page talks to a proxy that answers POST /api/conversations/:id/messages with many small "text" events, the
//          way a streaming provider would, and forwards everything else to the app. This prices the per-event loop in run().
// A "token" is 4 characters. A streamed event is 8 characters, as the fake splits them. Burst has no wait between events.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { chromium } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const RUNS = (() => {
  const i = process.argv.indexOf("--runs");
  return i > 0 ? Number(process.argv[i + 1]) : 5;
})();
const SCENARIOS = [
  { kind: "app", name: "app, 50 tokens", tokens: 50 },
  { kind: "app", name: "app, 1,000 tokens", tokens: 1000 },
  { kind: "app", name: "app, 4,000 tokens", tokens: 4000 },
  { kind: "app", name: "app, 8,000 tokens", tokens: 8000 },
  { kind: "stream", name: "stream, 50 tokens, paced 10 ms", tokens: 50, delay: 10 },
  { kind: "stream", name: "stream, 1,000 tokens, burst", tokens: 1000, delay: 0 },
  { kind: "stream", name: "stream, 4,000 tokens, burst", tokens: 4000, delay: 0 },
  { kind: "stream", name: "stream, 8,000 tokens, burst", tokens: 8000, delay: 0 },
  { kind: "stream", name: "stream, 4,000 tokens, paced 2 ms", tokens: 4000, delay: 2 },
];

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORDS = "the quick brown fox jumps over a lazy dog while reading about streams of text and how a page draws them".split(" ");
const reply = (tokens) => {
  const out = [];
  let n = 0;
  for (let i = 0; n < tokens * 4; i++) {
    const w = WORDS[i % WORDS.length] + (i % 40 === 39 ? ".\n\n" : " ");
    out.push(w);
    n += w.length;
  }
  return out.join("");
};
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Runs in the page before its own scripts: stamps when the first text event is read, when it reaches the DOM, and when
// the browser next painted; records long tasks and scroll events; and snapshots the log the moment the reply ends
// (the Stop button hides), before the page reloads the stored chat.
const INSTRUMENT = () => {
  const m = (window.__m = { chunk: null, dom: null, paint: null, lastDom: null, records: 0, longTasks: [], scrolls: 0, send: null, end: null });
  const read = ReadableStreamDefaultReader.prototype.read;
  ReadableStreamDefaultReader.prototype.read = function () {
    return read.call(this).then((r) => {
      if (m.send !== null && m.chunk === null && r.value instanceof Uint8Array && new TextDecoder().decode(r.value).includes('"type":"text"')) m.chunk = performance.now();
      return r;
    });
  };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) m.longTasks.push(e.duration);
  }).observe({ entryTypes: ["longtask"] });
  addEventListener("DOMContentLoaded", () => {
    document.addEventListener("click", (e) => e.target.closest?.("#send") && (m.send = performance.now()), true);
    const log = document.getElementById("log");
    log.addEventListener("scroll", () => m.scrolls++);
    new MutationObserver((records) => {
      const now = performance.now();
      for (const r of records) {
        const owner = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (m.send === null || m.end !== null || !owner?.closest(".msg.assistant")) continue; // only what the reply writes: not what the page showed before Send, nor the reload after the reply
        m.records++;
        m.lastDom = now;
        if (m.dom === null && (r.target.textContent ?? "").length > 0) {
          m.dom = now;
          requestAnimationFrame(() => requestAnimationFrame(() => (m.paint = performance.now())));
        }
      }
    }).observe(log, { subtree: true, childList: true, characterData: true });
    new MutationObserver(() => {
      if (!document.getElementById("stop").hidden || m.dom === null || m.end !== null) return;
      m.end = {
        nodes: document.querySelectorAll("*").length,
        logNodes: log.querySelectorAll("*").length,
        scrollHeight: log.scrollHeight,
        atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < 2,
        chars: [...log.querySelectorAll(".msg.assistant .body")].at(-1)?.textContent.length ?? 0,
      };
    }).observe(document.getElementById("stop"), { attributes: true, attributeFilter: ["hidden"] });
  });
};

const tmp = mkdtempSync(join(tmpdir(), "deorbital-bench-stream-"));
const children = [];
let browser;
let proxy;
try {
  const fakePort = await freePort();
  children.push(spawn(process.execPath, [".cursor/skills/verify-deorbital/scripts/fake-openrouter.mjs", String(fakePort)], { stdio: "ignore" }));
  const db = openDb(join(tmp, "app.db"));
  const providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "fake", kind: "openrouter", apiKey: "good-key" }).id;
  db.close();
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", PORT: "0", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${fakePort}/api/v1` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(app);
  const appBase = await new Promise((resolve, reject) => {
    let out = "";
    app.stdout.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });

  let synthetic = { tokens: 0, delay: 0 };
  proxy = createHttpServer(async (req, res) => {
    if (req.method === "POST" && /^\/api\/conversations\/[^/]+\/messages$/.test(req.url)) {
      req.resume();
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const text = reply(synthetic.tokens);
      for (const piece of text.match(/.{1,8}/gs)) {
        res.write(`data: ${JSON.stringify({ type: "text", text: piece })}\n\n`);
        if (synthetic.delay) await sleep(synthetic.delay);
      }
      return void res.end();
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = {};
    for (const h of ["content-type", "cookie", "accept"]) if (req.headers[h]) headers[h] = req.headers[h];
    const upstream = await fetch(appBase + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    const out = Object.fromEntries([...upstream.headers].filter(([k]) => !["content-encoding", "content-length", "transfer-encoding"].includes(k)));
    res.writeHead(upstream.status, out);
    if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
    else res.end();
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyBase = `http://127.0.0.1:${proxy.address().port}`;

  const fake = (path, body) => fetch(`http://127.0.0.1:${fakePort}${path}`, { method: "POST", body: JSON.stringify(body) });
  let botNumber = 0;
  /** A new bot per run, so every run starts in an empty chat. */
  const newBot = async () => {
    const made = await fetch(`${appBase}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `Bench ${++botNumber}`, instructions: "Reply.", providerId, model: "fake/alpha", tools: [], skills: [] }),
    });
    if (made.status !== 201) throw new Error(`could not make a bot: ${made.status} ${await made.text()}`);
    return (await made.json()).id;
  };

  browser = await chromium.launch();
  console.log(`chromium ${browser.version()}, ${RUNS} runs per scenario, medians. Times in ms.\n`);
  const rows = [];
  for (const s of SCENARIOS) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(INSTRUMENT);
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      await page.goto(`${s.kind === "app" ? appBase : proxyBase}/?bot=${await newBot()}`);
      await page.locator("#input").waitFor();
      await fake("/control/reset", {});
      if (s.kind === "app") await fake("/control/script", [{ text: reply(s.tokens) }]);
      else synthetic = { tokens: s.tokens, delay: s.delay };
      const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value * 1000]));
      const before = await metrics();
      await page.locator("#input").fill("go");
      await page.locator("#send").click();
      await page.waitForFunction(() => window.__m.end !== null, null, { timeout: 120_000 });
      await page.waitForFunction(() => window.__m.paint !== null);
      const after = await metrics();
      if (s.kind === "app") {
        const asked = (await (await fetch(`http://127.0.0.1:${fakePort}/control/log`)).json()).at(-1);
        if (asked?.stream) throw new Error("the provider was asked to stream; the app scenarios assume it is not");
      }
      const m = await page.evaluate(() => window.__m);
      runs.push({
        firstTokenToPaint: m.paint - m.chunk,
        sendToPaint: m.paint - m.send,
        streamSpan: m.lastDom - m.dom,
        script: after.ScriptDuration - before.ScriptDuration,
        layout: after.LayoutDuration - before.LayoutDuration,
        style: after.RecalcStyleDuration - before.RecalcStyleDuration,
        task: after.TaskDuration - before.TaskDuration,
        longTaskTotal: m.longTasks.reduce((a, b) => a + b, 0),
        longTaskMax: Math.max(0, ...m.longTasks),
        records: m.records,
        scrolls: m.scrolls,
        ...m.end,
      });
      await context.close();
    }
    const med = (k) => median(runs.map((r) => r[k]));
    rows.push({ s, med, allBottom: runs.every((r) => r.atBottom) });
  }
  const f = (n) => n.toFixed(1);
  for (const { s, med, allBottom } of rows) {
    console.log(s.name);
    console.log(`  first text event read -> first paint: ${f(med("firstTokenToPaint"))}   send click -> first paint: ${f(med("sendToPaint"))}`);
    console.log(`  first to last DOM write: ${f(med("streamSpan"))}   DOM mutation records: ${med("records")}   chars shown: ${med("chars")}`);
    console.log(`  main thread, send click to reply end: tasks ${f(med("task"))}  script ${f(med("script"))}  layout ${f(med("layout"))}  style ${f(med("style"))}`);
    console.log(`  long tasks (>50 ms): total ${f(med("longTaskTotal"))}  longest ${f(med("longTaskMax"))}`);
    console.log(`  at reply end: ${med("nodes")} DOM nodes (${med("logNodes")} in the log), log scrollHeight ${med("scrollHeight")} px, ${med("scrolls")} scroll events, stuck to bottom in every run: ${allBottom}\n`);
  }
} finally {
  await browser?.close();
  proxy?.close();
  for (const c of children) c.kill();
  rmSync(tmp, { recursive: true, force: true });
}
