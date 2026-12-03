import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WindowInfo } from "../src/devices/actions.ts";
import { WINDOWS_PLATFORM, type Backend, type Rect, type Size, type WindowId } from "./backend.ts";

/** Pause between typed characters, as on Linux. */
const TYPE_DELAY_MS = 12;
/** Pause between wheel steps, as on Linux. */
const WHEEL_DELAY_MS = 30;
/** Compiling the helper's C# takes a few seconds on a slow laptop, and the first run after boot is slower. */
const START_TIMEOUT_MS = 60_000;

const HELPER = fileURLToPath(new URL("./windows-helper.ps1", import.meta.url));

/** Windows PowerShell 5.1, which every Windows 10 and 11 has. */
export const powershellPath = (env: NodeJS.ProcessEnv): string => join(env.SystemRoot ?? env.windir ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

// ---- key names --------------------------------------------------------------------------------------------------

const VK = { shift: 0x10, ctrl: 0x11, alt: 0x12, win: 0x5b, return: 0x0d, tab: 0x09 } as const;

/** Keys by lower-cased X11 name. Names the server sends as `ctrl+s`, `Return`, `Page_Down`, `F5`, `minus`, `super`. */
const NAMED: Record<string, number> = {
  ctrl: VK.ctrl, control: VK.ctrl, control_l: VK.ctrl, control_r: VK.ctrl,
  alt: VK.alt, alt_l: VK.alt, alt_r: VK.alt,
  shift: VK.shift, shift_l: VK.shift, shift_r: VK.shift,
  super: VK.win, super_l: VK.win, super_r: VK.win, win: VK.win, windows: VK.win, meta: VK.win, meta_l: VK.win, meta_r: VK.win,
  return: VK.return, enter: VK.return, kp_enter: VK.return, tab: VK.tab, iso_left_tab: VK.tab,
  escape: 0x1b, esc: 0x1b, backspace: 0x08, delete: 0x2e, insert: 0x2d, home: 0x24, end: 0x23,
  page_up: 0x21, prior: 0x21, page_down: 0x22, next: 0x22,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  space: 0x20, print: 0x2c, caps_lock: 0x14, num_lock: 0x90, scroll_lock: 0x91, pause: 0x13, menu: 0x5d,
  kp_add: 0x6b, kp_subtract: 0x6d, kp_multiply: 0x6a, kp_divide: 0x6f, kp_decimal: 0x6e,
  kp_home: 0x24, kp_end: 0x23, kp_prior: 0x21, kp_next: 0x22, kp_left: 0x25, kp_up: 0x26, kp_right: 0x27, kp_down: 0x28, kp_insert: 0x2d, kp_delete: 0x2e,
};

/** Punctuation by X11 name, as [virtual key, needs Shift] on a US layout. */
const PUNCTUATION: Record<string, [number, boolean]> = {
  minus: [0xbd, false], underscore: [0xbd, true],
  equal: [0xbb, false], plus: [0xbb, true],
  bracketleft: [0xdb, false], braceleft: [0xdb, true],
  bracketright: [0xdd, false], braceright: [0xdd, true],
  backslash: [0xdc, false], bar: [0xdc, true],
  semicolon: [0xba, false], colon: [0xba, true],
  apostrophe: [0xde, false], quotedbl: [0xde, true],
  grave: [0xc0, false], asciitilde: [0xc0, true],
  comma: [0xbc, false], less: [0xbc, true],
  period: [0xbe, false], greater: [0xbe, true],
  slash: [0xbf, false], question: [0xbf, true],
  exclam: [0x31, true], at: [0x32, true], numbersign: [0x33, true],
  dollar: [0x34, true], percent: [0x35, true], asciicircum: [0x36, true],
  ampersand: [0x37, true], asterisk: [0x38, true], parenleft: [0x39, true], parenright: [0x30, true],
};

/** The virtual-key codes of one X11-style key chord, such as `ctrl+s`, in press order. Throws an Error naming a key it does not know. */
export function keyCodes(keys: string): number[] {
  const codes: number[] = [];
  let needsShift = false;
  for (const name of keys.split("+")) {
    const lower = name.toLowerCase();
    const fkey = /^f([0-9]{1,2})$/i.exec(name);
    const keypadDigit = /^kp_([0-9])$/i.exec(name);
    if (name === "") throw new Error(`"${keys}" has an empty key name`);
    else if (Object.hasOwn(NAMED, lower)) codes.push(NAMED[lower]!);
    else if (/^[a-z]$/i.test(name)) {
      codes.push(name.toUpperCase().charCodeAt(0));
      needsShift ||= name !== lower; // X11 spells a capital letter as the letter, and it takes Shift
    } else if (/^[0-9]$/.test(name)) codes.push(name.charCodeAt(0));
    else if (keypadDigit) codes.push(0x60 + Number(keypadDigit[1]));
    else if (fkey && Number(fkey[1]) >= 1 && Number(fkey[1]) <= 24) codes.push(0x70 + Number(fkey[1]) - 1);
    else if (Object.hasOwn(PUNCTUATION, name)) {
      const [code, shift] = PUNCTUATION[name]!;
      codes.push(code);
      needsShift ||= shift;
    } else throw new Error(`this client does not know a key called "${name}"`);
  }
  return needsShift && !codes.includes(VK.shift) ? [VK.shift, ...codes] : codes;
}

// ---- the helper -------------------------------------------------------------------------------------------------

type Reply = Record<string, unknown>;
type Ready = { screen: Rect; scale: number; elevated: boolean };

export type Helper = {
  ready: Ready;
  /** Asks the helper for one operation. Requests go one at a time. Rejects with the helper's refusal, or `signal.reason`. */
  request(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Reply>;
  /** Resolves once the request the helper is working on has finished. Input requests are atomic, so then nothing is held. */
  idle(): Promise<void>;
  /** Called on each stop-key event. */
  onStopKey: (() => void) | undefined;
  /** Resolves, with a sentence for the owner, when the helper has exited. */
  gone: Promise<string>;
  close(): void;
};

const rejectOnAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
};

/** Starts the PowerShell helper and waits until it has compiled and reports the screen. */
export async function startHelper(env: NodeJS.ProcessEnv): Promise<Helper> {
  // windowsHide gives the helper a console of its own, so the owner's Ctrl+C in this terminal stops only the client.
  // (`detached` is no use: PowerShell started without a console exits at once.)
  const child = spawn(powershellPath(env), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdin.on("error", () => {}); // a helper that died is reported by its exit

  let stderr = "";
  child.stderr.on("data", (text: string) => (stderr += text));
  let helper: Helper | undefined;
  let nextId = 0;
  let gone: string | undefined;
  const waiting = new Map<number, { resolve(reply: Reply): void; reject(err: Error): void }>();
  let onReady: (ready: Ready) => void = () => {};
  const ready = new Promise<Ready>((resolve) => (onReady = resolve));

  const exited = new Promise<string>((resolve) => {
    const finish = (why: string): void => {
      if (gone !== undefined) return;
      gone = why;
      for (const w of waiting.values()) w.reject(new Error(why));
      waiting.clear();
      resolve(why);
    };
    child.once("error", (err) => finish(`the Windows helper could not start: ${err.message}`));
    child.once("exit", (code) => finish(`the Windows helper stopped${code === 0 ? "" : ` (exit code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""})`}`));
  });

  let buffered = "";
  child.stdout.on("data", (text: string) => {
    buffered += text;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (line === "") continue;
      let message: Reply & { id?: number; event?: string; error?: string };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue; // PowerShell printed something that is not the helper's
      }
      if (message.ready) onReady(message as unknown as Ready);
      else if (message.event === "stop-key") helper?.onStopKey?.();
      else if (typeof message.id === "number") {
        const w = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error !== undefined) w?.reject(new Error(message.error));
        else w?.resolve(message);
      }
    }
  });

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, START_TIMEOUT_MS);
  const first = await Promise.race([ready, exited]);
  clearTimeout(timeout);
  if (typeof first === "string") throw new Error(`The Windows helper did not start${timedOut ? ` within ${START_TIMEOUT_MS / 1000} seconds` : `: ${first.replace(/^the Windows helper /, "")}`}.`);

  /** The turn after the request now on the wire. Resolves, whatever its answer, once that answer is in. */
  let tail: Promise<unknown> = Promise.resolve();
  helper = {
    ready: first,
    onStopKey: undefined,
    gone: exited,
    request(op, args, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const answered = tail.then(async (): Promise<Reply | undefined> => {
        if (signal?.aborted) return undefined; // called off while waiting its turn: never sent
        if (gone !== undefined) throw new Error(gone);
        const id = ++nextId;
        const reply = new Promise<Reply>((resolve, reject) => waiting.set(id, { resolve, reject }));
        child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
        return reply;
      });
      tail = answered.then(
        () => {},
        () => {},
      );
      return rejectOnAbort(answered, signal).then((reply) => reply ?? Promise.reject(signal?.reason));
    },
    idle: () => tail.then(() => {}),
    close() {
      child.stdin.end();
      child.kill();
    },
  };
  return helper;
}

