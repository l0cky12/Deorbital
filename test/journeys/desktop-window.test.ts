import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// test/journeys/desktop-window.ts copies three rules from the desktop window. When the Rust side changes one, this fails, so
// the journeys keep meeting the walls a person meets. Update the stand-in, then this test.

const ROOT = join(import.meta.dirname, "../..");
const main = readFileSync(join(ROOT, "desktop/src/main.rs"), "utf8");
const open = readFileSync(join(ROOT, "desktop/src/open.rs"), "utf8");
const STAND_IN = "update test/journeys/desktop-window.ts to match";

test("the desktop window still opens no second window", () => {
  assert.match(main, /\.on_new_window\(\|_, _\| NewWindowResponse::Deny\)/, STAND_IN);
});

test("the desktop window still stays on the app's origin", () => {
  assert.match(main, /let ok = address::same_origin\(url, &allowed\);/, STAND_IN);
});

test("the page still asks for the person's own browser through window.deorbitalOpenExternal", () => {
  assert.match(open, /pub const PAGE_SCRIPT: &str = "window\.deorbitalOpenExternal = function \(url\)/, STAND_IN);
  assert.match(main, /\.initialization_script\(open::PAGE_SCRIPT\)/, STAND_IN);
});
