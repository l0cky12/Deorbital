import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./process.ts";
import { startRelay, type Relay, type ScreenTools } from "./relay.ts";
import type { RunResult } from "./types.ts";

/** How often the run's limits and the kill switch are checked while the CLI thinks between calls. */
const WATCH_MS = 250;

/** A CLI as the screen route uses it: the version this route was tested on, and the words for its errors. */
export type ScreenCli = { name: string; command: string; tested: string };

const parts = (v: string): number[] => v.split(".").map(Number);
function older(found: string, tested: string): boolean {
  const [a, b] = [parts(found), parts(tested)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** The CLI's version, refused when older than the one this route was tested on. */
async function checkedVersion(cli: ScreenCli, signal: AbortSignal): Promise<string> {
  const { stdout } = await runProcess(cli.command, ["--version"], { signal });
  const found = /\d+\.\d+\.\d+/.exec(stdout)?.[0];
  if (!found) throw new Error(`could not read the version of ${cli.name} from "${stdout.trim().slice(0, 100)}"`);
  if (older(found, cli.tested)) {
    throw new Error(`a bot on ${cli.name} can use a laptop's screen only on version ${cli.tested} or newer, the version this was tested on. ${cli.command} is ${found}: update it, or switch the bot to an OpenRouter model.`);
  }
  return found;
}

/** Both CLIs refuse an option or feature they do not know. On a newer version that means the route needs updating. */
const GONE = /unknown option|unknown feature flag|unexpected argument|unrecognized/i;

/**
 * Run a CLI on a screen run. A relay hands the CLI the computer tool, and every call goes through the toolbox, so
 * approval, the allowed apps, the record and the kill switch apply as on OpenRouter. The run holds the laptop from the
 * start, and its limits are checked before each call and every quarter second. When a limit, the kill switch or the
 * caller ends the run, the hold on the laptop ends at once, which calls off its action; then the CLI is killed and the
 * relay closed. A limit's reason is the reply, as on OpenRouter.
 *
 * `launch` starts the CLI with the relay and a throwaway folder for its config, and must end it when `signal` aborts.
 */
export async function runOnScreen(
  cli: ScreenCli,
  tools: ScreenTools,
  opts: { signal?: AbortSignal; permissionTool: boolean },
  launch: (relay: Relay, dir: string, signal: AbortSignal) => Promise<RunResult>,
): Promise<RunResult> {
  const stop = new AbortController();
  let reason: string | undefined;
  const halt = (why: string): void => {
    reason ??= why;
    stop.abort();
  };
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
  let relay: Relay | undefined;
  let dir: string | undefined;
  let watch: NodeJS.Timeout | undefined;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(watch);
    tools.screen.end();
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    tools.screen.claim();
    watch = setInterval(() => {
      const why = tools.screen.stopReason({ rounds: relay?.steps ?? 0, spent: undefined, last: undefined });
      if (why !== undefined) halt(why);
    }, WATCH_MS);
    let version = "";
    try {
      version = await checkedVersion(cli, signal);
      relay = await startRelay(tools, { permissionTool: opts.permissionTool, signal, stop: halt });
      dir = await mkdtemp(join(tmpdir(), "deorbital-screen-")); // 0700, so only this user reads the relay's token in it
      const result = await launch(relay, dir, signal);
      return reason === undefined ? result : { text: reason };
    } catch (err) {
      if (reason !== undefined) return { text: reason };
      if (err instanceof Error && GONE.test(err.message)) {
        throw new Error(`${cli.name} ${version} refused an option the screen route needs (it was tested on ${cli.tested}): ${err.message}`);
      }
      throw err;
    }
  } finally {
    signal.removeEventListener("abort", release);
    release();
    await relay?.close(); // waits for the call in progress, so the record counts a step that reached the laptop
    if (relay) tools.screen.end({ steps: relay.steps });
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
