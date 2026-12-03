#!/usr/bin/env node
// A stand-in laptop on Deorbital's signed link, for driving the computer tool without a real laptop client.
//   node fake-laptop.mjs <app url> <pairing code> <screenshot.jpg> [width] [height]
// It claims the code, opens the signed stream, and answers every action with the same JPEG, signed with its own key.
// Every point and the keyboard are in one window, FAKE_WINDOW (JSON {"id","title","class","program"}), by default a text
// editor.
// Each step it receives is printed as one JSON line, so the log is the record of what the bot did. A secret's value
// is printed only as the first 12 hex digits of its SHA-256, so the log proves it arrived without holding it.
// It signs and checks messages from the README's description of the link, not from the app's code.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const [base, code, imagePath, width = "1280", height = "800"] = process.argv.slice(2);
if (!base || !code || !imagePath) {
  console.error("usage: fake-laptop.mjs <app url> <pairing code> <screenshot.jpg> [width] [height]");
  process.exit(2);
}
const jpeg = readFileSync(imagePath).toString("base64");
const WINDOW = JSON.parse(process.env.FAKE_WINDOW ?? '{"id":"4194792","title":"Untitled Document 1 - gedit","class":"Gedit","program":"gedit"}');
const lower = (s) => s.toLowerCase();
const allows = (rules, w) =>
  rules.some((r) => (lower(r.app) === lower(w.class) || lower(r.app) === lower(w.program)) && (r.title === undefined || lower(w.title).includes(lower(r.title))));
const touchesWindow = (a) => a.type !== "screenshot" && a.type !== "wait";
const shown = (a) => (a.type === "type_secret" ? { type: a.type, sha256: createHash("sha256").update(a.text).digest("hex").slice(0, 12) } : a);
const log = (event) => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));

const claim = await fetch(`${base}/api/devices/claim`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code, name: "Test laptop", platform: "Linux (fake)" }),
});
if (claim.status !== 201) throw new Error(`claim answered ${claim.status}: ${await claim.text()}`);
const { device, secret } = await claim.json();
log({ event: "paired", deviceId: device.id });

const sign = (direction, seq, timestamp, body) =>
  "sha256=" + createHmac("sha256", secret).update(`deorbital-link/1\n${direction}\n${device.id}\n${seq}\n${timestamp}\n`).update(body).digest("hex");
let mySeq = 0;
const headers = (body) => {
  const seq = ++mySeq;
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { "x-deorbital-timestamp": timestamp, "x-deorbital-sequence": String(seq), "x-deorbital-signature": sign("to-server", seq, timestamp, body) };
};

async function answer(id, result) {
  const body = JSON.stringify({ id, result });
  const res = await fetch(`${base}/api/devices/${device.id}/link`, { method: "POST", headers: { ...headers(body), "content-type": "application/json" }, body });
  log({ event: "answered", id, status: res.status });
}

const hello = JSON.stringify({ platform: "Linux (fake)", screen: { width: Number(width), height: Number(height) } });
const stream = await fetch(`${base}/api/devices/${device.id}/link`, { headers: { ...headers(hello), "x-deorbital-hello": hello } });
if (stream.status !== 200) throw new Error(`the stream answered ${stream.status}: ${await stream.text()}`);
log({ event: "connected" });

let lastSeq = 0;
let pending = "";
const decoder = new TextDecoder();
for await (const bytes of stream.body) {
  pending += decoder.decode(bytes, { stream: true });
  let end;
  while ((end = pending.indexOf("\n\n")) >= 0) {
    const event = pending.slice(0, end);
    pending = pending.slice(end + 2);
    const data = event.split("\n").find((l) => l.startsWith("data: "));
    if (!data) continue;
    const frame = JSON.parse(data.slice(6));
    const expected = Buffer.from(sign("to-laptop", frame.seq, frame.timestamp, frame.body));
    const given = Buffer.from(frame.signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || frame.seq <= lastSeq) {
      log({ event: "refused", seq: frame.seq });
      continue;
    }
    lastSeq = frame.seq;
    const message = JSON.parse(frame.body);
    if (message.type !== "action") {
      log({ event: message.type });
      continue;
    }
    const step = message.action;
    if (step.type === "ping") {
      log({ event: "ping" });
      await answer(message.id, { pong: true });
    } else if (step.type === "locate") {
      log({ event: "locate", aim: step.aim, window: WINDOW });
      await answer(message.id, { ok: true, target: WINDOW });
    } else if (touchesWindow(step.action) && !allows(step.allowed, WINDOW)) {
      log({ event: "refused", action: shown(step.action), allowed: step.allowed, window: WINDOW });
      await answer(message.id, { ok: false, error: `${WINDOW.program} is not one of the apps this bot may use`, target: WINDOW });
    } else {
      log({ event: "action", action: shown(step.action), allowed: step.allowed });
      const target = touchesWindow(step.action) ? WINDOW : null;
      await answer(message.id, { ok: true, screenshot: { mime: "image/jpeg", data: jpeg, width: Number(width), height: Number(height) }, target });
    }
  }
}
log({ event: "stream ended" });
