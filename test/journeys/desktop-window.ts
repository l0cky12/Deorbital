import type { BrowserContext, Page } from "playwright";

// A stand-in for the desktop window (desktop/src/main.rs), so a journey meets the same walls a person does there.
// - No second window: `window.open` returns null and a page that opens anyway is closed (`on_new_window` denies).
// - The window stays on the app's origin: a main-frame navigation anywhere else is refused (`on_navigation`).
// - `window.deorbitalOpenExternal(url)` (desktop/src/open.rs) is the one way out: the address is recorded as opened in the
//   person's own browser, and the page stays where it is.
// test/journeys/desktop-window.test.ts fails when the Rust side stops matching this.

export type Walls = {
  /** What the window refused, in words: an origin it would not go to, or a new window it would not open. */
  refused: string[];
  /** Addresses the page asked to open in the person's own browser. */
  openedOutside: string[];
};

export async function putUpDesktopWalls(context: BrowserContext, main: Page, origin: string): Promise<Walls> {
  const walls: Walls = { refused: [], openedOutside: [] };
  await context.exposeBinding("__deorbitalOpenedOutside", (_source, url: string) => void walls.openedOutside.push(url));
  await context.addInitScript(() => {
    const w = window as unknown as { deorbitalOpenExternal: (url: string) => void; __deorbitalOpenedOutside: (url: string) => void };
    window.open = () => null;
    w.deorbitalOpenExternal = (url) => w.__deorbitalOpenedOutside(String(url));
  });
  await context.route("**/*", (route, request) => {
    const frame = request.frame();
    const target = new URL(request.url());
    if (request.isNavigationRequest() && frame === frame.page().mainFrame() && target.origin !== origin) {
      walls.refused.push(`a page on ${target.origin}`);
      return route.abort("aborted");
    }
    return route.continue();
  });
  main.on("popup", (page) => {
    walls.refused.push(`a new window for ${page.url()}`);
    void page.close();
  });
  return walls;
}
