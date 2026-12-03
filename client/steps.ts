import { ACTION_LIMITS, aimOf, allows, sameWindow, type ActionResult, type Aim, type AppRule, type LaptopAction, type LocateResult, type Screenshot, type Step, type Target, type WindowInfo } from "../src/devices/actions.ts";
import { readNeverCapture } from "./config.ts";

type Size = { width: number; height: number };

/**
 * What a laptop's platform code does. `desktop.ts` is the one for X11. Another platform implements the same and gets
 * the checks in `createSteps` unchanged.
 */
export type Platform = {
  readonly screen: Size;
  /** The screen's size now, when it is no longer `screen`. */
  resized(): Promise<Size | undefined>;
  /**
   * The top-level window an aim reaches: the one on top at the screenshot point, or the one with the keyboard. Null for
   * none. "private" when the platform's own never-capture matching, the one it blanks screenshots with, finds it.
   */
  windowAt(aim: Aim, signal: AbortSignal): Promise<Target | "private">;
  /**
   * Carries out one action and takes the screenshot after it, with every never-capture window blanked. A failure is an
   * `ok: false` result. Rejects only when `signal` aborts, because then nobody wants the result.
   */
  act(action: LaptopAction, signal: AbortSignal): Promise<{ ok: true; screenshot: Screenshot } | { ok: false; error: string }>;
};

export const PRIVATE_WINDOW = "that window is one the owner never shows to the bot";

/** True when a line of the owner's never-capture list is part of the window's title, class or program, ignoring case. */
export function neverShown(rules: readonly string[], w: WindowInfo): boolean {
  const fields = [w.title, w.class, w.program].map((f) => f.toLowerCase());
  return rules.some((rule) => fields.some((f) => f.includes(rule.toLowerCase())));
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Cut to the length the server accepts, so a page with a very long title cannot make every answer unreadable. */
function clip(s: string): string {
  return s.length <= ACTION_LIMITS.windowChars ? s : s.slice(0, ACTION_LIMITS.windowChars).replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * Carries out the server's steps on `platform`, with the checks every platform shares. A window on the owner's
 * never-capture list is never described to the server and never touched. An action whose window is not one of the
 * bot's allowed apps, or not the window the owner approved, is refused here, whatever the server decided. A secret's value is typed, and never printed or
 * sent back.
 */
export function createSteps(platform: Platform, home: string) {
  async function check(aim: Aim, signal: AbortSignal): Promise<{ target: Target } | { refused: string }> {
    let found: Target | "private";
    try {
      found = await platform.windowAt(aim, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      return { refused: messageOf(err) };
    }
    if (found === "private" || (found && neverShown(readNeverCapture(home), found))) return { refused: PRIVATE_WINDOW };
    return { target: found && { id: found.id, title: clip(found.title), class: clip(found.class), program: clip(found.program) } };
  }

  async function locate(aim: Aim, signal: AbortSignal): Promise<LocateResult> {
    const c = await check(aim, signal);
    return "refused" in c ? { ok: false, error: c.refused } : { ok: true, target: c.target };
  }

  async function act({ action, allowed, approved }: Extract<Step, { type: "act" }>, signal: AbortSignal): Promise<ActionResult> {
    const aim = aimOf(action);
    let target: Target = null;
    if (aim) {
      const c = await check(aim, signal);
      if ("refused" in c) return { ok: false, error: c.refused };
      target = c.target;
      if (!allows(allowed, target)) {
        const what = target ? `${target.program || target.class || "that window"} is` : "the bare desktop is";
        return { ok: false, error: `${what} not one of the apps this bot may use`, target };
      }
      if (!sameWindow(target, approved)) return { ok: false, error: "the window changed after the owner approved this action", target };
    }
    const done = await platform.act(action, signal);
    if (done.ok) return { ...done, target };
    return { ok: false, error: action.type === "type_secret" ? "the secret could not be typed" : done.error, target };
  }

  return {
    handle: (step: Step, signal: AbortSignal): Promise<ActionResult | LocateResult> =>
      step.type === "locate" ? locate(step.aim, signal) : act(step, signal),
  };
}

/** A step in words for the client's own log, with a secret's value left out. */
export function stepInWords(step: Step): string {
  if (step.type === "locate") return `Finding the window at ${JSON.stringify(step.aim)}`;
  const shown = step.action.type === "type_secret" ? { type: "type_secret", text: "(hidden)" } : step.action;
  return `Doing ${JSON.stringify(shown)}`;
}
