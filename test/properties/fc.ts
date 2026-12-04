import fc from "fast-check";

const CI_SEED = 354;
const requested = process.env.FC_SEED;
const seed = requested !== undefined && requested !== "" ? Number(requested) : process.env.CI ? CI_SEED : undefined;
if (seed !== undefined && !Number.isInteger(seed)) throw new Error(`FC_SEED must be a whole number, got "${requested}"`);

/**
 * CI runs one fixed seed, so a red check there always replays. Elsewhere each run draws a new seed, and a failing
 * property prints it: replay with `FC_SEED=<seed> npm test`. `FC_RUNS=5000` searches harder than the default 100.
 */
fc.configureGlobal({ seed, numRuns: Number(process.env.FC_RUNS ?? 100) });

export { fc };