// ---- the backend ------------------------------------------------------------------------------------------------

const REFUSE_ELEVATED =
  "Do not run the client as administrator. Run it as the user who is signed in to the desktop, so the bot gets no more power than that user has, and so it can control that user's windows.";

/** Starts the helper and makes the Windows backend on it. */
export const openWindowsBackend = async (env: NodeJS.ProcessEnv): Promise<Backend> => windowsBackend(await startHelper(env));

/** The Windows backend: screenshots, input, banner and stop key all through the PowerShell helper. */
export function windowsBackend(helper: Helper): Backend {
  if (helper.ready.elevated) {
    helper.close();
    throw new Error(REFUSE_ELEVATED);
  }
  const screen: Size = { width: helper.ready.screen.width, height: helper.ready.screen.height };
  const ask = helper.request;

  return {
    platform: WINDOWS_PLATFORM,
    screen,
    scale: helper.ready.scale,

    async privateWindows(rules, signal) {
      const found = new Map<WindowId, Rect>();
      if (rules.length === 0) return found;
      const { windows } = (await ask("windows", { rules }, signal)) as { windows: (Rect & { id: number })[] };
      for (const { id, ...rect } of windows) found.set(id as WindowId, rect);
      return found;
    },
    async keyboardTarget(signal) {
      const { window } = (await ask("focus", {}, signal)) as { window: number | null };
      return window === null ? undefined : (window as WindowId);
    },
    async windowAt(at, signal) {
      const { window } = (await ask("at", { x: at.x, y: at.y }, signal)) as { window: number | null };
      return window === null ? undefined : (window as WindowId);
    },
    async describe(window, signal) {
      const { title, class: cls, program } = (await ask("describe", { window }, signal)) as WindowInfo;
      return { title, class: cls, program };
    },
    async capture(size, blank, signal) {
      const { jpeg } = (await ask("capture", { width: size.width, height: size.height, blank }, signal)) as { jpeg: string };
      return Buffer.from(jpeg, "base64");
    },

    async click(at, button, count, signal) {
      await ask("click", { x: at.x, y: at.y, button, count }, signal);
    },
    async move(at, signal) {
      await ask("move", { x: at.x, y: at.y }, signal);
    },
    async scroll(at, direction, amount, signal) {
      for (let step = 0; step < amount; step++) {
        if (step > 0) await sleep(WHEEL_DELAY_MS, undefined, { signal });
        await ask("wheel", { x: at.x, y: at.y, direction }, signal);
      }
    },
    async type(text, signal) {
      const chars = [...text]; // by code point, so an emoji is one step
      for (let i = 0; i < chars.length; i++) {
        let ch = chars[i]!;
        if (ch === "\r" && chars[i + 1] === "\n") ch = chars[++i]!;
        if (ch === "\n" || ch === "\r") await ask("keys", { vks: [VK.return] }, signal);
        else if (ch === "\t") await ask("keys", { vks: [VK.tab] }, signal);
        else await ask("text", { text: ch }, signal);
        if (i < chars.length - 1) await sleep(TYPE_DELAY_MS, undefined, { signal });
      }
    },
    async key(keys, signal) {
      await ask("keys", { vks: keyCodes(keys) }, signal);
    },

    releaseHeld: () => helper.idle(),

    async resized() {
      const { screen: now } = (await ask("size", {})) as { screen: Size };
      return now.width === screen.width && now.height === screen.height ? undefined : { width: now.width, height: now.height };
    },

    async grabStopKey(onPress) {
      await ask("hotkey", {});
      helper.onStopKey = onPress;
    },
    async showBanner(text) {
      await ask("banner", { text });
    },
    lost: helper.gone.then((why) => `${why[0]!.toUpperCase()}${why.slice(1)}, so the client stopped.`),
    close: () => helper.close(),
  };
}
