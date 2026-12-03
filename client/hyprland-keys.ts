// Which key presses the bot may send on Hyprland, and what they become for `wtype`. A press is sent only when all of
// these hold, checked in this order, and the first that fails is the refusal the owner reads:
//
//   1. it is not on the blocklist (Super, Ctrl+Alt, Alt+F4, power and media keys, ...),
//   2. it is on the allowlist (plain keys, and a short list of editing combinations),
//   3. it matches none of the owner's own Hyprland binds, read from `hyprctl -j binds`.
//
// The allowlist is the real fence: whatever is not on it is refused. The blocklist gives the clear reason for the
// dangerous ones, and the bind check catches the owner's own shortcuts on a plain key such as F12.

export class KeyRefused extends Error {}

/** One of the owner's key binds, as `hyprctl -j binds` lists it. Only what the match needs. */
export interface Bind {
  /** Hyprland's modifier mask: shift 1, caps 2, ctrl 4, alt 8, mod2 (num lock) 16, mod3 32, super 64, mod5 128. */
  modmask: number;
  /** The key's name as the config spells it, or "" when the bind uses a keycode. */
  key: string;
  keycode: number;
  /** The bind fires on any key in its submap. */
  catchAll: boolean;
  /** A mouse button bind, which no key press can fire. */
  mouse: boolean;
  /** The submap the bind lives in, "" for the normal one. */
  submap: string;
  /** The bind works in every submap. */
  universal: boolean;
}

const MOD_BITS: Record<string, number> = { shift: 1, ctrl: 4, alt: 8 };
/** Caps lock and num lock do not change which bind fires. */
const LOCK_BITS = 2 | 16;

/** `wtype -M` names for the modifiers the bot may use. */
const WTYPE_MODIFIER: Record<string, string> = { ctrl: "ctrl", shift: "shift", alt: "alt" };

const MODIFIER_NAMES: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  mod1: "alt",
  super: "super",
  logo: "super",
  win: "super",
  windows: "super",
  meta: "super",
  mod4: "super",
  hyper: "super",
  altgr: "altgr",
  iso_level3_shift: "altgr",
  mod5: "altgr",
  mod2: "other",
  mod3: "other",
  caps_lock: "other",
};

