import type { Button, Direction, WindowInfo } from "../src/devices/actions.ts";

/** The key chord that stops the client on every platform. */
export const STOP_KEY_NAME = "Ctrl+Alt+Shift+Esc";
/** The platform names a laptop gives the server, in its pairing claim and its hello. */
export const LINUX_PLATFORM = "Linux X11";
export const HYPRLAND_PLATFORM = "Linux Hyprland";

/** Whether this process runs inside a Hyprland session, which sets `HYPRLAND_INSTANCE_SIGNATURE` for everything it starts. */
export const isHyprland = (env: NodeJS.ProcessEnv): boolean => Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);
export const WINDOWS_PLATFORM = "Windows";

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
export type Rect = Point & Size;
/** A top-level window, as the platform numbers it. */
export type WindowId = number & { readonly __brand: "WindowId" };

/**
 * One platform's desktop, as `desktop.ts` and `main.ts` use it. Points and rectangles are physical screen pixels of the
 * captured area, origin at its top left. Each input method resolves only once the input was sent, and rejects with an
 * Error whose message is the refusal the server shows (the lock screen, an administrator window) when the platform
 * would drop it. Each rejects with `signal.reason` when `signal` aborts.
 */
export type Backend = {
  /** The platform the hello names: `LINUX_PLATFORM`, `HYPRLAND_PLATFORM` or `WINDOWS_PLATFORM`. */
  platform: string;
  /** The captured area, fixed for the session. `resized` says when the screen no longer matches it. */
  screen: Size;
  /** The display scale, 1.5 at 150%, on a platform that has one. */
  scale?: number;
  /**
   * The visible top-level windows whose title, class or program name contains one of `rules`, ignoring case, and
   * where they are. Never the banner. Rejects when it cannot tell, so a failed search never passes as "none".
   */
  privateWindows(rules: string[], signal: AbortSignal): Promise<Map<WindowId, Rect>>;
  /** The top-level window typed keys go to now, or undefined when they go nowhere. */
  keyboardTarget(signal: AbortSignal): Promise<WindowId | undefined>;
  /** The visible top-level window on top at a screen point, never the banner, or undefined over the bare desktop. */
  windowAt(at: Point, signal: AbortSignal): Promise<WindowId | undefined>;
  /** A top-level window's title, class and program. Missing ones are empty. */
  describe(window: WindowId, signal: AbortSignal): Promise<WindowInfo>;
  /** The whole screen as a JPEG of `size`, with each of `blank` painted black before scaling. */
  capture(size: Size, blank: Rect[], signal: AbortSignal): Promise<Buffer>;
  click(at: Point, button: Button, count: 1 | 2, signal: AbortSignal): Promise<void>;
  move(at: Point, signal: AbortSignal): Promise<void>;
  scroll(at: Point, direction: Direction, amount: number, signal: AbortSignal): Promise<void>;
  /**
   * Types text, secrets included, so it must never reach a command line another program can list. Rejects with
   * `KEYBOARD_MOVED` once the keyboard is on another window than when typing began, before any more text goes there.
   */
  type(text: string, signal: AbortSignal): Promise<void>;
  /** Key names joined by `+`, as X11 names them: `ctrl+s`, `Return`, `Page_Down`. */
  key(keys: string, signal: AbortSignal): Promise<void>;
  /** Lets go of every key and button an aborted input method left down. */
  releaseHeld(): Promise<void>;
  /** The screen's size now, when it is no longer `screen`. */
  resized(): Promise<Size | undefined>;
  /** Calls `onPress` on each Ctrl+Alt+Shift+Esc. Rejects when another program holds that key. */
  grabStopKey(onPress: () => void): Promise<void>;
  /** Shows the remote-control banner, on top and letting clicks through, until `close`. */
  showBanner(text: string): Promise<void>;
  /** Resolves, with a sentence for the owner, when the display or helper is gone. */
  lost: Promise<string>;
  /** Closes the session. The banner goes and the stop key is let go. */
  close(): void;
};
