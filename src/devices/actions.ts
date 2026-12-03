/**
 * What the server asks a paired laptop to do, and what the laptop answers. The server and the laptop client both use
 * this file, so the format is defined once. Coordinates are pixels of the laptop's latest screenshot, origin at the top
 * left. Each parser accepts exactly these shapes and refuses anything else, extra fields included.
 *
 * Each action is two steps on the link. `locate` asks which window the action would reach, so the server can check the
 * bot's allowed apps and show the window on the approval card. `act` carries the approved action and the allowed apps,
 * and the laptop checks the window again before it does anything.
 */

export const BUTTONS = ["left", "right", "middle"] as const;
export type Button = (typeof BUTTONS)[number];

export const DIRECTIONS = ["up", "down", "left", "right"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export type Action =
  | { type: "screenshot" }
  | { type: "click"; x: number; y: number; button?: Button }
  | { type: "double_click"; x: number; y: number }
  | { type: "move"; x: number; y: number }
  | { type: "type"; text: string }
  /** One key or a combination joined by `+`, as `ctrl+s` or `Return`. */
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: Direction; amount: number }
  | { type: "wait"; ms: number }
  /** Type one of the owner's stored secrets, named here. The value never enters this shape. */
  | { type: "type_secret"; secret: string };

export type ActionType = Action["type"];

/**
 * What the laptop is sent: the approved action, except that `type_secret` carries the secret's value, which the server
 * read from the vault after approval. This shape is never stored or logged.
 */
export type LaptopAction = Exclude<Action, { type: "type_secret" }> | { type: "type_secret"; text: string };

/** The actions that aim at a point on the screen. */
export type PointerAction = Extract<Action, { x: number }>;

export const ACTION_LIMITS = {
  /** Characters in one `type` action. */
  textChars: 2000,
  /** Characters in one `key` action. */
  keysChars: 64,
  /** Scroll steps in one `scroll` action. */
  scrollAmount: 50,
  /** Milliseconds in one `wait` action. */
  waitMs: 10_000,
  /** Width or height of a screen, in pixels. */
  screenPixels: 16_384,
  /** Characters in a window's title, class or program name, as the laptop reports them. */
  windowChars: 1000,
  /** Rules in a bot's allowed apps. */
  rules: 50,
  /** Characters in a rule's app or title. */
  ruleChars: 200,
} as const;

/**
 * A top-level window as the laptop sees it: the laptop's own id for it (the X11 window id), which stays the same while
 * its title changes, its title, its class (WM_CLASS on X11), and the name of its program.
 */
export type WindowInfo = { id: string; title: string; class: string; program: string };

/** The window an action reaches. Null when it reaches none, such as a click on the bare desktop. */
export type Target = WindowInfo | null;

/** Where an action lands: a point of the latest screenshot, or whichever window has the keyboard. */
export type Aim = { x: number; y: number } | "keyboard";

/** Where `a` lands, or undefined for an action that touches no window (screenshot and wait). */
export function aimOf(a: Action | LaptopAction): Aim | undefined {
  if ("x" in a) return { x: a.x, y: a.y };
  return a.type === "type" || a.type === "key" || a.type === "type_secret" ? "keyboard" : undefined;
}

/**
 * One app a bot may act in: windows whose class or program is `app`, ignoring case. With `title`, only those of its
 * windows whose title contains it. A page sets its own title, so a title narrows mistakes but cannot stop a hostile
 * page; the app part cannot be set by a page.
 */
export type AppRule = { app: string; title?: string };

const lower = (s: string): string => s.toLowerCase();

/** True when `target` is a window one of `rules` allows. No window, and an empty list, allow nothing. */
export function allows(rules: readonly AppRule[], target: Target): boolean {
  if (!target) return false;
  return rules.some(
    (r) => (lower(r.app) === lower(target.class) || lower(r.app) === lower(target.program)) && (r.title === undefined || lower(target.title).includes(lower(r.title))),
  );
}

/** A window in words, for the approval card, the activity log and refusals. */
export const windowName = (w: WindowInfo): string => `${w.program || w.class || "an unnamed program"}${w.title ? `: "${w.title}"` : ""}`;

/** True when `a` and `b` are the same window, showing the same title: same id, title, class and program, or both none. */
export const sameWindow = (a: Target, b: Target): boolean =>
  a === null || b === null ? a === b : a.id === b.id && a.title === b.title && a.class === b.class && a.program === b.program;

/**
 * What the server sends a laptop for one action. `approved` is the window the owner saw on the approval card, from the
 * laptop's answer to `locate`; null for an action with no aim.
 */
export type Step = { type: "locate"; aim: Aim } | { type: "act"; action: LaptopAction; allowed: AppRule[]; approved: Target };

export type Screenshot = { mime: "image/jpeg"; data: string; width: number; height: number };

