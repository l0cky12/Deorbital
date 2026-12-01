import { decode } from "./html-text.ts";

export const DUCKDUCKGO_HTML = "https://html.duckduckgo.com/html/";

export type DuckHit = { title: string; url: string; content: string };

const ANCHOR = /<a\b[^>]*\bclass="result__a"[^>]*>([\s\S]*?)<\/a>/g;
const SNIPPET = /<a\b[^>]*\bclass="result__snippet"[^>]*>([\s\S]*?)<\/a>/;

const text = (html: string) => decode(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

/** Result links go through `/l/?uddg=<target>`. Anything else, such as an ad redirect, is not a hit. */
function target(tag: string): string | undefined {
  const href = /\bhref="([^"]*)"/.exec(tag)?.[1];
  if (href === undefined) return undefined;
  try {
    const uddg = new URL(decode(href), DUCKDUCKGO_HTML).searchParams.get("uddg");
    return uddg !== null && /^https?:\/\//i.test(uddg) ? uddg : undefined;
  } catch {
    return undefined;
  }
}

/** Reads hits out of the DuckDuckGo HTML results page, in page order. */
export function parseDuckDuckGo(html: string): DuckHit[] {
  const anchors = [...html.matchAll(ANCHOR)];
  const hits: DuckHit[] = [];
  anchors.forEach((m, i) => {
    const url = target(m[0]);
    if (url === undefined) return;
    const end = anchors[i + 1]?.index ?? html.length;
    const snippet = SNIPPET.exec(html.slice(m.index + m[0].length, end))?.[1] ?? "";
    hits.push({ url, title: text(m[1]) || url, content: text(snippet) });
  });
  return hits;
}