/** Key names the bot may press, lower case as written, and the name `wtype -k` takes for each. */
const PLAIN_KEYS = new Map<string, string>([
  ["return", "Return"],
  ["enter", "Return"],
  ["tab", "Tab"],
  ["escape", "Escape"],
  ["esc", "Escape"],
  ["backspace", "BackSpace"],
  ["delete", "Delete"],
  ["home", "Home"],
  ["end", "End"],
  ["page_up", "Page_Up"],
  ["prior", "Page_Up"],
  ["page_down", "Page_Down"],
  ["next", "Page_Down"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["space", "space"],
  ...[..."abcdefghijklmnopqrstuvwxyz0123456789"].map((c): [string, string] => [c, c]),
  ...Array.from({ length: 12 }, (_, i): [string, string] => [`f${i + 1}`, `F${i + 1}`]),
]);

/** The combinations with a modifier that may be sent, as `modifiers+key` with the modifiers sorted and the key as `wtype` names it. */
const COMBOS = new Set<string>([
  ...[..."acvxzysf"].map((k) => `ctrl+${k}`),
  "ctrl+shift+z",
  "shift+Tab",
  ...["Left", "Right", "Up", "Down", "Home", "End"].map((k) => `shift+${k}`),
  ...["Left", "Right", "Home", "End", "BackSpace", "Delete"].map((k) => `ctrl+${k}`),
]);

/** A key that is not a letter, a digit or one of the plain keys above, and so is never sent: power, media, lock and system keys. */
const SYSTEM_KEY = /^(xf86|iso_|sys_req|print|pause|scroll_lock|num_lock|caps_lock|insert|menu|multi_key|sleep|wakeup|power|logout)/i;

export interface Pressed {
  /** `wtype -M` names, in the order they go down. */
  modifiers: string[];
  /** The `wtype -k` name of the key. */
  key: string;
}

/**
 * Reads `keys` (names joined by `+`, as `ctrl+s` or `Return`) and returns what to press, or throws `KeyRefused` with the
 * reason. `binds` are all of the owner's Hyprland binds and `submap` is the one Hyprland is in now, "" for the normal one.
 * Only the binds that work in that submap can fire.
 */
export function checkKeys(keys: string, binds: readonly Bind[], submap = ""): Pressed {
  const parts = keys.split("+").map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !/^[A-Za-z0-9_]{1,32}$/.test(p))) throw new KeyRefused(`${JSON.stringify(keys)} is not a key or a combination of keys joined by "+"`);
  const key = parts[parts.length - 1]!;
  const mods = new Set<string>();
  for (const raw of parts.slice(0, -1)) {
    const name = MODIFIER_NAMES[raw.toLowerCase()];
    if (!name) throw new KeyRefused(`${raw} is not a modifier key the bot may hold`);
    mods.add(name);
  }
  // A modifier typed as the last part (a lone "ctrl") is not a key to press.
  const asModifier = MODIFIER_NAMES[key.toLowerCase()];
  if (asModifier) throw new KeyRefused(`${key} alone is a modifier key, and the bot does not press those by themselves`);

  // 1. the blocklist
  const blocked = [...mods].filter((m) => m !== "ctrl" && m !== "shift" && m !== "alt");
  if (blocked.length > 0) throw new KeyRefused("the Super key and the other special modifiers are how Hyprland binds are fired, so the bot does not press them");
  if (mods.has("ctrl") && mods.has("alt")) throw new KeyRefused("Ctrl+Alt combinations switch screens and sign out, so the bot does not press them");
  if (mods.has("alt") && /^f4$/i.test(key)) throw new KeyRefused("Alt+F4 closes windows, so the bot does not press it");
  if (SYSTEM_KEY.test(key)) throw new KeyRefused(`${key} is a power, media or system key, so the bot does not press it`);

  // 2. the allowlist
  const name = PLAIN_KEYS.get(key.toLowerCase());
  if (!name) throw new KeyRefused(`${key} is not one of the keys the bot may press`);
  const modifiers = (["ctrl", "alt", "shift"] as const).filter((m) => mods.has(m));
  if (modifiers.length > 0 && !COMBOS.has([...modifiers, name].join("+"))) {
    throw new KeyRefused(`${[...modifiers, name].join("+")} is not one of the key combinations the bot may press`);
  }

  // 3. the owner's own binds
  const modmask = modifiers.reduce((mask, m) => mask | MOD_BITS[m]!, 0);
  // A bind written as `code:N` has no key name here, so it is taken to be any key with its modifiers. That can refuse
  // more than needed and never refuses less (findings.md, finding 18).
  const hit = binds.find((b) => !b.mouse && (b.submap === submap || b.universal) && (b.modmask & ~LOCK_BITS) === modmask && (b.catchAll || b.keycode > 0 || sameKey(b.key, name)));
  if (hit) throw new KeyRefused(`${[...modifiers, name].join("+")} is one of your Hyprland key binds, so the bot does not press it`);

  return { modifiers: modifiers.map((m) => WTYPE_MODIFIER[m]!), key: name };
}

/** Whether a bind's key name, as the config spells it, is the key `wtype` names `name`. */
function sameKey(bindKey: string, name: string): boolean {
  const a = bindKey.toLowerCase();
  const b = name.toLowerCase();
  if (a === b) return true;
  const alias = (k: string): string => ({ enter: "return", esc: "escape", prior: "page_up", next: "page_down", kp_enter: "return" })[k] ?? k;
  return alias(a) === alias(b);
}

/** The arguments to `wtype` that press `p`: modifiers down, the key, modifiers up. */
export function wtypeArgs(p: Pressed): string[] {
  return [...p.modifiers.flatMap((m) => ["-M", m]), "-k", p.key, ...[...p.modifiers].reverse().flatMap((m) => ["-m", m])];
}

