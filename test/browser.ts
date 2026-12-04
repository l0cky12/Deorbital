import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";

// The repo's own Playwright and the Chromium it pins, for the tests that need a real browser. Locally, run
// `npx playwright install chromium` once. A checkout without it skips those tests; CI (CI=true) installs it in ci.yml, and
// a missing browser there fails the test instead of skipping it.

/** A reason to skip the browser tests, or false to run them. In CI there is never a reason: the test fails at launch. */
export const browserMissing = (): string | false =>
  process.env.CI || existsSync(chromium.executablePath()) ? false : "Chromium is not installed; run `npx playwright install chromium`";

export const launchChromium = (): Promise<Browser> => chromium.launch();
