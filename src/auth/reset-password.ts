import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { openDb } from "../db/open.ts";
import { LOCAL_OWNER } from "../db/owner.ts";
import { createAuth } from "./auth.ts";
import { passwordProblem } from "./password.ts";

// Run with `npm run reset-password` to set the owner's password, whether or not one is set, and end every session.
// Reads the same DEORBITAL_DATA_DIR as the server. Local only: nothing is sent anywhere. It works while the server
// runs, because the server reads the password and sessions from the database on every request.
const dataDir = resolve(process.env.DEORBITAL_DATA_DIR ?? "data");
const live = join(dataDir, "app.db");

/** Why the command will not go on. It leaves the password and sessions as they were. */
class Refused extends Error {}

/** One line typed on a terminal, not echoed. readline reads the keys, so arrows and backspace edit the line as usual. Ctrl+C or Ctrl+D gives up. */
function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  return new Promise((resolve, reject) => {
    let answered = false;
    rl.on("close", () => {
      process.stdout.write("\n");
      if (!answered) reject(new Refused("cancelled. Nothing changed."));
    });
    rl.on("SIGINT", () => rl.close());
    rl.question("", (line) => {
      answered = true;
      rl.close();
      resolve(line);
    });
  });
}

/** The new password, twice. Hidden on a terminal; from the first two lines of stdin otherwise. */
async function readPasswordTwice(): Promise<[string, string]> {
  if (process.stdin.isTTY) return [await readHidden("New password: "), await readHidden("Type it again: ")];
  const rl = createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator]();
  const first = await lines.next();
  const second = await lines.next();
  rl.close(); // the producer may keep stdin open, and two lines are all this needs
  process.stdin.pause();
  if (first.done || second.done) throw new Refused("give the new password on two lines of input. Nothing changed.");
  return [first.value, second.value];
}

async function reset(): Promise<void> {
  if (!existsSync(live)) throw new Refused(`no database at ${live}. Start Deorbital once first, or set DEORBITAL_DATA_DIR to its data folder.`);
  const [password, again] = await readPasswordTwice();
  if (password !== again) throw new Refused("the two passwords are not the same. Nothing changed.");
  const problem = passwordProblem(password);
  if (problem) throw new Refused(`${problem}. Nothing changed.`);

  const db = openDb(live);
  try {
    const auth = createAuth(db, { required: true });
    const had = auth.hasPassword(LOCAL_OWNER);
    await auth.setPassword(LOCAL_OWNER, password);
    console.log(`Deorbital: ${had ? "replaced the password" : "set a password"} in ${live} and signed out every browser.`);
    console.log("Sign in with the new password.");
  } finally {
    db.close();
  }
}

try {
  await reset();
} catch (err) {
  if (!(err instanceof Refused)) throw err;
  console.error(`Deorbital: ${err.message}`);
  process.exitCode = 1;
}
