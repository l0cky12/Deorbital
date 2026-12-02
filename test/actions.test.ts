import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidAction, parseAction, parseActionResult } from "../src/devices/actions.ts";

test("every action in the shared format parses to itself", () => {
  const actions = [
    { type: "screenshot" },
    { type: "click", x: 10, y: 20 },
    { type: "click", x: 10, y: 20, button: "right" },
    { type: "double_click", x: 0, y: 0 },
    { type: "move", x: 1279, y: 799 },
    { type: "type", text: "hello, world" },
    { type: "key", keys: "ctrl+s" },
    { type: "key", keys: "Return" },
    { type: "scroll", x: 5, y: 6, direction: "down", amount: 3 },
    { type: "wait", ms: 500 },
  ];
  for (const a of actions) assert.deepEqual(parseAction(a), a);
});

test("anything else is refused, with the field that is wrong", () => {
  const bad: [unknown, RegExp][] = [
    [null, /must be an object/],
    [{ type: "ping" }, /type must be one of/],
    [{ type: "drag", x: 1, y: 1 }, /type must be one of/],
    [{ type: "screenshot", extra: 1 }, /unknown fields: extra/],
    [{ type: "click", x: 1 }, /needs y/],
    [{ type: "click", x: 1.5, y: 1 }, /x must be a whole number/],
    [{ type: "click", x: -1, y: 1 }, /x must be a whole number/],
    [{ type: "click", x: "1", y: 1 }, /x must be a whole number/],
    [{ type: "click", x: 1, y: 1, button: "back" }, /button must be one of/],
    [{ type: "double_click", x: 1, y: 1, button: "left" }, /unknown fields: button/],
    [{ type: "type", text: "" }, /text must be 1 to 2000 characters/],
    [{ type: "type", text: "x".repeat(2001) }, /text must be 1 to 2000 characters/],
    [{ type: "key", key: "Return" }, /unknown fields: key/],
    [{ type: "key", keys: "ctrl s" }, /keys must be a key or keys joined by "\+"/],
    [{ type: "key", keys: "ctrl++s" }, /keys must be a key or keys joined by "\+"/],
    [{ type: "scroll", x: 1, y: 1, direction: "sideways", amount: 1 }, /direction must be one of/],
    [{ type: "scroll", x: 1, y: 1, direction: "up", amount: 0 }, /amount must be a whole number from 1 to 50/],
    [{ type: "wait", ms: 10_001 }, /ms must be a whole number from 1 to 10000/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseAction(raw), (err: unknown) => err instanceof InvalidAction && message.test(err.message), JSON.stringify(raw));
});

test("a laptop's result is a screenshot or an error, and nothing else", () => {
  const shot = { mime: "image/jpeg", data: "AAAA", width: 1280, height: 800 };
  assert.deepEqual(parseActionResult({ ok: true, screenshot: shot }), { ok: true, screenshot: shot });
  assert.deepEqual(parseActionResult({ ok: false, error: "the screen is locked" }), { ok: false, error: "the screen is locked" });

  const bad: [unknown, RegExp][] = [
    [{ ok: true }, /needs a screenshot/],
    [{ ok: "yes", screenshot: shot }, /ok must be true or false/],
    [{ ok: true, screenshot: { ...shot, mime: "image/png" } }, /mime must be one of image\/jpeg/],
    [{ ok: true, screenshot: { ...shot, data: "not base64!" } }, /data must be base64/],
    [{ ok: true, screenshot: { ...shot, width: 0 } }, /width must be a whole number/],
    [{ ok: true, screenshot: { ...shot, scale: 2 } }, /unknown fields: scale/],
    [{ ok: true, screenshot: shot, error: "x" }, /unknown fields: error/],
    [{ ok: false }, /error must be 1 to 2000 characters/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseActionResult(raw), (err: unknown) => err instanceof InvalidAction && message.test(err.message), JSON.stringify(raw));
});