/** The laptop's answer to `act`. `target` is the window the action reached, or would have, checked just before it ran. */
export type ActionResult = { ok: true; screenshot: Screenshot; target: Target } | { ok: false; error: string; target?: Target };

/** The laptop's answer to `locate`. */
export type LocateResult = { ok: true; target: Target } | { ok: false; error: string };

/** An action or result that is not in the format above. The message says which field is wrong. */
export class InvalidAction extends Error {}

const FIELDS: Record<ActionType, { required: readonly string[]; optional?: readonly string[] }> = {
  screenshot: { required: [] },
  click: { required: ["x", "y"], optional: ["button"] },
  double_click: { required: ["x", "y"] },
  move: { required: ["x", "y"] },
  type: { required: ["text"] },
  key: { required: ["keys"] },
  scroll: { required: ["x", "y", "direction", "amount"] },
  wait: { required: ["ms"] },
  type_secret: { required: ["secret"] },
};

export const ACTION_TYPES = Object.keys(FIELDS) as ActionType[];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyFields(raw: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const extra = Object.keys(raw).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new InvalidAction(`${what} has unknown fields: ${extra.join(", ")}`);
}

function whole(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new InvalidAction(`${name} must be a whole number from ${min} to ${max}`);
  return v;
}

function oneOf<T extends string>(v: unknown, name: string, choices: readonly T[]): T {
  const found = choices.find((c) => c === v);
  if (found === undefined) throw new InvalidAction(`${name} must be one of ${choices.join(", ")}`);
  return found;
}

function text(v: unknown, name: string, max: number): string {
  if (typeof v !== "string" || v === "" || v.length > max) throw new InvalidAction(`${name} must be 1 to ${max} characters`);
  return v;
}

const coordinate = (v: unknown, name: string): number => whole(v, name, 0, ACTION_LIMITS.screenPixels - 1);

/** Key names joined by `+`, as `ctrl+shift+t`, `Return` or `F5`. A key name is letters, digits and `_`, as X11 names them (`minus`, `Page_Down`). */
const KEYS = /^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/;

/** A stored secret's name: what the model and the owner call it. */
export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/;

/** Read one action. Throws InvalidAction unless `raw` is exactly one of the shapes of `Action`. */
export function parseAction(raw: unknown): Action {
  return parseAny(raw, "secret") as Action;
}

/** Read one action as the laptop is sent it. Throws InvalidAction unless `raw` is exactly one of the shapes of `LaptopAction`. */
export function parseLaptopAction(raw: unknown): LaptopAction {
  return parseAny(raw, "text") as LaptopAction;
}

