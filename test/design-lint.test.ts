import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// The visual rules for the pages, as checks. A blinded eval showed an agent needs no design prose beside them.
// A new violation fails here with the file and the value. To allow a legacy
// value, add it to LEGACY with a reason; the list may only shrink.

const WEB = join(import.meta.dirname, "..", "src", "web");
const FILES = ["app.css", "chat.html", "settings.html", "login.html", "marketplace.html"];
const read = (name: string) => readFileSync(join(WEB, name), "utf8");

/** Values that predate the rule. Each entry is `file value` and may not be used by a new page. */
const LEGACY = new Set([
  "app.css font-size 1.05rem",
  "chat.html border-radius 10px",
]);

const WEIGHTS = new Set(["400", "600"]);
const SIZES = new Set(["13px", "14px", "16px", "18px", "24px"]);
const RADII = new Set(["0", "4px", "8px", "12px", "14px", "999px", "50%", "inherit"]);

function declared(css: string, prop: string): string[] {
  return [...css.matchAll(new RegExp(`(?<![\\w-])${prop}:\\s*([^;}"]+)`, "g"))].map((m) => m[1]!.trim());
}

function violations(prop: string, allowed: Set<string>): string[] {
  const out: string[] = [];
  for (const file of FILES) {
    for (const value of declared(read(file), prop)) {
      if (value.startsWith("var(") || value === "inherit") continue;
      for (const token of prop === "border-radius" ? value.split(/\s+/) : [value]) {
        if (!allowed.has(token) && !LEGACY.has(`${file} ${prop} ${token}`)) out.push(`${file}: ${prop}: ${token}`);
      }
    }
  }
  return [...new Set(out)];
}

test("font weights are regular or semibold", () => {
  assert.deepEqual(violations("font-weight", WEIGHTS), []);
});

test("font sizes come from the type scale 13, 14, 16, 18, 24", () => {
  assert.deepEqual(violations("font-size", SIZES), []);
});

test("radii come from the radius set", () => {
  assert.deepEqual(violations("border-radius", RADII), []);
});

test("LEGACY entries are still in use, so the list only shrinks", () => {
  const live = new Set<string>();
  for (const file of FILES) {
    for (const prop of ["font-size", "border-radius"]) {
      for (const value of declared(read(file), prop)) live.add(`${file} ${prop} ${value}`);
    }
  }
  assert.deepEqual([...LEGACY].filter((entry) => !live.has(entry)), []);
});

test("hex colours are defined once, in the :root blocks of app.css, and every page styles from the variables", () => {
  const HEX = /#[0-9a-fA-F]{6}\b/g;
  const withoutRoot = read("app.css").replace(/:root[^{]*\{[^}]*\}/g, "");
  assert.deepEqual(withoutRoot.match(HEX) ?? [], [], "app.css hard-codes a colour outside :root");
  for (const file of FILES.filter((f) => f !== "app.css")) {
    assert.deepEqual(read(file).match(HEX) ?? [], [], `${file} hard-codes a colour`);
  }
});

