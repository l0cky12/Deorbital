import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPrBody } from "../scripts/pr-body.ts";

const GOOD = "Fixes #12\n\n## Why\n\nA person lost a draft.\n\n## What changed\n\nKeeps the draft.\n\n## Verification\n\n`npm test`: 3 passed.\n";

test("a body that follows the template passes", () => {
  assert.deepEqual(checkPrBody(GOOD), []);
  assert.deepEqual(checkPrBody(GOOD.replace("Fixes #12", "No issue")), []);
  assert.deepEqual(checkPrBody(GOOD.replace("Fixes #12", "Refs #12")), []);
});

test("the issue line, the headings and their contents are required", () => {
  assert.equal(checkPrBody(GOOD.replace("Fixes #12", "Fix the draft")).length, 1);
  assert.equal(checkPrBody(GOOD.replace("Fixes #12", "Fixes #N")).length, 1);
  assert.equal(checkPrBody(GOOD.replace("## Verification", "## Testing")).length, 1);
  assert.match(checkPrBody(GOOD.replace("`npm test`: 3 passed.", "<!-- later -->"))[0]!, /Verification" is empty/);
  assert.equal(checkPrBody("").length, 4);
});

test("headings out of order fail", () => {
  const swapped = "Fixes #1\n\n## What changed\n\nx\n\n## Why\n\ny\n\n## Verification\n\nz\n";
  assert.equal(checkPrBody(swapped).length, 1);
});
