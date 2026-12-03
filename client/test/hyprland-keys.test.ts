import assert from "node:assert/strict";
import { test } from "node:test";
import { checkKeys, KeyRefused, parseBinds, RELEASE_ARGS, submapName, wtypeArgs, type Bind } from "../hyprland-keys.ts";

const bind = (over: Partial<Bind>): Bind => ({ modmask: 0, key: "", keycode: 0, catchAll: false, mouse: false, submap: "", universal: false, ...over });
/** The refusal's sentence, or undefined when the keys are allowed. */
const refused = (keys: string, binds: Bind[] = [], submap = ""): string | undefined => {
  try {
    checkKeys(keys, binds, submap);
    return undefined;
  } catch (err) {
    assert.ok(err instanceof KeyRefused, `${keys} must be refused with a KeyRefused`);
    return err.message;
  }
};
const args = (keys: string, binds: Bind[] = []): string[] => wtypeArgs(checkKeys(keys, binds));

test("plain keys are allowed, in any case and under their other names, and become the names wtype takes", () => {
  assert.deepEqual(args("Return"), ["-k", "Return"]);
  assert.deepEqual(args("return"), ["-k", "Return"]);
  assert.deepEqual(args("Enter"), ["-k", "Return"]);
  assert.deepEqual(args("ESC"), ["-k", "Escape"]);
  assert.deepEqual(args("Page_Down"), ["-k", "Page_Down"]);
  assert.deepEqual(args("Next"), ["-k", "Page_Down"]);
  assert.deepEqual(args("BackSpace"), ["-k", "BackSpace"]);
  assert.deepEqual(args("space"), ["-k", "space"]);
  assert.deepEqual(args("f5"), ["-k", "F5"]);
  assert.deepEqual(args("a"), ["-k", "a"]);
  assert.deepEqual(args("7"), ["-k", "7"]);
  for (const k of ["Tab", "Escape", "Delete", "Home", "End", "Page_Up", "Up", "Down", "Left", "Right"]) assert.deepEqual(args(k), ["-k", k]);
});

test("the short list of editing combinations is allowed, with the modifiers held around the key", () => {
  assert.deepEqual(args("ctrl+s"), ["-M", "ctrl", "-k", "s", "-m", "ctrl"]);
  assert.deepEqual(args("Ctrl+S"), ["-M", "ctrl", "-k", "s", "-m", "ctrl"]);
  assert.deepEqual(args("control+a"), ["-M", "ctrl", "-k", "a", "-m", "ctrl"]);
  assert.deepEqual(args("shift+ctrl+z"), ["-M", "ctrl", "-M", "shift", "-k", "z", "-m", "shift", "-m", "ctrl"]);
  assert.deepEqual(args("shift+Tab"), ["-M", "shift", "-k", "Tab", "-m", "shift"]);
  assert.deepEqual(args("ctrl+Left"), ["-M", "ctrl", "-k", "Left", "-m", "ctrl"]);
  for (const k of "acvxzysf") assert.doesNotThrow(() => checkKeys(`ctrl+${k}`, []), k);
});

test("the Super key under any name, and the other special modifiers, are blocked whatever key goes with them", () => {
  for (const mod of ["super", "Super", "logo", "win", "windows", "meta", "mod4", "hyper", "altgr", "iso_level3_shift", "mod5", "mod2", "mod3"]) {
    for (const key of ["Return", "l", "t", "d", "Escape"]) assert.ok(refused(`${mod}+${key}`), `${mod}+${key}`);
  }
  assert.match(String(refused("super+Return")), /Super key/);
  assert.match(String(refused("ctrl+super+l")), /Super key/);
});

test("Ctrl+Alt combinations, Alt+F4, system keys and a modifier on its own are blocked, each with its own reason", () => {
  assert.match(String(refused("ctrl+alt+Delete")), /Ctrl\+Alt/);
  assert.match(String(refused("alt+ctrl+t")), /Ctrl\+Alt/);
  assert.match(String(refused("alt+F4")), /Alt\+F4/);
  assert.match(String(refused("Alt+f4")), /Alt\+F4/);
  for (const k of ["XF86PowerOff", "XF86Sleep", "XF86AudioMute", "Print", "Pause", "Sys_Req", "Insert", "Menu", "ISO_Next_Group"]) assert.match(String(refused(k)), /power, media or system key/, k);
  assert.match(String(refused("ctrl")), /modifier key/);
  assert.match(String(refused("shift")), /modifier key/);
});

