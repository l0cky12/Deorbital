import assert from "node:assert/strict";
import { test } from "node:test";
import { runProcess } from "../src/providers/process.ts";

test("a stopped CLI settles once it has exited, even when a child of it holds its output open", async () => {
  const stop = new AbortController();
  const started = Date.now();
  const run = runProcess("sh", ["-c", "sleep 3 & sleep 3"], { signal: stop.signal });
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(run, { name: "AbortError" });
  assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);
});

test("a CLI stopped after it exited, while a child of it still holds its output open, settles at once", async () => {
  const stop = new AbortController();
  const started = Date.now();
  const run = runProcess("sh", ["-c", "sleep 3 &"], { signal: stop.signal });
  setTimeout(() => stop.abort(), 250);
  await assert.rejects(run, { name: "AbortError" });
  assert.ok(Date.now() - started < 2000, `settled after ${Date.now() - started} ms`);
});
