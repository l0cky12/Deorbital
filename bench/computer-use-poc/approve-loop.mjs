#!/usr/bin/env node
// approve-loop.mjs <out dir> [--stop-at N] [--max N]
// Answers the approval cards of the bot open in the verify-deorbital browser until its turn ends.
// Each card is screenshotted to <out dir>/card-NN.png and logged to <out dir>/cards.jsonl with the time it waited.
// With --stop-at N, the Nth card gets Stop everything instead of Approve, and the time until the turn ends is logged.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const out = args[0] ?? (console.error("usage: approve-loop.mjs <out dir> [--stop-at N] [--max N]"), process.exit(2));
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : Number(args[i + 1]); };
const stopAt = flag("--stop-at");
const max = flag("--max") ?? 40;
mkdirSync(out, { recursive: true });

const runDir = join(process.env.VD_ROOT ?? "/tmp/verify-deorbital", "latest");
const env = (f) => Object.fromEntries(readFileSync(join(runDir, f), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const tools = process.env.VD_TOOLS ?? join(homedir(), ".cache/verify-deorbital/tools");
const pw = await import(pathToFileURL(join(tools, "node_modules/playwright-core/index.mjs")).href);
const browser = await (pw.chromium ?? pw.default.chromium).connectOverCDP(`http://127.0.0.1:${env("browser.env").CDP_PORT}`);
const page = browser.contexts()[0].pages()[0];

const log = (row) => { appendFileSync(join(out, "cards.jsonl"), JSON.stringify(row) + "\n"); console.log(JSON.stringify(row)); };
const turnOver = () => page.evaluate(() => document.getElementById("stop").hidden && !document.querySelector("#approvals .approval"));
const start = Date.now();
let n = existsSync(join(out, "cards.jsonl")) ? readFileSync(join(out, "cards.jsonl"), "utf8").trim().split("\n").filter((l) => l.startsWith('{"n":')).length : 0;
const seen = new Set();
let lastAnswered = start;

try {
  for (;;) {
    const card = page.locator('#approvals .approval[data-key^="a"]').first();
    const key = await card.getAttribute("data-key", { timeout: 250 }).catch(() => null);
    if (!key || seen.has(key)) {
      if (await turnOver()) break;
      if (Date.now() - start > 20 * 60_000) throw new Error("the turn did not end in 20 minutes");
      await page.waitForTimeout(100);
      continue;
    }
    seen.add(key);
    const shown = Date.now();
    if (await card.locator(".shot img").count()) await card.locator(".shot img").evaluate((img) => img.complete || new Promise((r) => img.addEventListener("load", r, { once: true })));
    n += 1;
    const file = `card-${String(n).padStart(2, "0")}.png`;
    await card.screenshot({ path: join(out, file) });
    const text = (await card.locator(".what").innerText()).replace(/\s+/g, " ").trim();
    const row = { n, key, text, file, msSinceLastAnswer: shown - lastAnswered };
    if (n === stopAt) {
      const pressed = Date.now();
      await card.getByRole("button", { name: "Stop everything" }).click();
      while (!(await turnOver())) await page.waitForTimeout(20);
      log({ ...row, answer: "stop everything", msToTurnEnd: Date.now() - pressed });
      break;
    }
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    lastAnswered = Date.now();
    log({ ...row, answer: "approved", msToAnswer: lastAnswered - shown });
    if (n >= max) throw new Error(`stopped approving after ${max} cards`);
  }
  const reply = await page.locator(".msg").last().innerText().catch(() => "");
  log({ turnEnded: true, msTotal: Date.now() - start, lastMessage: reply.replace(/\s+/g, " ").trim().slice(0, 400) });
} finally {
  await browser.close();
}
