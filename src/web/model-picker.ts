// The model picker in a chat's header: a provider rail, a search field and a list of models, in a popover. This file holds the
// rules (which models a search keeps, where an arrow key goes) as plain functions the tests import, and the popover itself,
// which the page and the tests both run. The server strips the types and puts the file into chat.html, so it has no imports
// and every name here is unique on the page.

export type PickerProvider = { id: string; name: string; kind: string; /** Off hides the provider from the rail, except for the bot that is still on it. A missing flag counts as on. */ enabled?: boolean };
/** `hidden` is a model the owner turned off in Settings: it is listed under "Hidden models", not among the rows. */
export type PickerModel = { id: string; name: string; isDefault?: boolean; hidden?: boolean; /** The effort levels the model accepts, none for a model without any. */ efforts?: string[]; defaultEffort?: string | null };
export type PickerRuntime = { installed: boolean; version: string | null };
export type PickerCatalog = { models: PickerModel[]; runtime: PickerRuntime | null };
/** What a catalog call throws when the models cannot be listed: `code` says why. */
export type PickerFailure = Error & { code?: string; runtime?: PickerRuntime | null };
/** `effortSeq` counts every change to `effort`; a save names the count it saw. */
export type PickerBot = { id: string; providerId: string; model: string; effort?: string | null; effortSeq?: number };
/** What a failed effort save throws: `status` 409 means the bot's effort moved since it was read. */
export type EffortFailure = Error & { status?: number };

export type PickerDeps = {
  /** The element that holds the trigger, `#model-trigger`. The page rewrites it, so clicks are caught here. */
  anchor: HTMLElement;
  popover: HTMLElement;
  /** The bot the header shows. The picker closes itself when this changes. */
  shownBot: () => { id: string } | undefined;
  /** Read each time it opens: the bot as stored, and the providers. */
  loadBot: () => Promise<PickerBot>;
  loadProviders: () => Promise<PickerProvider[]>;
  loadCatalog: (providerId: string, fresh: boolean) => Promise<PickerCatalog>;
  save: (providerId: string, model: string) => Promise<void>;
  /** Saves the bot's effort (null for the model's default) against the `seq` last read, and returns the bot as stored. A stale `seq` throws with status 409. */
  saveEffort: (effort: string | null, seq: number) => Promise<PickerBot>;
  kindLabel: (kind: string) => string;
  /** The kind's icon, or null for a kind the page has none for. */
  iconFor: (kind: string) => string | null;
  settingsHref: string;
};

export type PickerKey = "ArrowUp" | "ArrowDown" | "Home" | "End";
const STEPS: Record<PickerKey, (index: number, count: number) => number> = {
  ArrowUp: (i) => i - 1,
  ArrowDown: (i) => i + 1,
  Home: () => 0,
  End: (_, n) => n - 1,
};
export const isPickerKey = (key: string): key is PickerKey => key in STEPS;

/** Where an arrow, Home or End key goes in a list of `count`. It stops at either end and never wraps. */
export function stepIndex(count: number, index: number, key: PickerKey): number {
  if (count === 0) return -1;
  return Math.min(count - 1, Math.max(0, STEPS[key](index, count)));
}

/** The models whose name or id has the search in it, in their own order. An empty search keeps them all. */
export function matchModels(models: PickerModel[], query: string): PickerModel[] {
  const q = query.trim().toLowerCase();
  if (q === "") return models;
  return models.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
}

/** The search as an id, when it is not one of the models, so it can be picked anyway. A search with a space in it is not an id. */
export function typedId(models: PickerModel[], query: string): string | null {
  const q = query.trim();
  return q === "" || /\s/.test(q) || models.some((m) => m.id === q) ? null : q;
}

/** What each rail icon carries: a dot on the bot's own provider, and a number on the second and later provider of one kind. */
export function railMarks(providers: PickerProvider[], ownId: string | null): { dot: boolean; number: number | null }[] {
  const seen = new Map<string, number>();
  return providers.map((p) => {
    const n = (seen.get(p.kind) ?? 0) + 1;
    seen.set(p.kind, n);
    return { dot: p.id === ownId, number: n > 1 ? n : null };
  });
}

