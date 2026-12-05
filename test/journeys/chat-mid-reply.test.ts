import assert from "node:assert/strict";
import { describe } from "node:test";
import type { Page } from "playwright";
import { journey, REPLY, useWorld, type Window, type World } from "./world.ts";

// A person sends a message, and while the bot is still writing, opens another part of the app. The reply keeps going
// and is there, whole and once, when they come back. Leaving the chat page would stop the bot (#410), and the desktop
// window opens no second window, so the other part has to open beside the chat.

const composerFree = (page: Page) => page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);

async function startReply(win: Window, world: World, botId: string): Promise<number> {
  const { page } = win;
  await page.goto(`${world.base}/?bot=${botId}`);
  await composerFree(page);
  const replies = await page.locator(".msg.assistant").count();
  const seen = world.provider.calls();
  await page.locator("#input").fill("Tell me the satellite story.");
  await page.locator("#send").click();
  await world.provider.calledAfter(seen);
  await page.locator("#stop").waitFor();
  return replies;
}

/** Waits up to 5 s for `open()` to see the place open, and fails with what the page said instead. */
async function expectOpened(win: Window, place: string, open: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !open(); i++) await win.page.waitForTimeout(100);
  const toast = win.page.locator("#toast");
  const said = (await toast.isVisible()) ? await toast.innerText() : "nothing";
  assert.ok(open(), `${place} did not open. The page said: ${said}. The window refused: ${win.refused.join(", ") || "nothing"}`);
}

async function comeBackToWholeReply(win: Window, world: World, repliesBefore: number): Promise<void> {
  const { page } = win;
  world.provider.release();
  const back = page.getByRole("button", { name: /back to chat/i });
  if (await back.isVisible()) await back.click();
  await page.locator("#stop").waitFor({ state: "hidden" });
  await composerFree(page);
  assert.equal(await page.locator(".msg.assistant .body").last().textContent(), REPLY.first + REPLY.second, "the reply is whole");
  assert.equal(await page.locator(".msg.assistant").count(), repliesBefore + 1, "and shows once");
  assert.match(page.url(), /\/\?bot=/, "the chat page never left");
}

describe("journeys: the chat while a bot replies", { timeout: 300_000 }, () => {
  const world = useWorld();

  journey(world, "while a bot replies, the person opens the Marketplace and comes back to the whole reply", async (win, w) => {
    const repliesBefore = await startReply(win, w, await w.bot("Market reader"));
    const popups: Page[] = [];
    win.page.on("popup", (p) => popups.push(p));
    await win.page.getByRole("link", { name: "Marketplace" }).click();
    await expectOpened(win, "The Marketplace", () => popups.some((p) => !p.isClosed()) || win.page.frames().some((f) => /\/marketplace/.test(f.url())));
    for (const p of popups) await p.close();
    await comeBackToWholeReply(win, w, repliesBefore);
  });

  journey(
    world,
    "while a bot replies, the person opens Settings and comes back to the whole reply",
    async (win, w) => {
      const repliesBefore = await startReply(win, w, await w.bot("Settings reader"));
      const popups: Page[] = [];
      win.page.on("popup", (p) => popups.push(p));
      await win.page.locator('a[href^="/settings"]').first().click();
      await expectOpened(win, "Settings", () => popups.some((p) => !p.isClosed()) || win.page.frames().some((f) => /\/settings/.test(f.url())));
      for (const p of popups) await p.close();
      await comeBackToWholeReply(win, w, repliesBefore);
    },
    { todo: { desktop: "the desktop window cannot open Settings mid-reply; fixed in its own PR" } },
  );
});
