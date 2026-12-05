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

/**
 * While a reply is held mid-stream, `click` opens `place`. It must open beside the chat, in a frame or an allowed new window,
 * within 5 s, and the reply must be whole, and shown once, after the person comes back.
 */
async function opensBesideReply(win: Window, world: World, place: string, path: RegExp, click: () => Promise<void>): Promise<void> {
  const { page } = win;
  const repliesBefore = await startReply(win, world, await world.bot(`${place} reader`));
  await click();
  const open = () => win.opened.some((p) => !p.isClosed() && path.test(p.url())) || page.frames().some((f) => path.test(f.url()));
  const toast = page.locator("#toast");
  let said = "nothing";
  for (let i = 0; i < 50 && !open(); i++) {
    if (await toast.isVisible()) said = await toast.innerText();
    await page.waitForTimeout(100);
  }
  assert.ok(open(), `${place} did not open. The page said: "${said}". The window refused: ${win.refused.join(", ") || "nothing"}`);
  for (const p of win.opened) await p.close();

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

  journey(world, "while a bot replies, the person opens the Marketplace and comes back to the whole reply", (win, w) =>
    opensBesideReply(win, w, "The Marketplace", /\/marketplace/, () => win.page.getByRole("link", { name: "Marketplace" }).click()),
  );

  journey(
    world,
    "while a bot replies, the person opens Settings and comes back to the whole reply",
    (win, w) => opensBesideReply(win, w, "Settings", /\/settings/, () => win.page.locator('a[href^="/settings"]').first().click()),
    { todo: { desktop: "the desktop window cannot open Settings mid-reply; fixed in its own PR" } },
  );
});
