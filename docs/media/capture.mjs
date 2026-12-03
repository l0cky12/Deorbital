#!/usr/bin/env node
// Captures the README's screenshots and raw videos by driving a running Deorbital in a headless browser.
//
//   node docs/media/capture.mjs <phase>      phases: setup, chat, approval, devices
//
// It never touches app code. It needs:
//   - a Deorbital on an EMPTY data dir, started with DEORBITAL_OPENROUTER_URL pointing at the stand-in provider
//     (.cursor/skills/verify-deorbital/scripts/fake-openrouter.mjs), so no real key or model is involved;
//   - `.cursor/skills/verify-deorbital/scripts/setup-tools.sh` run once, which installs playwright-core outside the repo.
// The approval phase also needs the app started with DEORBITAL_ALLOW_PRIVATE_NETWORKS=1, because the bot's approved
// request goes to a tiny status page this script serves on 127.0.0.1.
//
// Settings: APP_URL, FAKE_URL, APP_LOG (where the app printed its setup code), RAW (scratch dir for videos and the
// session), OUT (where screenshots go). Everything here is throwaway: the password below protects only that data dir.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = process.env.APP_URL ?? "http://127.0.0.1:3000";
const FAKE = process.env.FAKE_URL ?? "http://127.0.0.1:4545";
const APP_LOG = process.env.APP_LOG ?? "app.log";
const RAW = process.env.RAW ?? "/tmp/deorbital-readme/raw";
const OUT = process.env.OUT ?? HERE;
const PASSWORD = "demo-password-1234"; // throwaway
const STATE = join(RAW, "session.json");
const TOOLS = join(homedir(), ".cache/verify-deorbital/tools");
mkdirSync(RAW, { recursive: true });
mkdirSync(OUT, { recursive: true });

const pw = await import(pathToFileURL(join(TOOLS, "node_modules/playwright-core/index.mjs")).href);
const shellDir = join(homedir(), ".cache/ms-playwright");
const exe = readdirSync(shellDir).filter((d) => d.startsWith("chromium_headless_shell-")).sort()
  .map((d) => join(shellDir, d, "chrome-headless-shell-linux64/chrome-headless-shell")).filter(existsSync).at(-1);
if (!exe) throw new Error("no headless chromium: run .cursor/skills/verify-deorbital/scripts/setup-tools.sh");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fake = (path, body) => fetch(FAKE + path, { method: "POST", body: JSON.stringify(body ?? {}) });

// A ring where the mouse goes down, so a viewer of the recording can see what was clicked.
const RIPPLE = `
addEventListener("mousedown", (e) => {
  const d = document.createElement("div");
  d.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid #e5484d;left:" + e.clientX + "px;top:" + e.clientY + "px;transition:transform .5s ease-out,opacity .5s ease-out";
  document.documentElement.appendChild(d);
  requestAnimationFrame(() => { d.style.transform = "scale(1.7)"; d.style.opacity = "0"; });
  setTimeout(() => d.remove(), 600);
}, true);`;

const browser = await pw.chromium.launch({ executablePath: exe });
let current; // the page being driven, so a failure can leave a picture of what it was showing
/** A 1280x800 page. With `video`, the whole session is recorded and saved as RAW/<video>.webm when the context closes. */
async function open({ video, signedIn }) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: "light",
    storageState: signedIn ? STATE : undefined,
    recordVideo: video ? { dir: join(RAW, "video-tmp"), size: { width: 1280, height: 800 } } : undefined,
  });
  await ctx.addInitScript(RIPPLE);
  const page = await ctx.newPage();
  current = page;
  return { ctx, page };
}
async function finish({ ctx, page }, name) {
  const v = page.video();
  await ctx.close();
  if (name && v) renameSync(await v.path(), join(RAW, `${name}.webm`));
}
// Wait out the click ring (it fades in 600 ms) so stills never show it.
const shot = async (page, name) => { await sleep(750); return page.screenshot({ path: join(OUT, `${name}.png`) }).then(() => console.log(`wrote ${name}.png`)); };
/** Type like a person, so the recording shows it. */
const type = (locator, text, delay = 28) => locator.pressSequentially(text, { delay });
const saveSession = async (ctx) => writeFileSync(STATE, JSON.stringify(await ctx.storageState()), { mode: 0o600 });
const cookie = () => JSON.parse(readFileSync(STATE, "utf8")).cookies.map((c) => `${c.name}=${c.value}`).join("; ");
const api = async (method, path, body) => {
  const res = await fetch(APP + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie() }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
};
async function chatWith(page, bot, message) {
  if (bot) await page.getByRole("button", { name: `${bot}. `, exact: false }).first().click();
  await type(page.getByRole("textbox", { name: "Message" }), message);
  await page.getByRole("button", { name: "Send" }).click();
}

