/** The product token in our User-Agent, which is the name robots.txt files address us by. */
export const ROBOTS_AGENT = "deorbital";

export type RobotsVerdict = "allowed" | "unreadable" | "disallowed";

/**
 * What a site's robots.txt means for fetching `target` (path plus query). `answer` is the reply to GET /robots.txt, or
 * undefined when it moved off the host. RFC 9309: no robots.txt (4xx) allows all, and one that cannot be read (5xx, a move
 * off the host) allows nothing. Every fetcher of public pages goes through this one rule. A network error is the caller's
 * to report as itself, so it never reaches here.
 */
export function robotsVerdict(answer: { status: number; body: string } | undefined, target: string): RobotsVerdict {
  if (answer && answer.status >= 400 && answer.status < 500) return "allowed";
  if (!answer || answer.status !== 200) return "unreadable";
  return robotsAllows(answer.body, ROBOTS_AGENT, target) ? "allowed" : "disallowed";
}

/**
 * Decide whether robots.txt lets the product token `agent` fetch `target` (path plus query). Follows RFC 9309: the group naming
 * the agent wins over `*`, the longest matching rule wins, and Allow beats Disallow on a tie.
 */
export function robotsAllows(robotsTxt: string, agent: string, target: string): boolean {
  const token = agent.toLowerCase();
  const groups: { agents: string[]; rules: { allow: boolean; pattern: string }[] }[] = [];
  let collectingAgents = false;

  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "user-agent") {
      if (!collectingAgents) groups.push({ agents: [], rules: [] });
      groups[groups.length - 1].agents.push(value.toLowerCase());
      collectingAgents = true;
    } else if (field === "allow" || field === "disallow") {
      collectingAgents = false;
      // A rule before any user-agent line belongs to no group, so it binds nobody.
      groups.at(-1)?.rules.push({ allow: field === "allow", pattern: value });
    }
  }

  const named = groups.filter((g) => g.agents.includes(token));
  const chosen = named.length > 0 ? named : groups.filter((g) => g.agents.includes("*"));

  let best: { allow: boolean; length: number } | undefined;
  for (const { allow, pattern } of chosen.flatMap((g) => g.rules)) {
    // An empty Disallow allows everything and an empty Allow says nothing.
    if (pattern === "" || !matches(pattern, target)) continue;
    if (!best || pattern.length > best.length || (pattern.length === best.length && allow)) {
      best = { allow, length: pattern.length };
    }
  }
  return best?.allow ?? true;
}

/**
 * `*` matches any run of characters and a trailing `$` pins the end. Every other character is literal.
 * Matching the pieces left to right is exact for `*` alone and cannot backtrack, which a regex built from
 * a hostile robots.txt could.
 */
function matches(pattern: string, target: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  const first = parts[0];
  if (parts.length === 1) return anchored ? target === first : target.startsWith(first);
  if (!target.startsWith(first)) return false;

  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = target.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  const last = parts[parts.length - 1];
  return anchored ? target.length - last.length >= at && target.endsWith(last) : target.indexOf(last, at) >= 0;
}
