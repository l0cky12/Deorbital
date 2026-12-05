import { isRecord } from "../providers/types.ts";
import { UpdateRefused } from "../updates/apply.ts";
import type { Journal } from "../updates/journal.ts";
import { compareVersions, type Release } from "../updates/updates.ts";
import { HttpError } from "./http.ts";

/**
 * What Settings shows about versions. `latest`, `url` and `notes` are null when no newer release is known. `checkedAt` is when the
 * release source was last asked (milliseconds since the epoch), and `checkFailed` says that last ask got no usable answer.
 */
export type UpdateStatus = { current: string; available: boolean; latest: string | null; url: string | null; notes: string | null; checkedAt: number; checkFailed: boolean };

export type UpdatesDeps = {
  /** The version this server runs, from package.json. */
  current: string;
  /** Asks the release source for its newest release. */
  latest: () => Promise<Release>;
  /** Told once per failed check, so a broken source is visible in the log. Settings only says the last check failed. */
  onError?: (message: string) => void;
  /** How long one answer, or one failure, is kept before the source is asked again. */
  cacheMs?: number;
  /** The shortest time between two asks, however often the Check button is pressed. */
  forceGapMs?: number;
  now?: () => number;
  /** Begins bringing the checkout to the release tag and answers once the refusals are past, or throws UpdateRefused with the reason and nothing changed. `finished` settles when the steps are over. */
  start?: (tag: string) => Promise<{ finished: Promise<void> }>;
  /** Why this host cannot restart itself after an update, or undefined when it can. Nothing is changed while this is set. */
  blocked?: string;
  /** The update journal: the running or last update, or null when there has been none. */
  progress?: () => Journal | null;
};

const SIX_HOURS = 6 * 60 * 60 * 1000;

/**
 * The check behind the Settings version box, and the one place that decides which release an update installs. The source is asked
 * at launch and every cacheMs by schedule(), and when Settings asks to check, but never more often than forceGapMs. A check that
 * fails or gets a version it cannot read says "no update". apply() starts installing the release status() named, and only for a
 * request that confirms that same version. It answers at once: progress() says how the steps are going.
 */
export function createUpdatesApi({ current, latest, onError = () => {}, cacheMs = SIX_HOURS, forceGapMs = 5000, now = Date.now, start, blocked, progress = () => null }: UpdatesDeps) {
  compareVersions(current, current); // a bad version in package.json is a build mistake, so it stops the start
  type Checked = { status: UpdateStatus; tag: string | null };
  let cached: { at: number; checked: Promise<Checked> } | undefined;
  let busy = false;

  async function check(at: number): Promise<Checked> {
    const none: UpdateStatus = { current, available: false, latest: null, url: null, notes: null, checkedAt: at, checkFailed: false };
    try {
      const release = await latest();
      if (compareVersions(release.version, current) <= 0) return { status: none, tag: null };
      return { status: { ...none, available: true, latest: release.version.replace(/^v/, ""), url: release.url, notes: release.notes }, tag: release.version };
    } catch (err) {
      onError(`could not check for a new version: ${err instanceof Error ? err.message : String(err)}`);
      return { status: { ...none, checkFailed: true }, tag: null };
    }
  }

  /** The last answer when it is younger than `windowMs`, else a new one. */
  const ask = (windowMs: number): Promise<Checked> => {
    if (!cached || now() - cached.at >= windowMs) cached = { at: now(), checked: check(now()) };
    return cached.checked;
  };

  return {
    async status(): Promise<UpdateStatus> {
      return (await ask(cacheMs)).status;
    },

    /** The Check button: asks the release source again even though the last answer is younger than cacheMs. */
    async check(): Promise<UpdateStatus> {
      return (await ask(forceGapMs)).status;
    },

    /** Checks now and every cacheMs, so a new release is known before anyone opens Settings. Answers the function that stops it. */
    schedule(): () => void {
      void ask(0);
      const timer = setInterval(() => void ask(0), cacheMs);
      timer.unref();
      return () => clearInterval(timer);
    },

    progress(): Journal | null {
      return progress();
    },

    /** Starts installing the newest release. Refuses, changing nothing, unless the body confirms the version Settings showed. */
    async apply(body: unknown): Promise<{ started: string }> {
      if (!isRecord(body) || body.confirm !== true) throw new HttpError(400, "confirm the update first");
      if (!start || blocked !== undefined) throw new HttpError(409, blocked ?? "this server cannot update itself");
      if (busy) throw new HttpError(409, "an update is already running");
      busy = true;
      let tag: string | null = null;
      let running = false;
      try {
        const found = await ask(cacheMs);
        const version = found.status.latest;
        tag = found.tag;
        if (!found.status.available || tag === null || version === null) throw new HttpError(409, "there is no newer release to install");
        if (body.version !== version) throw new HttpError(409, `the newest release is ${version}, not ${String(body.version)}. Reload Settings and confirm again`);
        const run = await start(tag);
        running = true;
        void run.finished.catch((err: unknown) => onError(`the update to ${tag} failed: ${err instanceof Error ? err.message : String(err)}`)).finally(() => (busy = false));
        return { started: version };
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err instanceof UpdateRefused) throw new HttpError(409, err.message);
        onError(`the update to ${tag ?? "the newest release"} failed: ${err instanceof Error ? err.message : String(err)}`);
        throw new HttpError(500, "the update failed unexpectedly. The old version is still running; the server log has the details");
      } finally {
        if (!running) busy = false;
      }
    },
  };
}

export type UpdatesApi = ReturnType<typeof createUpdatesApi>;
