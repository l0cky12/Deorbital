import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Layout = { collapsed: boolean; width: number };
type Model = {
  SIDE_WIDTH: { min: number; max: number; start: number };
  clampSideWidth(width: number): number;
  readSideLayout(raw: string | null): Layout;
};
function model(): Model {
  const start = PAGE.indexOf("// sidebar layout model: start");
  const end = PAGE.indexOf("// sidebar layout model: end");
  assert.ok(start > 0 && end > start, "the page marks its sidebar layout model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ SIDE_WIDTH, clampSideWidth, readSideLayout })`) as Model;
}
const m = model();
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("the sidebar starts at today's 320px, between a minimum that keeps names readable and a maximum that leaves the chat room", () => {
  assert.deepEqual(plain(m.SIDE_WIDTH), { min: 240, max: 480, start: 320 });
});

test("a width is clamped to the range, so a drag or a key can never make the sidebar vanish or fill the window", () => {
  assert.equal(m.clampSideWidth(0), 240);
  assert.equal(m.clampSideWidth(-500), 240);
  assert.equal(m.clampSideWidth(239), 240);
  assert.equal(m.clampSideWidth(240), 240);
  assert.equal(m.clampSideWidth(333.6), 334);
  assert.equal(m.clampSideWidth(480), 480);
  assert.equal(m.clampSideWidth(481), 480);
  assert.equal(m.clampSideWidth(5000), 480);
  assert.equal(m.clampSideWidth(Infinity), 320, "not a usable number: the default");
  assert.equal(m.clampSideWidth(NaN), 320);
});

test("a saved layout is read back as it was saved", () => {
  for (const layout of [{ collapsed: false, width: 320 }, { collapsed: true, width: 400 }, { collapsed: false, width: 240 }, { collapsed: true, width: 480 }]) {
    assert.deepEqual(plain(m.readSideLayout(JSON.stringify(layout))), layout);
  }
});

test("nothing saved, or a damaged or out-of-range value, gives a usable layout and never hides the list", () => {
  const expanded = { collapsed: false, width: 320 };
  assert.deepEqual(plain(m.readSideLayout(null)), expanded);
  assert.deepEqual(plain(m.readSideLayout("")), expanded);
  assert.deepEqual(plain(m.readSideLayout("{not json")), expanded);
  assert.deepEqual(plain(m.readSideLayout("null")), expanded);
  assert.deepEqual(plain(m.readSideLayout("[]")), expanded);
  assert.deepEqual(plain(m.readSideLayout('{"width":"wide","collapsed":"yes"}')), expanded, "wrong types");
  assert.deepEqual(plain(m.readSideLayout('{"width":0}')), { collapsed: false, width: 240 });
  assert.deepEqual(plain(m.readSideLayout('{"width":99999,"collapsed":true}')), { collapsed: true, width: 480 });
});

test("the head script draws the saved layout before the first paint, from the same key the page saves to", () => {
  const head = PAGE.slice(0, PAGE.indexOf("</head>"));
  assert.ok(head.includes("localStorage.getItem(SIDE_KEY)"), "the head script reads the saved layout");
  assert.ok(PAGE.includes("remember(SIDE_KEY, JSON.stringify(side))"), "the page saves it under the same key");
});
