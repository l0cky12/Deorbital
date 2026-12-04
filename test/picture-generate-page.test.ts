import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { browserMissing, launchChromium } from "./browser.ts";
import { png } from "./fixtures/png.ts";
import { checkPicture } from "../src/bots/picture.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { PICTURE_IMAGE_MODEL } from "../src/providers/openrouter-image.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";

// --- what the page works out for itself ---

type PageModel = {
  pictureIdea(name: string, description: string): string;
  dollars(usd: number): string;
  generateCost(cap: { costUsd: number | null }): string;
  generateNote(cap: { model: string }): string;
  PICTURE_PROMPT_MAX: number;
  GENERATED_TYPES: string[];
};
function pageModel(): PageModel {
  const start = PAGE.indexOf("// bot picture model: start");
  const end = PAGE.indexOf("// bot picture model: end");
  assert.ok(start > 0 && end > start);
  return runInNewContext(`const BOT_COLORS = ["a","b","c","d","e","f","g","h"];\n${PAGE.slice(start, end)}\n({ pictureIdea, dollars, generateCost, generateNote, PICTURE_PROMPT_MAX, GENERATED_TYPES })`) as PageModel;
}

test("the description starts from the bot's name, adds its description when there is one, and fits what the server takes", () => {
  const m = pageModel();
  assert.equal(m.pictureIdea("Scout", ""), 'A simple, friendly picture for a bot called "Scout".');
  assert.equal(m.pictureIdea("  Scout ", "  Finds good coffee.  "), 'A simple, friendly picture for a bot called "Scout". Finds good coffee.');
  assert.equal(m.pictureIdea("", ""), "A simple, friendly picture for a bot.");
  assert.equal(m.pictureIdea("Scout", "x".repeat(2000)).length, 500);
  assert.equal(m.PICTURE_PROMPT_MAX, 500, "the same limit as the server's MAX_PICTURE_PROMPT");
});

test("the cost line shows a price only when OpenRouter lists one", () => {
  const m = pageModel();
  assert.equal(m.generateCost({ costUsd: 0.007 }), "About $0.007 per picture, billed to your OpenRouter account.");
  assert.equal(m.generateCost({ costUsd: 0.04 }), "About $0.04 per picture, billed to your OpenRouter account.");
  assert.equal(m.generateCost({ costUsd: 0.1 }), "About $0.10 per picture, billed to your OpenRouter account.");
  assert.equal(m.generateCost({ costUsd: 0.0075 }), "About $0.0075 per picture, billed to your OpenRouter account.");
  for (const none of [null, 0, -1, undefined as never, "0.007" as never]) assert.equal(m.generateCost({ costUsd: none }), "", `no number for ${String(none)}`);
  assert.match(m.generateNote({ model: "a/b" }), /OpenRouter.*a\/b/);
});