test("no gradients, no inline style attributes, no emoji, no icon fonts", () => {
  for (const file of FILES) {
    const text = read(file);
    assert.doesNotMatch(text, /gradient\(/, `${file} has a gradient`);
    assert.doesNotMatch(text, /\sstyle=["']/, `${file} has an inline style attribute`);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, `${file} has an emoji`);
    assert.doesNotMatch(text, /@font-face/, `${file} loads a font`);
  }
});

test("the only blurred shadow is var(--shadow); other shadows are zero-blur rings", () => {
  for (const file of FILES) {
    for (const value of declared(read(file), "box-shadow")) {
      for (const layer of value.split(/,(?![^(]*\))/).map((l) => l.trim())) {
        if (layer === "none" || layer === "var(--shadow)") continue;
        const lengths = layer.replace(/^inset\s+/, "").split(/\s+/).slice(0, 3);
        assert.equal(lengths[2], "0", `${file}: box-shadow layer "${layer}" blurs; use var(--shadow) or a spread ring`);
      }
    }
  }
});

// Contrast: WCAG ratios computed from the tokens in app.css, so no page of prose has to quote them.
type Rgb = [number, number, number];
function tokens(scheme: "light" | "dark"): Record<string, string> {
  const css = read("app.css");
  const block = (scheme === "light" ? /:root, \.theme-light\s*\{([^}]*)\}/ : /:root\[data-theme="dark"\], \.theme-dark\s*\{([^}]*)\}/).exec(css)![1]!;
  const light = scheme === "dark" ? tokens("light") : {};
  const out = { ...light };
  for (const m of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}
function parse(value: string, t: Record<string, string>, under: Rgb): Rgb {
  const v = value.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb;
  const rgba = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(v);
  if (rgba) {
    const a = Number(rgba[4]);
    return [1, 2, 3].map((i) => Math.round(Number(rgba[i]) * a + under[i - 1]! * (1 - a))) as Rgb;
  }
  const mix = /^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, var\((--[\w-]+)\)\)$/.exec(v);
  if (mix) {
    const a = Number(mix[2]) / 100;
    const x = parse(t[mix[1]!]!, t, under);
    const y = parse(t[mix[3]!]!, t, under);
    return [0, 1, 2].map((i) => Math.round(x[i]! * a + y[i]! * (1 - a))) as Rgb;
  }
  throw new Error(`cannot read colour ${value}`);
}
const lum = (c: Rgb) => {
  const [r, g, b] = c.map((n) => { const s = n / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };

for (const scheme of ["light", "dark"] as const) {
  test(`text colours reach 4.5:1 on the fills they sit on (${scheme})`, () => {
    const t = tokens(scheme);
    const bg = parse(t["--bg"]!, t, [0, 0, 0]);
    const surface = parse(t["--surface"]!, t, bg);
    const on = (name: string, under: Rgb) => parse(t[name]!, t, under);
    const pairs: [string, Rgb, Rgb][] = [
      ["text on bg", on("--text", bg), bg],
      ["text on surface", on("--text", surface), surface],
      ["muted on bg", on("--muted", bg), bg],
      ["muted on surface", on("--muted", surface), surface],
      ["text on --hover over bg", on("--text", bg), on("--hover", bg)],
      ["text on --tint over bg", on("--text", bg), on("--tint", bg)],
      ["text on --accent-soft", on("--text", bg), on("--accent-soft", bg)],
      ["error-text on error-bg", on("--error-text", bg), on("--error-bg", bg)],
      ["ok-text on ok-bg", on("--ok-text", bg), on("--ok-bg", bg)],
      ["accent-text on accent", on("--accent-text", bg), on("--accent", bg)],
    ];
    const low = pairs.filter(([, fg, back]) => ratio(fg, back) < 4.5).map(([name, fg, back]) => `${name}: ${ratio(fg, back).toFixed(2)}`);
    assert.deepEqual(low, []);
  });
}

test("the dark palette sets every colour the light one does, except the bot colours and the mono font they share", () => {
  const names = (block: RegExp) => [...block.exec(read("app.css"))![1]!.matchAll(/(--[\w-]+):/g)].map((m) => m[1]!);
  const light = names(/:root, \.theme-light\s*\{([^}]*)\}/).filter((n) => !/^--(bot-|mono)/.test(n));
  assert.deepEqual(names(/:root\[data-theme="dark"\], \.theme-dark\s*\{([^}]*)\}/).sort(), light.sort());
});

test("every page sets its theme in the head with the same script, before the body paints", () => {
  const script = (file: string) => /<link rel="stylesheet" href="\/app\.css">\n(<script>[\s\S]*?<\/script>)/.exec(read(file))?.[1];
  const pages = FILES.filter((f) => f.endsWith(".html"));
  const first = script(pages[0]!);
  assert.match(first ?? "", /dataset\.theme =/, `${pages[0]} sets data-theme right after app.css`);
  for (const file of pages) {
    assert.equal(script(file), first, `${file} runs the same theme script as ${pages[0]}`);
    assert.ok(read(file).indexOf(first!) < read(file).indexOf("<body"), `${file} sets the theme before <body>`);
  }
});

// The vocabulary rule: the page says "chat", never "conversation", and never "agent".
// This reads the markup a person sees before any script runs; strings a script writes are not covered.
const SAID_BEFORE = new Set(["chat.html Publish agent"]); // a deliberate label, pinned by test/bot-panel.test.ts

test("pages never say 'agent' or 'conversation' in their markup", () => {
  const found: string[] = [];
  for (const file of FILES.filter((f) => f.endsWith(".html"))) {
    const markup = read(file).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, "");
    const shown = [
      ...[...markup.matchAll(/>([^<>]+)</g)].map((m) => m[1]!),
      ...[...markup.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map((m) => m[1]!),
    ];
    for (const text of shown) {
      if (/\b(agents?|conversations?)\b/i.test(text) && !SAID_BEFORE.has(`${file} ${text.trim()}`)) found.push(`${file}: "${text.trim()}"`);
    }
  }
  assert.deepEqual(found, []);
});

test("the model picker's rail, rows, search, buttons and Effort select reach 44px under 720px and on touch", () => {
  const block = /@media \(pointer: coarse\), \(max-width: 719\.98px\) \{([\s\S]*?)\n  \}/.exec(read("chat.html"))?.[1] ?? "";
  assert.notEqual(block, "", "chat.html has no touch block for the picker");
  const missing = [".mp-tab", ".mp-row", ".mp-search", ".mp-action", ".mp-effort"].filter((sel) => !new RegExp(`\\${sel} \\{[^}]*(?<![\\w-])(min-)?height: 44px`).test(block));
  assert.deepEqual(missing, []);
  assert.match(block, /\.mp-rail \{[^}]*width: 56px/, "the rail widens to hold 44px icons");
});
