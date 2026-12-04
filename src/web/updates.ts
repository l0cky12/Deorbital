import { isRecord } from "../providers/types.ts";
import { UpdateRefused } from "../updates/apply.ts";
import { compareVersions, type Release } from "../updates/updates.ts";
import { HttpError } from "./http.ts";

/** What Settings needs to decide on the "New version available" link. `latest` and `url` are null when no newer release is known. */
export type UpdateStatus = { current: string; available: boolean; latest: string | null; url: string | null };

export type UpdatesDeps = {
  /** The version this server runs, from package.json. */
  current: string;
  /** Asks the release source for its newest release. */
  latest: () => Promise<Release>;
  /** Told once per failed check, so a broken source is visible in the log and never in Settings. */
  onError?: (message: string) => void;
  /** How long one answer, or one failure, is kept before the source is asked again. */
  cacheMs?: number;
  now?: () => number;
  /** Brings the checkout to the release tag, or throws UpdateRefused with the reason and the old version still in place. */
  apply?: (tag: string) => Promise<unknown>;
  /** Why this host cannot restart itself after an update, or undefined when it can. Nothing is changed while this is set. */
  blocked?: string;
  /** Stops the process so the service manager starts the new version. Called once, after the success answer is sent or the browser has gone away. */
  restart?: () => void;
};

const SIX_HOURS = 6 * 60 * 60 * 1000;

/**
 * The check behind the Settings notice, and the one place that decides which release an update installs. status() only reads:
 * the source is asked when Settings asks, at most once per cacheMs, and a check that fails or gets a version it cannot read
 * says "no update". apply() installs the release status() named, and only for a request that confirms that same version.
 */
export function createUpdatesApi({ current, latest, onError = () => {}, cacheMs = SIX_HOURS, now = Date.now, apply, blocked, restart = () => {} }: UpdatesDeps) {
  compareVersions(current, current); // a bad version in package.json is a build mistake, so it stops the start
  const none: UpdateStatus = { current, available: false, latest: null, url: null };
  type Checked = { status: UpdateStatus; tag: string | null };
  let cached: { at: number; checked: Promise<Checked> } | undefined;
  let busy = false;
  let restarting = false;

  async function check(): Promise<Checked> {
    try {
      const release = await latest();
      if (compareVersions(release.version, current) <= 0) return { status: none, tag: null };
      return { status: { current, available: true, latest: release.version.replace(/^v/, ""), url: release.url }, tag: release.version };
    } catch (err) {
      onError(`could not check for a new version: ${err instanceof Error ? err.message : String(err)}`);
      return { status: none, tag: null };
    }
  }

  const checked = (): Promise<Checked> => {
    if (!cached || now() - cached.at >= cacheMs) cached = { at: now(), checked: check() };
    return cached.checked;
  };

  return {
    async status(): Promise<UpdateStatus> {
      return (await checked()).status;
    },

    /** Installs the newest release. Refuses, changing nothing and not restarting, unless the body confirms the version Settings showed. */
    async apply(body: unknown): Promise<{ updated: string; restart: () => void }> {
      if (!isRecord(body) || body.confirm !== true) throw new HttpError(400, "confirm the update first");
      if (!apply || blocked !== undefined) throw new HttpError(409, blocked ?? "this server cannot update itself");
      if (restarting) throw new HttpError(409, "the update is installed and the server is restarting");
      if (busy) throw new HttpError(409, "an update is already running");
      busy = true;
      let tag: string | null = null;
      try {
        const found = await checked();
        const version = found.status.latest;
        tag = found.tag;
        if (!found.status.available || tag === null || version === null) throw new HttpError(409, "there is no newer release to install");
        if (body.version !== version) throw new HttpError(409, `the newest release is ${version}, not ${String(body.version)}. Reload Settings and confirm again`);
        await apply(tag);
        restarting = true;
        return { updated: version, restart };
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err instanceof UpdateRefused) throw new HttpError(409, err.message);
        onError(`the update to ${tag ?? "the newest release"} failed: ${err instanceof Error ? err.message : String(err)}`);
        throw new HttpError(500, "the update failed unexpectedly. The old version is still running; the server log has the details");
      } finally {
        busy = false;
      }
    },
  };
}

export type UpdatesApi = ReturnType<typeof createUpdatesApi>;
