import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The pages and files the server hands out as they are, by path. */
export function loadAssets(dir: string = import.meta.dirname): Record<string, { type: string; body: string }> {
  const read = (file: string): string => readFileSync(join(dir, file), "utf8");
  return {
    "/": { type: "text/html; charset=utf-8", body: read("chat.html") },
    "/settings": { type: "text/html; charset=utf-8", body: read("settings.html") },
    "/usage": { type: "text/html; charset=utf-8", body: read("usage.html") },
    "/login": { type: "text/html; charset=utf-8", body: read("login.html") },
    "/app.css": { type: "text/css; charset=utf-8", body: read("app.css") },
  };
}