const phases = {
  // First run on an empty app: sign-in with the setup code, add a provider, create a bot on the chat page, send the first message.
  async setup() {
    const code = readFileSync(APP_LOG, "utf8").match(/setup code: (\S+)/)?.[1];
    if (!code) throw new Error(`no setup code in ${APP_LOG}: is this a fresh start?`);
    const p = await open({ video: true });
    const { page } = p;
    await page.goto(APP + "/login");
    await page.locator("#setup").waitFor();
    // The setup code is one-time and dies with the throwaway data dir, but keep it off the screen anyway.
    await page.addStyleTag({ content: "#setup-code { -webkit-text-security: disc; }" });
    await sleep(900);
    await type(page.locator("#setup-code"), code);
    await type(page.locator("#setup-password"), PASSWORD, 20);
    await type(page.locator("#setup-confirm"), PASSWORD, 20);
    await shot(page, "sign-in-first-run");
    await page.locator("#setup-go").click();
    await page.locator(".welcome-main").waitFor();
    await sleep(1200);
    await shot(page, "welcome");
    await page.getByRole("link", { name: "Add a provider", exact: true }).click();
    await page.locator("#provider-form").waitFor();
    await type(page.locator("#provider-name"), "My OpenRouter");
    await type(page.locator("#provider-key"), "sk-or-v1-demo-key-not-real", 14);
    await page.getByRole("button", { name: "Add provider" }).click();
    await page.getByText("Added My OpenRouter").waitFor();
    await sleep(900);
    await page.locator("#provider-form").scrollIntoViewIfNeeded();
    await shot(page, "provider");
    // The provider made the starter bot Milo, so the chat page opens on Milo; a bot of your own starts from the sidebar's +.
    await page.goto(APP + "/");
    await page.getByRole("textbox", { name: "Message" }).waitFor();
    await sleep(900);
    await page.getByRole("button", { name: "Add a bot" }).click();
    await page.locator("#bot-dialog").waitFor();
    await type(page.locator("#bot-name"), "Scout");
    await type(page.locator("#bot-instructions"), "You are Scout, a helpful assistant. Keep answers short.", 14);
    await page.locator("#bot-model").fill("");
    await type(page.locator("#bot-model"), "fake/alpha");
    await sleep(500);
    await shot(page, "create-bot"); // the filled-in dialog, before Create bot closes it
    await page.getByRole("button", { name: "Create bot" }).click();
    await page.locator("#bot-dialog").waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "Scout" }).first().waitFor(); // the chat opens on the new bot
    await sleep(900);
    await type(page.getByRole("textbox", { name: "Message" }), "Hello Scout, are you there?");
    await page.getByRole("button", { name: "Send" }).click();
    await page.locator("#log").getByText("Echo from fake/alpha").last().waitFor({ timeout: 20000 });
    await sleep(1800);
    await shot(page, "first-message");
    await saveSession(p.ctx);
    await finish(p, "first-run");
  },

  // The sign-in page a returning visitor sees, once a password exists.
  async signin() {
    const { ctx, page } = await open({});
    await page.goto(APP + "/login");
    await page.locator("#signin").waitFor();
    await type(page.locator("#signin-password"), PASSWORD, 20);
    await shot(page, "sign-in");
    await ctx.close();
  },

  // A short chat with two streamed replies, in a signed-in browser.
  async chat() {
    await fake("/control/reset");
    await fake("/control/default", { chunkDelayMs: 30 });
    await fake("/control/script", [
      { text: "Here are three small weekend projects:\n\n1. Label the spice jar shelf.\n2. Sort the cables drawer.\n3. Plant herbs on the windowsill.\n\nWant me to plan any of them?" },
      { text: "Sure. Plant herbs: pick basil and mint, one pot each, and water them when the top of the soil feels dry. Ten minutes in all." },
    ]);
    const providers = await api("GET", "/api/providers");
    if (!(await api("GET", "/api/bots")).some((b) => b.name === "Maple")) await api("POST", "/api/bots", { name: "Maple", instructions: "You are Maple, a friendly assistant.", providerId: providers[0].id, model: "fake/alpha", tools: [] });
    const p = await open({ video: true, signedIn: true });
    const { page } = p;
    await page.goto(APP + "/");
    await page.getByRole("button", { name: "Maple. ", exact: false }).first().click();
    await page.getByRole("textbox", { name: "Message" }).waitFor();
    await sleep(900);
    await type(page.getByRole("textbox", { name: "Message" }), "Give me three ideas for a quick weekend project.");
    await page.getByRole("button", { name: "Send" }).click();
    await page.locator("#log").getByText("Want me to plan any of them?").last().waitFor({ timeout: 20000 });
    await sleep(1200);
    await type(page.getByRole("textbox", { name: "Message" }), "Make the third one more specific.");
    await page.getByRole("button", { name: "Send" }).click();
    await page.locator("#log").getByText("Ten minutes in all.").last().waitFor({ timeout: 20000 });
    await sleep(1500);
    await shot(page, "chat");
    await finish(p, "chat");
  },

  // A bot with the HTTP tool asks before it reaches out; the person approves and the bot carries on.
  async approval() {
    const status = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Service status: all systems operational.");
    }).listen(4600, "127.0.0.1");
    const providers = await api("GET", "/api/providers");
    if (!(await api("GET", "/api/bots")).some((b) => b.name === "Checker")) await api("POST", "/api/bots", { name: "Checker", instructions: "You check web pages for me and report what they say.", providerId: providers[0].id, model: "fake/alpha", tools: ["http_request"] });
    await fake("/control/reset");
    await fake("/control/default", { chunkDelayMs: 30 });
    await fake("/control/script", [
      { tool: [{ name: "http_request", arguments: { url: "http://127.0.0.1:4600/status", method: "GET" } }] },
      { text: "The status page says: \"Service status: all systems operational.\" Nothing needs your attention." },
    ]);
    const p = await open({ video: true, signedIn: true });
    const { page } = p;
    await page.goto(APP + "/");
    await page.getByRole("button", { name: "Checker. ", exact: false }).first().click();
    await sleep(900);
    await type(page.getByRole("textbox", { name: "Message" }), "Is the status page up?");
    await page.getByRole("button", { name: "Send" }).click();
    const card = page.getByRole("region", { name: "Waiting for your answer" });
    await card.waitFor({ timeout: 20000 });
    await sleep(2200);
    await shot(page, "approval");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.locator("#log").getByText("Nothing needs your attention.").last().waitFor({ timeout: 20000 });
    await sleep(1800);
    await finish(p, "approval");
    status.close();
  },

  // The Devices card: press Pair a laptop, then connect a stand-in laptop with the code it shows.
  async devices() {
    const jpg = join(RAW, "desktop.jpg");
    if (!existsSync(jpg)) throw new Error(`make a screenshot for the stand-in laptop first: ${jpg}`);
    const p = await open({ signedIn: true });
    const { page } = p;
    await page.goto(APP + "/settings#/settings/devices");
    await page.locator("#dev-pair").waitFor();
    await page.locator("#dev-pair").click();
    await page.getByText(/[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}/).first().waitFor();
    const code = (await page.locator("body").innerText()).match(/[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}/)[0];
    await shot(page, "devices-pair");
    const laptop = spawn("node", [join(HERE, "../../.cursor/skills/verify-deorbital/scripts/fake-laptop.mjs"), APP, code, jpg], { stdio: "ignore", detached: true });
    laptop.unref();
    await page.locator("#dev-list").getByText("Test laptop").first().waitFor({ timeout: 20000 });
    await sleep(1500);
    await page.locator("#dev-list").scrollIntoViewIfNeeded();
    await shot(page, "devices");
    await finish(p);
    console.log(`stand-in laptop pid ${laptop.pid} is still running: kill it when done`);
  },
};

const phase = process.argv[2];
if (!phases[phase]) { console.error("usage: capture.mjs " + Object.keys(phases).join("|")); process.exit(2); }
try {
  await phases[phase]();
} catch (err) {
  if (current) {
    await current.screenshot({ path: join(RAW, `failed-${phase}.png`) }).catch(() => {});
    console.error(`the page said:\n${(await current.locator("body").innerText().catch(() => "")).slice(0, 1200)}\n(picture: ${join(RAW, `failed-${phase}.png`)})`);
  }
  throw err;
} finally {
  await browser.close();
}