function parseAny(raw: unknown, secretField: "secret" | "text"): Action | LaptopAction {
  if (!isObject(raw)) throw new InvalidAction("an action must be an object");
  const type = oneOf(raw.type, "type", ACTION_TYPES);
  const { required, optional = [] } = type === "type_secret" ? { required: [secretField] } : FIELDS[type];
  onlyFields(raw, ["type", ...required, ...optional], `a ${type} action`);
  for (const field of required) if (!(field in raw)) throw new InvalidAction(`a ${type} action needs ${field}`);
  switch (type) {
    case "screenshot":
      return { type };
    case "click": {
      const button = raw.button === undefined ? undefined : oneOf(raw.button, "button", BUTTONS);
      return { type, x: coordinate(raw.x, "x"), y: coordinate(raw.y, "y"), ...(button ? { button } : {}) };
    }
    case "double_click":
    case "move":
      return { type, x: coordinate(raw.x, "x"), y: coordinate(raw.y, "y") };
    case "type":
      return { type, text: text(raw.text, "text", ACTION_LIMITS.textChars) };
    case "key": {
      const keys = text(raw.keys, "keys", ACTION_LIMITS.keysChars);
      if (!KEYS.test(keys)) throw new InvalidAction('keys must be a key or keys joined by "+", as ctrl+s or Return');
      return { type, keys };
    }
    case "scroll":
      return {
        type,
        x: coordinate(raw.x, "x"),
        y: coordinate(raw.y, "y"),
        direction: oneOf(raw.direction, "direction", DIRECTIONS),
        amount: whole(raw.amount, "amount", 1, ACTION_LIMITS.scrollAmount),
      };
    case "wait":
      return { type, ms: whole(raw.ms, "ms", 1, ACTION_LIMITS.waitMs) };
    case "type_secret": {
      if (secretField === "text") return { type, text: text(raw.text, "text", ACTION_LIMITS.textChars) };
      const secret = text(raw.secret, "secret", 60);
      if (!SECRET_NAME.test(secret)) throw new InvalidAction("secret must be the name of one of your owner's stored secrets");
      return { type, secret };
    }
    default: {
      const unhandled: never = type;
      throw new InvalidAction(`unknown action type ${String(unhandled)}`);
    }
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function windowText(v: unknown, name: string): string {
  if (typeof v !== "string" || v.length > ACTION_LIMITS.windowChars) throw new InvalidAction(`${name} must be text of at most ${ACTION_LIMITS.windowChars} characters`);
  return v;
}

function parseTarget(raw: unknown): Target {
  if (raw === null) return null;
  if (!isObject(raw)) throw new InvalidAction("target must be a window or null");
  onlyFields(raw, ["id", "title", "class", "program"], "a target");
  return { id: windowText(raw.id, "id"), title: windowText(raw.title, "title"), class: windowText(raw.class, "class"), program: windowText(raw.program, "program") };
}

function parseAim(raw: unknown): Aim {
  if (raw === "keyboard") return raw;
  if (!isObject(raw)) throw new InvalidAction('aim must be a point or "keyboard"');
  onlyFields(raw, ["x", "y"], "an aim");
  return { x: coordinate(raw.x, "x"), y: coordinate(raw.y, "y") };
}

/** Read a bot's allowed apps. Throws InvalidAction unless `raw` is a list of `AppRule`. */
export function parseAppRules(raw: unknown): AppRule[] {
  if (!Array.isArray(raw) || raw.length > ACTION_LIMITS.rules) throw new InvalidAction(`allowed apps must be a list of at most ${ACTION_LIMITS.rules}`);
  return raw.map((r) => {
    if (!isObject(r)) throw new InvalidAction("an allowed app must be an object with app");
    onlyFields(r, ["app", "title"], "an allowed app");
    const app = text(typeof r.app === "string" ? r.app.trim() : r.app, "app", ACTION_LIMITS.ruleChars);
    if (r.title === undefined) return { app };
    return { app, title: text(typeof r.title === "string" ? r.title.trim() : r.title, "title", ACTION_LIMITS.ruleChars) };
  });
}

/** Read what the server sent for one action. Throws InvalidAction unless `raw` is exactly one of the shapes of `Step`. */
export function parseStep(raw: unknown): Step {
  if (!isObject(raw)) throw new InvalidAction("a step must be an object");
  if (raw.type === "locate") {
    onlyFields(raw, ["type", "aim"], "a locate step");
    return { type: "locate", aim: parseAim(raw.aim) };
  }
  if (raw.type !== "act") throw new InvalidAction("a step's type must be locate or act");
  onlyFields(raw, ["type", "action", "allowed", "approved"], "an act step");
  return { type: "act", action: parseLaptopAction(raw.action), allowed: parseAppRules(raw.allowed), approved: parseTarget(raw.approved) };
}

/** Read a laptop's answer to `locate`. Throws InvalidAction unless `raw` is exactly one of the shapes of `LocateResult`. */
export function parseLocateResult(raw: unknown): LocateResult {
  if (!isObject(raw)) throw new InvalidAction("a result must be an object");
  if (raw.ok === false) {
    onlyFields(raw, ["ok", "error"], "a failed result");
    return { ok: false, error: text(raw.error, "error", 2000) };
  }
  if (raw.ok !== true) throw new InvalidAction("ok must be true or false");
  onlyFields(raw, ["ok", "target"], "a locate result");
  if (!("target" in raw)) throw new InvalidAction("a locate result needs target");
  return { ok: true, target: parseTarget(raw.target) };
}

/** Read a laptop's answer to one action. Throws InvalidAction unless `raw` is exactly one of the shapes of `ActionResult`. */
export function parseActionResult(raw: unknown): ActionResult {
  if (!isObject(raw)) throw new InvalidAction("a result must be an object");
  if (raw.ok === false) {
    onlyFields(raw, ["ok", "error", "target"], "a failed result");
    const error = text(raw.error, "error", 2000);
    return raw.target === undefined ? { ok: false, error } : { ok: false, error, target: parseTarget(raw.target) };
  }
  if (raw.ok !== true) throw new InvalidAction("ok must be true or false");
  onlyFields(raw, ["ok", "screenshot", "target"], "a result");
  if (!("target" in raw)) throw new InvalidAction("a result needs target");
  const shot = raw.screenshot;
  if (!isObject(shot)) throw new InvalidAction("a result needs a screenshot");
  onlyFields(shot, ["mime", "data", "width", "height"], "a screenshot");
  const mime = oneOf(shot.mime, "mime", ["image/jpeg"] as const);
  if (typeof shot.data !== "string" || shot.data.length % 4 !== 0 || !BASE64.test(shot.data)) throw new InvalidAction("data must be base64 text");
  return {
    ok: true,
    screenshot: {
      mime,
      data: shot.data,
      width: whole(shot.width, "width", 1, ACTION_LIMITS.screenPixels),
      height: whole(shot.height, "height", 1, ACTION_LIMITS.screenPixels),
    },
    target: parseTarget(raw.target),
  };
}

/** True when the action's point lies on a screen of this size. */
export const onScreen = (a: PointerAction, screen: { width: number; height: number }): boolean => a.x < screen.width && a.y < screen.height;
