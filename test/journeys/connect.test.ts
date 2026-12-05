import assert from "node:assert/strict";
import { describe } from "node:test";
import type { Page } from "playwright";
import { CLIENT_ID, startOAuthFixture } from "../fixtures/mcp-oauth-server.ts";
import { journey, useWorld } from "./world.ts";

// A person adds a connector that needs a sign-in, signs in, and sees it connected (#411). In a browser the sign-in opens in
// a tab; the desktop window cannot go to another site, so the page must hand the sign-in to the person's own browser and
// wait, never sit on "Connecting…".

describe("journeys: connecting an app", { timeout: 300_000 }, () => {
  const world = useWorld();

  journey(world, "the person adds a connector that needs a sign-in, signs in, and sees it connected", async (win, w) => {
    const oauth = await startOAuthFixture();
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
        signIn = await (await w.browser.newContext()).newPage();
        await signIn.goto(win.openedOutside[0]!);
      } else {
        signIn = (await tab) ?? page;
      }
      await signIn.waitForURL((u) => u.toString().startsWith(w.base), { timeout: 15_000 });
      if (win.kind === "desktop") await signIn.context().close();
      else if (signIn !== page) await signIn.close();
      await page.getByText("Connected", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 15_000 });
    } finally {
      await oauth.close();
    }
  });
});
