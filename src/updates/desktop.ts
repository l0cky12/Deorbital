import type { Exec } from "./exec.ts";

/**
 * The release bump (#402) rewrites the version in these three files on every release, so a change to them alone is no reason to
 * rebuild the desktop shell. Any other change under desktop/ is.
 */
const VERSION_FILES = ["desktop/Cargo.toml", "desktop/tauri.conf.json", "desktop/Cargo.lock"];

/** Cargo.toml without the `version` line of its [package] table. */
function withoutPackageVersion(toml: string): string {
  let table = "";
  return toml
    .split("\n")
    .filter((line) => {
      const header = /^\s*\[+([^\]]*)\]+/.exec(line);
      if (header) table = header[1]!.trim();
      return !(table === "package" && /^\s*version\s*=/.test(line));
    })
    .join("\n");
}

/** Cargo.lock without the `version` line that follows the entry for this crate. Entries for other crates keep theirs. */
function withoutOwnVersion(lock: string, crate: string): string {
  const lines = lock.split("\n");
  return lines.filter((line, i) => !(/^\s*version\s*=/.test(line) && lines[i - 1]?.trim() === `name = "${crate}"`)).join("\n");
}

/** tauri.conf.json as data without its top-level `version`, so spacing and key order do not count. Text that is not JSON is compared as it is. */
function withoutJsonVersion(text: string): string {
  try {
    const parsed: Record<string, unknown> = JSON.parse(text);
    delete parsed.version;
    return JSON.stringify(parsed);
  } catch {
    return text;
  }
}

function crateName(toml: string): string {
  return /^\s*name\s*=\s*"([^"]+)"/m.exec(toml.slice(toml.indexOf("[package]")))?.[1] ?? "";
}

/** Whether desktop/ differs between two commits in more than the release's version bump. */
export async function desktopChanged({ root, from, to, run }: { root: string; from: string; to: string; run: Exec }): Promise<boolean> {
  const git = (args: string[]) => run("git", args, { cwd: root, timeoutMs: 60_000 });
  const diff = await git(["diff", "--name-only", from, to, "--", "desktop"]);
  if (diff.code !== 0) return true; // cannot tell, so rebuild
  const changed = diff.stdout.split("\n").filter((f) => f !== "");
  if (changed.length === 0) return false;
  if (changed.some((f) => !VERSION_FILES.includes(f))) return true;

  const read = async (commit: string, file: string): Promise<string | null> => {
    const shown = await git(["show", `${commit}:${file}`]);
    return shown.code === 0 ? shown.stdout : null;
  };
  const crate = crateName((await read(to, "desktop/Cargo.toml")) ?? "");
  for (const file of changed) {
    const [before, after] = [await read(from, file), await read(to, file)];
    if (before === null || after === null) return true; // added or removed
    const strip = (text: string) => (file.endsWith("Cargo.toml") ? withoutPackageVersion(text) : file.endsWith("Cargo.lock") ? withoutOwnVersion(text, crate) : withoutJsonVersion(text));
    if (strip(before) !== strip(after)) return true;
  }
  return false;
}
