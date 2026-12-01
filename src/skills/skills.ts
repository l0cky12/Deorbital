import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A skill is a folder `<dir>/<name>/SKILL.md`: a small header (name, description), then the instructions. */
export type SkillSummary = { name: string; description: string };
export type Skill = SkillSummary & { body: string };

export const SKILL_FILE = "SKILL.md";
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DESCRIPTION = 500;
export const MAX_SKILL_BYTES = 64 * 1024;

/**
 * Reads `---` header lines of `key: value`, then the body. Returns undefined if the file is not a valid skill
 * named `expected`: no header, a name that differs from its folder, no description, or a description too long.
 */
export function parseSkill(source: string, expected: string): Skill | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(source);
  if (!m) return undefined;
  const header = new Map<string, string>();
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line);
    if (kv) header.set(kv[1]!, kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  const description = header.get("description") ?? "";
  if (header.get("name") !== expected || description === "" || description.length > MAX_DESCRIPTION) return undefined;
  return { name: expected, description, body: m[2]!.trim() };
}

/**
 * The shared skills folder. Nothing is cached: a skill added, edited or removed on disk is seen on the next
 * call. A folder that is not a valid skill is skipped, and so is a symlink, so a skill cannot point outside
 * the folder. `list` reads only the header of each skill; `get` is the only call that returns a body.
 */
export function createSkills(dir: string) {
  function read(name: string): Skill | undefined {
    if (!SKILL_NAME.test(name)) return undefined;
    const file = join(dir, name, SKILL_FILE);
    try {
      if (lstatSync(join(dir, name)).isSymbolicLink()) return undefined;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) return undefined;
      return parseSkill(readFileSync(file, "utf8"), name);
    } catch {
      return undefined;
    }
  }

  return {
    dir,

    list(): SkillSummary[] {
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        return []; // no folder yet means no skills
      }
      return names.flatMap((n) => {
        const skill = read(n);
        return skill ? [{ name: skill.name, description: skill.description }] : [];
      });
    },

    get: read,
  };
}

export type Skills = ReturnType<typeof createSkills>;