test("the page offers Generate with AI only after the server says it can, in the one picker both entry points use", () => {
  assert.match(PAGE, /const generate = el\("button", \{ type: "button", textContent: "Generate with AI", hidden: true \}\);/, "hidden until offered");
  assert.equal(PAGE.match(/buildPicker\(/g)!.length, 3, "the definition and the two entry points: no second picker to forget");
  assert.match(PAGE, /generate\.hidden = !offered;/);
  assert.match(PAGE, /api\("\/api\/picture-generator"\)\.then\(\(res\) => res\.json\(\), \(\) => null\)/, "a failed ask is the same as no");
  assert.match(PAGE, /if \(open\) refreshPictureAi\(\);/, "asked when the New bot picker opens");
  assert.match(PAGE, /panelPicker\.reset\(\);\s+refreshPictureAi\(\);/, "and when the panel's Picture page opens");
  assert.equal(PAGE.match(/postJson\("\/api\/picture-generator"/g)!.length, 1, "one place sends a generate");
  assert.equal(PAGE.match(/\/api\/picture-generator/g)!.length, 2, "and the only other use is the read that asks whether to offer it");
  assert.match(PAGE, /make\.addEventListener\("click", \(\) => \{\s+const mine = epoch;\s+run\(async \(\) => \{\s+say\("Making a picture\./, "the one send is inside the Generate button's click handler");
  const server = readFileSync(join(import.meta.dirname, "..", "src", "web", "server.ts"), "utf8");
  assert.match(server, /"img-src 'self'"/, "the preview is a canvas, so the image rule is unchanged");
});

test("a generated picture goes through the same crop as an upload, and Keep saves it the way an upload is saved", () => {
  assert.match(PAGE, /return cropSquare\(file\);/, "an upload is cropped by cropSquare");
  assert.match(PAGE, /const square = await cropSquare\(new Blob\(/, "so is a generated picture");
  assert.match(PAGE, /await on\.file\(picked\);/, "Keep calls the entry point's own file handler: the part 1 save");
});

// --- the whole thing, in a browser, against a stand-in for OpenRouter ---

type Fake = { base: string; server: Server; posts: () => number; seen: string[]; set: (o: { priced?: boolean; failNext?: boolean; delayMs?: number }) => void };
async function fakeOpenRouter(picture: Buffer): Promise<Fake> {
  let posts = 0;
  const seen: string[] = [];
  const mode = { priced: true, failNext: false, delayMs: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      const send = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "POST" && req.url === "/images") {
        posts++;
        const prompt = JSON.parse(Buffer.concat(chunks).toString("utf8")).prompt as string;
        seen.push(`prompt ${prompt}`);
        setTimeout(() => {
          if (mode.failNext) {
            mode.failNext = false;
            send(500, { error: { message: `upstream broke (${req.headers.authorization})` } });
          } else send(200, { data: [{ b64_json: picture.toString("base64"), media_type: "image/png" }] });
        }, mode.delayMs);
      } else if (req.url === `/images/models/${PICTURE_IMAGE_MODEL}/endpoints`) {
        send(200, { endpoints: [{ pricing: mode.priced ? [{ billable: "output_image", unit: "image", cost_usd: 0.007 }] : [{ billable: "output_image", unit: "token", cost_usd: 0.0000016 }] }] });
      } else send(404, { error: { message: "not here" } });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, posts: () => posts, seen, set: (o) => Object.assign(mode, o) };
}

async function startApp(dir: string, openRouterUrl: string): Promise<{ app: ChildProcess; base: string }> {
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: openRouterUrl },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const base = await new Promise<string>((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  return { app, base };
}

const until = async (what: string, check: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test("with no OpenRouter key, neither the New bot dialog nor the panel offers Generate with AI, and OpenRouter is never called", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const fake = await fakeOpenRouter(png(600, 300));
  const dir = mkdtempSync(join(tmpdir(), "deorbital-gen-nokey-"));
  const seed = openDb(join(dir, "app.db"));
  const vault = createVault(seed, loadMasterKey(join(dir, "vault.key")));
  vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const router = vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
  vault.clearSecret(LOCAL_OWNER, router.id);
  seed.close();
  const { app, base } = await startApp(dir, fake.base);
  try {
    const providerId = ((await (await fetch(`${base}/api/providers`)).json()) as { id: string; kind: string }[]).find((p) => p.kind === "claude_cli")!.id;
    await fetch(`${base}/api/bots`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Scout", instructions: "", providerId, model: "sonnet", tools: [] }) });
    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(base);
      await page.locator("#bots .bot-open").first().click();

      const asked = () => page.waitForResponse((r) => r.url().endsWith("/api/picture-generator"));
      await Promise.all([asked(), page.locator("#panel-face").click()]);
      assert.equal(await page.locator("#panel-title").textContent(), "Picture");
      assert.equal(await page.locator("#panel-picture button", { hasText: "Generate with AI" }).count(), 1);
      assert.equal(await page.locator("#panel-picture button", { hasText: "Generate with AI" }).isVisible(), false, "hidden in the panel, not a dead button");
      assert.equal(await page.locator("#panel-picture .pick-gen").isVisible(), false);

      await page.locator("#panel-close").click();
      await page.locator("#new").click();
      const [answer] = await Promise.all([asked(), page.locator("#bot-face").click()]);
      assert.deepEqual(await answer.json(), { available: false });
      assert.equal(await page.locator("#bot-picture").isVisible(), true);
      assert.equal(await page.locator("#bot-picture button", { hasText: "Generate with AI" }).isVisible(), false, "hidden in the New bot dialog too");
      assert.equal(await page.locator('#bot-picture button', { hasText: "Upload a picture" }).isVisible(), true, "the other ways are still there");
      assert.deepEqual(fake.seen, [], "OpenRouter was not called at all");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with a key, Generate with AI shows a prefilled prompt and a cost only when listed, one click is one call, Try again is a click, a failure changes nothing, and Keep saves a 256 px square", { skip: browserMissing(), timeout: 180_000 }, async () => {
  const original = png(600, 300);
  const fake = await fakeOpenRouter(original);
  fake.set({ priced: false });
  const dir = mkdtempSync(join(tmpdir(), "deorbital-gen-key-"));
  const seed = openDb(join(dir, "app.db"));
  const vault = createVault(seed, loadMasterKey(join(dir, "vault.key")));
  vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
  seed.close();
  const { app, base } = await startApp(dir, fake.base);
  try {
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
    };
    const json = (r: { bytes: Buffer }) => JSON.parse(r.bytes.toString("utf8")) as any;
    const providerId = (json(await call("GET", "/api/providers")) as { id: string; kind: string }[]).find((p) => p.kind === "claude_cli")!.id;
    const scout = json(await call("POST", "/api/bots", { name: "Scout", description: "Finds good coffee.", instructions: "", providerId, model: "sonnet", tools: [] })).id as string;
    const botNow = async (id: string) => json(await call("GET", `/api/bots/${id}`));

    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(base);
      await page.locator("#bots .bot-open").first().click();
      const row = page.locator("#bots .bot-row").filter({ hasText: "Scout" });

      // The panel. OpenRouter lists no price per picture yet, so there is no number.
      const asked = () => page.waitForResponse((r) => r.url().endsWith("/api/picture-generator"));
      await Promise.all([asked(), page.locator("#panel-face").click()]);
      const open = page.locator("#panel-picture button", { hasText: "Generate with AI" });
      await open.waitFor({ state: "visible" });
      assert.equal(await page.locator("#panel-picture .pick-gen").isVisible(), false, "the box is closed until asked for");
      await open.click();
      assert.equal(await page.locator("#panel-pic-prompt").inputValue(), 'A simple, friendly picture for a bot called "Scout". Finds good coffee.', "prefilled from the name and description");
      assert.match((await page.locator("#panel-picture .pick-note").first().textContent())!, new RegExp(`OpenRouter.*${PICTURE_IMAGE_MODEL}`));
      assert.equal(await page.locator("#panel-picture .pick-gen .pick-note:visible").count(), 1, "no price listed, so no cost line");
      assert.equal(await page.locator("#panel-picture .pick-gen").evaluate((n) => /\$/.test(n.textContent ?? "")), false, "and no dollar figure anywhere");

      // Price listed now: it shows the next time the page asks.
      fake.set({ priced: true });
      await page.locator("#panel-back").click();
      await Promise.all([asked(), page.locator("#panel-face").click()]);
      await page.locator("#panel-picture button", { hasText: "Generate with AI" }).click();
      await page.locator("#panel-picture .pick-note", { hasText: "About $0.007 per picture" }).waitFor({ state: "visible" });
      assert.equal(fake.posts(), 0, "looking at the box costs nothing");

      // One double click is one call. The preview shows, with Keep and Try again.
      fake.set({ delayMs: 400 });
      const make = page.locator("#panel-pic-gen button", { hasText: /^Generate$/ });
      await make.dblclick();
      await page.locator("#panel-picture .pick-preview canvas.avatar").waitFor({ state: "visible" });
      assert.equal(fake.posts(), 1, "a double click made one call");
      assert.equal(await page.locator("#panel-pic-gen button", { hasText: "Keep" }).isVisible(), true);
      assert.equal(await page.locator("#panel-pic-gen button", { hasText: "Try again" }).isVisible(), true);
      assert.equal((await botNow(scout)).picture, null, "nothing is kept yet");
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(fake.posts(), 1, "and nothing tries again by itself");

      // Try again is a click, and one call. A failure is said, keeps the earlier preview and changes nothing.
      await page.locator("#panel-pic-gen button", { hasText: "Try again" }).click();
      await until("the second call", () => fake.posts() === 2);
      await until("Try again to be usable again", async () => await page.locator("#panel-pic-gen button", { hasText: "Try again" }).isEnabled());
      fake.set({ failNext: true });
      await page.locator("#panel-pic-gen button", { hasText: "Try again" }).click();
      await page.locator("#panel-picture .pick-status.error").waitFor({ state: "visible" });
      const said = (await page.locator("#panel-picture .pick-status").textContent())!;
      assert.match(said, /OpenRouter answered 500/);
      assert.ok(!said.includes(KEY), "the error does not carry the key");
      assert.match(said, /\[key hidden\]/, "where the provider echoed it back, it is hidden");
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(fake.posts(), 3, "the failed call was not retried");
      assert.equal((await botNow(scout)).picture, null, "and the bot's picture did not change");

      // Keep saves it through the same PUT an upload uses: a 256 px square, not what OpenRouter sent.
      await page.locator("#panel-pic-gen button", { hasText: "Keep" }).click();
      await until("the picture", async () => (await botNow(scout)).picture?.kind === "upload");
      const view = (await botNow(scout)).picture as { url: string };
      const served = await call("GET", view.url);
      assert.equal(served.status, 200);
      assert.ok(!served.bytes.equals(original), "the provider's bytes are not what is served");
      checkPicture(served.bytes);
      const size = await page.evaluate(async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        return [bitmap.width, bitmap.height];
      }, view.url);
      assert.deepEqual(size, [256, 256]);
      await until("the sidebar row to show it", async () => (await row.locator("svg.avatar image.pic").count()) === 1);
      assert.equal(await page.locator("#panel-picture .pick-gen").isVisible(), false, "the box closes after Keep");
      assert.equal(await page.locator("#panel-picture button", { hasText: "Remove picture" }).isEnabled(), true);

      // The New bot dialog: the prompt comes from the name typed so far, and Keep holds the picture until the bot is made.
      await page.locator("#panel-close").click();
      await page.locator("#new").click();
      await page.locator("#bot-name").fill("Atlas");
      await Promise.all([asked(), page.locator("#bot-face").click()]);
      await page.locator("#bot-picture button", { hasText: "Generate with AI" }).click();
      assert.equal(await page.locator("#bot-pic-prompt").inputValue(), 'A simple, friendly picture for a bot called "Atlas".', "the dialog has no description to add");
      await page.locator("#bot-pic-prompt").fill("A tiny blue satellite, flat colors");
      await page.locator("#bot-pic-gen button", { hasText: /^Generate$/ }).click();
      await page.locator("#bot-picture .pick-preview canvas.avatar").waitFor({ state: "visible" });
      assert.equal(fake.posts(), 4);
      assert.ok(fake.seen.includes("prompt A tiny blue satellite, flat colors"), "the edited prompt is the one sent");
      await page.locator("#bot-pic-gen button", { hasText: "Keep" }).click();
      await page.waitForFunction(() => document.querySelector("#bot-face canvas.avatar") !== null);
      await page.locator("#bot-model").fill("sonnet");
      await page.locator("#bot-submit").click();
      const listed = async () => ((json(await call("GET", "/api/bots")) as any[]).find((b) => b.name === "Atlas"));
      await until("Atlas and its picture", async () => (await listed())?.picture?.kind === "upload");
      const atlas = await listed();
      const atlasFile = await call("GET", atlas.picture.url);
      assert.equal(atlasFile.status, 200);
      checkPicture(atlasFile.bytes);
      assert.equal(fake.posts(), 4, "making the bot did not call OpenRouter again");

      // A new dialog starts closed and empty: an earlier prompt and preview do not carry over.
      await page.locator("#new").click();
      await page.locator("#bot-face").click();
      assert.equal(await page.locator("#bot-picture .pick-gen").isVisible(), false);
      assert.equal(await page.locator("#bot-picture .pick-preview canvas").count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    fake.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
