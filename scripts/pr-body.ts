// Checks a pull request body against .github/pull_request_template.md.
// CI runs it with the body in $PR_BODY: node scripts/pr-body.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TEMPLATE = join(import.meta.dirname, "..", ".github", "pull_request_template.md");

/** Returns what is wrong with the body, or an empty list. */
export function checkPrBody(body: string, template: string = readFileSync(TEMPLATE, "utf8")): string[] {
  const problems: string[] = [];
  const first = body.split("\n").find((line) => line.trim() !== "") ?? "";
  if (!/^(Fixes|Refs) #\d+$|^No issue$/.test(first.trim())) {
    problems.push(`The first line must be "Fixes #N", "Refs #N" or "No issue", not ${JSON.stringify(first.trim())}.`);
  }
  const wanted = [...template.matchAll(/^## .+$/gm)].map((m) => m[0]);
  const found = [...body.matchAll(/^## .+$/gm)].map((m) => m[0]);
  let at = 0;
  for (const heading of wanted) {
    const i = found.indexOf(heading, at);
    if (i < 0) problems.push(`Missing the heading "${heading}" (in the template's order).`);
    else at = i + 1;
  }
  for (const heading of wanted) {
    const m = new RegExp(`^${heading}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(body);
    if (m && m[1]!.replace(/<!--[\s\S]*?-->/g, "").trim() === "") problems.push(`The section "${heading}" is empty.`);
  }
  return problems;
}

if (import.meta.main) {
  const problems = checkPrBody(process.env.PR_BODY ?? "");
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(problems.length ? 1 : 0);
}
