import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "node:test";
import type { Page } from "playwright";
import { CLIENT_ID, startOAuthFixture } from "../fixtures/mcp-oauth-server.ts";
import { journey, useWorld } from "./world.ts";

// A person adds a connector that needs a sign-in, signs in, and sees it connected (#411). In a browser the sign-in opens in
// a tab; the desktop window cannot go to another site, so the page must hand the sign-in to the person's own browser and
// wait, never sit on "Connecting…". The window hands out only https addresses, so the sign-in page is on https, as
// Google's is: a front door with a throwaway certificate that sends the browser on to the fixture's /authorize.

async function httpsSignInPage(): Promise<{ url: string; sendTo: (authorize: string) => void; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-journey-cert-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let authorize = "";
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    res.writeHead(302, { location: authorize + new URL(req.url ?? "/", "https://x").search }).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/authorize`,
    sendTo: (to) => (authorize = to),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("journeys: connecting an app", { timeout: 300_000 }, () => {
  const world = useWorld();

  journey(world, "the person adds a connector that needs a sign-in, signs in, and sees it connected", async (win, w) => {
    const front = await httpsSignInPage();
    const oauth = await startOAuthFixture({ authorizationEndpoint: front.url });
    front.sendTo(`${oauth.base}/authorize`);
    try {
      const { page } = win;
      await page.goto(w.base + "/marketplace");
      await page.locator(".item").first().waitFor();
      await page.getByRole("button", { name: "Add custom" }).click();
      await page.locator("#c-name").fill(`fixture-${win.kind}`);
      await page.locator("#c-url").fill(oauth.url);
      await page.locator("#c-client").fill(CLIENT_ID);
      const tab = win.kind === "browser" ? win.context.waitForEvent("page", { timeout: 10_000 }).catch(() => undefined) : undefined;
      await page.locator("#custom-add").click();

      let signIn: Page;
      if (win.kind === "desktop") {
        for (let i = 0; i < 100 && win.openedOutside.length === 0; i++) await page.waitForTimeout(100);
        const status = await page.locator("#custom-status").innerText();
        assert.ok(win.openedOutside.length > 0, `Nothing opened in the person's browser after 10 s. The page says "${status}". The window refused: ${win.refused.join(", ") || "nothing"}`);
        signIn = await win.ownBrowser();
        await signIn.goto(win.openedOutside[0]!);
      } else {
        signIn = (await tab) ?? page;
      }
      await signIn.waitForURL((u) => u.toString().startsWith(w.base), { timeout: 15_000 });
      if (signIn !== page) await signIn.close();
      await page.getByText("Connected", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 15_000 });
    } finally {
      await oauth.close();
      await front.close();
    }
  });
});
