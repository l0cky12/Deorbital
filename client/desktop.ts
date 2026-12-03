import { setTimeout as sleep } from "node:timers/promises";
import type { Aim, LaptopAction, Screenshot, Target } from "../src/devices/actions.ts";
import type { Backend, Point, Size } from "./backend.ts";
import { readNeverCapture } from "./config.ts";
import type { Platform } from "./steps.ts";

/** Screenshots are scaled down to fit this box, which keeps them small for the model. Research used 1280 by 800. */
export const MAX_SHOT = { width: 1280, height: 800 };
/** How long the screen gets to react to input before the screenshot that follows it. */
const SETTLE_MS = 150;
const RELEASE_AFTER_MS = 50;
/** Why a keyboard action is refused while a grab holds the keyboard, as an open window-manager menu does. */
export const KEYBOARD_HELD = "another program holds the keyboard, such as an open menu, so keys would not reach the window";

/** The screenshot size for a screen: the screen scaled down, never up, to fit `MAX_SHOT`. */
export function shotSize(screen: Size): Size {
  const scale = Math.min(1, MAX_SHOT.width / screen.width, MAX_SHOT.height / screen.height);
  return { width: Math.max(1, Math.round(screen.width * scale)), height: Math.max(1, Math.round(screen.height * scale)) };
}

/**
 * The screen, as the bot sees and drives it: actions in screenshot pixels, carried out by `backend`, which is one
 * platform's way to capture the screen and send input. `createSteps` puts the shared checks on top.
 */
export function createDesktop(backend: Backend, opts: { home: string }) {
  const screen = backend.screen;
  const shot = shotSize(screen);

  /** Screenshot pixel to screen pixel: the screen pixel under the middle of the screenshot pixel. */
  function toScreen(px: number, py: number): Point {
    if (px >= shot.width || py >= shot.height) throw new Error(`(${px}, ${py}) is outside the screenshot, which is ${shot.width} by ${shot.height}`);
    return {
      x: Math.min(screen.width - 1, Math.floor(((px + 0.5) * screen.width) / shot.width)),
      y: Math.min(screen.height - 1, Math.floor(((py + 0.5) * screen.height) / shot.height)),
    };
  }

  /** The visible top-level windows on the owner's never-capture list, and where they are. */
  const privateWindows = (signal: AbortSignal) => backend.privateWindows(readNeverCapture(opts.home), signal);

  /** The whole screen as a JPEG scaled to `shot`, with every never-capture window painted black. */
  async function screenshot(signal: AbortSignal): Promise<Screenshot> {
    const data = await backend.capture(shot, [...(await privateWindows(signal)).values()], signal);
    return { mime: "image/jpeg", data: data.toString("base64"), width: shot.width, height: shot.height };
  }

  async function carryOut(action: LaptopAction, signal: AbortSignal): Promise<void> {
    switch (action.type) {
      case "screenshot":
        return;
      case "wait":
        return void (await sleep(action.ms, undefined, { signal }));
      case "click":
        await backend.click(toScreen(action.x, action.y), action.button ?? "left", 1, signal);
        break;
      case "double_click":
        await backend.click(toScreen(action.x, action.y), "left", 2, signal);
        break;
      case "move":
        await backend.move(toScreen(action.x, action.y), signal);
        break;
      case "scroll":
        await backend.scroll(toScreen(action.x, action.y), action.direction, action.amount, signal);
        break;
      case "type":
      case "type_secret":
        await backend.type(action.text, signal);
        break;
      case "key":
        await backend.key(action.keys, signal);
        break;
    }
    await sleep(SETTLE_MS, undefined, { signal });
  }

  const desktop = {
    screen,
    shot,
    /** The screen's size now, when it is no longer the size this desktop maps screenshots to. */
    resized: (): Promise<Size | undefined> => backend.resized(),
    async windowAt(aim: Aim, signal: AbortSignal): Promise<Target | "private"> {
      const top = aim === "keyboard" ? await backend.keyboardTarget(signal) : await backend.windowAt(toScreen(aim.x, aim.y), signal);
      if (top === undefined) return null;
      return (await privateWindows(signal)).has(top) ? "private" : backend.describe(top, signal);
    },
    /** Rejects only once every key and button a stopped action held down is let go. */
    async act(action: LaptopAction, signal: AbortSignal) {
      try {
        await carryOut(action, signal);
        return { ok: true as const, screenshot: await screenshot(signal) };
      } catch (err) {
        if (!signal.aborted) return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
        await sleep(RELEASE_AFTER_MS); // the input program has exited; let the server take what it sent before it died
        await backend.releaseHeld();
        throw signal.reason;
      }
    },
  };
  return desktop satisfies Platform;
}

export type Desktop = ReturnType<typeof createDesktop>;
