import { isRecord } from "../providers/types.ts";

/** Where GitHub answers with the newest published release of Deorbital. Drafts and prereleases are left out by GitHub. */
export const RELEASES_URL = "https://api.github.com/repos/l0cky12/Deorbital/releases/latest";
/** The project on GitHub, which Settings > About links to. */
export const PROJECT_PAGE = "https://github.com/l0cky12/Deorbital";
/** The page Settings links to when the release source names no page of its own. */
export const RELEASES_PAGE = `${PROJECT_PAGE}/releases`;

/** A plain release number, with or without a leading "v": 1.2.3 or v1.2.3. Anything else (0.2.0-beta, 1.2) is refused. */
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export class InvalidVersion extends Error {}

function parse(version: string): [number, number, number] {
  const m = VERSION.exec(version.trim());
  if (!m) throw new InvalidVersion(`"${version}" is not a version like 1.2.3`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** -1 when a is older than b, 0 when they are the same release, 1 when a is newer. Throws InvalidVersion on anything else. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x[i]! < y[i]!) return -1;
    if (x[i]! > y[i]!) return 1;
  }
  return 0;
}

/** The release notes are shown in Settings as plain text, so a long one is cut here. */
const MAX_NOTES_CHARS = 20_000;

/** `notes` is the release's own description as GitHub has it, which may be empty. Settings shows it as text and never as HTML. */
export type Release = { version: string; url: string; notes: string };

/** Asks the release source for its newest release. Throws when it does not answer, answers with an error, or sends no tag. */
export async function fetchLatestRelease(url: string, timeoutMs = 5000): Promise<Release> {
  const res = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "deorbital" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`the release source answered HTTP ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body) || typeof body.tag_name !== "string") throw new Error("the release source sent no tag_name");
  // The page link goes into Settings as a link the owner clicks, so only an https address is passed on.
  const page = typeof body.html_url === "string" && body.html_url.startsWith("https://") ? body.html_url : RELEASES_PAGE;
  const notes = typeof body.body === "string" ? body.body.replaceAll("\r\n", "\n").trim().slice(0, MAX_NOTES_CHARS) : "";
  return { version: body.tag_name, url: page, notes };
}