test("anything not on the allowlist is refused: other combinations, other modifiers, capital letters by key, unknown names", () => {
  for (const k of ["ctrl+w", "ctrl+t", "ctrl+q", "ctrl+n", "ctrl+shift+t", "ctrl+shift+n", "alt+Left", "alt+Tab", "alt+d", "shift+a", "shift+Return", "ctrl+Return", "ctrl+F5", "Hyper_L", "KP_Enter", "dead_acute", "plus", "slash"]) {
    assert.ok(refused(k), k);
  }
  assert.match(String(refused("ctrl+w")), /not one of the key combinations/);
  assert.match(String(refused("slash")), /not one of the keys/);
});

test("odd key text is refused before anything is read from it", () => {
  for (const k of ["", "+", "ctrl+", "+s", "ctrl++s", "a b", "ctrl+s;rm", "Return -M logo", "-M", "ctrl+ s?", "a".repeat(40), "ctrl+shift+alt+x"]) assert.ok(refused(k), JSON.stringify(k));
});

test("a combination that is one of the owner's binds is refused, whichever way the config spells it", () => {
  const binds = [bind({ modmask: 0, key: "F12" }), bind({ modmask: 4, key: "S" }), bind({ modmask: 64, key: "Return" }), bind({ modmask: 1, key: "ENTER" })];
  assert.match(String(refused("F12", binds)), /Hyprland key binds/);
  assert.match(String(refused("ctrl+s", binds)), /Hyprland key binds/, "the config's S is the key s");
  assert.match(String(refused("f12", binds)), /Hyprland key binds/);
  assert.equal(refused("ctrl+c", binds), undefined);
  assert.equal(refused("Return", binds), undefined, "only Super+Return is bound");
  assert.equal(refused("F11", binds), undefined);
  // Hyprland spells the Return key two ways
  assert.ok(refused("shift+Tab", [bind({ modmask: 1, key: "Tab" })]));
  assert.ok(refused("Return", [bind({ modmask: 0, key: "enter" })]));
});

test("caps lock and num lock bits do not change which bind a combination fires", () => {
  assert.ok(refused("ctrl+s", [bind({ modmask: 4 | 16, key: "s" })]), "num lock");
  assert.ok(refused("ctrl+s", [bind({ modmask: 4 | 2, key: "s" })]), "caps lock");
  assert.equal(refused("ctrl+s", [bind({ modmask: 4 | 8, key: "s" })]), undefined, "ctrl+alt+s is another combination");
});

test("a bind on a keycode, or one that catches every key, blocks every key with its modifiers", () => {
  assert.ok(refused("ctrl+a", [bind({ modmask: 4, keycode: 38 })]));
  assert.ok(refused("ctrl+x", [bind({ modmask: 4, keycode: 38 })]));
  assert.equal(refused("ctrl+x", [bind({ modmask: 5, keycode: 38 })]), undefined, "other modifiers");
  assert.ok(refused("Return", [bind({ modmask: 0, catchAll: true })]));
});

test("mouse binds cannot be fired by a key, and binds in another submap cannot fire unless they work in every submap", () => {
  assert.equal(refused("ctrl+s", [bind({ modmask: 4, key: "mouse:272", mouse: true })]), undefined);
  assert.equal(refused("Return", [bind({ key: "Return", submap: "resize" })]), undefined);
  assert.ok(refused("Return", [bind({ key: "Return", submap: "resize" })], "resize"));
  assert.ok(refused("Return", [bind({ key: "Return", submap: "resize", universal: true })]));
});

test("the blocklist is checked before the binds, so a blocked combination never reads as allowed because no bind matches", () => {
  assert.match(String(refused("super+Return", [])), /Super key/);
});

test("binds are read from hyprctl's JSON, and anything else is refused rather than read as 'no binds'", () => {
  const [a, b] = parseBinds(JSON.stringify([{ modmask: 64, key: "Return", keycode: 0, catch_all: false, mouse: false, submap: "", submap_universal: "false" }, { modmask: 4, key: "", keycode: 9, catch_all: true, mouse: true, submap: "x", submap_universal: "true" }]));
  assert.deepEqual(a, { modmask: 64, key: "Return", keycode: 0, catchAll: false, mouse: false, submap: "", universal: false });
  assert.deepEqual(b, { modmask: 4, key: "", keycode: 9, catchAll: true, mouse: true, submap: "x", universal: true });
  assert.throws(() => parseBinds("{}"), KeyRefused);
  assert.throws(() => parseBinds("not json"), KeyRefused);
  assert.throws(() => parseBinds(JSON.stringify([{ key: "a" }])), KeyRefused);
  assert.deepEqual(parseBinds("[]"), []);
});

test("the submap is 'default' or a name, and the release arguments only ever say -m", () => {
  assert.equal(submapName("default\n"), "");
  assert.equal(submapName(""), "");
  assert.equal(submapName("resize\n"), "resize");
  assert.ok(RELEASE_ARGS.every((a, i) => (i % 2 === 0 ? a === "-m" : /^(shift|ctrl|alt|logo|altgr)$/.test(a))));
});
