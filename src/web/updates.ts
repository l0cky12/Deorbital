import { compareVersions, type Release } from "../updates/updates.ts";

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
};

const SIX_HOURS = 6 * 60 * 60 * 1000;

/**
 * The check behind the Settings notice. It only reads: nothing is downloaded or installed. The source is asked when Settings
 * asks, at most once per cacheMs, and a check that fails or gets a version it cannot read says "no update".
 */
export function createUpdatesApi({ current, latest, onError = () => {}, cacheMs = SIX_HOURS, now = Date.now }: UpdatesDeps) {
  compareVersions(current, current); // a bad version in package.json is a build mistake, so it stops the start
  const none: UpdateStatus = { current, available: false, latest: null, url: null };
  let cached: { at: number; status: Promise<UpdateStatus> } | undefined;

  async function check(): Promise<UpdateStatus> {
    try {
      const release = await latest();
      if (compareVersions(release.version, current) <= 0) return none;
      return { current, available: true, latest: release.version.replace(/^v/, ""), url: release.url };
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      return none;
    }
  }

  return {
    status(): Promise<UpdateStatus> {
      if (!cached || now() - cached.at >= cacheMs) cached = { at: now(), status: check() };
      return cached.status;
    },
  };
}

export type UpdatesApi = ReturnType<typeof createUpdatesApi>;
