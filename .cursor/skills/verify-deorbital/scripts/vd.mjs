#!/usr/bin/env node
// vd.mjs <command> [args]  Drive a verify-deorbital run: a persistent headless browser, the app's HTTP API, the fake provider.
// Run with no arguments for the command list. Needs `scripts/launch.sh` first (and `scripts/setup-tools.sh` once for the browser).
// Locators: --role <role> --name <accessible name> [--exact] | --label <text> | --text <text> | --selector <css>  [--nth <n>]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.VD_ROOT ?? "/tmp/verify-deorbital";
const TOOLS = process.env.VD_TOOLS ?? join(homedir(), ".cache/verify-deorbital/tools");
const die = (m) => { console.error("vd: " + m); process.exit(1); };

function parseEnv(file) {
  return Object.fromEntries(readFileSync(file, "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
}
function loadRun() {
  const run = process.env.VD_RUN ?? (existsSync(join(ROOT, "latest")) ? join(ROOT, "latest") : "");
  if (!run) die("no run: launch one with scripts/launch.sh, or set VD_RUN");
  const dir = isAbsolute(run) ? run : join(ROOT, run);
  if (!existsSync(join(dir, "state.env"))) die(`no state.env in ${dir}`);
  const state = parseEnv(join(dir, "state.env"));
  if (state.CLEANED) die(`run ${state.RUN} was cleaned up; launch a new one`);
  return { dir: state.RUN_DIR, state };
}
const { dir: RUN_DIR, state: S } = loadRun();
const evidencePath = (p) => { const full = isAbsolute(p) ? p : join(RUN_DIR, "evidence", p); mkdirSync(dirname(full), { recursive: true }); return full; };

// ---- argument parsing: positional words and --flag [value] pairs
const [cmd, ...rest] = process.argv.slice(2);
const BOOL = new Set(["exact", "full", "json", "unsigned", "replay"]);
const pos = [], opt = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) { const k = rest[i].slice(2); opt[k] = BOOL.has(k) ? true : rest[++i]; } else pos.push(rest[i]);
}

// ---- HTTP helpers
const COOKIE_FILE = join(RUN_DIR, "session.cookie");
const session = () => (existsSync(COOKIE_FILE) ? readFileSync(COOKIE_FILE, "utf8").trim() : undefined);
async function http(base, method, path, body) {
  const headers = body === undefined ? {} : { "Content-Type": "application/json" };
  if (base === S.APP_URL && session()) headers.Cookie = session();
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  return { status: res.status, text };
}
const show = ({ status, text }) => { console.log(`HTTP ${status}`); try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); } return status; };

// ---- browser
async function connect() {
  const f = join(RUN_DIR, "browser.env");
  if (!existsSync(f)) die("no browser: run `vd.mjs browser-start` first");
  const { CDP_PORT } = parseEnv(f);
  let pw;
  try { pw = await import(pathToFileURL(join(TOOLS, "node_modules/playwright-core/index.mjs")).href); } catch { die("playwright-core missing: run scripts/setup-tools.sh"); }
  const browser = await (pw.chromium ?? pw.default.chromium).connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return { browser, page };
}
function locate(page) {
  const n = opt.nth === undefined ? undefined : Number(opt.nth);
  let l;
  if (opt.role) l = page.getByRole(opt.role, { name: opt.name, exact: !!opt.exact });
  else if (opt.label) l = page.getByLabel(opt.label, { exact: !!opt.exact });
  else if (opt.text) l = page.getByText(opt.text, { exact: !!opt.exact });
  else if (opt.selector) l = page.locator(opt.selector);
  else return undefined;
  return n === undefined ? l : l.nth(n);
}
const timeout = Number(opt.timeout ?? 10000);

