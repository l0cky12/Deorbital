import assert from "node:assert/strict";
import { describe } from "node:test";
import type { Page } from "playwright";
import { journey, REPLY, useWorld, type Window, type World } from "./world.ts";

// A person sends a message, and while the bot is still writing, opens another part of the app in the same window. Leaving
// the chat page does not stop the bot (#422): the reply finishes while they are away, and when they come back it is there,
// whole and once. The desktop window opens no second window, so this is the one path there and in a browser.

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
  await page.locator(".msg.live").waitFor();
  return replies;
}

/**
 * While a reply is held mid-stream, `click` opens `place` in this window within 5 s. The reply is let go while the person
 * is there. Back on the chat, the reply is whole and shown once, and the box takes the next message.
 */
async function leavesAndComesBack(win: Window, world: World, place: string, path: RegExp, click: () => Promise<void>): Promise<void> {
  const { page } = win;
  const repliesBefore = await startReply(win, world, await world.bot(`${place} reader`));
  await click();
  await page.waitForURL(path, { timeout: 5000 });
  assert.notEqual((await page.locator("body").innerText()).trim(), "", `${place} shows`);
  assert.deepEqual([win.opened.length, win.refused], [0, []], `${place} opened in this window, with nothing refused`);

  world.provider.release();
  await page.goBack();
  await page.waitForURL(/\/\?bot=/);
  await page.waitForFunction((before) => document.querySelectorAll(".msg.live").length === 0 && document.querySelectorAll(".msg.assistant").length === before + 1, repliesBefore);
  await composerFree(page);
  assert.equal(await page.locator(".msg.assistant .body").last().textContent(), REPLY.first + REPLY.second, "the reply is whole");
  assert.equal(await page.locator(".msg.assistant").count(), repliesBefore + 1, "and shows once");
}

describe("journeys: the chat while a bot replies", { timeout: 300_000 }, () => {
  const world = useWorld();

  journey(world, "while a bot replies, the person opens the Marketplace and comes back to the whole reply", (win, w) =>
    leavesAndComesBack(win, w, "The Marketplace", /\/marketplace/, () => win.page.getByRole("link", { name: "Marketplace" }).click()),
  );

  journey(world, "while a bot replies, the person opens Settings and comes back to the whole reply", (win, w) =>
    leavesAndComesBack(win, w, "Settings", /\/settings/, () => win.page.locator('a[href^="/settings"]').first().click()),
  );
});
