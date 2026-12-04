import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export type Attachment = { name: string; path: string; size: number };

export type AttachmentLimits = {
  maxFiles: number;
  maxBytes: number;
  /** Lower-case, with the dot. A file with any other extension is refused. */
  extensions: readonly string[];
};

/** Documents, data and source. Nothing here is run: files are saved without the execute bit and never opened by the server. */
export const DEFAULT_EXTENSIONS: readonly string[] = [
  ".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".log", ".ini",
  ".sql", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".docx", ".xlsx", ".pptx",
  ".js", ".mjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".php",
];

export const DEFAULT_LIMITS: AttachmentLimits = { maxFiles: 5, maxBytes: 5 * 1024 * 1024, extensions: DEFAULT_EXTENSIONS };

export const ATTACHMENTS_DIR = "attachments";

/** A name that is safe as one path segment. What the browser sent is a hint, never a path. */
export function safeName(raw: string): string {
  const cleaned = basename(raw.replace(/\\/g, "/"))
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(-100);
  return cleaned === "" ? "file" : cleaned;
}

/** Why a streamed file was refused. The message is shown to the user. */
export class RefusedFile extends Error {
  reason: "too_large" | "empty";
  constructor(reason: "too_large" | "empty", message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Write a file as it arrives to `<workspace>/attachments/<random>/<name>`, created new and not executable. Bytes
 * are counted as they come, so a file over `maxBytes` stops the write and is never held whole in memory. The folder
 * is removed if the stream ends early, errors, goes over the limit or turns out empty.
 */
export async function saveStream(workspace: string, rawName: string, body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Attachment> {
  const real = attachmentsRoot(workspace);
  const folder = randomUUID().slice(0, 8);
  const dir = join(real, folder);
  const name = safeName(rawName);
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) done(new RefusedFile("too_large", `${name} is larger than ${maxBytes} bytes`));
      else done(null, chunk);
    },
  });
  mkdirSync(dir);
  try {
    await pipeline(body, count, createWriteStream(join(dir, name), { flags: "wx", mode: 0o644 }));
    if (size === 0) throw new RefusedFile("empty", `${name} is empty`);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { name, path: [ATTACHMENTS_DIR, folder, name].join("/"), size };
}

/** The workspace's attachments folder, created if needed. Throws if it is not a real directory inside the workspace. */
function attachmentsRoot(workspace: string): string {
  mkdirSync(workspace, { recursive: true });
  const root = join(workspace, ATTACHMENTS_DIR);
  mkdirSync(root, { recursive: true });
  const real = realpathSync(root);
  const inside = relative(realpathSync(workspace), real);
  if (inside !== ATTACHMENTS_DIR) {
    throw new Error("the workspace attachments folder is not a plain folder inside the workspace");
  }
  return real;
}

export function removeAttachments(workspace: string, saved: Attachment[]): void {
  for (const a of saved) rmSync(join(workspace, ...a.path.split("/").slice(0, 2)), { recursive: true, force: true });
}

/** What the bot reads after the user's words: where each file is, relative to its working folder. */
export function describeAttachments(list: Attachment[]): string {
  if (list.length === 0) return "";
  const lines = list.map((a) => `- ${a.path} (${a.size} bytes, uploaded as "${a.name}")`);
  return `[The user attached ${list.length === 1 ? "a file" : "files"} to this message. ${list.length === 1 ? "It is" : "They are"} saved in your workspace:\n${lines.join("\n")}]`;
}


/** A message as the bot reads it: the user's words, then where the attached files are. */
export const withAttachments = (text: string, list: Attachment[]): string =>
  list.length === 0 ? text : `${text}\n${describeAttachments(list)}`;