async function browserStart() {
  if (existsSync(join(RUN_DIR, "browser.env"))) die("a browser is already running for this run; use browser-stop first");
  const exe = readdirSync(join(homedir(), ".cache/ms-playwright")).filter((d) => d.startsWith("chromium_headless_shell-")).sort().map((d) => join(homedir(), ".cache/ms-playwright", d, "chrome-headless-shell-linux64/chrome-headless-shell")).filter(existsSync).at(-1);
  if (!exe) die("no chrome-headless-shell: run scripts/setup-tools.sh");
  const net = await import("node:net");
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${join(RUN_DIR, "browser-profile")}`, `--window-size=${opt.width ?? 1440},${opt.height ?? 900}`, "--no-first-run", "about:blank"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 200));
    if (i === 49) die("browser did not come up");
  }
  writeFileSync(join(RUN_DIR, "browser.env"), `BROWSER_PID=${child.pid}\nCDP_PORT=${port}\n`);
  const { browser, page } = await connect();
  await page.setViewportSize({ width: Number(opt.width ?? 1440), height: Number(opt.height ?? 900) });
  await shareSession(page);
  await browser.close();
  console.log(`browser pid ${child.pid} on CDP port ${port}`);
}

async function browserCmd() {
  const { browser, page } = await connect();
  try {
    const loc = locate(page);
    switch (cmd) {
      case "goto": { const u = pos[0] ?? die("goto <path|url>"); await page.goto(u.startsWith("http") ? u : S.APP_URL + u, { waitUntil: "load" }); console.log(page.url()); break; }
      case "click": await (loc ?? die("click needs a locator")).click({ timeout }); break;
      case "hover": await (loc ?? die("hover needs a locator")).hover({ timeout }); break;
      case "fill": await (loc ?? die("fill needs a locator")).fill(opt.value ?? "", { timeout }); break;
      case "press": if (loc) await loc.press(pos[0] ?? die("press <key>"), { timeout }); else await page.keyboard.press(pos[0] ?? die("press <key>")); break;
      case "select": await (loc ?? die("select needs a locator")).selectOption(opt.value ?? die("select needs --value"), { timeout }); break;
      case "check": await (loc ?? die("check needs a locator")).check({ timeout }); break;
      case "uncheck": await (loc ?? die("uncheck needs a locator")).uncheck({ timeout }); break;
      case "upload": await (loc ?? die("upload needs a locator")).setInputFiles(pos); break;
      case "wait": {
        if (opt.url) await page.waitForURL(opt.url.includes("*") ? opt.url : `**${opt.url}**`, { timeout });
        else await (loc ?? die("wait needs a locator or --url")).first().waitFor({ state: opt.state ?? "visible", timeout });
        break;
      }
      case "text": console.log(loc ? await loc.first().innerText({ timeout }) : await page.locator("body").innerText()); break;
      case "count": console.log(await (loc ?? die("count needs a locator")).count()); break;
      case "url": console.log(page.url()); break;
      case "resize": await page.setViewportSize({ width: Number(pos[0]), height: Number(pos[1]) }); break;
      case "snapshot": {
        const out = await (loc ?? page.locator("body")).first().ariaSnapshot({ timeout });
        if (opt.path) { writeFileSync(evidencePath(opt.path), out + "\n"); console.log("wrote " + evidencePath(opt.path)); } else console.log(out);
        break;
      }
      case "screenshot": { const p = evidencePath(opt.path ?? die("screenshot needs --path")); await page.screenshot({ path: p, fullPage: !!opt.full }); console.log("wrote " + p); break; }
    }
  } catch (err) { die(String(err.message ?? err).split("\n")[0] + (/strict mode/.test(err.message) ? " (more than one element matches: narrow the locator or add --nth)" : "")); } finally { await browser.close(); } // closes this connection only; the browser keeps running
}

/** Put the run's session cookie in the browser, so pages open signed in. */
async function shareSession(page) {
  const cookie = session();
  if (!cookie) return;
  const eq = cookie.indexOf("=");
  await page.context().addCookies([{ name: cookie.slice(0, eq), value: cookie.slice(eq + 1), url: S.APP_URL }]);
}

// Set the run's password with the setup code the app printed, or sign in with it, and keep the session for `api`, `seed` and the browser.
async function signin() {
  const post = async (path, body) => {
    const res = await fetch(S.APP_URL + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { res, text: await res.text() };
  };
  const status = JSON.parse((await http(S.APP_URL, "GET", "/api/auth/status")).text);
  let out;
  if (status.setupNeeded) {
    const code = readFileSync(join(RUN_DIR, "logs/app.log"), "utf8").match(/setup code: (\S+)/)?.[1] ?? die("no setup code in logs/app.log");
    out = await post("/api/auth/setup", { code, password: S.PASSWORD });
  } else out = await post("/api/auth/login", { password: S.PASSWORD });
  if (!out.res.ok) die(`sign-in failed: HTTP ${out.res.status} ${out.text}`);
  const cookie = out.res.headers.get("set-cookie")?.split(";")[0] ?? die("no session cookie in the answer");
  writeFileSync(COOKIE_FILE, cookie + "\n", { mode: 0o600 });
  if (existsSync(join(RUN_DIR, "browser.env"))) { const { browser, page } = await connect(); await shareSession(page); await browser.close(); }
  console.log(status.setupNeeded ? "set the password with the setup code; signed in" : "signed in");
}

async function seed() {
  const app = (m, p, b) => http(S.APP_URL, m, p, b === undefined ? undefined : JSON.stringify(b));
  const prov = JSON.parse((await app("POST", "/api/providers", { name: "Fake OR", kind: "openrouter", apiKey: "good-key" })).text);
  if (!prov.id) die("provider was not created: " + JSON.stringify(prov));
  // The first provider makes the starter bot Milo (src/bots/starter.ts). Other checks expect only Alpha and Tooly, and the first-run check covers Milo.
  if (prov.starterBot) {
    for (const b of JSON.parse((await app("GET", "/api/bots")).text)) {
      if (b.name !== prov.starterBot) continue;
      const gone = await app("DELETE", `/api/bots/${b.id}`);
      if (gone.status !== 200) die(`could not delete the starter bot ${b.name}: HTTP ${gone.status} ${gone.text}`);
    }
  }
  const mk = async (name, tools) => JSON.parse((await app("POST", "/api/bots", { name, instructions: `You are ${name}.`, providerId: prov.id, model: "fake/alpha", tools })).text);
  const alpha = await mk("Alpha", []);
  const tooly = await mk("Tooly", ["http_request", "ask_user", "memory"]);
  console.log(JSON.stringify({ providerId: prov.id, alpha: alpha.id, tooly: tooly.id }));
}

// Sign and send a wake call the way an outside system must. `wake <botId> <message>` is valid; `--unsigned` and `--replay` break it on purpose.
async function wake() {
  const { createHmac } = await import("node:crypto");
  const [botId, message] = pos;
  if (!botId || message === undefined) die("wake <botId> <message> [--unsigned] [--replay]");
  const path = `/api/bots/${botId}/wake`, body = JSON.stringify({ message });
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = { "Content-Type": "application/json" };
  if (!opt.unsigned) Object.assign(headers, { "x-deorbital-timestamp": ts, "x-deorbital-signature": "sha256=" + createHmac("sha256", S.WAKE_SECRET).update(`${ts}.${path}.${body}`).digest("hex") });
  const send = async () => { const res = await fetch(S.APP_URL + path, { method: "POST", headers, body }); return { status: res.status, text: await res.text() }; };
  const first = show(await send());
  if (opt.replay) { console.log("the identical request again:"); show(await send()); }
  process.exitCode = first >= 400 ? 1 : 0;
}

const HELP = `commands:
  browser-start [--width 1440 --height 900]   start the run's headless browser (one per run)
  browser-stop                                stop it (cleanup.sh does too)
  goto <path>                                 e.g. goto /settings
  click|hover|fill|press|select|check|uncheck|wait|text|count|snapshot|screenshot   see the locator flags at the top of this file
  signin                                      set the run's password (first time) or sign in; api, seed and the browser then use the session
  api <METHOD> <path> [json]                  call the app's HTTP API with the run's session and print status and body
  fake script <json-array> | log | queue | reset | default <json>   script and inspect the fake OpenRouter
  wake <botId> <message> [--unsigned]         send a correctly signed wake webhook (the run launched with a wake secret)
  seed                                        add provider "Fake OR" and bots Alpha (no tools) and Tooly (http_request, ask_user, memory) through the API; it deletes the starter bot Milo the provider makes
  env                                         print the run's state`;

switch (cmd) {
  case "browser-start": await browserStart(); break;
  case "browser-stop": { const f = join(RUN_DIR, "browser.env"); if (existsSync(f)) { try { process.kill(-Number(parseEnv(f).BROWSER_PID)); } catch {} (await import("node:fs")).rmSync(f); } console.log("browser stopped"); break; }
  case "api": { const [m, p, b] = pos; if (!m || !p) die("api <METHOD> <path> [json]"); process.exitCode = show(await http(S.APP_URL, m.toUpperCase(), p, b)) >= 400 ? 1 : 0; break; }
  case "fake": { const [sub, body] = pos; const m = { script: ["POST", "/control/script"], log: ["GET", "/control/log"], queue: ["GET", "/control/queue"], reset: ["POST", "/control/reset"], default: ["POST", "/control/default"] }[sub]; if (!m) die(HELP); show(await http(S.FAKE_URL, m[0], m[1], body)); break; }
  case "signin": await signin(); break;
  case "seed": await seed(); break;
  case "wake": await wake(); break;
  case "env": console.log(readFileSync(join(RUN_DIR, "state.env"), "utf8")); break;
  case "goto": case "click": case "hover": case "fill": case "press": case "select": case "check": case "uncheck": case "upload": case "wait": case "text": case "count": case "url": case "resize": case "snapshot": case "screenshot": await browserCmd(); break;
  default: console.log(HELP);
}
