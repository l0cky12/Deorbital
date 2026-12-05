import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright";
import { browserMissing, launchChromium } from "../browser.ts";
import { handedOut, putUpDesktopWalls } from "./desktop-window.ts";

// test/journeys/desktop-window.ts copies the desktop window's rules. The first tests fail when the Rust side changes one of
// them; update the stand-in, then these. The rest check the stand-in itself keeps each rule.

const ROOT = join(import.meta.dirname, "../..");
const main = readFileSync(join(ROOT, "desktop/src/main.rs"), "utf8");
const open = readFileSync(join(ROOT, "desktop/src/open.rs"), "utf8");
const STAND_IN = "update test/journeys/desktop-window.ts to match";

test("the desktop window still opens no second window", () => {
  assert.match(main, /\.on_new_window\(\|_, _\| NewWindowResponse::Deny\)/, STAND_IN);
});

test("the desktop window still stays on the app's origin, and refuses every other page", () => {
  assert.match(main, /let ok = address::same_origin\(url, &allowed\);\n(?:.*\n){1,8}?\s+ok\n\s+\}\)/, STAND_IN);
});

test("an open request still goes to open::target and never shows a page", () => {
  assert.match(main, /if url\.scheme\(\) == open::SCHEME \{\n\s+match open::target\(url\) \{\n\s+Some\(target\) => open::open\(&target\),[\s\S]*?\n\s+return false;\n\s+\}/, STAND_IN);
  assert.match(main, /\.initialization_script\(open::PAGE_SCRIPT\)/, STAND_IN);
  assert.ok(open.includes(`pub const SCHEME: &str = "deorbital-open";`), STAND_IN);
  assert.ok(
    open.includes(`pub const PAGE_SCRIPT: &str = "window.deorbitalOpenExternal = function (url) { location.href = 'deorbital-open:' + encodeURIComponent(String(url)); };";`),
    STAND_IN,
  );
});

test("the window still hands the person's browser only https addresses with a host and no user name or password", () => {
  assert.match(
    open,
    /let ok = url\.scheme\(\) == "https"\n\s+&& url\.host_str\(\)\.is_some_and\(\|h\| !h\.is_empty\(\)\)\n\s+&& url\.username\(\)\.is_empty\(\)\n\s+&& url\.password\(\)\.is_none\(\);/,
    STAND_IN,
  );
  for (const [address, ok] of [
    ["https://accounts.google.com/o/oauth2/auth?x=1", true],
    ["http://127.0.0.1:9/authorize", false],
    ["https://user:pw@example.com/", false],
    ["https://user@example.com/", false],
    ["file:///etc/passwd", false],
    ["not an address", false],
  ] as const) {
    assert.equal(handedOut(address), ok, address);
  }
});

describe("the stand-in keeps the walls", { skip: browserMissing(), timeout: 60_000 }, () => {
  let app: Server;
  let elsewhere: Server;
  let base = "";
  let other = "";
  let browser: Browser;

  before(async () => {
    const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
    elsewhere = createServer((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<p>elsewhere</p>"));
    other = await listen(elsewhere);
    app = createServer((req, res) => {
      if (req.url === "/away") return void res.writeHead(302, { location: `${other}/landing` }).end();
      if (req.url === "/hop") return void res.writeHead(302, { location: "/landed" }).end();
      if (req.url === "/hop-away") return void res.writeHead(302, { location: "/away" }).end();
      const page = `<p id="where">${req.url}</p><a id="away" href="/away">away</a><a id="hop" href="/hop">hop</a><a id="hop-away" href="/hop-away">hop away</a><a id="leave" href="${other}/direct">leave</a><a id="blank" href="/new" target="_blank">new</a>`;
      res.writeHead(200, { "Content-Type": "text/html" }).end(page);
    });
    base = await listen(app);
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    for (const s of [app, elsewhere]) s?.closeAllConnections();
    await Promise.all([app, elsewhere].map((s) => new Promise<void>((r) => (s ? s.close(() => r()) : r()))));
  });

  const desktop = async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const walls = await putUpDesktopWalls(context, page, base);
    await page.goto(base + "/");
    return { context, page, walls };
  };

  test("a link to another origin is refused, and the page stays", async () => {
    const { context, page, walls } = await desktop();
    await page.locator("#leave").click();
    await page.waitForTimeout(500);
    assert.equal(await page.locator("#where").textContent(), "/");
    assert.deepEqual(walls.refused, [`a page on ${other}`]);
    assert.deepEqual(walls.escaped, []);
    await context.close();
  });

  for (const [link, hops] of [["#away", "one redirect"], ["#hop-away", "two redirects"]] as const) {
    test(`a same-origin link that reaches another origin through ${hops} is recorded as escaped`, async () => {
      const { context, page, walls } = await desktop();
      await page.locator(link).click();
      await page.waitForURL(`${other}/**`);
      assert.deepEqual(walls.escaped, [`a page on ${other}, reached through a redirect`]);
      await context.close();
    });
  }

  test("a same-origin redirect is followed", async () => {
    const { context, page, walls } = await desktop();
    await page.locator("#hop").click();
    await page.locator("#where", { hasText: "/landed" }).waitFor();
    assert.deepEqual(walls.refused, []);
    assert.deepEqual(walls.escaped, []);
    await context.close();
  });

  test("a target=_blank link opens no window", async () => {
    const { context, page, walls } = await desktop();
    await page.locator("#blank").click();
    await page.waitForTimeout(500);
    assert.equal(context.pages().length, 1);
    assert.ok(walls.refused.some((r) => r.startsWith("a new window")), walls.refused.join(", "));
    await context.close();
  });

  test("window.open gives nothing, and only an https address reaches the person's browser", async () => {
    const { context, page, walls } = await desktop();
    assert.equal(await page.evaluate(() => window.open("/x") === null), true);
    await page.evaluate(() => {
      const w = window as unknown as { deorbitalOpenExternal: (u: string) => void };
      w.deorbitalOpenExternal("http://127.0.0.1:9/authorize");
      w.deorbitalOpenExternal("https://accounts.example/authorize");
    });
    await page.waitForTimeout(200);
    assert.deepEqual(walls.openedOutside, ["https://accounts.example/authorize"]);
    assert.deepEqual(walls.refused, ["handing http://127.0.0.1:9/authorize to the person's browser"]);
    await context.close();
  });
});
