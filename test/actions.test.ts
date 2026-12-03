import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidAction, parseAction, parseActionResult, parseLaptopAction, parseLocateResult, parseStep } from "../src/devices/actions.ts";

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
    { type: "type_secret", secret: "bank login" },
  ];
  for (const a of actions) assert.deepEqual(parseAction(a), a);
  assert.deepEqual(parseLaptopAction({ type: "type_secret", text: "hunter2" }), { type: "type_secret", text: "hunter2" }, "the laptop gets the value, never the name");
  assert.throws(() => parseLaptopAction({ type: "type_secret", secret: "bank" }), /unknown fields: secret/);
  assert.throws(() => parseAction({ type: "type_secret", text: "hunter2" }), /unknown fields: text/, "the model and the log get the name, never a value");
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
    [{ type: "type_secret", secret: "../etc" }, /secret must be the name of one of your owner's stored secrets/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseAction(raw), (err: unknown) => err instanceof InvalidAction && message.test(err.message), JSON.stringify(raw));
});

test("a laptop's result is a screenshot or an error, and nothing else", () => {
  const shot = { mime: "image/jpeg", data: "AAAA", width: 1280, height: 800 };
  const target = { id: "52428807", title: "Notes", class: "Gedit", program: "gedit" };
  assert.deepEqual(parseActionResult({ ok: true, screenshot: shot, target }), { ok: true, screenshot: shot, target });
  assert.deepEqual(parseActionResult({ ok: true, screenshot: shot, target: null }), { ok: true, screenshot: shot, target: null });
  assert.deepEqual(parseActionResult({ ok: false, error: "the screen is locked" }), { ok: false, error: "the screen is locked" });
  assert.deepEqual(parseActionResult({ ok: false, error: "not allowed", target }), { ok: false, error: "not allowed", target });

  const bad: [unknown, RegExp][] = [
    [{ ok: true, target: null }, /needs a screenshot/],
    [{ ok: true, screenshot: shot }, /needs target/],
    [{ ok: true, screenshot: shot, target: { id: "1", title: "x", class: "y" } }, /program must be text/],
    [{ ok: true, screenshot: shot, target: { title: "x", class: "y", program: "z" } }, /id must be 1 to 64 characters/],
    [{ ok: true, screenshot: shot, target: { ...target, pid: 4 } }, /unknown fields: pid/],
    [{ ok: "yes", screenshot: shot }, /ok must be true or false/],
    [{ ok: true, screenshot: { ...shot, mime: "image/png" }, target: null }, /mime must be one of image\/jpeg/],
    [{ ok: true, screenshot: { ...shot, data: "not base64!" }, target: null }, /data must be base64/],
    [{ ok: true, screenshot: { ...shot, width: 0 }, target: null }, /width must be a whole number/],
    [{ ok: true, screenshot: { ...shot, scale: 2 }, target: null }, /unknown fields: scale/],
    [{ ok: true, screenshot: shot, target: null, error: "x" }, /unknown fields: error/],
    [{ ok: false }, /error must be 1 to 2000 characters/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseActionResult(raw), (err: unknown) => err instanceof InvalidAction && message.test(err.message), JSON.stringify(raw));
});

test("the server's steps are locate, with a point or the keyboard, and act, with the allowed apps", () => {
  const steps = [
    { type: "locate", aim: { x: 3, y: 4 } },
    { type: "locate", aim: "keyboard" },
    { type: "act", action: { type: "click", x: 1, y: 2 }, allowed: [{ app: "firefox" }, { app: "firefox", title: "GitHub" }], approved: { id: "52428807", title: "GitHub", class: "firefox", program: "firefox" } },
    { type: "act", action: { type: "type_secret", text: "hunter2" }, allowed: [], approved: null },
  ];
  for (const st of steps) assert.deepEqual(parseStep(st), st);
  const bad: [unknown, RegExp][] = [
    [{ type: "locate", aim: "mouse" }, /aim must be a point or "keyboard"/],
    [{ type: "act", action: { type: "screenshot" }, approved: null }, /allowed apps must be a list/],
    [{ type: "act", action: { type: "screenshot" }, allowed: [] }, /target must be a window or null/],
    [{ type: "act", action: { type: "type_secret", secret: "bank" }, allowed: [], approved: null }, /unknown fields: secret/],
    [{ type: "act", action: { type: "screenshot" }, allowed: [{ app: "x", url: "y" }], approved: null }, /unknown fields: url/],
    [{ type: "drag" }, /type must be locate or act/],
  ];
  for (const [raw, message] of bad) assert.throws(() => parseStep(raw), (err: unknown) => err instanceof InvalidAction && message.test(err.message), JSON.stringify(raw));
  assert.deepEqual(parseLocateResult({ ok: true, target: null }), { ok: true, target: null });
  assert.throws(() => parseLocateResult({ ok: true }), /needs target/);
});
