import type { BrowserContext, Page, Request } from "playwright";

// A stand-in for the desktop window (desktop/src/main.rs), so a journey meets the same walls a person does there.
// - No second window: `window.open` returns null, and any other new page is closed (`on_new_window` denies).
// - The main frame stays on the app's origin (`on_navigation`). A navigation to another origin is refused and the page
//   stays. Playwright does not route redirect hops, so a redirect that reaches another origin cannot be stopped here; it is
//   recorded in `escaped`, and `journey` fails on it, since the real window would have refused that page.
// - `window.deorbitalOpenExternal(url)` is the one way out (desktop/src/open.rs). The window hands the address to the
//   person's own browser only when `target()` allows it: https, a host, no user name or password. Anything else is refused.
// test/journeys/desktop-window.test.ts checks the Rust side still does this, and that this file does.

export type Walls = {
  /** What the window refused, in words. */
  refused: string[];
  /** Addresses the window handed to the person's own browser. */
  openedOutside: string[];
  /** Pages a redirect reached that the real window would have refused. A journey fails when this is not empty. */
  escaped: string[];
};

/** open.rs `target()`: the window gives the person's browser only an https address with a host and no user name or password. */
export function handedOut(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** Puts the walls up around `main`, which must be the context's only page and not have navigated yet. */
export async function putUpDesktopWalls(context: BrowserContext, main: Page, origin: string): Promise<Walls> {
  const walls: Walls = { refused: [], openedOutside: [], escaped: [] };
  await context.exposeBinding("__deorbitalOpenExternal", (_source, address: string) => {
    if (handedOut(address)) walls.openedOutside.push(address);
    else walls.refused.push(`handing ${address} to the person's browser`);
  });
  await context.addInitScript(() => {
    const w = window as unknown as { deorbitalOpenExternal: (url: string) => void; __deorbitalOpenExternal: (url: string) => void };
    window.open = () => null;
    w.deorbitalOpenExternal = (url) => w.__deorbitalOpenExternal(String(url));
  });
  context.on("page", (page) => {
    if (page === main) return;
    walls.refused.push(`a new window for ${page.url()}`);
    void page.close();
  });
  /** What a navigation is for. A new window's first request comes before its frame exists, so `frame()` throws. */
  const navigationOf = (request: Request): "main" | "subframe" | "new window" => {
    let frame;
    try {
      frame = request.frame();
    } catch {
      return "new window";
    }
    if (frame.parentFrame()) return "subframe";
    return frame.page() === main ? "main" : "new window";
  };
  await context.route("**/*", async (route, request) => {
    if (!request.isNavigationRequest()) return route.continue();
    const kind = navigationOf(request);
    if (kind === "subframe") return route.continue();
    if (kind === "new window") {
      walls.refused.push(`a new window for ${request.url()}`);
      return route.abort("aborted");
    }
    const target = new URL(request.url());
    if (target.origin !== origin) {
      walls.refused.push(`a page on ${target.origin}`);
      return route.abort("aborted");
    }
    return route.continue();
  });
  context.on("request", (request) => {
    if (!request.isNavigationRequest() || !request.redirectedFrom() || navigationOf(request) !== "main") return;
    const reached = new URL(request.url()).origin;
    if (reached !== origin) walls.escaped.push(`a page on ${reached}, reached through a redirect`);
  });
  return walls;
}

