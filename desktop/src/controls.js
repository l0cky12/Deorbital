// Injected by the Deorbital desktop shell at the start of every page in its window (top frame only).
// It tells the page how much room the floating window buttons take, as two CSS variables, and does
// nothing else: the page reads no state from the window and has nothing to call. The shell fills in
// __WIDTH__ and __HEIGHT__ (controls.rs).
(() => {
  const css = ":root { --window-controls: __WIDTH__px; --window-controls-h: __HEIGHT__px; }";
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  } catch {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
    });
  }
})();
