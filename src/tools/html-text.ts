export type Page = { title: string; text: string };

/** Content is dropped wholesale: the parser looks for the closing tag and jumps there. */
const RAW_TEXT = new Set(["script", "style", "noscript", "template", "textarea"]);
const RAW_END = new Map([...RAW_TEXT].map((name) => [name, new RegExp(`</${name}[\\s>/]`, "gi")]));

/** Page chrome and widgets. Everything inside is dropped, nested tags of the same name included. */
const CHROME = new Set(["nav", "aside", "footer", "svg", "iframe", "canvas", "select", "button"]);

const BLOCK = new Set(
  ("address article blockquote body br dd details div dl dt fieldset figcaption figure h1 h2 h3 h4 h5 h6 " +
    "header hr html legend li main ol p pre section summary table tr ul").split(" "),
);
const HEADING = /^h[1-6]$/;

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", bull: "•",
  middot: "·", laquo: "«", raquo: "»", times: "×", euro: "€", pound: "£", deg: "°",
};

export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] !== "#") return ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

const isNameChar = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 45 || c === 58;
const isLetter = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);

/**
 * Turn HTML into the text a person would read. A page with a `<main>` or `<article>` is read from there
 * alone, so menus and sidebars stay out. A page without one is read from `<body>` minus its chrome.
 *
 * One pass over the input with no backtracking, so a hostile page costs time in proportion to its size.
 * Line breaks inside `<pre>` are kept and indentation is not.
 */
export function extractText(html: string): Page {
  const root = /<main[\s>]/i.test(html) ? "main" : /<article[\s>]/i.test(html) ? "article" : null;
  const scoped = scan(html, root);
  return root && scoped.text === "" ? scan(html, null) : scoped;
}

function scan(html: string, root: string | null): Page {
  const n = html.length;
  const out: string[] = [];
  let title = "";
  let inTitle = false;
  let chromeName = "";
  let chromeDepth = 0;
  let rootDepth = 0;
  let preDepth = 0;
  let i = 0;

  const visible = () => chromeDepth === 0 && (root === null || rootDepth > 0);
  const text = (raw: string) => {
    if (inTitle) title += decode(raw);
    else if (visible()) out.push(preDepth > 0 ? decode(raw) : decode(raw).replace(/\s+/g, " "));
  };

  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      text(html.slice(i));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    i = lt;

    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const closing = html[i + 1] === "/";
    const nameStart = i + (closing ? 2 : 1);
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const end = html.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (nameStart >= n || !isLetter(html.charCodeAt(nameStart))) {
      text("<");
      i++;
      continue;
    }

    let j = nameStart;
    while (j < n && isNameChar(html.charCodeAt(j))) j++;
    const name = html.slice(nameStart, j).toLowerCase();

    // A quote opens an attribute value only right after "=", as in a browser; a stray one is text.
    let quote = "";
    let prev = "";
    for (; j < n; j++) {
      const c = html[j];
      if (quote) {
        if (c === quote) quote = "";
      } else if ((c === '"' || c === "'") && prev === "=") quote = c;
      else if (c === ">") break;
      if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") prev = c;
    }
    if (j >= n) break;
    const selfClosing = html[j - 1] === "/";
    i = j + 1;
    const opening = !closing && !selfClosing;

    if (opening && RAW_TEXT.has(name)) {
      const end = RAW_END.get(name) as RegExp;
      end.lastIndex = i;
      i = end.exec(html)?.index ?? n;
      continue;
    }
    if (CHROME.has(name)) {
      if (opening && (chromeDepth === 0 || name === chromeName)) {
        chromeName = name;
        chromeDepth++;
      } else if (closing && name === chromeName && chromeDepth > 0) chromeDepth--;
      continue;
    }
    if (chromeDepth > 0) continue;

    if (name === "title") inTitle = opening;
    else if (name === root) rootDepth = Math.max(0, rootDepth + (opening ? 1 : closing ? -1 : 0));
    else if (name === "pre") preDepth = Math.max(0, preDepth + (opening ? 1 : closing ? -1 : 0));

    if (!visible()) continue;
    if (name === "li") out.push(opening ? "\n- " : "");
    else if (HEADING.test(name)) out.push(opening ? "\n\n" : "\n");
    else if (BLOCK.has(name)) out.push("\n");
    else if ((name === "td" || name === "th") && closing) out.push(" ");
  }

  const lines = out.join("").split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());
  const kept = lines.filter((line, k) => line !== "" || (k > 0 && lines[k - 1] !== ""));
  return { title: title.replace(/\s+/g, " ").trim(), text: kept.join("\n").trim() };
}
