import assert from "node:assert/strict";
import { test } from "node:test";
import { createLimiter, MAX_WAIT_S } from "../src/auth/limiter.ts";

test("each failure in a row doubles the wait, up to 15 minutes, and success clears it", () => {
  let t = 0;
  const limiter = createLimiter({ now: () => t });
  assert.equal(limiter.wait("a"), 0);
  const waits: number[] = [];
  for (let i = 0; i < 12; i++) {
    limiter.fail("a");
    waits.push(limiter.wait("a"));
    t += limiter.wait("a") * 1000; // wait it out, then fail again
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900]);
  assert.equal(limiter.wait("b"), 0, "another address is not held back");

  limiter.fail("a");
  limiter.succeed("a");
  assert.equal(limiter.wait("a"), 0);
  limiter.fail("a");
  assert.equal(limiter.wait("a"), 1, "starts over after a success");
});

test("an address quiet for longer than the longest wait starts over", () => {
  let t = 0;
  const limiter = createLimiter({ now: () => t });
  for (let i = 0; i < 5; i++) {
    limiter.fail("a");
    t += limiter.wait("a") * 1000;
  }
  t += MAX_WAIT_S * 1000;
  limiter.fail("a");
  assert.equal(limiter.wait("a"), 1);
});

test("the map stays bounded, dropping forgotten addresses first and then the oldest", () => {
  let t = 0;
  const limiter = createLimiter({ now: () => t, maxAddresses: 3 });
  limiter.fail("old");
  t += (1 + MAX_WAIT_S) * 1000;
  limiter.fail("a");
  limiter.fail("b");
  limiter.fail("c");
  assert.equal(limiter.size, 3);
  assert.equal(limiter.wait("a"), 1, "the forgotten address went, not a live one");
  limiter.fail("d");
  assert.equal(limiter.size, 3);
  assert.equal(limiter.wait("a"), 0, "then the oldest live one goes");
  assert.equal(limiter.wait("d"), 1);
});