/** The providers the rail lists: the ones that are on, and the bot's own even when it is off, since the bot still runs there. */
export function railProviders(providers: PickerProvider[], ownId: string | null): PickerProvider[] {
  return providers.filter((p) => p.enabled !== false || p.id === ownId);
}

/** The effort levels to offer: the model's own, plus the saved one when the model no longer lists it, so the control never shows a level the bot is not on. */
export function effortOptions(levels: string[], saved: string | null): string[] {
  return saved === null || levels.includes(saved) ? levels : [...levels, saved];
}

/** The count line: every model, or how many the search keeps. */
export function countText(shown: number, total: number, searching: boolean): string {
  const noun = total === 1 ? "model" : "models";
  return searching ? shown + " of " + total + " " + noun : total + " " + noun;
}

type Pane =
  | { state: "loading" }
  | { state: "ready"; catalog: PickerCatalog }
  | { state: "failed" | "not-installed"; message: string; runtime: PickerRuntime | null };

const CACHE_MS = 60_000;

/** Builds the popover inside `deps.popover` and wires the trigger. Returns what the page calls: `sync` when the header changes. */
export function mountModelPicker(deps: PickerDeps): { open(): void; close(): void; sync(): void } {
  const { anchor, popover } = deps;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { role?: string } = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
    const { role, ...rest } = props;
    const node = Object.assign(document.createElement(tag), rest);
    if (role) node.setAttribute("role", role);
    node.append(...kids);
    return node;
  };
  const trigger = () => anchor.querySelector<HTMLElement>("#model-trigger");

  let isOpen = false;
  let openedFor: string | null = null;
  let own: PickerBot | null = null;
  let providers: PickerProvider[] = [];
  let selected = -1;
  let pane: Pane = { state: "loading" };
  let query = "";
  let hiddenOpen = false;
  let saving = false;
  let savingEffort = false;
  let asked = 0;
  const cache = new Map<string, { at: number; catalog: PickerCatalog }>();

  const rail = el("div", { className: "mp-rail", role: "tablist" });
  rail.setAttribute("aria-orientation", "vertical");
  rail.setAttribute("aria-label", "Providers");
  const name = el("h2", { className: "mp-name-head", id: "mp-title" });
  const runtime = el("p", { className: "mp-runtime" });
  const search = el("input", { className: "mp-search", type: "search", placeholder: "Search models", autocomplete: "off", spellcheck: false });
  search.setAttribute("aria-label", "Search models");
  const count = el("p", { className: "mp-count", role: "status" });
  const body = el("div", { className: "mp-body" });
  const status = el("p", { className: "mp-error", role: "alert", hidden: true });
  const effortSelect = el("select", { className: "mp-effort", id: "mp-effort" });
  const foot = el("div", { className: "mp-foot" }, el("label", { className: "mp-effort-label", htmlFor: "mp-effort", textContent: "Effort" }), effortSelect);
  const main = el("div", { className: "mp-pane", role: "tabpanel" }, name, runtime, search, count, body, status);
  main.dataset.own = "false";
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", "Choose a model");
  popover.append(rail, main);

  const mark = (p: PickerProvider): HTMLElement => {
    const span = el("span", { className: "mp-mark" });
    const src = deps.iconFor(p.kind);
    const letter = () => span.replaceChildren(Array.from(p.name.trim())[0] ?? "?");
    if (!src) letter();
    else {
      const img = el("img", { src, alt: "" });
      img.addEventListener("error", letter);
      span.append(img);
    }
    return span;
  };

  function renderRail(): void {
    const marks = railMarks(providers, own?.providerId ?? null);
    rail.replaceChildren(
      ...providers.map((p, i) => {
        const tab = el("button", { type: "button", className: "mp-tab", role: "tab", title: p.name + " (" + deps.kindLabel(p.kind) + ")" }, mark(p));
        tab.id = "mp-tab-" + i;
        tab.dataset.index = String(i);
        tab.tabIndex = i === selected ? 0 : -1;
        tab.setAttribute("aria-selected", String(i === selected));
        tab.setAttribute("aria-label", p.name + (marks[i]!.dot ? ", this bot's provider" : "") + (p.enabled === false ? ", off" : ""));
        if (p.enabled === false) tab.classList.add("mp-off");
        if (marks[i]!.dot) tab.append(el("span", { className: "mp-dot" }));
        if (marks[i]!.number) tab.append(el("span", { className: "mp-num", textContent: String(marks[i]!.number) }));
        return tab;
      }),
    );
    main.setAttribute("aria-labelledby", "mp-tab-" + selected);
  }

  const current = (): PickerProvider | undefined => providers[selected];
  const listed = (): PickerModel[] => (pane.state === "ready" ? pane.catalog.models : []);

  function renderHead(): void {
    const p = current();
    name.textContent = p?.name ?? "";
    const rt = pane.state === "ready" ? pane.catalog.runtime : pane.state === "loading" ? null : pane.runtime;
    const off = p?.enabled === false;
    runtime.textContent = p ? [deps.kindLabel(p.kind), off ? "Off" : rt?.installed === false ? "not installed" : rt?.version].filter(Boolean).join(" · ") : "";
    main.classList.toggle("mp-off", off);
    renderFoot();
  }

  /** The Effort control shows on the bot's own provider when its model lists levels, off or not, and nowhere else. */
  function renderFoot(): void {
    const onOwn = own !== null && current()?.id === own.providerId;
    main.dataset.own = String(onOwn);
    const model = onOwn && pane.state === "ready" ? pane.catalog.models.find((m) => m.id === own!.model) : undefined;
    const levels = model?.efforts ?? [];
    if (levels.length === 0) return foot.remove();
    main.append(foot);
    const saved = own!.effort ?? null;
    const byDefault = model!.defaultEffort ? "Model default (" + model!.defaultEffort + ")" : "Model default";
    effortSelect.replaceChildren(el("option", { value: "", textContent: byDefault }), ...effortOptions(levels, saved).map((l) => el("option", { value: l, textContent: l })));
    effortSelect.value = saved ?? "";
    effortSelect.disabled = savingEffort;
  }

  function row(model: PickerModel, typed: boolean): HTMLElement {
    const on = own !== null && current()?.id === own.providerId && own.model === model.id;
    const label = el("span", { className: "mp-label" }, typed ? "Use " + model.id : model.name);
    const node = el("div", { className: "mp-row", role: "radio", title: model.id }, el("span", { className: "mp-radio" }), label);
    if (model.isDefault) node.append(el("span", { className: "mp-tag", textContent: "default" }));
    node.tabIndex = -1;
    node.dataset.id = model.id;
    node.setAttribute("aria-checked", String(on));
    return node;
  }

  /** The last row of the list: opens the hidden models as rows. A search holds it open, so it does nothing then. */
  function hiddenRow(number: number, open: boolean): HTMLElement {
    const node = el("div", { className: "mp-row mp-more", role: "button" }, el("span", { className: "mp-label", textContent: "Hidden models" }), el("span", { className: "mp-chip", textContent: String(number) }), el("span", { className: "mp-chev" }));
    node.tabIndex = -1;
    node.setAttribute("aria-expanded", String(open));
    return node;
  }

  function stateBlock(text: string, action?: { label: string; run(): void } | { label: string; href: string }): HTMLElement {
    const block = el("div", { className: "mp-state" }, el("p", { textContent: text }));
    if (action && "run" in action) block.append(el("button", { type: "button", className: "mp-action", textContent: action.label, onclick: action.run }));
    else if (action) block.append(el("a", { className: "mp-action", href: action.href, textContent: action.label }));
    return block;
  }

  function renderBody(): void {
    const all = listed();
    const visible = all.filter((m) => !m.hidden);
    const hidden = all.filter((m) => m.hidden);
    const keptVisible = matchModels(visible, query);
    const keptHidden = matchModels(hidden, query);
    const nothingKept = keptVisible.length + keptHidden.length === 0;
    const typed = nothingKept ? typedId(all, query) : null; // an id is offered only when nothing else matches, so a half-typed name does not bring one
    const searching = query.trim() !== "";
    const counted = searching ? { shown: keptVisible.length + keptHidden.length, total: all.length } : { shown: visible.length, total: visible.length };
    count.textContent = pane.state === "ready" ? countText(counted.shown, counted.total, searching) : "";
    const parts: Node[] = [];
    if (pane.state === "loading") parts.push(stateBlock("Loading models…"));
    else if (pane.state === "not-installed") parts.push(stateBlock(pane.message, { label: "Check again", run: () => void load(true) }));
    else if (pane.state === "failed") parts.push(stateBlock("Could not load the models: " + pane.message, { label: "Try again", run: () => void load(true) }));
    else if (all.length === 0) parts.push(stateBlock("This provider shows no models. Type a model id above, or turn some on in Settings.", { label: "Open Providers", href: deps.settingsHref }));
    else if (visible.length === 0) parts.push(stateBlock("Every model of this provider is hidden. Open Hidden models below to pick one, or turn some on in Settings.", { label: "Open Providers", href: deps.settingsHref }));
    else if (nothingKept && !typed) parts.push(stateBlock("No model matches “" + query.trim() + "”."));
    const list = el("div", { className: "mp-list", tabIndex: -1 }); // Chromium makes a scrolling list a tab stop; the arrow keys already move through its rows
    const group = (label: string, models: PickerModel[]): HTMLElement => {
      const node = el("div", { className: "mp-group", role: "radiogroup" });
      node.setAttribute("aria-label", label);
      node.append(...models.map((m) => row(m, m.id === typed)));
      return node;
    };
    if (keptVisible.length > 0) list.append(group("Models", keptVisible));
    if (typed) list.append(group("Models", [{ id: typed, name: typed }]));
    if (hidden.length > 0) {
      const open = hiddenOpen || searching;
      list.append(hiddenRow(searching ? keptHidden.length : hidden.length, open));
      if (open && keptHidden.length > 0) list.append(group("Hidden models", keptHidden));
    }
    if (list.children.length > 0) parts.push(list);
    body.replaceChildren(...parts);
    body.setAttribute("aria-busy", String(pane.state === "loading" || saving));
  }

  const rows = (): HTMLElement[] => [...body.querySelectorAll<HTMLElement>(".mp-row")];
  const pickable = (): HTMLElement[] => rows().filter((r) => r.getAttribute("role") === "radio");
  /** Opens or closes the hidden models, and keeps the focus on the row so the arrow keys carry on from it. */
  function toggleHidden(): void {
    if (query.trim() !== "") return;
    hiddenOpen = !hiddenOpen;
    renderBody();
    body.querySelector<HTMLElement>(".mp-more")?.focus();
  }
  const showError = (text: string | null): void => {
    status.hidden = text === null;
    status.textContent = text ?? "";
  };

  /** A bot whose model is hidden would not see it checked, so its provider opens with the hidden models showing. */
  const ownIsHidden = (catalog: PickerCatalog): boolean => own !== null && current()?.id === own.providerId && catalog.models.some((m) => m.hidden && m.id === own!.model);

  async function load(fresh: boolean): Promise<void> {
    const p = current();
    if (!p) return;
    const mine = ++asked;
    const hit = cache.get(p.id);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) {
      pane = { state: "ready", catalog: hit.catalog };
      hiddenOpen = ownIsHidden(hit.catalog);
    } else {
      pane = { state: "loading" };
      renderHead();
      renderBody();
      try {
        const catalog = await deps.loadCatalog(p.id, fresh);
        if (mine !== asked) return;
        cache.set(p.id, { at: Date.now(), catalog });
        pane = { state: "ready", catalog };
        hiddenOpen = ownIsHidden(catalog);
      } catch (err) {
        if (mine !== asked) return;
        const e = err as PickerFailure;
        pane = { state: e.code === "not-installed" ? "not-installed" : "failed", message: e.code === "not-installed" ? p.name + " is not installed on this machine." : e.message, runtime: e.runtime ?? null };
      }
    }
    renderHead();
    renderBody();
  }

  function choose(index: number, focus: boolean): void {
    if (index < 0 || index >= providers.length || index === selected) return;
    selected = index;
    query = "";
    hiddenOpen = false;
    search.value = "";
    showError(null);
    renderRail();
    if (focus) document.getElementById("mp-tab-" + index)?.focus();
    void load(false);
  }

  async function pick(model: string): Promise<void> {
    const p = current();
    if (!p || saving) return;
    if (own && own.providerId === p.id && own.model === model) return close();
    saving = true;
    showError(null);
    body.setAttribute("aria-busy", "true");
    try {
      await deps.save(p.id, model);
      saving = false;
      close();
    } catch (err) {
      saving = false;
      body.setAttribute("aria-busy", "false");
      showError("Could not save: " + (err as Error).message);
    }
  }

  /** Saves a changed level. A 409 means another tab or a model switch moved it: the saved level comes back into the control and nothing is retried. */
  async function setEffort(value: string): Promise<void> {
    const before = own;
    if (!before || savingEffort) return;
    savingEffort = true;
    effortSelect.disabled = true;
    showError(null);
    try {
      const saved = await deps.saveEffort(value === "" ? null : value, before.effortSeq ?? 0);
      if (own === before) own = saved;
    } catch (err) {
      const e = err as EffortFailure;
      const fresh = e.status === 409 ? await deps.loadBot().catch(() => null) : null;
      if (fresh) {
        if (own === before) own = fresh;
        showError("This bot's effort was changed somewhere else. It shows the saved level now.");
      } else showError("Could not save the effort: " + e.message);
    }
    savingEffort = false;
    renderFoot();
  }
  effortSelect.addEventListener("change", () => void setEffort(effortSelect.value));

  rail.addEventListener("click", (e) => {
    const tab = (e.target as HTMLElement).closest<HTMLElement>(".mp-tab");
    if (tab) choose(Number(tab.dataset.index), false);
  });
  rail.addEventListener("keydown", (e) => {
    if (!isPickerKey(e.key)) return;
    e.preventDefault();
    choose(stepIndex(providers.length, selected, e.key), true);
  });

  search.addEventListener("input", () => {
    query = search.value;
    renderBody();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const all = rows();
      (all.find((r) => r.getAttribute("aria-checked") === "true") ?? all[0])?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = pickable()[0];
      if (first) void pick(first.dataset.id!);
    }
  });

  body.addEventListener("click", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".mp-row");
    if (!r) return;
    if (r.classList.contains("mp-more")) toggleHidden();
    else void pick(r.dataset.id!);
  });
  body.addEventListener("keydown", (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>(".mp-row");
    if (!r) return;
    const all = rows();
    const here = all.indexOf(r);
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (r.classList.contains("mp-more")) toggleHidden();
      else void pick(r.dataset.id!);
    } else if (e.key === "ArrowUp" && here === 0) {
      e.preventDefault();
      search.focus();
    } else if (isPickerKey(e.key)) {
      e.preventDefault();
      all[stepIndex(all.length, here, e.key)]?.focus();
    }
  });

  popover.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  const onPointerDown = (e: Event): void => {
    const target = e.target as Node;
    if (!popover.contains(target) && !anchor.contains(target)) close();
  };

  async function open(): Promise<void> {
    const shown = deps.shownBot();
    if (!shown || isOpen) return;
    isOpen = true;
    openedFor = shown.id;
    own = null;
    providers = [];
    selected = -1;
    query = "";
    hiddenOpen = false;
    search.value = "";
    showError(null);
    pane = { state: "loading" };
    popover.hidden = false;
    trigger()?.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onPointerDown, true);
    renderRail();
    renderHead();
    renderBody();
    search.focus();
    const mine = ++asked;
    try {
      const [bot, list] = await Promise.all([deps.loadBot(), deps.loadProviders()]);
      if (!isOpen || mine !== asked) return;
      own = bot;
      providers = railProviders(list, bot.providerId);
      const at = providers.findIndex((p) => p.id === bot.providerId);
      selected = at >= 0 ? at : 0;
      renderRail();
      await load(false);
    } catch (err) {
      if (!isOpen || mine !== asked) return;
      pane = { state: "failed", message: (err as Error).message, runtime: null };
      renderBody();
    }
  }

  function close(): void {
    if (!isOpen) return;
    isOpen = false;
    asked++;
    popover.hidden = true;
    document.removeEventListener("pointerdown", onPointerDown, true);
    const t = trigger();
    t?.setAttribute("aria-expanded", "false");
    if (popover.contains(document.activeElement)) t?.focus();
  }

  anchor.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest("#model-trigger")) return;
    if (isOpen) close();
    else void open();
  });

  return {
    open: () => void open(),
    close,
    /** The header changed: a bot picked from the sidebar closes the popover that was open for the last one. */
    sync() {
      if (isOpen && deps.shownBot()?.id !== openedFor) close();
    },
  };
}
