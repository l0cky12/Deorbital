import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { powershellPath } from "./windows.ts";
import { parseDisplay, X11Error } from "./x11.ts";

const TOOLS = [
  { command: "xdotool", package: "xdotool" },
  { command: "import", package: "ImageMagick" },
  { command: "convert", package: "ImageMagick" },
] as const;

const INSTALL = "On Debian or Ubuntu: sudo apt install xdotool imagemagick. On Fedora: sudo dnf install xdotool ImageMagick. On Arch: sudo pacman -S xdotool imagemagick.";

function onPath(command: string, path: string): boolean {
  return path.split(delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Why this laptop cannot run the client, one sentence each, or an empty list when it can. */
export function preflight(env: NodeJS.ProcessEnv, uid: number, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") {
    const powershell = powershellPath(env);
    return existsSync(powershell) ? [] : [`The client needs Windows PowerShell, which Windows 10 and 11 include, and it is not at ${powershell}.`];
  }
  if (platform !== "linux") return [`This client runs on Linux with X11 and on Windows, and this is ${platform}.`];
  const problems: string[] = [];
  if (uid === 0) problems.push("Do not run the client as root. Run it as the user who is signed in to the desktop, so the bot gets no more power than that user has.");
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland") {
    problems.push(
      "This is a Wayland session. Wayland does not let one program read the screen or send input to other programs without a portal, so this client only runs on X11. Sign out and pick an X11 session (often called \"GNOME on Xorg\" or \"Plasma (X11)\") on the sign-in screen.",
    );
  } else {
    try {
      parseDisplay(env.DISPLAY);
    } catch (err) {
      if (!(err instanceof X11Error)) throw err;
      problems.push(`${err.message}. Run the client from a terminal on the laptop's own desktop.`);
    }
  }
  const missing = TOOLS.filter((t) => !onPath(t.command, env.PATH ?? ""));
  if (missing.length > 0) {
    const packages = [...new Set(missing.map((t) => t.package))].join(" and ");
    problems.push(`The client needs ${packages}, and ${missing.map((t) => `\`${t.command}\``).join(", ")} is not installed. ${INSTALL}`);
  }
  return problems;
}
