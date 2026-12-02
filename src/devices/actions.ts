/**
 * What the server asks a paired laptop to do, and what the laptop answers. The server and the laptop client both use
 * this file, so the format is defined once. Coordinates are pixels of the laptop's latest screenshot, origin at the top
 * left. Each parser accepts exactly these shapes and refuses anything else, extra fields included.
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
  | { type: "wait"; ms: number };

export type ActionType = Action["type"];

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
} as const;

export type Screenshot = { mime: "image/jpeg"; data: string; width: number; height: number };

export type ActionResult = { ok: true; screenshot: Screenshot } | { ok: false; error: string };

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

/** Read one action. Throws InvalidAction unless `raw` is exactly one of the shapes of `Action`. */
export function parseAction(raw: unknown): Action {
  if (!isObject(raw)) throw new InvalidAction("an action must be an object");
  const type = oneOf(raw.type, "type", ACTION_TYPES);
  const { required, optional = [] } = FIELDS[type];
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
    default: {
      const unhandled: never = type;
      throw new InvalidAction(`unknown action type ${String(unhandled)}`);
    }
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Read a laptop's answer to one action. Throws InvalidAction unless `raw` is exactly one of the shapes of `ActionResult`. */
export function parseActionResult(raw: unknown): ActionResult {
  if (!isObject(raw)) throw new InvalidAction("a result must be an object");
  if (raw.ok === false) {
    onlyFields(raw, ["ok", "error"], "a failed result");
    return { ok: false, error: text(raw.error, "error", 2000) };
  }
  if (raw.ok !== true) throw new InvalidAction("ok must be true or false");
  onlyFields(raw, ["ok", "screenshot"], "a result");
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
  };
}

/** True when the action's point lies on a screen of this size. */
export const onScreen = (a: PointerAction, screen: { width: number; height: number }): boolean => a.x < screen.width && a.y < screen.height;