/** The arguments to `wtype` that let go of every modifier, for an action that was stopped while one was down. */
export const RELEASE_ARGS: string[] = ["shift", "ctrl", "alt", "logo", "altgr"].flatMap((m) => ["-m", m]);

/** The submap `hyprctl submap` names: "default" and nothing both mean the normal one, which is "". */
export const submapName = (answer: string): string => (answer.trim() === "default" ? "" : answer.trim());

/** Reads `hyprctl -j binds`. Throws `KeyRefused` when the answer is not a list of binds, so a bad read is never "no binds". */
export function parseBinds(json: string): Bind[] {
  let rows: unknown;
  try {
    rows = JSON.parse(json);
  } catch {
    throw new KeyRefused("hyprctl did not return a readable list of your key binds");
  }
  if (!Array.isArray(rows)) throw new KeyRefused("hyprctl did not return a list of your key binds");
  return rows.map((r: Record<string, unknown>) => {
    if (typeof r !== "object" || r === null || typeof r.modmask !== "number") throw new KeyRefused("hyprctl returned a key bind this client cannot read");
    return {
      modmask: r.modmask,
      key: String(r.key ?? ""),
      keycode: Number(r.keycode ?? 0),
      catchAll: r.catch_all === true,
      mouse: r.mouse === true,
      submap: String(r.submap ?? ""),
      universal: r.submap_universal === true || r.submap_universal === "true",
    };
  });
}

/** The key name `wtype` presses for a character, as Hyprland spells it in a bind, for the characters that have one. */
const PUNCTUATION: Record<string, string> = {
  " ": "space", "\n": "return", "\t": "tab", "!": "exclam", '"': "quotedbl", "#": "numbersign", $: "dollar", "%": "percent", "&": "ampersand", "'": "apostrophe",
  "(": "parenleft", ")": "parenright", "*": "asterisk", "+": "plus", ",": "comma", "-": "minus", ".": "period", "/": "slash", ":": "colon", ";": "semicolon",
  "<": "less", "=": "equal", ">": "greater", "?": "question", "@": "at", "[": "bracketleft", "\\": "backslash", "]": "bracketright", "^": "asciicircum",
  _: "underscore", "`": "grave", "{": "braceleft", "|": "bar", "}": "braceright", "~": "asciitilde",
};

/** A shifted character is typed as Shift plus its base key (US layout), and a bind is written for the base key: `SHIFT, 1` fires on `!`. */
const SHIFTED_FROM: Record<string, string> = {
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "minus", "+": "equal",
  "{": "bracketleft", "}": "bracketright", "|": "backslash", ":": "semicolon", '"': "apostrophe", "<": "comma", ">": "period", "?": "slash", "~": "grave",
};

/** The names a bind could use for the key that types `ch`: its own, and the base key when Shift types it. */
function keyNamesOf(ch: string): string[] {
  if (/^[A-Za-z0-9]$/.test(ch)) return [ch.toLowerCase()];
  const own = PUNCTUATION[ch];
  const base = SHIFTED_FROM[ch];
  return [own, base].filter((k): k is string => k !== undefined);
}

/**
 * Throws `KeyRefused` when typing `text` would press a key that is one of the owner's binds in the submap Hyprland is in
 * now. Typed characters are key presses too, with no modifier or with Shift, so a submap that binds bare keys (a resize
 * submap with h, j, k and l) would act on them instead of the window. The message never says which character matched,
 * since the text may be a secret.
 */
export function checkText(text: string, binds: readonly Bind[], submap = ""): void {
  const active = binds.filter((b) => !b.mouse && (b.submap === submap || b.universal) && [0, 1].includes(b.modmask & ~LOCK_BITS));
  if (active.length === 0) return;
  const refusal = new KeyRefused("some of the text would press keys that are one of your Hyprland key binds, so nothing was typed");
  if (active.some((b) => b.catchAll || b.keycode > 0)) throw refusal;
  const typed = new Set([...text].flatMap(keyNamesOf));
  if (active.some((b) => [...typed].some((k) => sameKey(b.key, k)))) throw refusal;
}
