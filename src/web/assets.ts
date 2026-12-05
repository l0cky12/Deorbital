import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { PROVIDER_KINDS, type ProviderKind } from "../vault/vault.ts";

export type Asset = { type: string; body: string | Buffer };

/** Each provider kind's official icon, as the page asks for it: `/icons/<kind>.png`, from `src/web/icons/`. */
export const PROVIDER_ICONS: Record<ProviderKind, string> = Object.fromEntries(
  PROVIDER_KINDS.map((kind) => [kind, `/icons/${kind}.png`]),
) as Record<ProviderKind, string>;

/** The model picker's source as the page runs it: types stripped and `export` dropped, since it goes into chat.html's own script. */
const pickerScript = (dir: string): string =>
  stripTypeScriptTypes(readFileSync(join(dir, "model-picker.ts"), "utf8")).replace(/^export /gm, "");

/** The pages and files the server hands out as they are, by path. The chat page also carries the model picker, whose rules the tests import from `model-picker.ts`. */
export function loadAssets(dir: string = import.meta.dirname): Record<string, Asset> {
  const read = (file: string): string => readFileSync(join(dir, file), "utf8");
  const icons = Object.values(PROVIDER_ICONS).map((path): [string, Asset] => [
    path,
    { type: "image/png", body: readFileSync(join(dir, path)) },
  ]);
  // The Marketplace's app logos, `/logos/<app id>.svg`. Each was checked when added: no script, no outside reference.
  const logos = readdirSync(join(dir, "logos"))
    .filter((f) => f.endsWith(".svg"))
    .map((f): [string, Asset] => [`/logos/${f}`, { type: "image/svg+xml", body: readFileSync(join(dir, "logos", f)) }]);
  return {
    "/": { type: "text/html; charset=utf-8", body: read("chat.html").replace("/*MODEL_PICKER*/", () => pickerScript(dir)) },
    "/settings": { type: "text/html; charset=utf-8", body: read("settings.html") },
    "/marketplace": { type: "text/html; charset=utf-8", body: read("marketplace.html") },
    "/login": { type: "text/html; charset=utf-8", body: read("login.html") },
    "/app.css": { type: "text/css; charset=utf-8", body: read("app.css") },
    ...Object.fromEntries(icons),
    ...Object.fromEntries(logos),
  };
}
