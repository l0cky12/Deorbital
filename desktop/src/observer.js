// Injected by the Deorbital desktop shell at the start of every page in its window (top frame only).
// It watches the chat page's own poll of GET /api/notifications and keeps the keys ("approval:12",
// "question:3") of what waits on the person. It changes nothing the page sees, makes no request of
// its own and sends nothing anywhere. The page gets nothing to call: the shell reads the keys itself
// on its own schedule (READ in watch.rs). No text, bot name or id other than the key is kept.
(() => {
  const realFetch = window.fetch;
  if (typeof realFetch !== "function") return;
  let waiting = null; // null until the page has polled once: the shell then changes nothing
  const isRequest = (input) => typeof Request !== "undefined" && input instanceof Request;
  const isPoll = (input, init) => {
    try {
      const url = new URL(isRequest(input) ? input.url : String(input), location.href);
      const method = String((init && init.method) || (isRequest(input) ? input.method : "GET")).toUpperCase();
      return url.origin === location.origin && url.pathname === "/api/notifications" && method === "GET";
    } catch {
      return false;
    }
  };
  window.fetch = function (input, init) {
    const answer = realFetch.apply(this, arguments);
    if (isPoll(input, init)) {
      answer
        .then((res) => (res.ok ? res.clone().json() : null))
        .then((list) => {
          if (!Array.isArray(list)) return;
          waiting = list
            .filter((n) => n && (n.kind === "needs_approval" || n.kind === "question") && typeof n.key === "string")
            .map((n) => n.key);
        })
        .catch(() => {});
    }
    return answer; // the page gets the same response, unread
  };
  Object.defineProperty(window, "__deorbitalWaiting", { value: () => waiting });
})();
