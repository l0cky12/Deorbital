// node render-probe.mjs <repoDir>  -> prints JSON {checks, measures}
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire("/home/liam/.cache/verify-deorbital/tools/");
const { chromium } = require("playwright-core");
const repo = process.argv[2];
const PAGE = "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0";
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

async function withApp(tag, fn) {
  const stub = createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tag_name: tag, html_url: PAGE })); });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const data = mkdtempSync(join(tmpdir(), "render-probe-"));
  const port = await freePort();
  const app = spawn("node", ["--disable-warning=ExperimentalWarning", "src/main.ts"], { cwd: repo, env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DEORBITAL_DATA_DIR: data, DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_RELEASES_URL: `http://127.0.0.1:${stub.address().port}/releases/latest` }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  app.stdout.on("data", (d) => (log += d)); app.stderr.on("data", (d) => (log += d));
  try {
    for (let i = 0; i < 100 && !/Deorbital is running/.test(log); i++) await new Promise((r) => setTimeout(r, 100));
    if (!/Deorbital is running/.test(log)) throw new Error("app did not start: " + log.slice(0, 500));
    return await fn(`http://127.0.0.1:${port}`);
  } finally { app.kill("SIGKILL"); stub.close(); rmSync(data, { recursive: true, force: true }); }
}

const browser = await chromium.launch();
const out = { checks: {}, measures: {}, errors: [] };
try {
  const measureState = async (tag, width) => withApp(tag, async (base) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(base + "/settings");
    await page.waitForLoadState("load");
    await page.waitForTimeout(1200);
    if (width < 720) { await page.getByRole("button", { name: "Open the settings list" }).click(); await page.waitForTimeout(400); }
    const link = page.getByRole("link", { name: /New version available/i });
    const count = await link.count();
    const visible = count > 0 && (await link.first().isVisible());
    const m = { count, visible };
    if (visible) {
      const el = link.first();
      m.text = (await el.innerText()).trim();
      m.href = await el.getAttribute("href");
      m.target = await el.getAttribute("target");
      m.rel = await el.getAttribute("rel");
      m.box = await el.boundingBox();
      m.style = await el.evaluate((a) => {
        const probe = (v, prop) => { const d = document.createElement("div"); d.style[prop] = `var(${v})`; document.body.appendChild(d); const c = getComputedStyle(d)[prop]; d.remove(); return c; };
        const cs = getComputedStyle(a);
        return { bg: cs.backgroundColor, border: cs.borderTopColor, borderWidth: cs.borderTopWidth, accentSoft: probe("--accent-soft", "backgroundColor"), accent: probe("--accent", "backgroundColor"), color: cs.color };
      });
    }
    m.foot = await page.evaluate(() => { const f = document.querySelector(".side-foot"); if (!f) return null; const r = f.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; });
    await page.close();
    return m;
  });
  const newer = await measureState("v0.2.0", 1280);
  const same = await measureState("v0.1.0", 1280);
  const narrow = await measureState("v0.2.0", 600);
  out.measures = { newer, same, narrow };
  const c = out.checks;
  c.R1_hidden_when_up_to_date = same.count === 0 || !same.visible;
  c.R2_shown_with_text_link_newtab = !!(newer.visible && /New version available:\s*0\.2\.0/.test(newer.text ?? "") && newer.href === PAGE && newer.target === "_blank" && /noopener/.test(newer.rel ?? ""));
  const control = JSON.parse((await import("node:fs")).readFileSync(new URL("./control.json", import.meta.url), "utf8"));
  c.R3_footer_unmoved_when_hidden = !!(same.foot && Math.abs(same.foot.bottom - control.foot.bottom) <= 1 && Math.abs(same.foot.top - control.foot.top) <= 1);
  c.R4_44px_under_720 = !!(narrow.visible && narrow.box && narrow.box.height >= 44 - 0.5);
  const s = newer.style;
  c.R5_styled_as_waiting_on_person = !!(s && s.bg === s.accentSoft && s.border === s.accent && parseFloat(s.borderWidth) >= 1);
} catch (e) { out.errors.push(String(e.stack ?? e)); } finally { await browser.close(); }
console.log(JSON.stringify(out));
