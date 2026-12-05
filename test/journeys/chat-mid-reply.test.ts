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

/** `work`, or `fallback` once `ms` has passed, so one slow probe cannot run past a deadline. */
const within = <T>(ms: number, work: Promise<T>, fallback: T): Promise<T> =>
  Promise.race([work.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), Math.max(0, ms)))]);

/**
 * While a reply is held mid-stream, `click` opens `place`. Within 5 s it must show beside the chat: in an allowed new tab,
 * or in a visible frame with content and a visible Back to chat. After the person comes back, the reply is whole and shown once.
 */
async function opensBesideReply(win: Window, world: World, place: string, path: RegExp, click: () => Promise<void>): Promise<void> {
  const { page } = win;
  const back = page.getByRole("button", { name: /back to chat/i });
  const inPage = async (deadline: number): Promise<boolean> => {
    const left = () => deadline - Date.now();
    for (const frame of page.frames()) {
      if (frame === page.mainFrame() || !path.test(frame.url())) continue;
      const element = await within(left(), frame.frameElement(), null);
      const box = element && (await within(left(), element.isVisible(), false)) ? await within(left(), element.boundingBox(), null) : null;
      const text = await within(left(), frame.evaluate(() => document.body?.innerText ?? ""), "");
      const visible = box && box.width > 100 && box.height > 100 && text.trim() !== "" && (await back.isVisible());
      if (visible && left() > 0) return true;
    }
    return false;
  };
  const repliesBefore = await startReply(win, world, await world.bot(`${place} reader`));
  await click();
  const toast = page.locator("#toast");
  let said = "nothing";
  let how: "tab" | "in page" | undefined;
  for (const deadline = Date.now() + 5000; !how && Date.now() < deadline; ) {
    if (win.opened.some((p) => !p.isClosed() && path.test(p.url()))) how = "tab";
    else if (await inPage(deadline)) how = "in page";
    else {
      if (await toast.isVisible()) said = await within(deadline - Date.now(), toast.innerText(), said);
      await page.waitForTimeout(100);
    }
  }
  assert.ok(how, `${place} did not open. The page said: "${said}". The window refused: ${win.refused.join(", ") || "nothing"}`);
  for (const p of win.opened) await p.close();

  world.provider.release();
  if (how === "in page") await back.click();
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
