// Cloudmail in the browser. One file, no dependencies, served by the Worker under a nonce'd CSP: the page builds
// itself from the JSON API (docs/API.md), and a message's HTML is only ever shown in a sandboxed frame the Worker
// serves with its own policy (no scripts, no remote loads until asked).
// @ts-check

/** Seconds a sent message waits, so it can be taken back. */
const UNDO_S = 10;
/** Without live notices, how often the window looks for new mail. */
const POLL_MS = 60_000;
/** Where the Worker says the moment mail changes: a WebSocket to the user's own Watchers object (`{"event":"changed"}`). */
const WATCH_PATH = "/api/watch";
/** A word on a quiet socket now and then, so nothing between here and Cloudflare closes it for idling. */
const PING_MS = 30_000;
/** How long a tab suppresses the Watchers echo of its own mutation before expiring it. */
const ECHO_TTL_MS = 3_000;
/** Maximum fetched threads kept in tab RAM for instant switches. */
const THREAD_CACHE_MAX = 48;
/** Maximum live thread panes kept mounted (hidden) so revisiting a thread reuses its iframes without re-fetching. */
const THREAD_PANE_MAX = 16;
/** Bounded per-account IndexedDB cache shared with sw.js (cleared on sign-out, 401, or account switch). */
const IDB_NAME = "cloudmail-cache";
const IDB_VER = 1;
const IDB_STORES = ["meta", "views", "threads", "bodies"];
const IDB_THREAD_MAX = 150;
const IDB_THREAD_BYTES = 25 * 1024 * 1024;
const IDB_SINGLE_MAX = 6 * 1024 * 1024;
/** Text attachment previews render this many characters first so multi-megabyte logs stay responsive; the rest can be expanded or downloaded. */
const PREVIEW_MAX_CHARS = 500_000;

// ---------- small things ----------

/**
 * An element: `h("div", {class: "x", onclick: f, title: "t"}, child, "text", [more])`.
 * @param {string} tag
 * @param {Record<string, any> | null} [props]
 * @param {...any} kids
 * @returns {any}
 */
function h(tag, props, ...kids) {
  const el = /** @type {any} */ (document.createElement(tag));
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  append(el, kids);
  return el;
}
/** @param {Element} el @param {any[]} kids */
function append(el, kids) {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k instanceof Node ? k : String(k));
  }
}
/** @param {Element} el @param {...any} kids */
function fill(el, ...kids) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

const PATHS = {
  logo: "M3 5h18v14H3z M3 6l9 7 9-7",
  inbox: "M3 13h5l2 3h4l2-3h5 M5 5h14l2 8v6H3v-6z",
  screener: "M3 4h18l-7 8v6l-4 2v-8z",
  later: "M9 14 4 9l5-5 M4 9h11a5 5 0 0 1 0 10h-3",
  aside: "M6 3h12v18l-6-4-6 4z",
  snooze: "M10 2h4 M12 2v3 M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M12 10v3l2 2",
  drafts: "M4 20h4L20 8l-4-4L4 16z M14 6l4 4",
  sent: "M22 2 11 13 M22 2l-7 20-4-9-9-4z",
  archive: "M3 4h18v4H3z M5 8v12h14V8 M10 12h4",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z M21 21l-5-5",
  compose: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  back: "M15 18l-6-6 6-6",
  reply: "M9 14 4 9l5-5 M4 9h11a5 5 0 0 1 5 5v4",
  replyAll: "M7 14 2 9l5-5 M12 14 7 9l5-5 M7 9h9a5 5 0 0 1 5 5v4",
  trash: "M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14",
  unread: "M3 5h18v14H3z M3 6l9 7 9-7",
  image: "M3 5h18v14H3z M3 16l5-5 4 4 3-3 6 6 M15 9h.01",
  clip: "M21 11l-9 9a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  x: "M6 6l12 12 M18 6 6 18",
  download: "M12 3v12 M7 10l5 5 5-5 M5 21h14",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  keys: "M3 6h18v12H3z M7 10h.01 M11 10h.01 M15 10h.01 M8 14h8",
  star: "M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z",
  label: "M2 11V4h7l8 8-7 7z M5.5 7.5h.01 M13 4l8 8-7 7",
  forward: "M15 14l5-5-5-5 M20 9H9a5 5 0 0 0-5 5v4",
  plus: "M12 5v14 M5 12h14",
  signout: "M9 21H5V3h4 M16 17l5-5-5-5 M21 12H9",
  key: "M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8z M15.5 7.5l3 3 M18 5l2.5 2.5",
  bell: "M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9 M13.7 21a2 2 0 0 1-3.4 0",
  calendar: "M3 4h18v18H3z M16 2v4 M8 2v4 M3 10h18",
  note: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  upload: "M12 15V3 M7 8l5-5 5 5 M5 21h14",
};
/** @type {Partial<Record<keyof typeof PATHS, SVGSVGElement>>} */
const ICON_CACHE = {};
/** @param {keyof typeof PATHS} name */
function icon(name) {
  let tpl = ICON_CACHE[name];
  if (!tpl) {
    tpl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    tpl.setAttribute("viewBox", "0 0 24 24");
    tpl.setAttribute("class", `icon icon-${name}`);
    tpl.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", PATHS[name]);
    tpl.append(path);
    ICON_CACHE[name] = tpl;
  }
  return /** @type {SVGSVGElement} */ (tpl.cloneNode(true));
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const yearFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const fullFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
let dayCacheAt = 0;
let dayStart = 0;
let dayEnd = 0;
let dayYear = 0;
/** @param {number} ms */
function when(ms) {
  const now = Date.now();
  if (now >= dayEnd || now - dayCacheAt > 60_000) {
    const d = new Date(now);
    dayCacheAt = now;
    dayYear = d.getFullYear();
    d.setHours(0, 0, 0, 0);
    dayStart = d.getTime();
    dayEnd = dayStart + 864e5;
  }
  if (ms >= dayStart && ms < dayEnd) return timeFmt.format(ms);
  if (now - ms < 6 * 864e5 && ms < now) return dayFmt.format(ms);
  return new Date(ms).getFullYear() === dayYear ? dateFmt.format(ms) : yearFmt.format(ms);
}
/** @param {number} n */
function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
/** @param {{name?: string, email: string}} a */
function addr(a) {
  if (!a.name) return a.email;
  return /[",;<>@]/.test(a.name) ? `"${a.name.replace(/"/g, "")}" <${a.email}>` : `${a.name} <${a.email}>`;
}
/** @param {{name?: string, email: string}} a */
const who = (a) => a.name || a.email;
/** @param {string} s */
function fromB64Url(s) {
  const p = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(p + "===".slice((p.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
/** @param {ArrayBuffer | Uint8Array} buf */
function toB64Url(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------- the API ----------

class ApiError extends Error {
  /** @param {string} message @param {number} status */
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** Expiring tokens for Watchers broadcasts triggered by this tab's own mutations. @type {{expiresAt: number}[]} */
const pendingEchoes = [];

/**
 * Whether a successful request to `path` with `method` broadcasts to the user's Watchers socket.
 * @param {string} method
 * @param {string} path
 * @param {any} body
 */
function notifiesWatchers(method, path, body) {
  if (method === "GET" || method === "HEAD") return false;
  const clean = path.split("?")[0];
  if (method === "DELETE") return /^\/api\/(threads|labels|drafts)\/[^/]+$/.test(clean) || /^\/api\/threads\/[\w-]+\/notes\/[\w-]+$/.test(clean);
  if (method === "PATCH") return /^\/api\/(labels|drafts)\/[^/]+$/.test(clean);
  if (method !== "POST") return false;
  if (clean === "/api/send" || clean === "/api/labels" || clean === "/api/drafts") return true;
  if (/^\/api\/senders\/[^/]+$/.test(clean)) return true;
  if (/^\/api\/drafts\/[\w-]+\/send$/.test(clean)) return true;
  if (/^\/api\/threads\/[\w-]+\/(move|read|star|assign|notes)$/.test(clean)) return true;
  if (/^\/api\/messages\/[\w-]+\/rsvp$/.test(clean)) return true;
  if (/^\/api\/threads\/[\w-]+\/labels$/.test(clean)) return Boolean(body?.add?.length || body?.remove?.length);
  return false;
}

/**
 * Consumes one non-expired self-echo token if present.
 * @returns {boolean}
 */
function consumeSelfEcho() {
  const now = Date.now();
  while (pendingEchoes.length && pendingEchoes[0].expiresAt <= now) pendingEchoes.shift();
  if (!pendingEchoes.length) return false;
  pendingEchoes.shift();
  return true;
}

/**
 * @param {string} path
 * @param {{method?: string, body?: any}} [opts]
 * @returns {Promise<any>}
 */
async function api(path, { method = "GET", body } = {}) {
  // Register before fetch: waitUntil(notifyWatchers) can deliver the WS echo before the HTTP response resolves.
  const echo = S.live && notifiesWatchers(method, path, body) ? { expiresAt: Date.now() + ECHO_TTL_MS } : null;
  if (echo) pendingEchoes.push(echo);
  const cancelEcho = () => {
    if (!echo) return;
    const i = pendingEchoes.indexOf(echo);
    if (i !== -1) pendingEchoes.splice(i, 1);
  };
  /** @type {Response} */
  let res;
  try {
    /** @type {Record<string, string>} */
    const headers = {};
    if (method !== "GET" && method !== "HEAD") headers["x-cloudmail"] = "web";
    if (body !== undefined) headers["content-type"] = "application/json";
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      // Nothing here redirects; should something, it is not this API's answer.
      redirect: "manual",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    cancelEcho();
    throw new ApiError("Cloudmail can't be reached. Are you online?", 0);
  }
  if (res.type === "opaqueredirect" || res.status === 401) {
    cancelEcho();
    signedOut();
    throw new ApiError("Your sign-in has expired.", 401);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    cancelEcho();
    throw new ApiError(data.error || `${res.status} ${res.statusText}`, res.status);
  }
  return data;
}

// ---------- state ----------

/** @typedef {{id: string, name: string, color: string, threads?: number, unread?: number}} Label */
/** @typedef {{id: string, subject: string, folder: string, snippet: string, from: {name: string, email: string}, to_address: string, message_count: number, unread: boolean, has_attachments: boolean, last_at: number, starred?: boolean, has_draft?: boolean, labels?: Label[], reply_later?: boolean, set_aside?: boolean, snoozed_until?: number|null, sort_at?: number}} Thread */

const VIEWS = {
  inbox: { title: "Inbox", icon: "inbox", path: "/" },
  screener: { title: "The Screener", icon: "screener", path: "/screener" },
  reply_later: { title: "Reply Later", icon: "later", path: "/reply-later" },
  set_aside: { title: "Set Aside", icon: "aside", path: "/set-aside" },
  snoozed: { title: "Snoozed", icon: "snooze", path: "/snoozed" },
  starred: { title: "Starred", icon: "star", path: "/starred" },
  label: { title: "Label", icon: "label", path: "/label" },
  drafts: { title: "Drafts", icon: "drafts", path: "/drafts" },
  sent: { title: "Sent", icon: "sent", path: "/sent" },
  archive: { title: "Archive", icon: "archive", path: "/archive" },
  search: { title: "Search", icon: "search", path: "/search" },
};
/** @typedef {keyof typeof VIEWS} ViewName */
const PILES = ["inbox", "reply_later", "set_aside", "snoozed"];

const S = {
  /** @type {ViewName} */ view: "inbox",
  query: "",
  /** @type {Thread[]} */ threads: [],
  /** @type {any[]} */ screener: [],
  /** @type {any[]} */ drafts: [],
  /** Where the drafts after those in `drafts` begin; null when there are none. @type {string|null} */ draftsCursor: null,
  loading: true,
  hasMore: false,
  /** The thread or sender or draft picked in the list. @type {string|null} */ selected: null,
  /** @type {{thread: Thread, messages: any[], drafts?: any[], state?: any}|null} */ open: null,
  /** Threads whose remote images were asked for. */ images: new Set(),
  /** Messages unfolded by hand. */ unfolded: new Set(),
  /** @type {Record<string, number>} */ counts: {},
  /** @type {{name: string, email: string}[]} */ identities: [],
  /** Mailboxes shared by >1 active user (empty on personal accounts). @type {string[]} */ sharedMailboxes: [],
  /** The user's labels, with their counts. @type {Label[]} */ labels: [],
  /** The label whose threads are listed (its ID), in the view `label`. */ label: "",
  /** Whose mail this is: the signed-in user's name. */
  me: "",
  /** Whether this browser currently has an active Web Push subscription. */
  pushOn: false,
  pushBusy: false,
  /** @type {(() => Promise<void>)|null} */ undo: null,
  listSeq: 0,
  threadSeq: 0,
  live: false,
};

const phone = () => matchMedia("(max-width: 820px)").matches;

// ---------- layout ----------

const els = /** @type {Record<string, any>} */ ({});

function layout() {
  const shell = document.getElementById("app");
  els.side = shell?.querySelector(".side") ?? h("nav", { class: "side", "aria-label": "Mailboxes" });
  els.search = h("input", {
    type: "search",
    placeholder: "Search all mail",
    "aria-label": "Search",
    autocomplete: "off",
    oninput: () => searchTyped(),
    onkeydown: (/** @type {KeyboardEvent} */ e) => {
      if (e.key === "Escape") {
        els.search.value = "";
        els.search.blur();
        if (S.view === "search") go("inbox");
      } else if (e.key === "Enter") {
        searchTyped(true);
        els.search.blur();
      }
    },
  });
  els.head = h("div", { class: "list-head" });
  els.rows = h("div", { class: "rows", role: "list" });
  els.list = shell?.querySelector(".list") ?? h("section", { class: "list" });
  fill(
    els.list,
    h(
      "div",
      { class: "list-top" },
      h("button", { class: "tool menu-btn", title: "Mailboxes", "aria-label": "Mailboxes", onclick: () => document.body.classList.toggle("drawer") }, icon("menu")),
      h("label", { class: "search" }, icon("search"), els.search, h("kbd", null, "/")),
    ),
    els.head,
    els.rows,
  );
  els.read = shell?.querySelector(".read") ?? h("main", { class: "read" });
  els.toasts = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
  if (!shell) document.body.append(h("div", { class: "app", id: "app" }, els.side, els.list, els.read));
  document.body.append(
    h("div", { class: "drawer-scrim", onclick: () => document.body.classList.remove("drawer") }),
    h("button", { class: "fab", title: "Compose (c)", "aria-label": "Compose", onclick: () => openCompose({}) }, icon("compose")),
    els.toasts,
  );
}

function renderSide() {
  const c = S.counts;
  /** @param {ViewName} v @param {number} [n] @param {boolean} [badge] */
  const nav = (v, n, badge) =>
    h(
      "button",
      { class: `nav${S.view === v ? " on" : ""}`, onclick: () => go(v), "aria-current": S.view === v ? "page" : undefined },
      icon(/** @type {any} */ (VIEWS[v].icon)),
      VIEWS[v].title,
      n ? h("span", { class: `n${badge ? " badge" : ""}` }, n) : null,
    );
  fill(
    els.side,
    h("div", { class: "brand" }, icon("logo"), "cloudmail"),
    h("button", { class: "compose-btn", onclick: () => openCompose({}), title: "Compose (c)" }, icon("compose"), "Compose"),
    nav("inbox", c.inbox_unread, true),
    h("div", { class: "sep" }),
    nav("screener", c.screener, true),
    nav("reply_later", c.reply_later),
    nav("set_aside", c.set_aside),
    nav("snoozed", c.snoozed),
    nav("starred"),
    h("div", { class: "sep" }),
    nav("drafts", c.drafts),
    nav("sent"),
    nav("archive"),
    h("div", { class: "sep" }),
    h(
      "div",
      { class: "side-head" },
      "Labels",
      h("button", { class: "tool", title: "New label", "aria-label": "New label", onclick: () => labelDialog(null) }, icon("plus")),
    ),
    S.labels.map((l) =>
      h(
        "button",
        {
          class: `nav label-nav${S.view === "label" && S.label === l.id ? " on" : ""}`,
          onclick: () => go("label", { label: l.id }),
          oncontextmenu: (/** @type {MouseEvent} */ e) => {
            e.preventDefault();
            labelDialog(l);
          },
          title: `${l.name} (right-click to rename, recolour or delete)`,
        },
        dot(l.color),
        h("span", { class: "label-name" }, l.name),
        l.unread ? h("span", { class: "n" }, l.unread) : null,
      ),
    ),
    h(
      "div",
      { class: "who" },
      h("div", { class: "who-name" }, S.me ? `Signed in as ${S.me}` : ""),
      h(
        "div",
        { class: "who-actions" },
        h("button", { class: "tool", onclick: passkeysDialog, title: "Manage passkeys" }, icon("key"), h("span", { class: "label" }, "Passkeys")),
        h("button", { class: "tool", onclick: importDialog, title: "Import mail" }, icon("upload"), h("span", { class: "label" }, "Import")),
        pushSupported()
          ? h(
              "button",
              {
                class: `tool${S.pushOn ? " on" : ""}`,
                onclick: togglePush,
                disabled: S.pushBusy || undefined,
                title: S.pushOn ? "Notifications on" : "Enable notifications",
                "aria-label": S.pushOn ? "Notifications on" : "Enable notifications",
                "aria-pressed": String(S.pushOn),
              },
              icon("bell"),
              h("span", { class: "label" }, "Alerts"),
            )
          : null,
        h("button", { class: "tool", onclick: showKeys, title: "Keyboard shortcuts (?)" }, icon("keys"), h("span", { class: "label" }, "Shortcuts")),
        h("button", { class: "tool", onclick: signOut, title: "Sign out of Cloudmail in this browser" }, icon("signout"), h("span", { class: "label" }, "Sign out")),
      ),
    ),
  );
  const unread = c.inbox_unread || 0;
  document.title = `${unread ? `(${unread}) ` : ""}${viewTitle()} · Cloudmail`;
}

// ---------- navigation ----------

/** The open view's title: a label's is its name. */
function viewTitle() {
  return S.view === "label" ? (S.labels.find((l) => l.id === S.label)?.name ?? "Label") : VIEWS[S.view].title;
}

/**
 * An element's colour, set through the CSSOM: the page's CSP lets no `style` attribute through.
 * @param {any} el @param {string} color
 */
function painted(el, color) {
  el.style.backgroundColor = /^#[0-9a-f]{6}$/i.test(color) ? color : "#888888";
  return el;
}

/** @param {string} color */
const dot = (color) => painted(h("span", { class: "dot" }), color);

/** @param {ViewName} view @param {{q?: string, thread?: string|null, replace?: boolean, label?: string}} [opts] */
function go(view, opts = {}) {
  const changed = view !== S.view || (view === "search" && opts.q !== S.query) || (view === "label" && opts.label !== undefined && opts.label !== S.label);
  S.view = view;
  if (view === "search") S.query = opts.q ?? S.query;
  if (view === "label" && opts.label !== undefined) S.label = opts.label;
  else if (document.activeElement !== els.search) els.search.value = "";
  document.body.classList.remove("drawer");
  const url = new URL(VIEWS[view].path, location.origin);
  if (view === "search") url.searchParams.set("q", S.query);
  if (view === "label") url.searchParams.set("l", S.label);
  if (opts.thread) url.searchParams.set("t", opts.thread);
  const next = url.pathname + url.search;
  if (next !== location.pathname + location.search) history[opts.replace ? "replaceState" : "pushState"](null, "", next);
  if (changed) {
    S.threads = [];
    S.loading = true;
    S.selected = opts.thread ?? null;
    if (!opts.thread) closeThread(false);
    renderList();
    renderSide();
    loadList();
  }
  if (opts.thread) openThread(opts.thread);
}

/** Parses the current location into its view and query params. */
function parseLocation() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const view = /** @type {ViewName} */ (Object.keys(VIEWS).find((v) => VIEWS[/** @type {ViewName} */ (v)].path === path) ?? "inbox");
  const params = new URLSearchParams(location.search);
  const hashThread = (location.hash || "").match(/^#thread=([\w-]+)$/)?.[1] ?? null;
  return { view, q: params.get("q") ?? "", label: params.get("l") ?? "", thread: params.get("t") || params.get("thread") || hashThread };
}

function fromLocation() {
  const loc = parseLocation();
  if (loc.view === "search") els.search.value = loc.q;
  S.view = /** @type {any} */ (null);
  go(loc.view, { ...loc, replace: true });
}

// ---------- local cache (IndexedDB) ----------

/** @type {Promise<IDBDatabase|null>|null} */
let idbPromise = null;
/** Incremented on every sign-out / account-switch wipe so in-flight writes never resurrect cleared data. */
let cacheEpoch = 0;
let lastTouchAt = 0;
const nextTouch = () => (lastTouchAt = Math.max(Date.now(), lastTouchAt + 1));

/** @returns {Promise<IDBDatabase|null>} */
function idbOpen() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!idbPromise) {
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VER);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
          if (!db.objectStoreNames.contains("views")) db.createObjectStore("views", { keyPath: "key" });
          if (!db.objectStoreNames.contains("threads")) {
            db.createObjectStore("threads", { keyPath: "id" }).createIndex("by_access", "accessedAt");
          }
          if (!db.objectStoreNames.contains("bodies")) {
            db.createObjectStore("bodies", { keyPath: "key" }).createIndex("by_access", "accessedAt");
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            idbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          idbPromise = null;
          resolve(null);
        };
      } catch {
        idbPromise = null;
        resolve(null);
      }
    });
  }
  return idbPromise;
}

/** @param {ViewName} view @param {string} label @returns {string|null} */
function idbViewKey(view, label) {
  if (view === "search") return null;
  if (view === "label") return label ? `label:${label}` : null;
  return view;
}

/** @param {string} store @param {string} key @returns {Promise<any>} */
async function idbGet(store, key) {
  const db = await idbOpen();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(store, "readonly").objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** @param {string} store @param {any} value @param {number} [epoch] */
async function idbPut(store, value, epoch = cacheEpoch) {
  if (epoch !== cacheEpoch || signedOutShown) return;
  const db = await idbOpen();
  if (!db || epoch !== cacheEpoch || signedOutShown) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** @param {string[]} stores */
async function idbClearStores(stores) {
  const db = await idbOpen();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(stores, "readwrite");
      for (const name of stores) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** @param {{view: ViewName, label: string}} loc */
async function idbReadBoot(loc) {
  const viewKey = idbViewKey(loc.view, loc.label);
  const [meta, view] = await Promise.all([idbGet("meta", "boot"), viewKey ? idbGet("views", viewKey) : Promise.resolve(null)]);
  return { meta, view };
}

/**
 * @param {string} account
 * @param {{name: string, email: string}[]} identities
 * @param {Record<string, number>} counts
 * @param {Label[]} labels
 * @param {number} [epoch]
 * @param {string[]} [sharedMailboxes]
 */
function idbSaveBootSnapshot(account, identities, counts, labels, epoch = cacheEpoch, sharedMailboxes = S.sharedMailboxes) {
  if (!account) return Promise.resolve();
  return idbPut("meta", { key: "boot", account, identities, sharedMailboxes, counts, labels, updatedAt: Date.now() }, epoch);
}

/** @param {ViewName} view @param {string} label @param {any[]} items @param {boolean} hasMore @param {number} [epoch] */
function idbSaveView(view, label, items, hasMore, epoch = cacheEpoch) {
  const key = idbViewKey(view, label);
  if (!key) return Promise.resolve();
  return idbPut("views", { key, items, hasMore, updatedAt: Date.now() }, epoch);
}

/** @param {string} id @param {ThreadData} data @param {number} [epoch] */
async function idbSaveThread(id, data, epoch = cacheEpoch) {
  if (epoch !== cacheEpoch || signedOutShown) return;
  let size = 0;
  try {
    size = JSON.stringify(data).length;
  } catch {
    return;
  }
  if (size > IDB_SINGLE_MAX) return;
  const db = await idbOpen();
  if (!db || epoch !== cacheEpoch || signedOutShown) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction("threads", "readwrite");
      const store = tx.objectStore("threads");
      store.put({ id, data, size, accessedAt: nextTouch() });
      const cursorReq = store.index("by_access").openCursor(null, "prev");
      let count = 0;
      let bytes = 0;
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const entry = cursor.value;
        const entrySize = entry.size ?? 0;
        if (entry.id === id) {
          count++;
          bytes += entrySize;
        } else if (count + 1 > IDB_THREAD_MAX || bytes + entrySize > IDB_THREAD_BYTES) {
          cursor.delete();
        } else {
          count++;
          bytes += entrySize;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** @param {any} entry @param {number} [epoch] */
function idbTouchThread(entry, epoch = cacheEpoch) {
  if (!entry?.id) return Promise.resolve();
  return idbPut("threads", { ...entry, accessedAt: nextTouch() }, epoch);
}

/** @param {string} id @param {string[]} [messageIds] */
async function idbDeleteThreadAndBodies(id, messageIds = []) {
  const db = await idbOpen();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(["threads", "bodies"], "readwrite");
      const threads = tx.objectStore("threads");
      const bodies = tx.objectStore("bodies");
      const deleteBodies = (/** @type {string[]} */ mids) => {
        for (const mid of mids) {
          bodies.delete(`${mid}:0`);
          bodies.delete(`${mid}:1`);
        }
      };
      if (messageIds.length) {
        deleteBodies(messageIds);
        threads.delete(id);
      } else {
        const req = threads.get(id);
        req.onsuccess = () => {
          const mids = (req.result?.data?.messages ?? []).map((/** @type {any} */ m) => m.id).filter(Boolean);
          deleteBodies(mids);
          threads.delete(id);
        };
      }
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** @param {string} lowEmail */
async function idbDeleteSenderThreads(lowEmail) {
  const db = await idbOpen();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(["threads", "bodies"], "readwrite");
      const threads = tx.objectStore("threads");
      const bodies = tx.objectStore("bodies");
      const cursorReq = threads.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const entry = cursor.value;
        if (entry?.data?.thread?.from?.email?.toLowerCase() === lowEmail) {
          for (const m of entry.data.messages ?? []) {
            if (m?.id) {
              bodies.delete(`${m.id}:0`);
              bodies.delete(`${m.id}:1`);
            }
          }
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function persistCurrentView() {
  if (S.view === "search") return;
  const items = S.view === "screener" ? S.screener : S.view === "drafts" ? S.drafts : S.threads;
  idbSaveView(S.view, S.label, items, S.hasMore);
}

/** Wipes RAM thread cache, mounted DOM panes, and every IndexedDB store immediately. */
function clearAllCaches() {
  cacheEpoch++;
  clearThreadCache();
  return idbClearStores(IDB_STORES);
}

// ---------- lists ----------

/** @param {Thread} t */
const sortKey = (t) => t.sort_at ?? t.last_at;

/** @param {ViewName} view @param {any[]} items @param {boolean} hasMore */
function applyViewItems(view, items, hasMore) {
  if (view === "screener") S.screener = items ?? [];
  else if (view === "drafts") {
    S.drafts = items ?? [];
    S.draftsCursor = null;
  } else {
    S.threads = items ?? [];
    S.hasMore = Boolean(hasMore);
  }
}

async function loadCounts() {
  const epoch = cacheEpoch;
  try {
    const [views, labels] = await Promise.all([api("/api/views"), api("/api/labels").catch(() => ({ labels: [] }))]);
    S.counts = views.counts;
    S.labels = labels.labels;
    renderSide();
    if (S.view === "label") renderList();
    if (epoch === cacheEpoch && S.me) idbSaveBootSnapshot(S.me, S.identities, S.counts, S.labels, epoch);
  } catch (e) {
    if (e.status !== 401) console.warn(e);
  }
}

/** @param {boolean} [more] */
async function loadList(more = false) {
  const seq = ++S.listSeq;
  const epoch = cacheEpoch;
  const view = S.view;
  const label = S.label;
  const viewKey = !more ? idbViewKey(view, label) : null;
  const limit = 50;
  const before = more && S.threads.length ? `&before=${sortKey(S.threads[S.threads.length - 1])}` : "";
  let liveDone = false;
  let hydrated = false;
  if (viewKey) {
    idbGet("views", viewKey).then((snap) => {
      if (liveDone || seq !== S.listSeq || epoch !== cacheEpoch || !snap) return;
      applyViewItems(view, snap.items, snap.hasMore);
      S.loading = false;
      hydrated = true;
      renderList();
    });
  }
  try {
    if (view === "screener") {
      S.screener = (await api("/api/screener")).senders;
    } else if (view === "drafts") {
      // Read again, the list keeps the pages it had, up to the 200 drafts the worker gives at once.
      const page = more ? `limit=${limit}&cursor=${S.draftsCursor}` : `limit=${Math.max(limit, S.drafts.length)}`;
      const got = await api(`/api/drafts?${page}`);
      liveDone = true;
      if (seq !== S.listSeq) return;
      S.drafts = more ? [...S.drafts, ...got.drafts] : got.drafts;
      S.draftsCursor = got.next_cursor ?? null;
    } else {
      let path;
      if (PILES.includes(view)) path = `/api/views/${view}?limit=${limit}${before}`;
      else if (view === "search") {
        const params = parseSearch(S.query).params;
        if (![...params.keys()].length) {
          liveDone = true;
          S.loading = false;
          S.threads = [];
          renderList();
          return;
        }
        path = `/api/threads?${params}&limit=${limit}${before}`;
      } else if (view === "starred") path = `/api/threads?starred=1&limit=${limit}${before}`;
      else if (view === "label") path = `/api/threads?label=${encodeURIComponent(label)}&limit=${limit}${before}`;
      else path = `/api/threads?folder=${view}&limit=${limit}${before}`;
      const got = /** @type {Thread[]} */ ((await api(path)).threads);
      liveDone = true;
      if (seq !== S.listSeq) return;
      S.threads = more ? [...S.threads, ...got] : got;
      S.hasMore = got.length === limit;
    }
    liveDone = true;
    if (seq !== S.listSeq) return;
    S.loading = false;
    renderList();
    if (viewKey && epoch === cacheEpoch) {
      const items = view === "screener" ? S.screener : view === "drafts" ? S.drafts : S.threads;
      idbSaveView(view, label, items, S.hasMore, epoch);
    }
  } catch (e) {
    liveDone = true;
    if (seq === S.listSeq) {
      S.loading = false;
      if (hydrated) toast(e.message, { bad: true });
      else fill(els.rows, h("div", { class: "empty" }, h("strong", null, "Couldn't load this."), e.message));
    }
  }
}

/** @param {Thread} t */
function threadRow(t) {
  const now = Date.now();
  const woke = t.snoozed_until && t.snoozed_until <= now && t.snoozed_until > t.last_at;
  const tags = [
    t.reply_later && S.view !== "reply_later" ? h("span", { class: "tag" }, "Reply later") : null,
    t.set_aside && S.view !== "set_aside" ? h("span", { class: "tag" }, "Set aside") : null,
    S.view === "snoozed" && t.snoozed_until ? h("span", { class: "tag" }, `until ${when(t.snoozed_until)}`) : null,
    woke ? h("span", { class: "tag warn" }, "back from snooze") : null,
    (S.view === "search" || S.view === "archive" || S.view === "starred" || S.view === "label") && t.folder === "screener" ? h("span", { class: "tag warn" }, "in the Screener") : null,
    ...(t.labels ?? []).filter((l) => !(S.view === "label" && l.id === S.label)).map(labelChip),
  ].filter(Boolean);
  return h(
    "div",
    {
      class: `row${t.unread ? " unread" : ""}${S.selected === t.id ? " sel" : ""}`,
      role: "listitem",
      "data-id": t.id,
      onclick: () => {
        S.selected = t.id;
        openThread(t.id);
      },
    },
    h("div", { class: "from" }, who(t.from), t.message_count > 1 ? ` (${t.message_count})` : ""),
    h(
      "div",
      { class: "when" },
      t.has_draft ? h("span", { class: "draft-mark", title: "A reply waits in Drafts" }, "Draft") : null,
      t.starred ? h("span", { class: "starred", title: "Starred" }, icon("star")) : null,
      t.has_attachments ? icon("clip") : null,
      when(S.view === "snoozed" && t.snoozed_until ? t.snoozed_until : sortKey(t)),
    ),
    h("div", { class: "subj" }, t.subject),
    h("div", { class: "snip" }, t.snippet),
    tags.length ? h("div", { class: "tags" }, tags) : null,
  );
}

function renderList() {
  const v = VIEWS[S.view];
  const c = S.counts;
  let subtitle = "";
  /** @type {any[]} */
  let rows = [];
  if (S.view === "screener") {
    subtitle = S.screener.length ? `${S.screener.length} new ${S.screener.length === 1 ? "sender" : "senders"} waiting` : "";
    rows = S.screener.map(screenRow);
    if (!rows.length && !S.loading) rows = [empty("Nobody waiting.", "Mail from someone new waits here until you let them in.")];
  } else if (S.view === "drafts") {
    const n = c.drafts ?? S.drafts.length;
    subtitle = S.loading || !n ? "" : `${n}${c.drafts == null && S.draftsCursor ? "+" : ""} ${n === 1 ? "draft" : "drafts"}`;
    rows = S.drafts.map((d) =>
      h(
        "div",
        {
          class: "row",
          role: "listitem",
          onclick: () => {
            if (d.thread_id && !phone()) openThread(d.thread_id);
            openDraft(d.id);
          },
        },
        h("div", { class: "from" }, d.to.length ? d.to.map(who).join(", ") : "(no recipient)"),
        h("div", { class: "when" }, d.attachment_count ? icon("clip") : null, when(d.updated_at)),
        h("div", { class: "subj" }, d.subject || "(no subject)"),
        h("div", { class: "snip" }, d.snippet),
        d.thread_id ? h("div", { class: "tags" }, h("span", { class: "tag" }, "Reply")) : null,
      ),
    );
    if (!rows.length && !S.loading) rows = [empty("No drafts.", "What you write and don't send waits here.")];
    if (S.draftsCursor) rows.push(h("button", { class: "more", onclick: () => loadList(true) }, "Show more"));
  } else {
    const threads = S.threads;
    if (S.view === "inbox") {
      const fresh = threads.filter((t) => t.unread);
      const seen = threads.filter((t) => !t.unread);
      subtitle = S.loading ? "" : `${fresh.length} new · ${seen.length}${S.hasMore ? "+" : ""} seen`;
      if (fresh.length) rows.push(h("div", { class: "section" }, "New for you"), fresh.map(threadRow));
      if (seen.length) rows.push(h("div", { class: "section" }, "Previously seen"), seen.map(threadRow));
      if (!threads.length && !S.loading) {
        rows.push(
          h(
            "div",
            { class: "empty" },
            h("strong", null, "All caught up."),
            "New mail from people you've let in lands here.",
            !S.query.trim()
              ? h(
                  "div",
                  { class: "empty-actions" },
                  h("button", { type: "button", class: "more empty-import", onclick: importDialog }, icon("upload"), "Import from Gmail"),
                )
              : null,
          ),
        );
      }
      const piles = [
        c.reply_later ? h("button", { class: "pile", onclick: () => go("reply_later") }, icon("later"), `Reply Later · ${c.reply_later}`) : null,
        c.set_aside ? h("button", { class: "pile", onclick: () => go("set_aside") }, icon("aside"), `Set Aside · ${c.set_aside}`) : null,
      ].filter(Boolean);
      if (piles.length) rows.push(h("div", { class: "piles" }, piles));
    } else {
      rows = threads.map(threadRow);
      if (S.view === "search") {
        const parsed = parseSearch(S.query);
        subtitle = parsed.summary.length ? parsed.summary.join(" · ") : "Type to search: from: to: subject: has:attachment before: after: is:unread is:starred label: in:";
      }
      if (!threads.length && !S.loading && (S.view !== "search" || S.query.trim())) rows.push(empty(...EMPTY[S.view]));
    }
    if (S.hasMore && S.view !== "inbox") rows.push(h("button", { class: "more", onclick: () => loadList(true) }, "Show more"));
    if (S.hasMore && S.view === "inbox") rows.push(h("button", { class: "more", onclick: () => loadList(true) }, "Show older"));
  }
  const current = S.view === "label" ? S.labels.find((l) => l.id === S.label) : null;
  fill(
    els.head,
    h(
      "h1",
      null,
      current ? dot(current.color) : icon(/** @type {any} */ (v.icon)),
      viewTitle(),
      current ? h("button", { class: "tool edit-label", title: "Rename, recolour or delete this label", onclick: () => labelDialog(current) }, "Edit") : null,
    ),
    h("p", null, subtitle),
  );
  fill(els.rows, rows);
}

/** @param {Label} l */
const labelChip = (l) => h("span", { class: "tag label-tag" }, dot(l.color), l.name);

/** @type {Record<string, [string, string]>} */
const EMPTY = {
  starred: ["Nothing starred.", "Star a thread (*) to keep it here, wherever it is."],
  label: ["Nothing with this label.", "Put labels on a thread with t."],
  reply_later: ["Nothing to reply to.", "Mark a thread Reply Later (l) to answer it when you're ready."],
  set_aside: ["Nothing set aside.", "Set something aside (s) to keep it at hand."],
  snoozed: ["Nothing snoozed.", "Snooze a thread (b) and it comes back when you said."],
  sent: ["Nothing sent yet.", ""],
  archive: ["The archive is empty.", ""],
  search: ["Nothing found.", "Try fewer words, or from:, to:, has:attachment, before:, after:, is:starred, label:."],
};
/** @param {string} title @param {string} text */
const empty = (title, text) => h("div", { class: "empty" }, h("strong", null, title), text);

/** @param {any} s */
function screenRow(s) {
  return h(
    "div",
    { class: `screen-row${S.selected === s.email ? " sel" : ""}`, "data-id": s.email, onclick: () => selectSender(s.email) },
    h("div", { class: "who-line" }, h("strong", null, s.name || s.email), h("span", { class: "addr" }, s.name ? s.email : ""), h("span", { class: "addr" }, `· ${when(s.last_at)}`)),
    h("div", { class: "subj" }, s.last_subject, s.thread_count > 1 ? ` (+${s.thread_count - 1} more)` : ""),
    decideButtons(s.email),
  );
}

/** @param {string} email */
function decideButtons(email) {
  /** @param {string} label @param {string} cls @param {() => void} f @param {string} [title] */
  const b = (label, cls, f, title) =>
    h(
      "button",
      {
        class: `chip ${cls}`,
        title,
        onclick: (/** @type {Event} */ e) => {
          e.stopPropagation();
          f();
        },
      },
      label,
    );
  return h(
    "div",
    { class: "decide" },
    b("Yes", "yes", () => decide(email, "approved"), "Let them in (y)"),
    b("No", "no", () => decide(email, "blocked"), "Block them (n)"),
  );
}

// ---------- search ----------

let searchTimer = 0;
/** @param {boolean} [now] */
function searchTyped(now = false) {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(
    () => {
      const q = els.search.value.trim();
      if (!q) {
        if (S.view === "search") go("inbox", { replace: true });
        return;
      }
      go("search", { q, replace: S.view === "search" });
    },
    now ? 0 : 250,
  );
}

const ATTACHMENT_KINDS = { attachment: "any", image: "images", images: "images", pdf: "pdfs", document: "documents", spreadsheet: "spreadsheets", presentation: "presentations", calendar: "calendar_invites", invite: "calendar_invites", media: "media", zip: "zip_files" };

/**
 * Gmail's search words, as the API's refinements: from: to: subject: has: before: after: older_than: newer_than:
 * is:unread is:starred label: in: "a phrase" -word, and the rest as words to find.
 * @param {string} q
 */
function parseSearch(q) {
  const params = new URLSearchParams();
  /** @type {string[]} */ const words = [];
  /** @type {string[]} */ const none = [];
  /** @type {string[]} */ const subject = [];
  /** @type {string[]} */ const summary = [];
  /** @param {string} s */
  const day = (s) => {
    const t = Date.parse(s.replace(/\//g, "-") + "T00:00:00");
    return Number.isFinite(t) ? t : null;
  };
  /** @param {string} s */
  const ago = (s) => {
    const m = s.match(/^(\d+)([dmy])$/);
    if (!m) return null;
    const n = Number(m[1]) * { d: 864e5, m: 30 * 864e5, y: 365 * 864e5 }[/** @type {"d"|"m"|"y"} */ (m[2])];
    return Date.now() - n;
  };
  for (const m of q.matchAll(/(-?)(?:(\w+):)?("[^"]*"?|\S+)/g)) {
    const [, neg, op, raw] = m;
    const value = raw.replace(/^"|"$/g, "");
    if (!value) continue;
    const key = op?.toLowerCase();
    const lv = value.toLowerCase();
    if (key === "from" || key === "to") {
      params.set(key, value);
      summary.push(`${key} ${value}`);
    } else if (key === "subject") {
      subject.push(value);
    } else if (key === "has" && lv in ATTACHMENT_KINDS) {
      params.set("attachment", ATTACHMENT_KINDS[/** @type {keyof typeof ATTACHMENT_KINDS} */ (lv)]);
      summary.push(`has ${value}`);
    } else if ((key === "before" || key === "after") && day(value) !== null) {
      params.set(key === "before" ? "date_before" : "date_since", String(day(value)));
      summary.push(`${key} ${value}`);
    } else if ((key === "older_than" || key === "newer_than") && ago(value) !== null) {
      params.set(key === "older_than" ? "date_before" : "date_since", String(ago(value)));
      summary.push(`${key.replace("_", " ")} ${value}`);
    } else if (key === "is" && lv === "unread") {
      params.set("unread", "1");
      summary.push("unread");
    } else if (key === "is" && lv === "starred") {
      params.set("starred", "1");
      summary.push("starred");
    } else if (key === "label") {
      params.set("label", value);
      summary.push(`label ${value}`);
    } else if (key === "in" && ["inbox", "archive", "sent"].includes(lv)) {
      params.set("in", lv);
      summary.push(`in ${lv}`);
    } else if (!op && raw.startsWith('"')) {
      params.set("exact", value);
      summary.push(`"${value}"`);
    } else if (neg && !op) {
      none.push(value);
    } else {
      words.push(op ? `${op}:${value}` : value);
    }
  }
  if (subject.length) {
    params.set("subject", subject.join(" "));
    summary.push(`subject ${subject.join(" ")}`);
  }
  if (none.length) {
    params.set("none", none.join(" "));
    summary.push(`without ${none.join(", ")}`);
  }
  if (words.length) {
    params.set("q", words.join(" "));
    summary.unshift(`“${words.join(" ")}”`);
  }
  return { params, summary };
}

// ---------- reading ----------

const REMOTE_RE = /(?:src|background|srcset|poster)\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//i;
const PREVIEWABLE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|text\/csv)$/;

/** @typedef {{thread: Thread, messages: any[], drafts?: any[], state?: any, reply_notes?: string}} ThreadData */
/** Bounded LRU of fetched thread payloads, strictly in tab RAM. @type {Map<string, ThreadData>} */
const threadCache = new Map();
/** Bounded LRU of live mounted `.thread-pane` DOM subtrees so revisiting a thread reuses its sandboxed iframes. @type {Map<string, HTMLElement>} */
const threadPanes = new Map();
/** Cached calendar invite payloads by message ID. @type {Map<string, {invite: any, attachment_id?: string, filename?: string, rsvp?: string}>} */
const inviteCache = new Map();
/** Cached shared-mailbox collaboration state by thread ID. @type {Map<string, any>} */
const collabCache = new Map();
/** Thread IDs whose internal notes drawer is currently open. @type {Set<string>} */
const notesOpen = new Set();

/** @param {string} id @returns {ThreadData|null} */
function cacheGet(id) {
  const hit = threadCache.get(id);
  if (!hit) return null;
  threadCache.delete(id);
  threadCache.set(id, hit);
  return hit;
}

/** @param {string} id @param {ThreadData} data */
function cacheSet(id, data) {
  threadCache.delete(id);
  threadCache.set(id, data);
  while (threadCache.size > THREAD_CACHE_MAX) {
    const oldest = threadCache.keys().next().value;
    if (!oldest || oldest === S.open?.thread.id) break;
    evictThread(oldest);
  }
}

/** @param {string} id @param {{persist?: boolean}} [opts] */
function evictThread(id, { persist = false } = {}) {
  const prev = threadCache.get(id);
  const mids = prev ? (prev.messages ?? []).map((m) => m.id).filter(Boolean) : [];
  for (const mid of mids) inviteCache.delete(mid);
  collabCache.delete(id);
  threadCache.delete(id);
  const pane = threadPanes.get(id);
  if (pane) {
    pane.remove();
    threadPanes.delete(id);
  }
  if (persist) idbDeleteThreadAndBodies(id, mids);
}

function clearThreadCache() {
  threadCache.clear();
  inviteCache.clear();
  collabCache.clear();
  notesOpen.clear();
  for (const pane of threadPanes.values()) pane.remove();
  threadPanes.clear();
  S.images.clear();
  S.unfolded.clear();
}

/**
 * Checks whether a cached thread payload still matches a refreshed list summary, syncing mutable summary flags in place.
 * @param {string} id
 * @param {Thread} row
 * @returns {boolean} false when structural fields (messages/timestamps/folder) changed and the cache entry must be refetched.
 */
function syncCachedRow(id, row) {
  const cached = threadCache.get(id);
  if (!cached) return false;
  if (
    cached.thread.last_at !== row.last_at ||
    cached.thread.message_count !== row.message_count ||
    cached.thread.folder !== row.folder ||
    Boolean(cached.thread.has_draft) !== Boolean(row.has_draft) ||
    (row.has_draft && !Array.isArray(cached.drafts))
  ) {
    return false;
  }
  cached.thread.unread = row.unread;
  if (row.starred !== undefined) cached.thread.starred = row.starred;
  if (row.labels !== undefined) cached.thread.labels = row.labels;
  if (row.has_draft !== undefined) cached.thread.has_draft = row.has_draft;
  if (row.reply_later !== undefined || row.set_aside !== undefined || row.snoozed_until !== undefined) {
    cached.state = {
      ...(cached.state ?? {}),
      ...(row.reply_later !== undefined ? { reply_later: row.reply_later } : {}),
      ...(row.set_aside !== undefined ? { set_aside: row.set_aside } : {}),
      ...(row.snoozed_until !== undefined ? { snoozed_until: row.snoozed_until } : {}),
    };
  }
  return true;
}

/** @param {...any} kids */
function showPlaceholder(...kids) {
  for (const pane of threadPanes.values()) pane.hidden = true;
  if (!els.placeholder || !els.placeholder.isConnected) {
    els.placeholder = h("div", { class: "placeholder" });
    els.read.append(els.placeholder);
  }
  els.placeholder.hidden = false;
  fill(els.placeholder, ...kids);
}

/** @param {string} id @param {ThreadData} data @param {{markRead: boolean}} opts */
function finishOpenThread(id, data, { markRead }) {
  S.open = data;
  const url = new URL(location.href);
  if (url.searchParams.get("t") !== id || url.searchParams.has("thread")) {
    url.searchParams.delete("thread");
    url.searchParams.set("t", id);
    history.replaceState(null, "", url.pathname + url.search);
  }
  renderThread();
  if (markRead && data.thread.unread) {
    const listRow = S.threads.find((t) => t.id === id);
    if (listRow) listRow.unread = false;
    S.open.thread.unread = false;
    idbSaveThread(id, S.open);
    persistCurrentView();
    if (S.view === "inbox" && S.counts.inbox_unread > 0) {
      S.counts.inbox_unread--;
      renderSide();
    }
    renderList();
    api(`/api/threads/${id}/read`, { method: "POST", body: { unread: false } })
      .catch(() => {})
      .finally(() => loadCounts());
  }
}

/** @param {string} id @param {{force?: boolean}} [opts] */
async function openThread(id, { force = false } = {}) {
  const seq = ++S.threadSeq;
  const epoch = cacheEpoch;
  S.selected = id;
  markSelected();
  if (phone()) document.body.classList.add("reading");
  const row = S.threads.find((t) => t.id === id);
  let cached = !force ? cacheGet(id) : null;
  if (cached && row && !syncCachedRow(id, row)) {
    evictThread(id, { persist: true });
    cached = null;
  }
  if (cached) {
    finishOpenThread(id, cached, { markRead: true });
    return;
  }
  // Cold miss in tab RAM: check per-account IndexedDB for 0 ms stale-while-revalidate rendering.
  if (!force) {
    const idbEntry = await idbGet("threads", id);
    if (seq !== S.threadSeq || epoch !== cacheEpoch) return;
    if (idbEntry?.data) {
      const local = /** @type {ThreadData} */ (idbEntry.data);
      cacheSet(id, local);
      const curRow = S.threads.find((t) => t.id === id);
      const fresh = Boolean(curRow && syncCachedRow(id, curRow) && !curRow.has_draft);
      idbTouchThread(idbEntry, epoch);
      finishOpenThread(id, local, { markRead: fresh });
      if (fresh) return;
      try {
        const live = /** @type {ThreadData} */ (await api(`/api/threads/${id}?state=1`));
        if (epoch !== cacheEpoch) return;
        cacheSet(id, live);
        idbSaveThread(id, live, epoch);
        if (seq !== S.threadSeq) return;
        finishOpenThread(id, live, { markRead: true });
      } catch (e) {
        if (e.status === 404) {
          evictThread(id, { persist: true });
          if (seq === S.threadSeq) showPlaceholder("This thread is gone.");
        } else if (seq === S.threadSeq && e.status !== 401) {
          toast(e.message, { bad: true });
        }
      }
      return;
    }
  }
  if (S.open?.thread.id !== id) showPlaceholder("Loading…");
  try {
    const data = /** @type {ThreadData} */ (await api(`/api/threads/${id}?state=1`));
    if (epoch !== cacheEpoch) return;
    cacheSet(id, data);
    idbSaveThread(id, data, epoch);
    if (seq !== S.threadSeq) return;
    finishOpenThread(id, data, { markRead: true });
  } catch (e) {
    if (seq === S.threadSeq) showPlaceholder(e.status === 404 ? "This thread is gone." : e.message);
  }
}

/** @param {boolean} [render] */
function closeThread(render = true) {
  S.open = null;
  S.threadSeq++;
  document.body.classList.remove("reading");
  const url = new URL(location.href);
  if (url.searchParams.has("t")) {
    url.searchParams.delete("t");
    history.replaceState(null, "", url.pathname + url.search);
  }
  if (render) renderRead();
}

function markSelected() {
  els.rows.querySelector(".sel")?.classList.remove("sel");
  if (S.selected) els.rows.querySelector(`[data-id="${CSS.escape(S.selected)}"]`)?.classList.add("sel");
}

function renderRead() {
  if (S.open) return renderThread();
  showPlaceholder(
    h("div", null, icon("logo"), h("div", null, "Nothing selected"), h("p", null, h("kbd", null, "j"), h("kbd", null, "k"), " to move, ", h("kbd", null, "?"), " for every key")),
  );
}

function renderThread() {
  if (!S.open) return;
  const { thread, messages, state } = S.open;
  const t = { ...thread, ...(S.threads.find((x) => x.id === thread.id) ?? {}), ...(state ?? {}) };
  const allowed = S.images.has(thread.id);
  const remote = !allowed && messages.some((m) => m.html && REMOTE_RE.test(m.html));
  /** @param {keyof typeof PATHS} ic @param {string} label @param {(e?: any) => void} f @param {string} key @param {boolean} [on] @param {boolean} [labelled] */
  const tool = (ic, label, f, key, on, labelled) =>
    h(
      "button",
      { class: `tool${on ? " on" : ""}`, onclick: f, title: `${label} (${key})`, "aria-label": label, "aria-pressed": on === undefined ? undefined : String(on) },
      icon(ic),
      labelled ? h("span", { class: "label" }, label) : null,
    );
  const inScreener = thread.folder === "screener";
  const bar = h(
    "div",
    { class: "bar" },
    h("button", { class: "tool back-btn", onclick: () => closeThread(), title: "Back (Esc)", "aria-label": "Back" }, icon("back")),
    inScreener
      ? h("div", { class: "grow" }, decideButtons(thread.from.email))
      : [
          thread.folder === "archive" ? tool("inbox", "Move to Inbox", () => act("inbox"), "i", undefined, true) : tool("archive", "Done", () => act("archive"), "e", undefined, true),
          tool("later", "Reply later", () => act("later"), "l", !!t.reply_later),
          tool("aside", "Set aside", () => act("aside"), "s", !!t.set_aside),
          tool("snooze", "Snooze", (/** @type {any} */ e) => snoozeMenu(e?.currentTarget), "b", !!(t.snoozed_until && t.snoozed_until > Date.now())),
          tool("unread", "Unread", () => act("unread"), "u"),
          tool("trash", "Delete", () => act("delete"), "#"),
          tool("star", t.starred ? "Unstar" : "Star", () => act("star"), "*", !!t.starred),
          tool("label", "Labels", (/** @type {any} */ e) => labelMenu(e?.currentTarget), "t"),
          h("span", { class: "grow" }),
          tool("reply", "Reply", () => reply(false), "r", undefined, true),
          tool("replyAll", "Reply all", () => reply(true), "a"),
          tool("forward", "Forward", () => forward(false), "f"),
        ],
  );
  const metaLine = h(
    "div",
    { class: "meta-line" },
    `${messages.length} ${messages.length === 1 ? "message" : "messages"}`,
    thread.to_address ? ` · to ${thread.to_address}` : "",
    inScreener ? h("span", { class: "tag warn" }, "waiting in the Screener") : null,
    t.snoozed_until && t.snoozed_until > Date.now() ? h("span", { class: "tag" }, `snoozed until ${fullFmt.format(t.snoozed_until)}`) : null,
    t.starred ? h("span", { class: "tag star-tag" }, icon("star"), "Starred") : null,
    (thread.labels ?? []).map(labelChip),
  );

  for (const [pid, other] of threadPanes) {
    if (pid !== thread.id) other.hidden = true;
  }
  if (els.placeholder) els.placeholder.hidden = true;

  let pane = threadPanes.get(thread.id);
  let wasHidden = false;
  if (!pane) {
    pane = h(
      "div",
      { class: "thread-pane", "data-thread-id": thread.id },
      bar,
      h(
        "div",
        { class: "thread" },
        h("h2", null, thread.subject),
        metaLine,
        h("div", { class: "collab-slot" }),
        h("div", { class: "notice-slot" }),
        h("div", { class: "msgs" }),
        h("div", { class: "drafts-slot" }),
      ),
    );
    els.read.append(pane);
    threadPanes.set(thread.id, pane);
    while (threadPanes.size > THREAD_PANE_MAX) {
      const oldest = threadPanes.keys().next().value;
      if (!oldest || oldest === thread.id) break;
      threadPanes.get(oldest)?.remove();
      threadPanes.delete(oldest);
    }
  } else {
    threadPanes.delete(thread.id);
    threadPanes.set(thread.id, pane);
    wasHidden = Boolean(pane.hidden);
    pane.hidden = false;
    pane.querySelector(".bar")?.replaceWith(bar);
    const heading = pane.querySelector(".thread > h2");
    if (heading && heading.textContent !== thread.subject) heading.textContent = thread.subject;
    pane.querySelector(".thread > .meta-line")?.replaceWith(metaLine);
  }

  const collabSlot = pane.querySelector(".collab-slot");
  if (collabSlot) {
    if (isSharedThread(thread)) {
      const cachedCollab = collabCache.get(thread.id);
      if (cachedCollab) renderCollabSlot(collabSlot, thread.id, cachedCollab);
      else loadCollab(thread.id);
    } else if (collabSlot.firstChild) {
      collabSlot.replaceChildren();
    }
  }

  const noticeSlot = pane.querySelector(".notice-slot");
  if (noticeSlot) {
    if (remote && !noticeSlot.firstChild) {
      noticeSlot.append(
        h(
          "div",
          { class: "notice" },
          icon("image"),
          "Remote images are blocked to stop tracking.",
          h("button", { onclick: () => loadImages() }, "Load them (L)"),
        ),
      );
    } else if (!remote && noticeSlot.firstChild) {
      noticeSlot.replaceChildren();
    }
  }

  // Patch messages incrementally so star/label/unfold/revisit never destroys unchanged iframes.
  const msgsEl = pane.querySelector(".msgs");
  if (msgsEl) {
    /** @type {Map<string, HTMLElement>} */
    const existing = new Map();
    for (const child of Array.from(msgsEl.children)) {
      const mid = /** @type {HTMLElement} */ (child).dataset?.msgId;
      if (mid) existing.set(mid, /** @type {HTMLElement} */ (child));
    }
    const keep = new Set();
    let cursor = msgsEl.firstChild;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      keep.add(m.id);
      const unfolded = i === messages.length - 1 || S.unfolded.has(m.id);
      const wantUnfolded = unfolded ? "1" : "0";
      const wantImages = allowed ? "1" : "0";
      let node = existing.get(m.id);
      if (node && node.dataset?.unfolded === wantUnfolded) {
        if (unfolded && node.dataset?.images !== wantImages) {
          const frame = /** @type {HTMLIFrameElement|null} */ (node.querySelector("iframe.body-frame"));
          if (frame) frame.src = `/api/messages/${m.id}/body${allowed ? "?images=1" : ""}`;
          node.dataset.images = wantImages;
        }
      } else {
        const next = messageView(m, unfolded, allowed);
        if (node) node.replaceWith(next);
        else msgsEl.insertBefore(next, cursor);
        node = next;
      }
      cursor = node.nextSibling;
    }
    for (const [mid, node] of existing) {
      if (!keep.has(mid)) node.remove();
    }
  }

  const draftsSlot = pane.querySelector(".drafts-slot");
  if (draftsSlot) {
    const drafts = S.open.drafts ?? [];
    fill(draftsSlot, drafts.map((d) => draftCard(d, thread.id)));
  }

  if (wasHidden) {
    for (const frame of pane.querySelectorAll("iframe.body-frame")) {
      fitFrame(/** @type {HTMLIFrameElement} */ (frame));
    }
  }
}

/** @param {any} m @param {boolean} unfolded @param {boolean} images */
function messageView(m, unfolded, images) {
  const toLine = [m.to.length ? `to ${m.to.map(who).join(", ")}` : "", m.cc.length ? `cc ${m.cc.map(who).join(", ")}` : ""].filter(Boolean).join(" · ");
  const warn = m.auth && m.auth.verified === false ? h("div", { class: "warn-line" }, "Careful: this sender's domain didn't vouch for this message (it may be forged).") : null;
  if (!unfolded) {
    return h(
      "article",
      { class: "msg folded", "data-msg-id": m.id, "data-unfolded": "0", "data-images": "0" },
      h(
        "div",
        {
          class: "msg-head",
          onclick: () => {
            S.unfolded.add(m.id);
            renderThread();
          },
        },
        h("div", { class: "name" }, who(m.from)),
        h("div", { class: "date" }, when(m.date)),
        h("div", { class: "snip" }, (m.text ?? "").replace(/\s+/g, " ").slice(0, 200)),
      ),
    );
  }
  const frame = h("iframe", {
    class: "body-frame",
    title: `Message from ${who(m.from)}`,
    // Same origin so the window can fit the frame to its height; no scripts ever run inside.
    sandbox: "allow-same-origin allow-popups allow-popups-to-escape-sandbox",
    referrerpolicy: "no-referrer",
    src: `/api/messages/${m.id}/body${images ? "?images=1" : ""}`,
  });
  frame.addEventListener("load", () => {
    fitFrame(frame);
    try {
      const root = frame.contentDocument?.documentElement;
      if (root && typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver(() => {
          if (!frame.isConnected) return ro.disconnect();
          fitFrame(frame);
        });
        ro.observe(root);
      }
    } catch {
      // Cross-origin frame: nothing to observe.
    }
  });
  const files = m.attachments.filter((/** @type {any} */ a) => !a.inline);
  let inviteSlot = null;
  let shownFiles = files;
  if (hasCalendarAttachment(m)) {
    const cachedInv = inviteCache.get(m.id);
    if (cachedInv?.invite && cachedInv.attachment_id) {
      shownFiles = files.filter((/** @type {any} */ a) => a.id !== cachedInv.attachment_id);
    }
    inviteSlot = h("div", { class: "invite-slot" });
    populateInviteSlot(inviteSlot, m);
  }
  return h(
    "article",
    { class: "msg", "data-msg-id": m.id, "data-unfolded": "1", "data-images": images ? "1" : "0" },
    h(
      "div",
      { class: "msg-head" },
      h("div", null, h("span", { class: "name" }, who(m.from)), " ", h("span", { class: "addr" }, m.from.name ? `<${m.from.email}>` : "")),
      h("div", { class: "date", title: fullFmt.format(m.date) }, fullFmt.format(m.date)),
      toLine ? h("div", { class: "to" }, toLine) : null,
      warn,
    ),
    inviteSlot,
    frame,
    shownFiles.length ? h("div", { class: "atts" }, shownFiles.map(attachmentChip)) : null,
  );
}

// ---------- calendar invites (.ics) ----------

/** @param {any} m */
function hasCalendarAttachment(m) {
  return (m.attachments ?? []).some((/** @type {any} */ a) => {
    const mime = (a.mime_type || "").trim().toLowerCase();
    return (
      mime === "text/calendar" ||
      mime.startsWith("text/calendar;") ||
      mime === "application/ics" ||
      mime.startsWith("application/ics;") ||
      (a.filename || "").trim().toLowerCase().endsWith(".ics")
    );
  });
}

const calDateUtcFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const calTimeUtcFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const calDateLocalFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });

/** @param {string} iso */
function parseDateOnlyUtc(iso) {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

/** @param {string} iso */
function parseWallUtc(iso) {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))) : null;
}

/** @param {any} inv */
function formatInviteTime(inv) {
  if (!inv?.start) return "";
  if (inv.all_day) {
    const s = parseDateOnlyUtc(inv.start);
    if (!s) return `${inv.start} · All day`;
    let range = calDateUtcFmt.format(s);
    if (inv.end) {
      const e = parseDateOnlyUtc(inv.end);
      if (e) {
        const last = new Date(e.getTime() - 864e5);
        if (last.getTime() > s.getTime()) range = `${range} – ${calDateUtcFmt.format(last)}`;
      }
    }
    return `${range} · All day`;
  }
  if (inv.start.endsWith("Z")) {
    const s = new Date(inv.start);
    if (Number.isNaN(s.getTime())) return inv.start;
    const e = inv.end ? new Date(inv.end) : null;
    const validEnd = e && !Number.isNaN(e.getTime()) ? e : null;
    const sameDay = validEnd && s.getFullYear() === validEnd.getFullYear() && s.getMonth() === validEnd.getMonth() && s.getDate() === validEnd.getDate();
    if (sameDay && validEnd) return `${calDateLocalFmt.format(s)} · ${timeFmt.format(s)} – ${timeFmt.format(validEnd)}`;
    return validEnd ? `${fullFmt.format(s)} – ${fullFmt.format(validEnd)}` : fullFmt.format(s);
  }
  const s = parseWallUtc(inv.start);
  if (!s) return inv.tzid ? `${inv.start} (${inv.tzid})` : inv.start;
  const e = inv.end ? parseWallUtc(inv.end) : null;
  const sameDay = e && s.getUTCFullYear() === e.getUTCFullYear() && s.getUTCMonth() === e.getUTCMonth() && s.getUTCDate() === e.getUTCDate();
  const base = sameDay && e
    ? `${calDateUtcFmt.format(s)} · ${calTimeUtcFmt.format(s)} – ${calTimeUtcFmt.format(e)}`
    : e
      ? `${calDateUtcFmt.format(s)} ${calTimeUtcFmt.format(s)} – ${calDateUtcFmt.format(e)} ${calTimeUtcFmt.format(e)}`
      : `${calDateUtcFmt.format(s)} · ${calTimeUtcFmt.format(s)}`;
  return inv.tzid ? `${base} (${inv.tzid})` : base;
}

/** @param {any} inv */
function initialRsvpStatus(inv) {
  const own = new Set(S.identities.map((i) => i.email.toLowerCase()));
  const me = (inv.attendees ?? []).find((/** @type {any} */ a) => own.has((a.email || "").toLowerCase()));
  const p = (me?.partstat || "").toUpperCase();
  if (p === "ACCEPTED") return "accepted";
  if (p === "TENTATIVE") return "tentative";
  if (p === "DECLINED") return "declined";
  return "";
}

/** @param {HTMLElement} slot @param {any} m */
function populateInviteSlot(slot, m) {
  const cached = inviteCache.get(m.id);
  if (cached) {
    renderInviteCard(slot, m.id, cached);
    return;
  }
  const epoch = cacheEpoch;
  api(`/api/messages/${m.id}/invite`)
    .then((data) => {
      if (epoch !== cacheEpoch) return;
      const entry = {
        invite: data.invite ?? null,
        attachment_id: data.attachment_id,
        filename: data.filename,
        rsvp: data.invite ? initialRsvpStatus(data.invite) : "",
      };
      inviteCache.set(m.id, entry);
      renderInviteCard(slot, m.id, entry);
    })
    .catch(() => {});
}

/** @param {HTMLElement} slot @param {string} msgId @param {{invite: any, attachment_id?: string, filename?: string, rsvp?: string}} entry */
function renderInviteCard(slot, msgId, entry) {
  const inv = entry.invite;
  if (!inv) {
    slot.replaceChildren();
    return;
  }
  const cancelled = inv.status === "CANCELLED" || inv.method === "CANCEL";
  const whenText = formatInviteTime(inv);
  const canRsvp = !cancelled && Boolean(inv.organizer?.email);
  let busy = false;
  const statusLabels = { accepted: "Accepted", tentative: "Maybe", declined: "Declined" };
  const activeTag = cancelled
    ? h("span", { class: "tag warn" }, "Cancelled")
    : entry.rsvp && statusLabels[/** @type {keyof typeof statusLabels} */ (entry.rsvp)]
      ? h("span", { class: "tag" }, statusLabels[/** @type {keyof typeof statusLabels} */ (entry.rsvp)])
      : null;

  const partIcon = (/** @type {string} */ p) => (p === "ACCEPTED" ? "✓ " : p === "TENTATIVE" ? "? " : p === "DECLINED" ? "✗ " : "");
  const attendees = inv.attendees ?? [];
  const shownAtt = attendees.slice(0, 6).map((/** @type {any} */ a) => `${partIcon(a.partstat)}${who(a)}`);
  if (attendees.length > 6) shownAtt.push(`+${attendees.length - 6} more`);

  /** @param {"accepted"|"tentative"|"declined"} status */
  const sendRsvp = async (status) => {
    if (busy) return;
    busy = true;
    for (const b of slot.querySelectorAll(".rsvp-btn")) /** @type {HTMLButtonElement} */ (b).disabled = true;
    try {
      await api(`/api/messages/${msgId}/rsvp`, { method: "POST", body: { status } });
      entry.rsvp = status;
      toast(status === "accepted" ? "Accepted." : status === "tentative" ? "Marked maybe." : "Declined.");
      renderInviteCard(slot, msgId, entry);
      if (S.open) openThread(S.open.thread.id, { force: true });
    } catch (e) {
      toast(e.message, { bad: true });
      for (const b of slot.querySelectorAll(".rsvp-btn")) /** @type {HTMLButtonElement} */ (b).disabled = false;
    } finally {
      busy = false;
    }
  };

  /** @param {"accepted"|"tentative"|"declined"} status @param {string} label @param {string} tone */
  const rsvpBtn = (status, label, tone) =>
    h(
      "button",
      {
        class: `rsvp-btn ${tone}${entry.rsvp === status ? " on" : ""}`,
        "aria-pressed": String(entry.rsvp === status),
        onclick: () => sendRsvp(status),
      },
      label,
    );

  fill(
    slot,
    h(
      "section",
      { class: "invite-card", "aria-label": "Calendar invite" },
      h("div", { class: "invite-head" }, icon("calendar"), h("span", { class: "invite-title" }, inv.summary || "Calendar invite"), activeTag),
      whenText ? h("div", { class: "invite-when" }, whenText) : null,
      h(
        "div",
        { class: "invite-meta" },
        inv.location ? h("div", null, h("strong", null, "Where: "), inv.location) : null,
        inv.organizer?.email ? h("div", null, h("strong", null, "Organizer: "), addr(inv.organizer)) : null,
        shownAtt.length ? h("div", null, h("strong", null, "Attendees: "), shownAtt.join(", ")) : null,
      ),
      h(
        "div",
        { class: "invite-actions" },
        canRsvp ? [rsvpBtn("accepted", "Accept", "yes"), rsvpBtn("tentative", "Maybe", "maybe"), rsvpBtn("declined", "Decline", "no")] : null,
        entry.attachment_id
          ? h("a", { class: "invite-dl", href: `/api/attachments/${entry.attachment_id}`, download: entry.filename || "invite.ics" }, "Download .ics")
          : null,
      ),
    ),
  );
  // Avoid repeating the same .ics download chip below the body once the invite card shows Download .ics.
  if (entry.attachment_id && slot.parentNode instanceof Element) {
    const dup = slot.parentNode.querySelector(`[data-att-id="${CSS.escape(entry.attachment_id)}"]`);
    if (dup) {
      const parent = dup.parentNode;
      dup.remove();
      if (parent instanceof Element && !parent.children.length) parent.remove();
    }
  }
}

// ---------- shared-mailbox collaboration ----------

/** @param {Thread|null|undefined} thread */
function isSharedThread(thread) {
  if (!S.sharedMailboxes.length || !thread?.to_address) return false;
  const exact = thread.to_address.trim().toLowerCase();
  if (!exact) return false;
  if (S.sharedMailboxes.includes(exact)) return true;
  if (S.identities.some((i) => i.email.toLowerCase() === exact)) return false;
  const at = exact.lastIndexOf("@");
  return at > 0 && S.sharedMailboxes.includes(`*@${exact.slice(at + 1)}`);
}

/** @type {Map<string, number>} */
const collabSeqs = new Map();

/** @param {string} threadId @param {{force?: boolean}} [opts] */
async function loadCollab(threadId, { force = false } = {}) {
  if (!force && collabCache.has(threadId)) return;
  const seq = (collabSeqs.get(threadId) ?? 0) + 1;
  collabSeqs.set(threadId, seq);
  const epoch = cacheEpoch;
  try {
    const state = await api(`/api/threads/${threadId}/collab`);
    if (epoch !== cacheEpoch || collabSeqs.get(threadId) !== seq) return;
    collabCache.set(threadId, state);
    const pane = threadPanes.get(threadId);
    const slot = pane?.querySelector(".collab-slot");
    if (slot) renderCollabSlot(slot, threadId, state);
  } catch {
    // Non-shared or inaccessible thread: keep UI quiet.
  }
}

/** @param {{user: string, updated_at: number}[]} list */
function formatDraftingBanner(list) {
  const names = list.map((d) => d.user).filter(Boolean);
  if (names.length === 1) return `${names[0]} is drafting a reply`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are drafting a reply`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} others are drafting a reply`;
}

/** @param {Element} slot @param {string} threadId @param {any} state */
function renderCollabSlot(slot, threadId, state) {
  if (!state?.shared) {
    slot.replaceChildren();
    return;
  }
  const open = notesOpen.has(threadId);
  const prevNoteEl = /** @type {HTMLTextAreaElement|null} */ (slot.querySelector(".collab-note-form textarea"));
  const prevNoteText = prevNoteEl?.value ?? "";
  const hadNoteFocus = Boolean(prevNoteEl && document.activeElement === prevNoteEl);
  const assign = async (/** @type {string|null} */ user) => {
    try {
      const r = await api(`/api/threads/${threadId}/assign`, { method: "POST", body: { user } });
      state.assignee = r.assignee ?? null;
      collabCache.set(threadId, state);
      renderCollabSlot(slot, threadId, state);
    } catch (e) {
      toast(e.message, { bad: true });
      renderCollabSlot(slot, threadId, state);
    }
  };

  const select = h(
    "select",
    {
      "aria-label": "Assignee",
      onchange: (/** @type {any} */ e) => assign(e.target.value || null),
    },
    h("option", { value: "", selected: !state.assignee }, "Unassigned"),
    (state.members ?? []).map((/** @type {string} */ m) => h("option", { value: m, selected: state.assignee === m }, m)),
  );

  const noteInput = open
    ? h("textarea", {
        rows: 2,
        placeholder: "Add a note…",
        "aria-label": "Internal note",
        value: prevNoteText,
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            submitNote();
          }
        },
      })
    : null;
  if (noteInput && prevNoteText) noteInput.value = prevNoteText;

  const submitNote = async () => {
    const body = (noteInput?.value ?? "").trim();
    if (!body) return;
    try {
      const r = await api(`/api/threads/${threadId}/notes`, { method: "POST", body: { body } });
      if (noteInput) noteInput.value = "";
      state.notes = [...(state.notes ?? []), r.note];
      collabCache.set(threadId, state);
      renderCollabSlot(slot, threadId, state);
      slot.querySelector("textarea")?.focus();
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };

  const deleteNote = async (/** @type {string} */ noteId) => {
    try {
      await api(`/api/threads/${threadId}/notes/${noteId}`, { method: "DELETE" });
      state.notes = (state.notes ?? []).filter((/** @type {any} */ n) => n.id !== noteId);
      collabCache.set(threadId, state);
      renderCollabSlot(slot, threadId, state);
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };

  const noteCount = (state.notes ?? []).length;
  const shownTo = (S.open?.thread.id === threadId ? S.open.thread.to_address : "")?.trim().toLowerCase() ?? "";
  const showMailbox = state.mailbox && state.mailbox.toLowerCase() !== shownTo;
  fill(
    slot,
    h(
      "section",
      { class: "collab", "aria-label": "Shared mailbox" },
      h(
        "div",
        { class: "collab-bar" },
        showMailbox ? h("span", { class: "collab-box" }, state.mailbox) : null,
        h("label", { class: "collab-assign" }, "Assigned", select),
        S.me && state.assignee !== S.me ? h("button", { class: "collab-claim", onclick: () => assign(S.me) }, "Claim") : null,
        h(
          "button",
          {
            class: `collab-notes-btn${open ? " on" : ""}`,
            "aria-expanded": String(open),
            onclick: () => {
              if (open) notesOpen.delete(threadId);
              else notesOpen.add(threadId);
              renderCollabSlot(slot, threadId, state);
              if (!open) slot.querySelector("textarea")?.focus();
            },
          },
          icon("note"),
          noteCount ? `Notes (${noteCount})` : "Notes",
        ),
      ),
      state.drafting?.length ? h("div", { class: "collab-drafting", role: "status" }, formatDraftingBanner(state.drafting)) : null,
      open
        ? h(
            "div",
            { class: "collab-notes" },
            h("div", { class: "collab-notes-head" }, "Internal notes — never emailed"),
            (state.notes ?? []).map((/** @type {any} */ n) =>
              h(
                "div",
                { class: "collab-note", "data-note-id": n.id },
                h(
                  "div",
                  { class: "collab-note-head" },
                  h("strong", null, n.author),
                  h("span", { class: "date", title: fullFmt.format(n.created_at) }, when(n.created_at)),
                  n.mine ? h("button", { class: "collab-note-del", onclick: () => deleteNote(n.id) }, "Delete") : null,
                ),
                h("div", { class: "collab-note-body" }, n.body),
              ),
            ),
            h("div", { class: "collab-note-form" }, noteInput, h("button", { class: "send", onclick: submitNote }, "Add")),
          )
        : null,
    ),
  );
  if (hadNoteFocus && noteInput) noteInput.focus();
}

/** @param {HTMLIFrameElement} frame */
function fitFrame(frame) {
  try {
    const doc = frame.contentDocument;
    if (!doc?.documentElement) return;
    // Measured at no height, the page's own height is its content's, not the frame's.
    frame.style.height = "0px";
    frame.style.height = `${Math.max(doc.documentElement.scrollHeight, 48)}px`;
  } catch {
    // A frame that isn't ours to measure keeps its size.
  }
}

/** @param {string} text */
function draftBody(text) {
  if (!text || !text.trim()) return [h("div", { class: "plain empty-draft" }, "(empty message)")];
  const lines = text.replace(/\s+$/, "").split("\n");
  /** @type {any[]} */ const out = [];
  /** @type {string[]} */ let normal = [];
  /** @type {string[]} */ let quoted = [];
  const flushNormal = () => {
    if (!normal.length) return;
    out.push(h("div", { class: "plain" }, normal.join("\n")));
    normal = [];
  };
  const flushQuoted = () => {
    if (!quoted.length) return;
    out.push(h("details", { class: "quoted" }, h("summary", null, "•••"), h("div", { class: "plain" }, quoted.join("\n"))));
    quoted = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextQuoted = i + 1 < lines.length && lines[i + 1].startsWith(">");
    const isAttr = line.trimEnd().endsWith("wrote:") && nextQuoted;
    if (line.startsWith(">") || (isAttr && !quoted.length)) {
      flushNormal();
      quoted.push(line);
    } else {
      flushQuoted();
      normal.push(line);
    }
  }
  flushQuoted();
  flushNormal();
  return out;
}

/** @param {any} d @param {string} threadId */
function draftCard(d, threadId) {
  const rcpt = [
    d.to?.length ? `to ${d.to.map(who).join(", ")}` : "",
    d.cc?.length ? `cc ${d.cc.map(who).join(", ")}` : "",
    d.bcc?.length ? `bcc ${d.bcc.map(who).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const files = (d.attachments ?? []).filter((/** @type {any} */ a) => !a.inline);
  return h(
    "article",
    { class: "msg draft-card", "data-draft-id": d.id },
    h(
      "div",
      { class: "msg-head" },
      h("div", null, h("span", { class: "draft-badge" }, "Draft"), d.from ? [" ", h("span", { class: "addr" }, d.from)] : null),
      h(
        "div",
        { class: "draft-actions" },
        h("span", { class: "date", title: fullFmt.format(d.updated_at) }, when(d.updated_at)),
        h("button", { class: "draft-btn", onclick: () => openDraft(d.id) }, "Edit"),
        h("button", { class: "draft-discard", onclick: () => discardDraft(d.id, threadId) }, "Discard"),
      ),
      h("div", { class: "to" }, rcpt || "(no recipient yet)"),
    ),
    ...draftBody(d.text),
    files.length ? h("div", { class: "atts" }, files.map(attachmentChip)) : null,
  );
}

/** @param {string} id @param {string} threadId */
async function discardDraft(id, threadId) {
  if (!confirm("Discard this draft?")) return;
  try {
    await api(`/api/drafts/${id}`, { method: "DELETE" });
  } catch (e) {
    toast(e.message, { bad: true });
    return;
  }
  if (C?.id === id) {
    clearTimeout(C.timer);
    C.el.remove();
    C = null;
  }
  removeThreadDraft(id, threadId);
  toast("Draft discarded.");
  loadCounts();
  if (S.view === "drafts") loadList();
}

/** @param {any} draft */
function upsertThreadDraft(draft) {
  const tid = draft?.thread_id;
  if (!tid) return;
  const cached = threadCache.get(tid);
  if (cached) {
    const rest = (cached.drafts ?? []).filter((x) => x.id !== draft.id);
    cached.drafts = [...rest, draft].sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id));
    cached.thread.has_draft = true;
    idbSaveThread(tid, cached);
  }
  const row = S.threads.find((t) => t.id === tid);
  if (row && !row.has_draft) {
    row.has_draft = true;
    persistCurrentView();
    renderList();
  }
  if (S.open?.thread.id === tid) {
    if (S.open !== cached) {
      const rest = (S.open.drafts ?? []).filter((x) => x.id !== draft.id);
      S.open.drafts = [...rest, draft].sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id));
      S.open.thread.has_draft = true;
      idbSaveThread(tid, S.open);
    }
    renderThread();
  }
}

/** @param {string} draftId @param {string|null} threadId */
function removeThreadDraft(draftId, threadId) {
  const targets = threadId ? [threadId] : [...threadCache.keys()];
  for (const tid of targets) {
    const cached = threadCache.get(tid);
    if (!cached?.drafts?.some((x) => x.id === draftId)) continue;
    cached.drafts = cached.drafts.filter((x) => x.id !== draftId);
    cached.thread.has_draft = cached.drafts.length > 0;
    idbSaveThread(tid, cached);
    const row = S.threads.find((t) => t.id === tid);
    if (row) {
      row.has_draft = cached.thread.has_draft;
      persistCurrentView();
      renderList();
    }
    if (S.open?.thread.id === tid) {
      S.open.drafts = cached.drafts;
      S.open.thread.has_draft = cached.thread.has_draft;
      renderThread();
    }
  }
}

/** @param {any} a */
function attachmentChip(a) {
  const previewable = PREVIEWABLE.test(a.mime_type);
  return h(
    "div",
    { class: "att", "data-att-id": a.id },
    a.mime_type.startsWith("image/") && previewable
      ? h("img", { class: "thumb", src: `/api/attachments/${a.id}/preview`, alt: "", width: 36, height: 36, loading: "lazy", decoding: "async" })
      : icon("clip"),
    h("span", { class: "fname", title: a.filename }, a.filename),
    h("span", { class: "size" }, size(a.size)),
    previewable ? h("button", { onclick: () => preview(a), title: "Preview" }, "View") : null,
    h("a", { href: `/api/attachments/${a.id}`, download: a.filename, title: "Download" }, "Download"),
  );
}

/** @param {any} a */
async function preview(a) {
  const src = `/api/attachments/${a.id}/preview`;
  if (a.mime_type === "application/pdf") {
    window.open(src, "_blank", "noopener");
    return;
  }
  /** @type {any[]} */
  let content;
  if (a.mime_type.startsWith("image/")) content = [h("img", { src, alt: a.filename, decoding: "async" })];
  else {
    const res = await fetch(src, { credentials: "same-origin", headers: { "x-cloudmail": "web" } });
    if (!res.ok) content = [h("pre", null, "Couldn't open it.")];
    else {
      const text = await res.text();
      if (text.length > PREVIEW_MAX_CHARS) {
        const pre = h("pre", null, text.slice(0, PREVIEW_MAX_CHARS));
        const notice = h(
          "div",
          { class: "notice" },
          `Showing the first ${PREVIEW_MAX_CHARS.toLocaleString()} of ${text.length.toLocaleString()} characters. Download the file for all of it.`,
          h(
            "button",
            {
              onclick: () => {
                pre.textContent = text;
                notice.remove();
              },
            },
            "Show all",
          ),
        );
        content = [notice, pre];
      } else {
        content = [h("pre", null, text)];
      }
    }
  }
  const close = () => scrim.remove();
  const scrim = h(
    "div",
    { class: "scrim viewer", onclick: (/** @type {Event} */ e) => e.target === scrim && close() },
    h(
      "div",
      { class: "dialog", role: "dialog", "aria-label": a.filename },
      h(
        "div",
        { class: "viewer-head" },
        h("strong", { class: "grow" }, a.filename),
        h("a", { href: `/api/attachments/${a.id}`, download: a.filename }, "Download"),
        h("button", { class: "tool", onclick: close, title: "Close (Esc)", "aria-label": "Close" }, icon("x")),
      ),
      content,
    ),
  );
  document.body.append(scrim);
}

function loadImages() {
  if (!S.open) return;
  S.images.add(S.open.thread.id);
  renderThread();
}

// ---------- acting on mail ----------

/** @param {string} id */
function dropFromList(id) {
  const i = S.threads.findIndex((t) => t.id === id);
  if (i < 0) return;
  S.threads.splice(i, 1);
  persistCurrentView();
  const next = S.threads[Math.min(i, S.threads.length - 1)];
  renderList();
  if (S.open?.thread.id === id) {
    if (next && !phone()) openThread(next.id);
    else closeThread();
  }
}

/** @param {string} label @param {() => Promise<void>} undo */
function undoable(label, undo) {
  S.undo = undo;
  toast(label, {
    action: "Undo",
    onAction: async () => {
      S.undo = null;
      await undo();
    },
  });
}

/** @param {"archive"|"inbox"|"later"|"aside"|"unread"|"delete"|"star"} kind */
async function act(kind) {
  const open = S.open;
  if (!open) return;
  const id = open.thread.id;
  const t = { ...open.thread, ...(S.threads.find((x) => x.id === id) ?? {}), ...(open.state ?? {}) };
  try {
    if (kind === "archive" || kind === "inbox") {
      if (open.thread.folder === "screener") return toast("Decide on the sender first: y lets them in, n blocks them.");
      const folder = kind === "archive" ? "archive" : "inbox";
      await api(`/api/threads/${id}/move`, { method: "POST", body: { folder } });
      open.thread.folder = folder;
      idbSaveThread(id, open);
      if (kind === "archive" && ["inbox", "reply_later", "set_aside"].includes(S.view)) dropFromList(id);
      else renderThread();
      if (kind === "archive") {
        undoable("Marked done.", async () => {
          await api(`/api/threads/${id}/move`, { method: "POST", body: { folder: "inbox" } });
          evictThread(id, { persist: true });
          refresh();
        });
      } else toast("Back in the Inbox.");
    } else if (kind === "later" || kind === "aside") {
      const field = kind === "later" ? "reply_later" : "set_aside";
      const on = !t[field];
      await api(`/api/threads/${id}/${kind}`, { method: "POST", body: { on } });
      open.state = { ...(open.state ?? {}), [field]: on };
      idbSaveThread(id, open);
      const row = S.threads.find((x) => x.id === id);
      if (row) row[field] = on;
      const leaves = (on && S.view === "inbox") || (!on && S.view === field);
      if (leaves) dropFromList(id);
      else {
        persistCurrentView();
        renderThread();
      }
      toast(on ? (kind === "later" ? "Moved to Reply Later." : "Set aside.") : kind === "later" ? "Removed from Reply Later." : "No longer set aside.");
    } else if (kind === "star") {
      const starred = !t.starred;
      await api(`/api/threads/${id}/star`, { method: "POST", body: { starred } });
      open.thread.starred = starred;
      idbSaveThread(id, open);
      const row = S.threads.find((x) => x.id === id);
      if (row) row.starred = starred;
      if (!starred && S.view === "starred") dropFromList(id);
      else {
        persistCurrentView();
        renderList();
        renderThread();
      }
      toast(starred ? "Starred." : "Star taken off.");
    } else if (kind === "unread") {
      const unread = !t.unread;
      await api(`/api/threads/${id}/read`, { method: "POST", body: { unread } });
      const row = S.threads.find((x) => x.id === id);
      if (row) row.unread = unread;
      open.thread.unread = unread;
      idbSaveThread(id, open);
      persistCurrentView();
      if (unread) closeThread();
      renderList();
    } else if (kind === "delete") {
      if (!confirm(`Delete “${open.thread.subject}” for good? This can't be undone.`)) return;
      await api(`/api/threads/${id}`, { method: "DELETE" });
      evictThread(id, { persist: true });
      dropFromList(id);
      if (S.open?.thread.id === id) closeThread();
      toast("Deleted.");
    }
    loadCounts();
  } catch (e) {
    toast(e.message, { bad: true });
  }
}

/**
 * @param {string} email
 * @param {"approved"|"blocked"} status
 */
async function decide(email, status) {
  try {
    await api(`/api/senders/${encodeURIComponent(email)}`, { method: "POST", body: { status } });
    const low = email.toLowerCase();
    for (const [cid, cached] of [...threadCache.entries()]) {
      if (cached.thread.from.email.toLowerCase() === low) evictThread(cid, { persist: true });
    }
    idbDeleteSenderThreads(low);
    const i = S.screener.findIndex((s) => s.email === email);
    if (i >= 0) S.screener.splice(i, 1);
    if (S.view === "screener") persistCurrentView();
    toast(status === "blocked" ? `Blocked ${email}.` : `${email} is in.`);
    if (S.view === "screener") {
      const next = S.screener[Math.min(Math.max(i, 0), S.screener.length - 1)];
      renderList();
      if (next && !phone()) selectSender(next.email);
      else closeThread();
    } else if (S.open?.thread.from.email === email) openThread(S.open.thread.id, { force: true });
    loadCounts();
  } catch (e) {
    toast(e.message, { bad: true });
  }
}

/** @param {string} email */
async function selectSender(email) {
  S.selected = email;
  markSelected();
  const sender = S.screener.find((s) => s.email === email);
  if (sender?.last_thread_id) {
    openThread(sender.last_thread_id);
    return;
  }
  try {
    const got = /** @type {Thread[]} */ ((await api(`/api/threads?from=${encodeURIComponent(email)}&limit=50`)).threads);
    if (S.selected !== email) return;
    const theirs = got.find((t) => t.folder === "screener" && t.from.email.toLowerCase() === email.toLowerCase());
    if (theirs) openThread(theirs.id);
  } catch (e) {
    toast(e.message, { bad: true });
  }
}

/** @param {HTMLElement|null} anchor */
function snoozeMenu(anchor) {
  if (!S.open) return;
  const id = S.open.thread.id;
  const at = (/** @type {number} */ days, /** @type {number} */ hour) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d.getTime();
  };
  const now = new Date();
  const laterToday = new Date(now.getTime() + 3 * 3600e3);
  laterToday.setMinutes(0, 0, 0);
  const toSaturday = (6 - now.getDay() + 7) % 7 || 7;
  // A week away, not tomorrow: on a Sunday, the Monday after next.
  const toMonday = ((8 - now.getDay()) % 7 || 7) + (now.getDay() === 0 ? 7 : 0);
  const choices = [
    laterToday.getDate() === now.getDate() ? { label: "Later today", at: laterToday.getTime() } : null,
    { label: "Tomorrow", at: at(1, 8) },
    now.getDay() >= 1 && now.getDay() <= 4 ? { label: "This weekend", at: at(toSaturday, 9) } : null,
    { label: "Next week", at: at(toMonday, 8) },
  ].filter((c) => c !== null);
  /** @param {number} until */
  const snooze = async (until) => {
    try {
      await api(`/api/threads/${id}/snooze`, { method: "POST", body: { until } });
      if (S.open?.thread.id === id) {
        S.open.state = { ...(S.open.state ?? {}), snoozed_until: until };
        idbSaveThread(id, S.open);
      }
      if (S.view !== "snoozed") dropFromList(id);
      else renderThread();
      undoable(`Snoozed until ${fullFmt.format(until)}.`, async () => {
        await api(`/api/threads/${id}/snooze`, { method: "POST", body: { until: null } });
        evictThread(id, { persist: true });
        refresh();
      });
      loadCounts();
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };
  const snoozed = S.open.state?.snoozed_until && S.open.state.snoozed_until > Date.now();
  const picker = h("input", {
    type: "datetime-local",
    "aria-label": "Pick a date and time",
    onchange: (/** @type {any} */ e) => {
      const t = new Date(e.target.value).getTime();
      if (t > Date.now()) {
        closeMenus();
        snooze(t);
      }
    },
  });
  menu(
    anchor,
    "Snooze until",
    [
      ...choices.map((c) => ({ label: c.label, hint: new Date(c.at).toDateString() === now.toDateString() ? timeFmt.format(c.at) : `${dayFmt.format(c.at)} ${dateFmt.format(c.at)}, ${timeFmt.format(c.at)}`, run: () => snooze(c.at) })),
      snoozed
        ? {
            label: "Unsnooze",
            hint: "",
            run: async () => {
              await api(`/api/threads/${id}/snooze`, { method: "POST", body: { until: null } }).catch((e) => toast(e.message, { bad: true }));
              evictThread(id, { persist: true });
              refresh();
              if (S.open) openThread(S.open.thread.id, { force: true });
            },
          }
        : null,
    ].filter((x) => x !== null),
    picker,
  );
}

// ---------- labels ----------

/** The open thread's labels, ticked on and off; a new one is made from what is typed. @param {HTMLElement|null} anchor */
function labelMenu(anchor) {
  if (!S.open) return;
  const id = S.open.thread.id;
  /** @param {{add?: string[], remove?: string[]}} change */
  const set = async (change) => {
    try {
      const r = await api(`/api/threads/${id}/labels`, { method: "POST", body: { add: change.add ?? [], remove: change.remove ?? [] } });
      if (S.open?.thread.id === id) {
        S.open.thread.labels = r.labels;
        idbSaveThread(id, S.open);
      }
      const row = S.threads.find((x) => x.id === id);
      if (row) row.labels = r.labels;
      if (S.view === "label" && !r.labels.some((/** @type {Label} */ l) => l.id === S.label)) dropFromList(id);
      else {
        persistCurrentView();
        renderList();
        renderThread();
      }
      loadCounts();
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };
  const on = new Set((S.open.thread.labels ?? []).map((/** @type {Label} */ l) => l.id));
  const input = h("input", {
    type: "text",
    placeholder: "New label…",
    "aria-label": "New label",
    onkeydown: async (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const name = input.value.trim();
      if (!name) return;
      closeMenus();
      try {
        const made = S.labels.find((l) => l.name.toLowerCase() === name.toLowerCase()) ?? (await api("/api/labels", { method: "POST", body: { name } })).label;
        await set({ add: [made.id] });
        toast(`Labelled ${made.name}.`);
      } catch (err) {
        toast(err.message, { bad: true });
      }
    },
  });
  menu(
    anchor,
    "Labels",
    S.labels.map((l) => ({
      label: `${on.has(l.id) ? "✓ " : "\u2003"}${l.name}`,
      hint: "",
      color: l.color,
      run: () => set(on.has(l.id) ? { remove: [l.id] } : { add: [l.id] }),
    })),
    h("div", { class: "menu-new" }, input),
  );
  if (!S.labels.length) input.focus();
}

const SWATCHES = ["#d93f0b", "#0e8a16", "#1d76db", "#b60205", "#5319e7", "#fbca04", "#006b75", "#e99695"];

/** Makes a label, or renames, recolours or deletes one. @param {Label|null} label */
function labelDialog(label) {
  closeMenus();
  let color = label?.color ?? SWATCHES[S.labels.length % SWATCHES.length];
  const name = h("input", { type: "text", value: label?.name ?? "", "aria-label": "Name", placeholder: "Name" });
  const swatches = h("div", { class: "swatches" });
  const paint = () =>
    fill(
      swatches,
      SWATCHES.map((c) =>
        painted(
          h("button", {
            class: `swatch${c === color ? " on" : ""}`,
            title: c,
            "aria-label": c,
            "aria-pressed": String(c === color),
            onclick: () => ((color = c), paint()),
          }),
          c,
        ),
      ),
    );
  paint();
  const close = () => scrim.remove();
  const save = async () => {
    const n = name.value.trim();
    if (!n) return name.focus();
    try {
      if (label) await api(`/api/labels/${encodeURIComponent(label.id)}`, { method: "PATCH", body: { name: n, color } });
      else await api("/api/labels", { method: "POST", body: { name: n, color } });
      clearThreadCache();
      await idbClearStores(["threads", "views"]);
      close();
      await loadCounts();
      refresh();
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };
  const remove = async () => {
    if (!label || !confirm(`Delete the label “${label.name}”? Its threads stay where they are.`)) return;
    try {
      await api(`/api/labels/${encodeURIComponent(label.id)}`, { method: "DELETE" });
      clearThreadCache();
      await idbClearStores(["threads", "views"]);
      close();
      if (S.view === "label" && S.label === label.id) go("inbox");
      await loadCounts();
      refresh();
      toast(`Deleted ${label.name}.`);
    } catch (e) {
      toast(e.message, { bad: true });
    }
  };
  const scrim = h(
    "div",
    { class: "scrim", onclick: (/** @type {Event} */ e) => e.target === scrim && close() },
    h(
      "div",
      {
        class: "dialog label-dialog",
        role: "dialog",
        "aria-label": label ? "Edit label" : "New label",
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === "Enter") save();
          else if (e.key === "Escape") close();
        },
      },
      h("h3", null, label ? "Edit label" : "New label"),
      name,
      swatches,
      h(
        "div",
        { class: "dialog-foot" },
        label ? h("button", { class: "tool danger", onclick: remove }, icon("trash"), h("span", { class: "label" }, "Delete")) : null,
        h("span", { class: "grow" }),
        h("button", { class: "tool", onclick: close }, "Cancel"),
        h("button", { class: "send", onclick: save }, label ? "Save" : "Create"),
      ),
    ),
  );
  document.body.append(scrim);
  name.focus();
}

// ---------- menus, dialogs, toasts ----------

/** @type {(() => void)|null} */
let activeImportAbort = null;

function closeMenus() {
  activeImportAbort?.();
  activeImportAbort = null;
  for (const m of document.querySelectorAll(".menu, .scrim")) m.remove();
}

/**
 * @param {HTMLElement|null} anchor
 * @param {string} title
 * @param {{label: string, hint: string, run: () => void, color?: string}[]} items
 * @param {any} [extra]
 */
function menu(anchor, title, items, extra) {
  closeMenus();
  const el = h(
    "div",
    { class: "menu", role: "menu", "aria-label": title },
    items.map((it) =>
      h(
        "button",
        {
          role: "menuitem",
          class: it.color ? "with-dot" : undefined,
          onclick: () => {
            closeMenus();
            it.run();
          },
        },
        it.color ? dot(it.color) : null,
        it.color ? h("span", { class: "grow" }, it.label) : it.label,
        h("span", { class: "when" }, it.hint),
      ),
    ),
    extra,
  );
  document.body.append(el);
  const r = anchor?.getBoundingClientRect() ?? { left: innerWidth / 2 - 120, bottom: innerHeight / 3, right: 0 };
  el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${Math.min(r.bottom + 4, innerHeight - el.offsetHeight - 8)}px`;
  el.querySelector("button")?.focus();
  const dismiss = (/** @type {MouseEvent} */ e) => {
    if (!el.isConnected || !el.contains(/** @type {Node} */ (e.target))) {
      el.remove();
      document.removeEventListener("click", dismiss);
    }
  };
  setTimeout(() => document.addEventListener("click", dismiss), 0);
}

/**
 * @param {string} text
 * @param {{action?: string, onAction?: () => void, bad?: boolean, ms?: number}} [opts]
 */
function toast(text, opts = {}) {
  const el = h(
    "div",
    { class: `toast${opts.bad ? " bad" : ""}` },
    h("span", null, text),
    opts.action
      ? h(
          "button",
          {
            onclick: () => {
              el.remove();
              opts.onAction?.();
            },
          },
          opts.action,
        )
      : null,
  );
  els.toasts.append(el);
  while (els.toasts.children.length > 3) els.toasts.firstChild.remove();
  setTimeout(() => el.remove(), opts.ms ?? (opts.action ? 8000 : 4000));
  return el;
}

const KEYS = [
  ["Reading", [["j / k", "Next / previous"], ["Enter / o", "Open"], ["e", "Done (archive)"], ["i", "Move to Inbox"], ["#", "Delete"], ["u", "Toggle unread"], ["r", "Reply"], ["a", "Reply all"], ["c", "Compose"], ["y / n", "Screener: let in / block"], ["L", "Load remote images"], ["R", "Refresh"]]],
  ["HEY and Gmail", [["l", "Reply Later"], ["s", "Set Aside"], ["b", "Snooze"], ["*", "Star"], ["t", "Labels"], ["f", "Forward"], ["F", "Forward the whole thread"], ["z", "Undo"]]],
  ["Boxes and search", [["1 2 3 4 5 6", "Screener · Inbox · Archive · Sent · Drafts · Starred"], ["/", "Search"], ["Esc", "Clear search, close"]]],
  ["Writing", [["Ctrl+Enter", "Send (you have 10 s to undo)"], ["Esc", "Close the draft (it's kept in Drafts)"]]],
];
function showKeys() {
  closeMenus();
  const scrim = h(
    "div",
    { class: "scrim", onclick: (/** @type {Event} */ e) => e.target === scrim && scrim.remove() },
    h(
      "div",
      { class: "dialog", role: "dialog", "aria-label": "Keyboard shortcuts" },
      h("h3", null, "Keyboard shortcuts"),
      h(
        "div",
        { class: "keys" },
        KEYS.map(([group, rows]) => [h("h4", null, group), /** @type {string[][]} */ (rows).map(([k, d]) => h("div", null, h("kbd", null, k), d))]),
      ),
    ),
  );
  document.body.append(scrim);
}

let signedOutShown = false;

// ---------- passkeys & web push ----------

function pushSupported() {
  return typeof window !== "undefined" && "PushManager" in window && "Notification" in window && "serviceWorker" in navigator;
}

async function syncPushState() {
  if (!pushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration?.();
    const sub = await reg?.pushManager?.getSubscription();
    const on = Boolean(sub);
    if (on !== S.pushOn) {
      S.pushOn = on;
      renderSide();
    }
  } catch {
    // Service worker not available (e.g. private browsing).
  }
}

/** @param {ServiceWorkerRegistration} reg */
async function activeRegistration(reg) {
  if (reg.active) return reg;
  const sw = reg.installing || reg.waiting;
  if (!sw) return reg;
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      resolve(undefined);
    };
    const t = setTimeout(done, 5000);
    sw.addEventListener("statechange", () => {
      if (sw.state === "activated" || sw.state === "redundant") done();
    });
  });
  return reg;
}

async function togglePush() {
  if (!pushSupported() || S.pushBusy) return;
  S.pushBusy = true;
  renderSide();
  try {
    let reg = await navigator.serviceWorker.getRegistration?.();
    if (!reg) reg = await navigator.serviceWorker.register("/sw.js");
    if (!reg?.pushManager) throw new Error("Notifications aren't available in this browser.");
    reg = await activeRegistration(reg);
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      const endpoint = existing.endpoint;
      await existing.unsubscribe();
      await api("/api/push/subscriptions", { method: "DELETE", body: { endpoint } }).catch(() => {});
      S.pushOn = false;
      toast("Notifications off.");
      return;
    }
    if (Notification.permission === "denied") {
      toast("Notifications are blocked in browser settings.", { bad: true });
      return;
    }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm !== "granted") {
      toast("Notifications not allowed.");
      return;
    }
    const { public_key } = await api("/api/push/key");
    if (!public_key) {
      toast("Notifications aren't available here.");
      return;
    }
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: fromB64Url(public_key),
    });
    const j = sub.toJSON();
    await api("/api/push/subscriptions", {
      method: "POST",
      body: { endpoint: j.endpoint, keys: j.keys, label: (navigator.platform || "Browser").slice(0, 64) },
    });
    S.pushOn = true;
    toast("Notifications on.");
  } catch (e) {
    toast(e?.message || "Couldn't update notifications.", { bad: true });
  } finally {
    S.pushBusy = false;
    renderSide();
  }
}

function passkeysDialog() {
  closeMenus();
  const listEl = h("div", { class: "pk-list" }, h("div", { class: "pk-empty" }, "Loading…"));
  const nameInput = h("input", { type: "text", maxlength: 64, placeholder: "Device name", "aria-label": "Passkey name", autocomplete: "off" });
  const addBtn = h("button", { class: "send", onclick: () => addPasskey() }, "Add passkey");
  const canCreate = Boolean(typeof window !== "undefined" && "PublicKeyCredential" in window && navigator.credentials?.create);
  const close = () => scrim.remove();

  const renderList = (/** @type {any[]} */ keys) => {
    if (!keys.length) {
      fill(listEl, h("div", { class: "pk-empty" }, "No passkeys yet."));
      return;
    }
    fill(
      listEl,
      keys.map((k) =>
        h(
          "div",
          { class: "pk-row", "data-passkey-id": k.id },
          h(
            "div",
            { class: "pk-info" },
            h("div", { class: "pk-name" }, k.name || "Passkey"),
            h("div", { class: "pk-meta" }, `Added ${when(k.created_at)}${k.last_used_at ? ` · Last used ${when(k.last_used_at)}` : ""}`),
          ),
          h(
            "button",
            {
              class: "tool danger",
              onclick: async () => {
                if (!confirm(`Remove passkey “${k.name || "Passkey"}”? Any sessions signed in with it will end.`)) return;
                try {
                  await api(`/api/web/passkeys/${encodeURIComponent(k.id)}`, { method: "DELETE" });
                  toast("Passkey removed.");
                  loadKeys();
                } catch (e) {
                  toast(e.message, { bad: true });
                }
              },
            },
            "Remove",
          ),
        ),
      ),
    );
  };

  const loadKeys = async () => {
    try {
      const r = await api("/api/web/passkeys");
      renderList(r.passkeys ?? []);
    } catch (e) {
      fill(listEl, h("div", { class: "pk-empty" }, e.message));
    }
  };

  const addPasskey = async () => {
    if (!canCreate) return;
    addBtn.disabled = true;
    const name = nameInput.value.trim();
    try {
      const opts = await api("/auth/passkey/register/options", { method: "POST", body: { name } });
      opts.challenge = fromB64Url(opts.challenge);
      opts.user.id = fromB64Url(opts.user.id);
      if (Array.isArray(opts.excludeCredentials)) {
        opts.excludeCredentials = opts.excludeCredentials.map((/** @type {any} */ c) => ({ ...c, id: fromB64Url(c.id) }));
      }
      const cred = /** @type {any} */ (await navigator.credentials.create({ publicKey: opts }));
      if (!cred?.response) throw new Error("Passkey setup cancelled.");
      await api("/auth/passkey/register/verify", {
        method: "POST",
        body: {
          id: cred.id,
          rawId: toB64Url(cred.rawId),
          type: cred.type,
          name,
          response: {
            clientDataJSON: toB64Url(cred.response.clientDataJSON),
            attestationObject: toB64Url(cred.response.attestationObject),
          },
        },
      });
      nameInput.value = "";
      toast("Passkey added.");
      loadKeys();
    } catch (e) {
      const msg = e?.name === "NotAllowedError" ? "Passkey setup cancelled." : e?.message || "Couldn't add passkey.";
      toast(msg, { bad: e?.name !== "NotAllowedError" });
    } finally {
      addBtn.disabled = false;
    }
  };

  nameInput.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addPasskey();
    }
  });

  const scrim = h(
    "div",
    { class: "scrim", onclick: (/** @type {Event} */ e) => e.target === scrim && close() },
    h(
      "div",
      {
        class: "dialog passkey-dialog",
        role: "dialog",
        "aria-label": "Passkeys",
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === "Escape") close();
        },
      },
      h("div", { class: "dialog-head" }, h("h3", null, "Passkeys"), h("button", { class: "tool", onclick: close, title: "Close (Esc)", "aria-label": "Close" }, icon("x"))),
      listEl,
      canCreate ? h("div", { class: "pk-add" }, nameInput, addBtn) : h("div", { class: "pk-empty" }, "This browser doesn't support passkeys."),
    ),
  );
  document.body.append(scrim);
  loadKeys();
  if (canCreate) nameInput.focus();
}

// ---------- streaming .zip / .tgz / .mbox / .eml import ----------

const IMPORT_CHUNK_BYTES = 4 * 1024 * 1024;
const IMPORT_MAX_MSG_BYTES = 25 * 1024 * 1024;
const IMPORT_CONCURRENCY = 3;
const GMAIL_TAKEOUT_URL = "https://takeout.google.com/settings/takeout/custom/gmail";
const numFmt = new Intl.NumberFormat();

/** Checks whether a relative archive/folder path is a mail file (`.mbox`, `.eml`, or Apple Mail `*.mbox/mbox`). @param {string} rawPath */
function isMailImportPath(rawPath) {
  if (!rawPath || rawPath.endsWith("/") || rawPath.endsWith("\\")) return false;
  const parts = rawPath.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (!parts.length) return false;
  for (const p of parts) {
    if (p === "__MACOSX" || p.startsWith("._")) return false;
  }
  const base = parts[parts.length - 1];
  if (/\.(?:mbox|eml)$/i.test(base)) return true;
  return base.toLowerCase() === "mbox" && parts.length >= 2 && /\.mbox$/i.test(parts[parts.length - 2]);
}

/** @param {string} name */
const isZipName = (name) => /\.zip$/i.test(name);
/** @param {string} name */
const isTgzName = (name) => /\.(?:tgz|tar\.gz)$/i.test(name);

/**
 * Streams a `Blob` in bounded chunks while reporting compressed/raw byte progress.
 * @param {Blob} blob
 * @param {((delta: number) => void) | undefined} onBytes
 * @param {AbortSignal | undefined} signal
 * @param {number} [chunkBytes]
 */
function blobByteStream(blob, onBytes, signal, chunkBytes = 256 * 1024) {
  let off = 0;
  return new ReadableStream({
    async pull(ctrl) {
      if (signal?.aborted || off >= blob.size) {
        ctrl.close();
        return;
      }
      const end = Math.min(blob.size, off + chunkBytes);
      const chunk = new Uint8Array(await blob.slice(off, end).arrayBuffer());
      off = end;
      onBytes?.(chunk.byteLength);
      ctrl.enqueue(chunk);
    },
  });
}

/**
 * Reads a `.zip` (including ZIP64 >4 GB archives) Central Directory via `File.slice()` and returns mail entries.
 * @param {Blob & {name: string}} file
 * @returns {Promise<{name: string, method: number, encrypted: boolean, compSize: number, uncompSize: number, localOffset: number}[]>}
 */
async function readZipMailEntries(file) {
  const tailStart = Math.max(0, file.size - 65577);
  const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocdPos = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && dv.getUint16(i + 20, true) === tail.length - i - 22) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error(`${file.name} isn't a valid .zip file.`);

  let cdCount = dv.getUint16(eocdPos + 10, true);
  let cdSize = dv.getUint32(eocdPos + 12, true);
  let cdOffset = dv.getUint32(eocdPos + 16, true);
  const needsZip64 = cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;

  if (eocdPos >= 20 && dv.getUint32(eocdPos - 20, true) === 0x07064b50) {
    const z64Off = Number(dv.getBigUint64(eocdPos - 12, true));
    if (z64Off >= 0 && z64Off + 56 <= file.size) {
      const z64 = new DataView(await file.slice(z64Off, z64Off + 56).arrayBuffer());
      if (z64.getUint32(0, true) === 0x06064b50) {
        cdCount = Number(z64.getBigUint64(32, true));
        cdSize = Number(z64.getBigUint64(40, true));
        cdOffset = Number(z64.getBigUint64(48, true));
      }
    }
  } else if (needsZip64) {
    throw new Error(`${file.name} has an unreadable ZIP64 header — unzip it and pick the .mbox file.`);
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > file.size) {
    throw new Error(`${file.name} isn't a valid .zip file.`);
  }

  const cd = new Uint8Array(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const cdv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const dec = new TextDecoder();
  /** @type {{name: string, method: number, encrypted: boolean, compSize: number, uncompSize: number, localOffset: number}[]} */
  const entries = [];
  let pos = 0;
  for (let seen = 0; seen < cdCount && pos + 46 <= cd.length; seen++) {
    if (cdv.getUint32(pos, true) !== 0x02014b50) break;
    const flags = cdv.getUint16(pos + 8, true);
    const method = cdv.getUint16(pos + 10, true);
    let compSize = cdv.getUint32(pos + 20, true);
    let uncompSize = cdv.getUint32(pos + 24, true);
    const nameLen = cdv.getUint16(pos + 28, true);
    const extraLen = cdv.getUint16(pos + 30, true);
    const commentLen = cdv.getUint16(pos + 32, true);
    let localOffset = cdv.getUint32(pos + 42, true);
    if (pos + 46 + nameLen + extraLen + commentLen > cd.length) break;
    const name = dec.decode(cd.subarray(pos + 46, pos + 46 + nameLen));
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let ep = pos + 46 + nameLen;
      const extraEnd = ep + extraLen;
      while (ep + 4 <= extraEnd) {
        const id = cdv.getUint16(ep, true);
        const len = cdv.getUint16(ep + 2, true);
        const end = Math.min(extraEnd, ep + 4 + len);
        if (id === 0x0001) {
          let p = ep + 4;
          if (uncompSize === 0xffffffff && p + 8 <= end) {
            uncompSize = Number(cdv.getBigUint64(p, true));
            p += 8;
          }
          if (compSize === 0xffffffff && p + 8 <= end) {
            compSize = Number(cdv.getBigUint64(p, true));
            p += 8;
          }
          if (localOffset === 0xffffffff && p + 8 <= end) {
            localOffset = Number(cdv.getBigUint64(p, true));
          }
          break;
        }
        ep += 4 + len;
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;
    if (isMailImportPath(name)) {
      entries.push({ name, method, encrypted: (flags & 1) !== 0, compSize, uncompSize, localOffset });
    }
  }
  return entries;
}

/**
 * Opens one `.zip` entry as a streaming `ReadableStream<Uint8Array>` (stored or `deflate-raw`).
 * @param {Blob & {name: string}} file
 * @param {{name: string, method: number, encrypted: boolean, compSize: number, uncompSize: number, localOffset: number}} entry
 */
async function openZipEntryStream(file, entry) {
  if (entry.encrypted) throw new Error(`${file.name} is password-protected — unzip it and pick the .mbox file.`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`${file.name} uses an unsupported compression method — unzip it and pick the .mbox file.`);
  }
  if (entry.localOffset < 0 || entry.localOffset + 30 > file.size) {
    throw new Error(`Invalid zip entry header in ${file.name}.`);
  }
  const lv = new DataView(await file.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer());
  if (lv.getUint32(0, true) !== 0x04034b50) throw new Error(`Invalid zip entry header in ${file.name}.`);
  const dataStart = entry.localOffset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
  if (dataStart + entry.compSize > file.size) throw new Error(`Truncated zip entry in ${file.name}.`);
  const raw = file.slice(dataStart, dataStart + entry.compSize).stream();
  if (entry.method === 0) return raw;
  try {
    return raw.pipeThrough(new DecompressionStream("deflate-raw"));
  } catch {
    throw new Error(`This browser can't unzip ${file.name} — unzip it and pick the .mbox file.`);
  }
}

/**
 * Streams mail entries (`.mbox`, `.eml`, `*.mbox/mbox`) out of a `.tgz` / `.tar.gz` archive via
 * `DecompressionStream("gzip")` + USTAR/PAX/GNU LongName tar parsing without loading entries into RAM.
 * @param {Blob & {name: string}} file
 * @param {(entry: {name: string, size: number, stream: ReadableStream<Uint8Array>}) => Promise<void>} onEntry
 * @param {{signal?: AbortSignal, onCompressedBytes?: (delta: number) => void}} [opts]
 */
async function streamTarMailEntries(file, onEntry, opts = {}) {
  const signal = opts.signal;
  let gunzip;
  try {
    gunzip = new DecompressionStream("gzip");
  } catch {
    throw new Error(`This browser can't extract ${file.name} — extract it and pick the .mbox file.`);
  }
  const tarStream = blobByteStream(file, opts.onCompressedBytes, signal, 256 * 1024).pipeThrough(gunzip);
  const reader = tarStream.getReader();
  const dec = new TextDecoder();
  /** @type {Uint8Array} */
  let buf = new Uint8Array(0);
  let pos = 0;

  const fillBuf = async () => {
    const { value, done } = await reader.read();
    if (done || !value) return false;
    buf = value;
    pos = 0;
    return true;
  };
  /** @param {number} n */
  const readExact = async (n) => {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      if (signal?.aborted) return null;
      if (pos >= buf.length && !(await fillBuf())) return got === 0 ? null : out.subarray(0, got);
      const take = Math.min(n - got, buf.length - pos);
      out.set(buf.subarray(pos, pos + take), got);
      pos += take;
      got += take;
    }
    return out;
  };
  /** @param {number} n */
  const skip = async (n) => {
    let left = n;
    while (left > 0) {
      if (signal?.aborted) return;
      if (pos >= buf.length && !(await fillBuf())) return;
      const take = Math.min(left, buf.length - pos);
      pos += take;
      left -= take;
    }
  };
  /** @param {Uint8Array} b @param {number} start @param {number} len */
  const tarStr = (b, start, len) => {
    let end = start;
    const lim = start + len;
    while (end < lim && b[end] !== 0) end++;
    return dec.decode(b.subarray(start, end));
  };
  /** @param {Uint8Array} hdr */
  const tarSize = (hdr) => {
    if (hdr[124] & 0x80) {
      let n = hdr[124] & 0x7f;
      for (let i = 125; i < 136; i++) n = n * 256 + hdr[i];
      return n;
    }
    const s = tarStr(hdr, 124, 12).trim();
    return s ? parseInt(s, 8) || 0 : 0;
  };

  let found = 0;
  /** @type {string|null} */
  let paxPath = null;
  /** @type {number|null} */
  let paxSize = null;
  /** @type {string|null} */
  let gnuName = null;

  try {
    while (!signal?.aborted) {
      const hdr = await readExact(512);
      if (!hdr || hdr.length < 512) break;
      let zero = true;
      for (let i = 0; i < 512; i++) {
        if (hdr[i] !== 0) {
          zero = false;
          break;
        }
      }
      if (zero) break;
      const type = hdr[156];
      const rawSize = tarSize(hdr);
      const pad = (512 - (rawSize % 512)) % 512;

      if (type === 0x78) {
        const payload = rawSize > 0 && rawSize <= 1024 * 1024 ? await readExact(rawSize) : null;
        if (!payload) await skip(rawSize);
        else {
          let off = 0;
          while (off < payload.length) {
            let sp = off;
            while (sp < payload.length && payload[sp] !== 0x20) sp++;
            const recLen = parseInt(dec.decode(payload.subarray(off, sp)), 10);
            if (!recLen || off + recLen > payload.length) break;
            const rec = dec.decode(payload.subarray(sp + 1, off + recLen - 1));
            const eq = rec.indexOf("=");
            if (eq > 0) {
              const k = rec.slice(0, eq);
              const v = rec.slice(eq + 1);
              if (k === "path") paxPath = v;
              else if (k === "size") {
                const n = Number(v);
                if (Number.isFinite(n) && n >= 0) paxSize = n;
              }
            }
            off += recLen;
          }
        }
        await skip(pad);
        continue;
      }
      if (type === 0x4c) {
        const payload = rawSize > 0 && rawSize <= 65536 ? await readExact(rawSize) : null;
        if (!payload) await skip(rawSize);
        else gnuName = tarStr(payload, 0, payload.length);
        await skip(pad);
        continue;
      }

      const name = tarStr(hdr, 0, 100);
      const prefix = tarStr(hdr, 345, 155);
      const entryPath = paxPath ?? gnuName ?? (prefix ? `${prefix}/${name}` : name);
      const entrySize = paxSize ?? rawSize;
      const entryPad = (512 - (entrySize % 512)) % 512;
      paxPath = null;
      paxSize = null;
      gnuName = null;

      if ((type === 0 || type === 0x30) && isMailImportPath(entryPath)) {
        found++;
        if (entrySize > 0) {
          let remaining = entrySize;
          const entryStream = new ReadableStream({
            async pull(ctrl) {
              if (remaining <= 0 || signal?.aborted) {
                ctrl.close();
                return;
              }
              if (pos >= buf.length && !(await fillBuf())) {
                ctrl.close();
                return;
              }
              const take = Math.min(remaining, buf.length - pos);
              const chunk = buf.subarray(pos, pos + take);
              pos += take;
              remaining -= take;
              ctrl.enqueue(chunk);
              if (remaining <= 0) ctrl.close();
            },
          });
          await onEntry({ name: entryPath, size: entrySize, stream: entryStream });
          if (!signal?.aborted && remaining > 0) await skip(remaining);
          if (!signal?.aborted) await skip(entryPad);
        }
      } else {
        await skip(entrySize + entryPad);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return found;
}

/**
 * Recursively walks dropped `FileSystemEntry` items (for Safari's auto-unzipped `Takeout` folders and Apple Mail
 * `.mbox` bundles) or falls back to `DataTransfer.files`.
 * @param {any[]} entries
 * @param {File[]} rawFiles
 * @returns {Promise<{files: {file: File, name: string}[], emptyDirs: string[]}>}
 */
async function collectDroppedEntries(entries, rawFiles) {
  const hasDir = entries.some((e) => e?.isDirectory);
  if (!hasDir && rawFiles.length) {
    return { files: rawFiles.map((file) => ({ file, name: file.name })), emptyDirs: [] };
  }
  if (!entries.length) return { files: [], emptyDirs: [] };

  /** @param {any} entry @returns {Promise<File>} */
  const readFileEntry = (entry) => new Promise((res, rej) => entry.file(res, rej));
  /** @param {any} dir @returns {Promise<any[]>} */
  const readDirChildren = async (dir) => {
    const reader = dir.createReader();
    /** @type {any[]} */
    const all = [];
    while (true) {
      /** @type {any[]} */
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch || !batch.length) break;
      all.push(...batch);
    }
    return all;
  };

  /** @type {{file: File, name: string}[]} */
  const out = [];
  /** @type {string[]} */
  const emptyDirs = [];

  for (const entry of entries) {
    if (!entry) continue;
    if (entry.isFile) {
      const file = await readFileEntry(entry);
      out.push({ file, name: file.name || entry.name });
      continue;
    }
    if (!entry.isDirectory) continue;
    /** @type {{file: File, name: string}[]} */
    const dirMail = [];
    /** @type {{file: File, name: string}[]} */
    const dirArchives = [];
    /** @param {any} dir @param {string} prefix */
    const walk = async (dir, prefix) => {
      for (const child of await readDirChildren(dir)) {
        if (!child || child.name === "__MACOSX" || child.name.startsWith("._")) continue;
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.isDirectory) {
          await walk(child, rel);
        } else if (child.isFile) {
          if (isMailImportPath(rel)) {
            dirMail.push({ file: await readFileEntry(child), name: rel });
          } else if (isZipName(child.name) || isTgzName(child.name)) {
            dirArchives.push({ file: await readFileEntry(child), name: rel });
          }
        }
      }
    };
    await walk(entry, entry.name);
    if (dirMail.length) out.push(...dirMail);
    else if (dirArchives.length) out.push(...dirArchives);
    else emptyDirs.push(entry.name);
  }
  return { files: out, emptyDirs };
}

/** Checks whether raw line bytes are an RFC 4155 `From <addr|-> <date>` mbox separator. @param {Uint8Array} line */
function isMboxFromSeparator(line) {
  let len = line.length;
  if (len > 0 && line[len - 1] === 0x0a) len--;
  if (len > 0 && line[len - 1] === 0x0d) len--;
  if (len < 16 || len > 512) return false;
  if (line[0] !== 0x46 || line[1] !== 0x72 || line[2] !== 0x6f || line[3] !== 0x6d || line[4] !== 0x20) return false;
  let text = "";
  for (let i = 5; i < len; i++) text += String.fromCharCode(line[i]);
  const sp = text.search(/[ \t]/);
  if (sp < 0) return false;
  const dateStr = (sp === 0 ? text : text.slice(sp + 1)).trimStart();
  if (!dateStr) return false;
  const parts = dateStr.split(/[ \t]+/, 8);
  if (/^(?:19|2\d)\d\d-\d\d-\d\d/.test(parts[0])) return true;
  if (parts.length < 5) return false;
  const wd = parts[0].replace(/,$/, "");
  if (!/^(?:mon|tue|wed|thu|fri|sat|sun)$/i.test(wd)) return false;
  const isMon = (/** @type {string} */ s) => /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i.test(s);
  const isDay = (/** @type {string} */ s) => /^(?:0?[1-9]|[12]\d|3[01])$/.test(s);
  const isYear = (/** @type {string} */ s) => /^(?:19|2\d)\d\d$/.test(s);
  const isHms = (/** @type {string} */ s) => /^(?:[01]?\d|2[0-3]):[0-5]\d(?::(?:[0-5]\d|60))?$/.test(s);
  if (isMon(parts[1]) && isDay(parts[2]) && isHms(parts[3]) && parts.slice(4).some(isYear)) return true;
  return isDay(parts[1]) && isMon(parts[2]) && isYear(parts[3]) && isHms(parts[4]);
}

/** mboxrd unescaping: strips one leading `>` from lines matching `^>+From `. @param {Uint8Array} line */
function unescapeMboxrdLine(line) {
  let gt = 0;
  while (gt < line.length && line[gt] === 0x3e) gt++;
  if (
    gt > 0 &&
    line.length >= gt + 5 &&
    line[gt] === 0x46 &&
    line[gt + 1] === 0x72 &&
    line[gt + 2] === 0x6f &&
    line[gt + 3] === 0x6d &&
    line[gt + 4] === 0x20
  ) {
    return line.subarray(1);
  }
  return line;
}

/** @param {Uint8Array[]} parts @param {number} total */
function concatUint8(parts, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/**
 * Streams RFC 4155 / mboxrd messages (or a single `.eml` file) from a `Blob`/`File` or `ReadableStream<Uint8Array>`
 * in bounded slices, applying mboxrd `^>+From ` unescaping and enforcing `maxBytes` per message without loading
 * the input into RAM.
 * @param {(Blob & {name?: string}) | ReadableStream<Uint8Array>} source
 * @param {(item: {index: number, bytes?: Uint8Array, tooLarge?: boolean, size?: number, rawBytes?: number}) => Promise<void>} onItem
 * @param {{chunkBytes?: number, maxBytes?: number, signal?: AbortSignal, name?: string, size?: number, onProgress?: (bytesRead: number, totalBytes: number) => void}} [opts]
 */
async function streamMboxMessages(source, onItem, opts = {}) {
  const chunkBytes = opts.chunkBytes ?? IMPORT_CHUNK_BYTES;
  const maxBytes = opts.maxBytes ?? IMPORT_MAX_MSG_BYTES;
  const signal = opts.signal;
  const isStream = typeof (/** @type {any} */ (source)?.getReader) === "function";
  const blob = isStream ? null : /** @type {Blob & {name?: string}} */ (source);
  const name = opts.name ?? blob?.name ?? "";
  const totalBytes = opts.size ?? blob?.size ?? 0;
  const forceEml = /\.eml$/i.test(name);

  if (forceEml) {
    if (signal?.aborted) return;
    if (blob) {
      if (blob.size === 0) return;
      if (blob.size > maxBytes) {
        opts.onProgress?.(blob.size, totalBytes || blob.size);
        await onItem({ index: 1, tooLarge: true, size: blob.size, rawBytes: blob.size });
        return;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      opts.onProgress?.(blob.size, totalBytes || blob.size);
      await onItem({ index: 1, bytes, rawBytes: blob.size });
      return;
    }
    const reader = /** @type {ReadableStream<Uint8Array>} */ (source).getReader();
    /** @type {Uint8Array[]} */
    let chunks = [];
    let read = 0;
    let oversized = false;
    try {
      while (true) {
        if (signal?.aborted) return;
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        read += value.byteLength;
        if (!oversized) {
          if (read > maxBytes) {
            oversized = true;
            chunks = [];
            break;
          }
          chunks.push(value);
        }
        opts.onProgress?.(read, totalBytes);
      }
    } finally {
      if (signal?.aborted || oversized) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (signal?.aborted || read === 0) return;
    opts.onProgress?.(totalBytes || read, totalBytes || read);
    if (oversized) await onItem({ index: 1, tooLarge: true, size: totalBytes || read, rawBytes: totalBytes || read });
    else await onItem({ index: 1, bytes: concatUint8(chunks, read), rawBytes: read });
    return;
  }

  let startedFile = false;
  let inMessage = false;
  let isMboxMode = false;
  let atBoundary = true;
  /** @type {Uint8Array|null} */
  let pendingBlank = null;
  /** @type {Uint8Array[]} */
  let parts = [];
  let msgBytes = 0;
  let oversized = false;
  let index = 1;
  let streamBytes = 0;
  let msgStartBytes = 0;
  let lastReported = -1;

  const reportProgress = () => {
    if (!opts.onProgress || streamBytes === lastReported) return;
    lastReported = streamBytes;
    opts.onProgress(streamBytes, totalBytes);
  };

  /** @param {Uint8Array} b */
  const pushBytes = (b) => {
    msgBytes += b.byteLength;
    if (oversized) return;
    if (msgBytes > maxBytes) {
      oversized = true;
      parts = [];
      return;
    }
    parts.push(b);
  };

  /** @param {number} endBytes */
  const flushMessage = async (endBytes) => {
    if (!inMessage) return;
    const curIndex = index++;
    const wasOversized = oversized;
    const curSize = msgBytes;
    const curRawBytes = Math.max(0, endBytes - msgStartBytes);
    msgStartBytes = endBytes;
    const curParts = parts;
    parts = [];
    msgBytes = 0;
    oversized = false;
    pendingBlank = null;
    reportProgress();
    if (wasOversized) {
      await onItem({ index: curIndex, tooLarge: true, size: curSize, rawBytes: curRawBytes });
    } else if (curSize > 0) {
      await onItem({ index: curIndex, bytes: concatUint8(curParts, curSize), rawBytes: curRawBytes });
    }
  };

  /** @param {Uint8Array} rawLine */
  const handleLine = async (rawLine) => {
    const lineStart = streamBytes;
    let line = rawLine;
    if (!startedFile) {
      startedFile = true;
      if (line.length >= 3 && line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) {
        line = line.slice(3);
      }
    }
    const isBlank = (line.length === 1 && line[0] === 0x0a) || (line.length === 2 && line[0] === 0x0d && line[1] === 0x0a);
    if (atBoundary && (!inMessage || isMboxMode) && isMboxFromSeparator(line)) {
      if (inMessage) await flushMessage(lineStart);
      else msgStartBytes = lineStart;
      streamBytes += rawLine.byteLength;
      inMessage = true;
      isMboxMode = true;
      atBoundary = false;
      pendingBlank = null;
      return;
    }
    streamBytes += rawLine.byteLength;
    if (!inMessage) {
      if (isBlank || line.length === 0) return;
      // First non-blank line is not an mbox `From ` separator: treat as a single raw `.eml`.
      inMessage = true;
      isMboxMode = false;
      atBoundary = false;
      pushBytes(line);
      return;
    }
    if (isBlank) {
      if (pendingBlank) pushBytes(pendingBlank);
      pendingBlank = line;
      atBoundary = true;
      return;
    }
    if (pendingBlank) {
      pushBytes(pendingBlank);
      pendingBlank = null;
    }
    atBoundary = false;
    pushBytes(isMboxMode ? unescapeMboxrdLine(line) : line);
  };

  /** @type {Uint8Array} */
  let carry = new Uint8Array(0);
  let carryOversized = false;

  /** @param {Uint8Array} chunk */
  const processChunk = async (chunk) => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      const seg = chunk.slice(start, i + 1);
      start = i + 1;
      if (carryOversized) {
        msgBytes += seg.byteLength;
        streamBytes += seg.byteLength;
        oversized = true;
        parts = [];
        carryOversized = false;
        carry = new Uint8Array(0);
        atBoundary = false;
      } else if (carry.length > 0) {
        const line = concatUint8([carry, seg], carry.length + seg.length);
        carry = new Uint8Array(0);
        await handleLine(line);
      } else {
        await handleLine(seg);
      }
      if (signal?.aborted) return;
    }
    if (start < chunk.length) {
      const tail = chunk.slice(start);
      if (carryOversized) {
        msgBytes += tail.byteLength;
        streamBytes += tail.byteLength;
      } else if (carry.length + tail.length > maxBytes) {
        oversized = true;
        parts = [];
        msgBytes += carry.length + tail.length;
        streamBytes += carry.length + tail.length;
        carry = new Uint8Array(0);
        carryOversized = true;
        inMessage = true;
        atBoundary = false;
      } else if (carry.length > 0) {
        carry = concatUint8([carry, tail], carry.length + tail.length);
      } else {
        carry = tail;
      }
    }
    reportProgress();
  };

  if (blob) {
    for (let offset = 0; offset < blob.size; offset += chunkBytes) {
      if (signal?.aborted) return;
      const end = Math.min(blob.size, offset + chunkBytes);
      const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      await processChunk(chunk);
    }
  } else {
    const reader = /** @type {ReadableStream<Uint8Array>} */ (source).getReader();
    try {
      while (true) {
        if (signal?.aborted) break;
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        await processChunk(value);
      }
    } finally {
      if (signal?.aborted) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  if (signal?.aborted) return;
  if (carryOversized) {
    oversized = true;
    parts = [];
  } else if (carry.length > 0) {
    await handleLine(carry);
  }
  if (!signal?.aborted) await flushMessage(streamBytes);
}

/**
 * Posts one raw `.eml` message to `POST /api/import` with short retry on transient 429/5xx errors.
 * @param {string} query
 * @param {Uint8Array} bytes
 * @param {AbortSignal} signal
 */
async function postImportMessage(query, bytes, signal) {
  const delays = [250, 800];
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(`/api/import?${query}`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: { "x-cloudmail": "web", "content-type": "message/rfc822" },
        body: /** @type {BodyInit} */ (/** @type {unknown} */ (bytes)),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      if (attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      throw new ApiError("Network error", 0);
    }
    if (res.type === "opaqueredirect" || res.status === 401) {
      signedOut();
      throw new ApiError("Your sign-in has expired.", 401);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
      await new Promise((r) => setTimeout(r, delays[attempt]));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || `${res.status} ${res.statusText}`, res.status);
    return data;
  }
}

function importDialog() {
  closeMenus();
  document.body.classList.remove("drawer");
  /** @type {{file: File, name: string}[]} */
  let files = [];
  /** @type {AbortController|null} */
  let controller = null;
  let running = false;
  let finished = false;
  let guardOn = false;
  let dragDepth = 0;
  /** @type {"inbox"|"archive"} */
  let targetView = "inbox";
  const counts = { imported: 0, duplicates: 0, skipped: 0, failed: 0, inbox: 0, archive: 0 };
  /** @type {string[]} */
  const errors = [];

  /** @param {BeforeUnloadEvent} e */
  const onBeforeUnload = (e) => {
    e.preventDefault();
    e.returnValue = "";
  };
  const setUnloadGuard = (/** @type {boolean} */ on) => {
    if (on === guardOn) return;
    guardOn = on;
    if (on) window.addEventListener("beforeunload", onBeforeUnload);
    else window.removeEventListener("beforeunload", onBeforeUnload);
  };

  /** @param {{file: File, name: string}[]} picked */
  const acceptFiles = (picked) => {
    if (!picked.length || running) return;
    files = picked;
    finished = false;
    updateControls();
    if (!optsDetails.open) void runImport();
  };

  const fileInput = h("input", {
    type: "file",
    accept: ".zip,.tgz,.tar.gz,.gz,.mbox,.eml",
    multiple: true,
    hidden: true,
    onchange: (/** @type {any} */ e) => {
      const picked = [...(e.target.files ?? [])].map((/** @type {File} */ file) => ({ file, name: file.name }));
      e.target.value = "";
      acceptFiles(picked);
    },
  });
  const filesLabel = h("strong", { class: "imp-files" }, "Drop the downloaded file or Takeout folder here");
  const hintLabel = h("span", { class: "imp-hint" }, "or click to browse · ", h("span", { class: "imp-exts" }, ".zip, .tgz, .mbox, .eml"));
  const pickBox = h(
    "div",
    {
      class: "imp-pick",
      role: "button",
      tabindex: "0",
      onclick: () => !running && fileInput.click(),
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if ((e.key === "Enter" || e.key === " ") && !running) {
          e.preventDefault();
          fileInput.click();
        }
      },
      ondragenter: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        if (running) return;
        dragDepth++;
        pickBox.classList.add("drag");
      },
      ondragover: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = running ? "none" : "copy";
      },
      ondragleave: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) pickBox.classList.remove("drag");
      },
      ondrop: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        dragDepth = 0;
        pickBox.classList.remove("drag");
        if (running) return;
        const dt = e.dataTransfer;
        /** @type {any[]} */
        const entries = [];
        if (dt?.items?.length) {
          for (const item of [...dt.items]) {
            const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
            if (entry) entries.push(entry);
          }
        }
        const rawFiles = dt?.files?.length ? [...dt.files] : [];
        if (!entries.length && !rawFiles.length) return;
        const hasDir = entries.some((en) => en?.isDirectory);
        if (hasDir) {
          filesLabel.textContent = "Reading folder…";
          hintLabel.hidden = true;
        }
        void collectDroppedEntries(entries, rawFiles)
          .then(({ files: found, emptyDirs }) => {
            if (found.length) {
              acceptFiles(found);
            } else if (emptyDirs.length) {
              showStandaloneError(`No mail (.mbox or .eml) found inside ${emptyDirs[0]}.`);
            } else {
              updateControls();
            }
          })
          .catch((err) => showStandaloneError(err?.message || "Could not read dropped folder."));
      },
    },
    icon("upload"),
    filesLabel,
    hintLabel,
  );

  const folderSel = h(
    "select",
    { id: "imp-folder", "aria-label": "Destination folder", value: "auto" },
    h("option", { value: "auto", selected: true }, "Auto (Inbox / Archive)"),
    h("option", { value: "archive" }, "Archive"),
    h("option", { value: "inbox" }, "Inbox"),
  );
  const spamCheck = h("input", { type: "checkbox" });
  const trashCheck = h("input", { type: "checkbox" });
  const optsDetails = h(
    "details",
    { class: "imp-opts", ontoggle: () => updateControls() },
    h("summary", null, "Options"),
    h(
      "div",
      { class: "imp-opts-body" },
      h("div", { class: "imp-row" }, h("label", { for: "imp-folder" }, "Folder"), folderSel),
      h(
        "div",
        { class: "imp-checks" },
        h("label", null, spamCheck, "Include Spam"),
        h("label", null, trashCheck, "Include Trash"),
      ),
    ),
  );

  const progressBar = h("progress", { class: "imp-bar", max: "100", value: "0" });
  const statusEl = h("div", { class: "imp-status" });
  const summaryEl = h("div", { class: "imp-summary", hidden: true });
  const errList = h("ul", { class: "imp-errors", hidden: true });
  const progressEl = h("div", { class: "imp-progress", hidden: true }, progressBar, statusEl, summaryEl, errList);

  const cancelBtn = h("button", { type: "button", class: "tool", onclick: () => handleCancel() }, "Cancel");
  const startBtn = h("button", { type: "button", class: "send", hidden: true, disabled: true, onclick: () => void runImport() }, "Import");
  const viewBtn = h(
    "button",
    {
      type: "button",
      class: "send",
      hidden: true,
      onclick: () => {
        const dest = targetView;
        close();
        if (S.view !== dest) go(dest);
      },
    },
    "View mail",
  );
  const closeBtn = h("button", { type: "button", class: "tool", onclick: () => handleClose(), title: "Close (Esc)", "aria-label": "Close" }, icon("x"));

  const showStandaloneError = (/** @type {string} */ msg) => {
    progressEl.hidden = false;
    progressBar.hidden = true;
    statusEl.textContent = msg;
    statusEl.classList.add("bad");
    summaryEl.hidden = true;
    errList.hidden = true;
    finished = true;
    updateControls();
  };

  const updateControls = () => {
    if (!files.length) {
      filesLabel.textContent = "Drop the downloaded file or Takeout folder here";
      hintLabel.hidden = false;
    } else if (files.length === 1) {
      filesLabel.textContent = `${files[0].name} · ${size(files[0].file.size)}`;
      hintLabel.hidden = true;
    } else {
      const totalBytes = files.reduce((n, f) => n + f.file.size, 0);
      filesLabel.textContent = `${files.length} files · ${size(totalBytes)}`;
      hintLabel.hidden = true;
    }
    pickBox.classList.toggle("busy", running);
    pickBox.setAttribute("aria-disabled", running ? "true" : "false");
    folderSel.disabled = running;
    spamCheck.disabled = running;
    trashCheck.disabled = running;
    startBtn.hidden = running || finished || (!optsDetails.open && !files.length);
    startBtn.disabled = running || !files.length;
    viewBtn.hidden = !finished || counts.imported === 0;
    cancelBtn.textContent = finished ? "Done" : "Cancel";
  };

  const close = () => {
    controller?.abort();
    setUnloadGuard(false);
    activeImportAbort = null;
    scrim.remove();
  };

  const handleClose = () => {
    if (running) controller?.abort();
    close();
  };

  const handleCancel = () => {
    if (running) {
      controller?.abort();
      statusEl.textContent = "Cancelling…";
      return;
    }
    close();
  };

  const recordError = (/** @type {string} */ msg) => {
    counts.failed++;
    if (errors.length < 5) errors.push(msg);
  };

  const runImport = async () => {
    if (running || !files.length) return;
    running = true;
    finished = false;
    counts.imported = counts.duplicates = counts.skipped = counts.failed = counts.inbox = counts.archive = 0;
    errors.length = 0;
    errList.hidden = true;
    summaryEl.hidden = true;
    statusEl.classList.remove("bad");
    progressEl.hidden = false;
    progressBar.hidden = false;
    progressBar.value = 0;
    controller = new AbortController();
    activeImportAbort = () => {
      controller?.abort();
      setUnloadGuard(false);
    };
    setUnloadGuard(true);
    const signal = controller.signal;
    updateControls();

    const params = new URLSearchParams({ folder: folderSel.value || "auto" });
    if (spamCheck.checked) params.set("include_spam", "1");
    if (trashCheck.checked) params.set("include_trash", "1");
    const query = params.toString();

    let totalBytes = 0;
    let doneBytes = 0;
    let fatalError = "";
    let fileErrors = 0;
    const totalDone = () => counts.imported + counts.duplicates + counts.skipped + counts.failed;

    const renderRunning = () => {
      if (signal.aborted) return;
      const pct = totalBytes > 0 ? Math.min(99, Math.floor((doneBytes / totalBytes) * 100)) : 0;
      progressBar.value = pct;
      const n = totalDone();
      const countPart = n > 0 ? ` (${numFmt.format(n)} ${n === 1 ? "email" : "emails"})` : "";
      statusEl.textContent = `Importing… ${pct}%${countPart} · Keep this tab open`;
    };

    statusEl.textContent = "Preparing… · Keep this tab open";

    /** @type {Set<Promise<void>>} */
    const inflight = new Set();

    /**
     * Queues one parsed message for upload with bounded concurrency.
     * @param {string} label
     * @param {{index: number, bytes?: Uint8Array, tooLarge?: boolean, size?: number, rawBytes?: number}} item
     * @param {boolean} trackItemBytes
     */
    const enqueueItem = async (label, item, trackItemBytes) => {
      if (signal.aborted) return;
      const itemBytes = trackItemBytes ? (item.rawBytes ?? 0) : 0;
      if (item.tooLarge) {
        doneBytes += itemBytes;
        recordError(`${label} #${item.index}: larger than 25 MB`);
        renderRunning();
        return;
      }
      if (!item.bytes) {
        doneBytes += itemBytes;
        return;
      }
      while (inflight.size >= IMPORT_CONCURRENCY) {
        await Promise.race(inflight);
        if (signal.aborted) return;
      }
      const bytes = item.bytes;
      const job = postImportMessage(query, bytes, signal)
        .then((res) => {
          if (res.status === "imported") {
            counts.imported++;
            if (res.folder === "inbox") counts.inbox++;
            else if (res.folder === "archive") counts.archive++;
            else if (folderSel.value === "archive") counts.archive++;
            else counts.inbox++;
          } else if (res.status === "duplicate") counts.duplicates++;
          else if (res.status === "skipped") counts.skipped++;
          else {
            counts.imported++;
            if (folderSel.value === "archive") counts.archive++;
            else counts.inbox++;
          }
        })
        .catch((err) => {
          if (signal.aborted) return;
          if (err?.status === 401 || (err?.status === 400 && /demo/i.test(err.message))) {
            fatalError = err.message;
            controller?.abort();
            return;
          }
          recordError(`${label} #${item.index}: ${err?.message || "import failed"}`);
        })
        .finally(() => {
          inflight.delete(job);
          doneBytes += itemBytes;
          renderRunning();
        });
      inflight.add(job);
    };

    try {
      /** @type {({kind: "blob", file: File, name: string, size: number} | {kind: "zip", file: File, name: string, entry: any, size: number} | {kind: "tgz", file: File, name: string, size: number})[]} */
      const tasks = [];
      for (const item of files) {
        if (signal.aborted) break;
        if (isZipName(item.name)) {
          try {
            const entries = await readZipMailEntries(item.file);
            if (!entries.length) {
              fileErrors++;
              recordError(`No mail (.mbox or .eml) found inside ${item.name}.`);
              continue;
            }
            for (const entry of entries) {
              tasks.push({ kind: "zip", file: item.file, name: entry.name, entry, size: entry.uncompSize || entry.compSize });
            }
          } catch (err) {
            fileErrors++;
            recordError(err?.message || `Could not read ${item.name}.`);
          }
        } else if (isTgzName(item.name)) {
          tasks.push({ kind: "tgz", file: item.file, name: item.name, size: item.file.size });
        } else {
          tasks.push({ kind: "blob", file: item.file, name: item.name, size: item.file.size });
        }
      }

      totalBytes = tasks.reduce((sum, t) => sum + t.size, 0);
      renderRunning();

      let completedBase = 0;
      for (const task of tasks) {
        if (signal.aborted) break;
        try {
          if (task.kind === "zip") {
            const stream = await openZipEntryStream(task.file, task.entry);
            await streamMboxMessages(stream, (it) => enqueueItem(task.name, it, true), {
              name: task.name,
              size: task.size,
              signal,
            });
          } else if (task.kind === "tgz") {
            const found = await streamTarMailEntries(
              task.file,
              async (entry) => {
                await streamMboxMessages(entry.stream, (it) => enqueueItem(entry.name, it, false), {
                  name: entry.name,
                  size: entry.size,
                  signal,
                });
              },
              {
                signal,
                onCompressedBytes: (delta) => {
                  doneBytes += delta;
                  renderRunning();
                },
              },
            );
            if (!signal.aborted && found === 0) {
              fileErrors++;
              recordError(`No mail (.mbox or .eml) found inside ${task.name}.`);
            }
          } else {
            await streamMboxMessages(task.file, (it) => enqueueItem(task.name, it, true), {
              name: task.name,
              size: task.size,
              signal,
            });
          }
        } catch (err) {
          if (!signal.aborted) {
            fileErrors++;
            recordError(err?.message || `Could not read ${task.name}.`);
          }
        }
        await Promise.allSettled([...inflight]);
        completedBase += task.size;
        if (doneBytes < completedBase) doneBytes = completedBase;
        renderRunning();
      }
      await Promise.allSettled([...inflight]);
    } finally {
      setUnloadGuard(false);
      running = false;
      finished = true;
      activeImportAbort = null;
    }

    targetView = counts.inbox > 0 ? "inbox" : counts.archive > 0 ? "archive" : folderSel.value === "archive" ? "archive" : "inbox";
    progressBar.value = 100;
    progressBar.hidden = true;

    /** @type {string[]} */
    const extras = [];
    if (counts.duplicates > 0) {
      extras.push(`${numFmt.format(counts.duplicates)} ${counts.duplicates === 1 ? "duplicate" : "duplicates"} skipped`);
    }
    if (counts.skipped > 0) extras.push(`${numFmt.format(counts.skipped)} spam/trash skipped`);
    if (counts.failed > 0 && counts.imported > 0) extras.push(`${numFmt.format(counts.failed)} failed`);

    let isBad = false;
    let showErrList = errors.length > 0;
    if (fatalError) {
      statusEl.textContent = fatalError;
      isBad = true;
      showErrList = false;
    } else if (signal.aborted) {
      statusEl.textContent =
        counts.imported > 0
          ? `Import cancelled · ${numFmt.format(counts.imported)} ${counts.imported === 1 ? "email" : "emails"} imported`
          : "Import cancelled";
    } else if (counts.imported > 0) {
      statusEl.textContent = `Imported ${numFmt.format(counts.imported)} ${counts.imported === 1 ? "email" : "emails"}`;
    } else if (counts.duplicates > 0 && counts.failed === 0) {
      statusEl.textContent =
        files.length === 1
          ? "All emails in this file are already in Cloudmail"
          : "All emails in these files are already in Cloudmail";
      // Already explained in the headline; only show spam/trash extras if present.
      extras.splice(0, extras.length, ...(counts.skipped > 0 ? [`${numFmt.format(counts.skipped)} spam/trash skipped`] : []));
    } else if (counts.skipped > 0 && counts.failed === 0) {
      statusEl.textContent = "No new mail imported";
    } else if (errors.length === 1 && fileErrors === 1 && counts.failed === 1) {
      statusEl.textContent = errors[0];
      isBad = true;
      showErrList = false;
    } else if (counts.failed > 0) {
      statusEl.textContent = "Import failed";
      isBad = true;
    } else {
      statusEl.textContent = files.length === 1 ? "No emails found in the selected file." : "No emails found in the selected files.";
    }

    statusEl.classList.toggle("bad", isBad);
    if (extras.length && !fatalError) {
      summaryEl.textContent = extras.join(" · ");
      summaryEl.hidden = false;
    } else {
      summaryEl.hidden = true;
    }
    if (showErrList) {
      errList.hidden = false;
      fill(errList, errors.map((msg) => h("li", null, msg)));
    } else {
      errList.hidden = true;
    }

    updateControls();
    if (counts.imported > 0) {
      clearThreadCache();
      await idbClearStores(["threads", "views"]);
      refresh();
    }
  };

  const scrim = h(
    "div",
    { class: "scrim", onclick: (/** @type {Event} */ e) => e.target === scrim && !running && close() },
    h(
      "div",
      {
        class: "dialog import-dialog",
        role: "dialog",
        "aria-label": "Import mail",
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          if (e.key === "Escape") handleClose();
        },
      },
      h("div", { class: "dialog-head" }, h("h3", null, "Import mail"), closeBtn),
      h(
        "div",
        { class: "imp-step" },
        h(
          "a",
          { class: "imp-gmail", href: GMAIL_TAKEOUT_URL, target: "_blank", rel: "noopener noreferrer" },
          "Export from Gmail →",
        ),
        h("p", { class: "imp-note" }, "Only Mail is pre-selected. Click Next step → Create export, then download."),
      ),
      fileInput,
      pickBox,
      optsDetails,
      progressEl,
      h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), cancelBtn, startBtn, viewBtn),
    ),
  );
  document.body.append(scrim);
  pickBox.focus();
}

/** Ends this browser's session (the Worker forgets it), then shows the sign-in page. */
async function signOut() {
  if (C) {
    // What is being written is kept first, while the session still lets it be.
    try {
      if (C.dirty) await save(C);
    } catch (e) {
      toast(`The draft couldn't be saved: ${e.message}`, { bad: true });
      return;
    }
    closeCompose();
  }
  if (pushSupported()) {
    try {
      const reg = await navigator.serviceWorker.getRegistration?.();
      const sub = await reg?.pushManager?.getSubscription();
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe().catch(() => {});
        await api("/api/push/subscriptions", { method: "DELETE", body: { endpoint } }).catch(() => {});
      }
    } catch {
      // Never block sign-out.
    }
  }
  try {
    await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "x-cloudmail": "web" } });
  } catch {
    toast("Cloudmail can't be reached. Are you online?", { bad: true });
    return;
  }
  await clearAllCaches();
  closeThread(false);
  location.assign("/");
}

function signedOut() {
  if (signedOutShown) return;
  signedOutShown = true;
  closeMenus();
  clearAllCaches();
  closeThread();
  document.body.append(h("div", { class: "banner" }, "Your sign-in has expired. ", h("button", { onclick: () => location.reload() }, "Sign in again")));
}

// ---------- writing ----------

/**
 * The open draft. Everything typed is kept in the Worker as a draft (a second or two later), so closing the window
 * loses nothing; sending is the draft's.
 * A forward's draft is made by the Worker as it opens; closed untouched, it is taken back.
 * @type {null | {id: string|null, from: string, to: string, cc: string, bcc: string, subject: string, text: string, reply_to_message_id: string|null, thread_id: string|null, files: any[], pending: any[], dirty: boolean, saving: Promise<void>|null, el: any, status: any, filesEl: any, timer: number, showCc: boolean, forward: boolean, edited: boolean}}
 */
let C = null;

/** @param {string} e */
function isCatchAll(e) {
  return (e || "").trim().toLowerCase().startsWith("*@");
}

/** @param {string} email */
function matchIdentity(email) {
  const e = (email || "").trim().toLowerCase();
  if (!e || !e.includes("@") || e.includes("*")) return null;
  const exact = S.identities.find((i) => i.email.toLowerCase() === e);
  if (exact) return exact;
  const domain = e.slice(e.lastIndexOf("@") + 1);
  return S.identities.find((i) => i.email.toLowerCase() === `*@${domain}`) ?? null;
}

function defaultIdentity() {
  return S.identities.find((i) => !isCatchAll(i.email)) ?? null;
}

/** @param {string} email */
function identityAddress(email) {
  const m = matchIdentity(email);
  if (!m) return "";
  return addr({ name: m.name, email: isCatchAll(m.email) ? email.trim().toLowerCase() : m.email });
}

/** @param {any} init */
function openCompose(init) {
  if (C) closeCompose();
  const concreteIds = S.identities.filter((i) => !isCatchAll(i.email));
  const catchAlls = S.identities.filter((i) => isCatchAll(i.email));
  const def = concreteIds[0];
  const fallback = def ? addr(def) : "";
  /** @param {any} v */
  const list = (v) => (Array.isArray(v) ? v.map((/** @type {any} */ a) => (typeof a === "string" ? a : addr(a))).join(", ") : (v ?? ""));
  const c = {
    id: init.id ?? null,
    from: init.from || fallback,
    to: list(init.to),
    cc: list(init.cc),
    bcc: list(init.bcc),
    subject: init.subject ?? "",
    text: init.text ?? "",
    reply_to_message_id: init.reply_to_message_id ?? null,
    thread_id: init.thread_id ?? null,
    files: init.attachments ?? [],
    pending: [],
    dirty: !init.id && !!(init.to || init.subject || init.text),
    saving: null,
    el: null,
    status: h("span", { class: "status" }, init.id ? "Draft" : ""),
    filesEl: h("div", { class: "files" }),
    timer: 0,
    showCc: !!(list(init.cc) || list(init.bcc)),
    forward: !!init.forward,
    edited: false,
  };
  C = c;
  /** @param {"to"|"cc"|"bcc"|"subject"} name @param {string} label */
  const field = (name, label) => {
    const input = h("input", {
      id: `c-${name}`,
      value: c[name],
      autocomplete: "off",
      oninput: (/** @type {any} */ e) => {
        c[name] = e.target.value;
        changed();
      },
    });
    const row = h(
      "div",
      { class: "field" },
      h("label", { for: `c-${name}` }, label),
      input,
      name === "to" ? h("button", { class: "link", onclick: () => ((c.showCc = !c.showCc), (ccRows.hidden = !c.showCc)) }, "Cc Bcc") : null,
    );
    if (name !== "subject") attachContactsAutocomplete(row, input, name, c, changed);
    return row;
  };
  const ccRows = h("div", { hidden: !c.showCc }, field("cc", "Cc"), field("bcc", "Bcc"));
  const fromField = catchAlls.length
    ? h(
        "div",
        { class: "field" },
        h("label", { for: "c-from" }, "From"),
        h("input", {
          id: "c-from",
          list: concreteIds.length ? "c-from-list" : undefined,
          value: c.from,
          placeholder: `any@${catchAlls[0].email.slice(2)}`,
          autocomplete: "email",
          oninput: (/** @type {any} */ e) => {
            c.from = e.target.value;
            changed();
          },
        }),
        concreteIds.length
          ? h(
              "datalist",
              { id: "c-from-list" },
              concreteIds.map((i) => h("option", { value: addr(i) })),
            )
          : null,
      )
    : h(
        "div",
        { class: "field" },
        h("label", { for: "c-from" }, "From"),
        h(
          "select",
          {
            id: "c-from",
            onchange: (/** @type {any} */ e) => {
              c.from = e.target.value;
              changed();
            },
          },
          concreteIds.map((i) => h("option", { value: addr(i), selected: addr(i) === c.from || i.email === c.from || c.from.includes(`<${i.email}>`) }, addr(i))),
        ),
      );
  const text = h("textarea", {
    "aria-label": "Message",
    placeholder: "Write…",
    oninput: (/** @type {any} */ e) => {
      c.text = e.target.value;
      changed();
    },
  });
  text.value = c.text;
  const picker = h("input", { type: "file", multiple: true, hidden: true, onchange: (/** @type {any} */ e) => addFiles(e.target.files) });
  c.el = h(
    "section",
    {
      class: "compose",
      role: "dialog",
      "aria-label": "Compose",
      ondragover: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        c.el.classList.add("drop");
      },
      ondragleave: () => c.el.classList.remove("drop"),
      ondrop: (/** @type {DragEvent} */ e) => {
        e.preventDefault();
        c.el.classList.remove("drop");
        if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
      },
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          send();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeCompose();
        }
      },
    },
    h(
      "div",
      { class: "compose-head" },
      init.forward ? "Forward" : c.reply_to_message_id ? "Reply" : "New message",
      c.status,
      h("button", { class: "tool", onclick: () => closeCompose(), title: "Close, keeping the draft (Esc)", "aria-label": "Close" }, icon("x")),
    ),
    catchAlls.length || concreteIds.length > 1 ? fromField : null,
    field("to", "To"),
    ccRows,
    field("subject", "Subject"),
    text,
    c.filesEl,
    h(
      "div",
      { class: "compose-foot" },
      h("button", { class: "send", onclick: () => send(), title: "Send (Ctrl+Enter)" }, icon("sent"), "Send"),
      h("button", { class: "tool", onclick: () => picker.click(), title: "Attach files" }, icon("clip"), h("span", { class: "label" }, "Attach")),
      picker,
      h("button", { class: "tool", onclick: () => discard(), title: "Discard this draft" }, icon("trash"), h("span", { class: "label" }, "Discard")),
      h("span", { class: "hint" }, "Ctrl+Enter sends"),
    ),
  );
  document.body.append(c.el);
  renderFiles();
  (c.reply_to_message_id ? text : c.el.querySelector("#c-to"))?.focus();
  if (c.reply_to_message_id || init.forward) text.setSelectionRange(0, 0);
  if (c.dirty) changed();

  function changed() {
    c.dirty = true;
    c.status.textContent = "";
    clearTimeout(c.timer);
    c.timer = window.setTimeout(() => save(c).catch(() => {}), 1500);
  }
}

/**
 * Finds the active comma-delimited recipient token around `caret` (respecting double quotes).
 * @param {string} value
 * @param {number} caret
 */
function activeRecipientToken(value, caret) {
  let start = 0;
  let inQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === "," && !inQuote) {
      if (i < caret) start = i + 1;
      else return { start, end: i, query: value.slice(start, i).trim() };
    }
  }
  return { start, end: value.length, query: value.slice(start).trim() };
}

/**
 * Attaches debounced `/api/contacts` autocomplete with keyboard and mouse selection to a compose recipient input.
 * @param {HTMLElement} row
 * @param {HTMLInputElement} input
 * @param {"to"|"cc"|"bcc"} name
 * @param {any} c
 * @param {() => void} changed
 */
function attachContactsAutocomplete(row, input, name, c, changed) {
  /** @type {{email: string, name: string}[]} */
  let items = [];
  let active = 0;
  let timer = 0;
  let seq = 0;
  /** @type {HTMLElement|null} */
  let listEl = null;

  const close = () => {
    clearTimeout(timer);
    items = [];
    active = 0;
    if (listEl) {
      listEl.remove();
      listEl = null;
    }
  };

  /** @param {{email: string, name: string}} contact */
  const pick = (contact) => {
    const val = input.value;
    const caret = input.selectionStart ?? val.length;
    const tok = activeRecipientToken(val, caret);
    const before = val.slice(0, tok.start);
    const after = val.slice(tok.end).replace(/^\s*,?\s*/, "");
    const formatted = addr(contact);
    const prefix = before ? `${before.replace(/\s*$/, "")} ` : "";
    const next = after ? `${prefix}${formatted}, ${after}` : `${prefix}${formatted}, `;
    input.value = next;
    c[name] = next;
    const pos = `${prefix}${formatted}, `.length;
    input.setSelectionRange?.(pos, pos);
    changed();
    close();
  };

  const render = () => {
    if (!items.length) {
      if (listEl) {
        listEl.remove();
        listEl = null;
      }
      return;
    }
    if (!listEl) {
      listEl = h("div", { class: "ac-list", role: "listbox" });
      row.append(listEl);
    }
    fill(
      listEl,
      items.map((it, idx) =>
        h(
          "button",
          {
            type: "button",
            role: "option",
            class: `ac-item${idx === active ? " on" : ""}`,
            "aria-selected": String(idx === active),
            onmousedown: (/** @type {MouseEvent} */ e) => {
              e.preventDefault();
              pick(it);
            },
          },
          it.name ? h("span", { class: "ac-name" }, it.name) : null,
          h("span", { class: "ac-email" }, it.email),
        ),
      ),
    );
  };

  const existingEmails = (/** @type {string} */ val, /** @type {{start: number, end: number}} */ skip) => {
    const rest = `${val.slice(0, skip.start)} ${val.slice(skip.end)}`;
    return new Set((rest.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((e) => e.toLowerCase()));
  };

  input.addEventListener("input", () => {
    clearTimeout(timer);
    const val = input.value;
    const caret = input.selectionStart ?? val.length;
    const tok = activeRecipientToken(val, caret);
    if (!tok.query) return close();
    const mySeq = ++seq;
    timer = window.setTimeout(async () => {
      try {
        const res = await api(`/api/contacts?q=${encodeURIComponent(tok.query)}&limit=8`);
        if (mySeq !== seq || !input.isConnected) return;
        const used = existingEmails(input.value, activeRecipientToken(input.value, input.selectionStart ?? input.value.length));
        items = (res.contacts ?? []).filter((/** @type {any} */ it) => !used.has(it.email.toLowerCase()));
        active = 0;
        render();
      } catch {
        close();
      }
    }, 150);
  });

  input.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (!items.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      active = (active + 1) % items.length;
      render();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      active = (active - 1 + items.length) % items.length;
      render();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pick(items[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  input.addEventListener("blur", () => close());
}

function renderFiles() {
  if (!C) return;
  const c = C;
  fill(
    c.filesEl,
    [...c.files, ...c.pending].map((f) =>
      h(
        "div",
        { class: "att" },
        icon("clip"),
        h("span", { class: "fname" }, f.filename),
        h("span", { class: "size" }, size(f.size)),
        h(
          "button",
          {
            title: "Remove",
            "aria-label": "Remove",
            onclick: () => {
              c.files = c.files.filter((x) => x !== f);
              c.pending = c.pending.filter((x) => x !== f);
              c.dirty = true;
              renderFiles();
              save(c).catch(() => {});
            },
          },
          icon("x"),
        ),
      ),
    ),
  );
}

/** @param {FileList} list */
async function addFiles(list) {
  if (!C) return;
  const c = C;
  for (const file of [...list]) {
    const b64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    c.pending.push({ filename: file.name, mime_type: file.type || "application/octet-stream", size: file.size, content: b64 });
  }
  const total = [...c.files, ...c.pending].reduce((n, f) => n + f.size, 0);
  if (total > 3.5 * 1024 * 1024) toast(`Attachments total ${size(total)}: a message can carry about 3.6 MB.`, { bad: true });
  c.dirty = true;
  renderFiles();
  save(c).catch(() => {});
}

/** @param {any} c */
async function save(c) {
  while (c.saving) await c.saving.catch(() => {});
  if (!c.dirty) return;
  c.dirty = false;
  c.edited = true;
  const pending = [...c.pending];
  const body = {
    from: c.from,
    to: c.to.trim() ? [c.to] : [],
    cc: c.cc.trim() ? [c.cc] : [],
    bcc: c.bcc.trim() ? [c.bcc] : [],
    subject: c.subject,
    text: c.text,
    ...(pending.length ? { attachments: pending.map(({ filename, mime_type, content }) => ({ filename, mime_type, content })) } : {}),
  };
  c.status.textContent = "Saving…";
  c.saving = (async () => {
    try {
      const r = c.id
        ? await api(`/api/drafts/${c.id}`, { method: "PATCH", body: { ...body, keep_attachments: c.files.map((/** @type {any} */ f) => f.id) } })
        : await api("/api/drafts", { method: "POST", body: { ...body, reply_to_message_id: c.reply_to_message_id ?? undefined } });
      c.id = r.draft.id;
      c.thread_id = r.draft.thread_id ?? c.thread_id;
      c.files = r.draft.attachments;
      c.pending = c.pending.filter((/** @type {any} */ p) => !pending.includes(p));
      c.status.textContent = "Saved";
      if (C === c) renderFiles();
      upsertThreadDraft(r.draft);
    } catch (e) {
      c.dirty = true;
      c.status.textContent = `Not saved: ${e.message}`;
      throw e;
    } finally {
      c.saving = null;
    }
  })();
  return c.saving;
}

function closeCompose() {
  if (!C) return;
  const c = C;
  C = null;
  clearTimeout(c.timer);
  c.el.remove();
  const something = c.to || c.subject || c.text.trim() || c.files.length || c.pending.length;
  if (c.dirty && something) {
    save(c)
      .then(() => {
        toast("Kept in Drafts.");
        loadCounts();
        // A reply kept marks its conversation in the list.
        if (S.view === "drafts" || c.reply_to_message_id) loadList();
      })
      .catch((e) => toast(`The draft couldn't be saved: ${e.message}`, { bad: true }));
  } else if (c.forward && !c.edited && c.id) {
    // Opened and closed without a change: nobody meant to keep it.
    api(`/api/drafts/${c.id}`, { method: "DELETE" })
      .catch(() => {})
      .then(() => {
        loadCounts();
        if (S.view === "drafts") loadList();
      });
  } else if (c.id && S.view === "drafts") loadList();
}

async function discard() {
  if (!C) return;
  const c = C;
  C = null;
  clearTimeout(c.timer);
  c.el.remove();
  while (c.saving) await c.saving.catch(() => {});
  if (c.id) {
    await api(`/api/drafts/${c.id}`, { method: "DELETE" }).catch(() => {});
    removeThreadDraft(c.id, c.thread_id);
  }
  toast("Draft discarded.");
  loadCounts();
  if (S.view === "drafts" || c.reply_to_message_id) loadList();
}

async function send() {
  if (!C) return;
  const c = C;
  if (!c.to.trim() && !c.cc.trim() && !c.bcc.trim()) {
    c.status.textContent = "Who is it to?";
    c.el.querySelector("#c-to")?.focus();
    return;
  }
  clearTimeout(c.timer);
  c.dirty = true;
  try {
    await save(c);
  } catch {
    return;
  }
  const id = /** @type {string} */ (c.id);
  try {
    await api(`/api/drafts/${id}/schedule`, { method: "POST", body: { delay: UNDO_S } });
  } catch (e) {
    c.status.textContent = e.message;
    return;
  }
  C = null;
  c.el.remove();
  removeThreadDraft(id, c.thread_id);
  toast(`Sending in ${UNDO_S} seconds…`, {
    action: "Undo",
    ms: UNDO_S * 1000,
    onAction: async () => {
      try {
        await api(`/api/drafts/${id}/schedule`, { method: "DELETE" });
        openDraft(id);
        if (c.thread_id && S.open?.thread.id === c.thread_id) openThread(c.thread_id, { force: true });
      } catch (e) {
        toast(e.status === 409 ? "Too late: it's on its way." : e.message, { bad: true });
      }
    },
  });
  setTimeout(() => watchSend(id), UNDO_S * 1000 + 1200);
}

/** @param {string} id @param {number} [tries] */
async function watchSend(id, tries = 0) {
  try {
    const r = await api(`/api/drafts/${id}/schedule`);
    if (r.state === "sent") {
      toast("Sent.");
      refresh();
    } else if (r.state === "failed") toast(`Couldn't send it: ${r.error}. It's in Drafts.`, { bad: true, ms: 10000 });
    else if ((r.state === "scheduled" || r.state === "sending") && tries < 15) setTimeout(() => watchSend(id, tries + 1), 1500);
  } catch {
    if (tries < 15) setTimeout(() => watchSend(id, tries + 1), 3000);
  }
}

/** @param {string} id */
async function openDraft(id) {
  try {
    const { draft } = await api(`/api/drafts/${id}`);
    openCompose(draft);
  } catch (e) {
    toast(e.message, { bad: true });
  }
}

/** @param {boolean} all */
function reply(all) {
  if (!S.open) return;
  const { thread, messages } = S.open;
  const m = [...messages].reverse().find((x) => !x.outgoing) ?? messages[messages.length - 1];
  /** @type {{name: string, email: string}[]} */
  const to = m.outgoing ? m.to : m.reply_to.length ? m.reply_to : [m.from];
  const seen = new Set(to.map((a) => a.email));
  const cc = all ? [...m.to, ...m.cc].filter((a) => !matchIdentity(a.email) && !seen.has(a.email) && (seen.add(a.email), true)) : [];
  // From the address it was sent to (exact mailbox, or any concrete address on a `*@domain` catch-all).
  const candidate =
    [thread.to_address, ...m.to.map((a) => a.email), ...m.cc.map((a) => a.email)].find((e) => e && matchIdentity(e)) ?? "";
  const def = defaultIdentity();
  const from = (candidate && identityAddress(candidate)) || (def ? addr(def) : "");
  const quoted = (m.text ?? "").trimEnd().split("\n").map((/** @type {string} */ l) => `> ${l}`).join("\n");
  openCompose({
    from,
    to,
    cc,
    subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`,
    text: `\n\nOn ${fullFmt.format(m.date)}, ${who(m.from)} wrote:\n${quoted}\n`,
    reply_to_message_id: m.id,
    thread_id: thread.id,
  });
}

/**
 * Gmail's Forward: the open thread's latest message (or, `all`, every message in it) quoted in a new draft with its
 * files, which the Worker makes; then it is a draft like any other, sent with the same undo.
 * @param {boolean} all
 */
async function forward(all) {
  if (!S.open) return;
  const { thread, messages } = S.open;
  const last = messages[messages.length - 1];
  if (!last) return;
  const def = defaultIdentity();
  const from = (thread.to_address && identityAddress(thread.to_address)) || (def ? addr(def) : "");
  try {
    const { draft } = await api("/api/drafts", {
      method: "POST",
      body: {
        ...(all ? { forward_thread_id: thread.id } : { forward_message_id: last.id }),
        from,
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
    openCompose({ ...draft, forward: true });
    loadCounts();
  } catch (e) {
    toast(e.message, { bad: true });
  }
}

// ---------- keys ----------

/** @param {number} step */
function move(step) {
  if (S.view === "screener") {
    const i = S.screener.findIndex((s) => s.email === S.selected);
    const next = S.screener[Math.max(0, Math.min(S.screener.length - 1, i + step))];
    if (next) selectSender(next.email);
    return;
  }
  if (S.view === "drafts") return;
  const i = S.threads.findIndex((t) => t.id === S.selected);
  const next = S.threads[Math.max(0, Math.min(S.threads.length - 1, i < 0 ? 0 : i + step))];
  if (!next) return;
  S.selected = next.id;
  markSelected();
  els.rows.querySelector(".row.sel")?.scrollIntoView({ block: "nearest" });
  if (!phone()) openThread(next.id);
}

/** @type {Record<string, ViewName>} */
const VIEWS_BY_KEY = { 1: "screener", 2: "inbox", 3: "archive", 4: "sent", 5: "drafts", 6: "starred" };
/** @type {Record<string, () => void>} */
const KEY_ACTIONS = {
  j: () => move(1),
  k: () => move(-1),
  Enter: () => S.selected && S.view !== "screener" && openThread(S.selected),
  o: () => S.selected && S.view !== "screener" && openThread(S.selected),
  e: () => act("archive"),
  i: () => act("inbox"),
  "#": () => act("delete"),
  u: () => act("unread"),
  l: () => act("later"),
  s: () => act("aside"),
  b: () => snoozeMenu(null),
  "*": () => act("star"),
  t: () => labelMenu(null),
  f: () => forward(false),
  F: () => forward(true),
  r: () => reply(false),
  a: () => reply(true),
  c: () => openCompose({}),
  y: () => {
    const email = S.view === "screener" ? S.selected : S.open?.thread.folder === "screener" ? S.open.thread.from.email : null;
    if (email) decide(email, "approved");
  },
  n: () => {
    const email = S.view === "screener" ? S.selected : S.open?.thread.folder === "screener" ? S.open.thread.from.email : null;
    if (email) decide(email, "blocked");
  },
  L: () => loadImages(),
  R: () => refresh(),
  z: () => {
    const f = S.undo;
    S.undo = null;
    f?.();
  },
  "/": () => els.search.focus(),
  "?": () => showKeys(),
};

/** @param {KeyboardEvent} e */
function onKey(e) {
  const target = /** @type {HTMLElement} */ (e.target);
  if (e.key === "Escape") {
    if (document.querySelector(".menu, .scrim")) return closeMenus();
    if (document.body.classList.contains("drawer")) return document.body.classList.remove("drawer");
    if (S.open && phone()) return closeThread();
  }
  if ((target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector(".scrim")) return;
  const run = KEY_ACTIONS[e.key] ?? (e.key in VIEWS_BY_KEY ? () => go(VIEWS_BY_KEY[e.key]) : null);
  if (!run) return;
  e.preventDefault();
  run();
}

// ---------- staying current ----------

function reconcileCachedThreads() {
  const openId = S.open?.thread.id ?? null;
  const rowsById = new Map(S.threads.map((t) => [t.id, t]));
  let reopenOpen = false;
  let repatchOpen = false;
  for (const [cid, cached] of [...threadCache.entries()]) {
    const row = rowsById.get(cid);
    if (row) {
      if (!syncCachedRow(cid, row) || row.has_draft || (cached.drafts?.length ?? 0) > 0) {
        evictThread(cid, { persist: true });
        if (cid === openId) reopenOpen = true;
      } else {
        idbSaveThread(cid, cached);
        if (cid === openId) repatchOpen = true;
      }
    } else if (cid !== openId) {
      evictThread(cid);
    } else if (cached.thread.has_draft || (cached.drafts?.length ?? 0) > 0) {
      evictThread(cid, { persist: true });
      reopenOpen = true;
    }
  }
  if (openId && reopenOpen) openThread(openId, { force: true });
  else if (openId && repatchOpen) renderThread();
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    await Promise.all([loadCounts(), loadList()]);
    reconcileCachedThreads();
    if (S.open && isSharedThread(S.open.thread)) loadCollab(S.open.thread.id, { force: true });
  } finally {
    refreshing = false;
  }
}

/** Listens for the Worker's new-mail notices; while the socket is down, the window polls, and looks again on focus. */
function listen() {
  let delay = 5000;
  let everOpened = false;
  const connect = () => {
    let opened = false;
    let socket;
    try {
      socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${WATCH_PATH}`);
    } catch {
      return;
    }
    let ping = 0;
    socket.onopen = () => {
      opened = true;
      S.live = true;
      delay = 5000;
      ping = window.setInterval(() => socket.readyState === WebSocket.OPEN && socket.send("ping"), PING_MS);
      // Catch up on whatever arrived while the socket was down (not right after initial boot).
      if (everOpened) refresh();
      everOpened = true;
    };
    socket.onmessage = (/** @type {MessageEvent} */ m) => {
      if (m.data !== "pong" && !consumeSelfEcho()) refresh();
    };
    socket.onclose = () => {
      clearInterval(ping);
      S.live = false;
      pendingEchoes.length = 0;
      // A Worker without the channel refuses at once: ask again much later.
      delay = opened ? 5000 : Math.min(delay * 4, 30 * 60_000);
      setTimeout(connect, delay);
    };
  };
  connect();
  setInterval(() => !S.live && !document.hidden && refresh(), POLL_MS);
  addEventListener("focus", () => !S.live && refresh());
  document.addEventListener("visibilitychange", () => !document.hidden && !S.live && refresh());
}

// ---------- start ----------

async function start() {
  const loc = parseLocation();
  S.view = loc.view;
  S.query = loc.q;
  S.label = loc.label;
  S.selected = loc.thread;
  S.loading = true;
  const bootParams = new URLSearchParams({ view: loc.view });
  if (loc.view === "label" && loc.label) bootParams.set("label", loc.label);
  const bootSeq = ++S.listSeq;
  const startEpoch = cacheEpoch;
  // Fire live bootstrap and local IndexedDB read in parallel before constructing the DOM.
  const bootPromise = api(`/api/web/boot?${bootParams}`);
  const cacheReadPromise = idbReadBoot(loc);

  layout();
  if (loc.view === "search") els.search.value = loc.q;
  renderSide();
  renderList();
  renderRead();
  document.addEventListener("keydown", onKey);
  addEventListener("popstate", fromLocation);

  let bootDone = false;
  let cachedAccount = "";
  let hydratedBoot = false;
  const cacheHydrate = cacheReadPromise
    .then((snap) => {
      cachedAccount = snap?.meta?.account ?? "";
      if (bootDone || startEpoch !== cacheEpoch || !cachedAccount) return snap;
      S.me = cachedAccount;
      S.identities = snap.meta.identities ?? [];
      S.sharedMailboxes = snap.meta.sharedMailboxes ?? [];
      S.counts = snap.meta.counts ?? {};
      S.labels = snap.meta.labels ?? [];
      renderSide();
      if (bootSeq === S.listSeq && loc.view !== "search" && snap.view) {
        applyViewItems(loc.view, snap.view.items, snap.view.hasMore);
        S.loading = false;
        hydratedBoot = true;
        renderList();
      }
      return snap;
    })
    .catch(() => null);

  if (loc.thread) openThread(loc.thread);
  if (loc.view === "search") loadList();
  listen();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").then(() => syncPushState()).catch(() => {});
    navigator.serviceWorker.addEventListener?.("message", (/** @type {MessageEvent} */ ev) => {
      if (ev.data?.type === "open-thread" && typeof ev.data.thread_id === "string" && ev.data.thread_id) {
        openThread(ev.data.thread_id);
      }
    });
  }

  try {
    const boot = await bootPromise;
    bootDone = true;
    const snap = await cacheHydrate;
    const prevAccount = snap?.meta?.account || cachedAccount;
    if (prevAccount && prevAccount !== boot.user.name) {
      await clearAllCaches();
      closeThread(false);
      renderRead();
    }
    const epoch = cacheEpoch;
    S.me = boot.user.name;
    S.identities = boot.identities;
    S.sharedMailboxes = boot.shared_mailboxes ?? [];
    S.counts = boot.counts;
    S.labels = boot.labels;
    renderSide();
    idbSaveBootSnapshot(S.me, S.identities, S.counts, S.labels, epoch, S.sharedMailboxes);
    if (S.open && isSharedThread(S.open.thread) && !collabCache.has(S.open.thread.id)) {
      loadCollab(S.open.thread.id);
    }
    if (bootSeq === S.listSeq && loc.view !== "search") {
      if (loc.view === "screener") {
        S.screener = boot.senders ?? [];
        idbSaveView(loc.view, loc.label, S.screener, false, epoch);
      } else if (loc.view === "drafts") {
        S.drafts = boot.drafts ?? [];
        S.draftsCursor = boot.next_cursor ?? null;
        idbSaveView(loc.view, loc.label, S.drafts, false, epoch);
      } else {
        S.threads = boot.threads ?? [];
        S.hasMore = S.threads.length === 50;
        idbSaveView(loc.view, loc.label, S.threads, S.hasMore, epoch);
        reconcileCachedThreads();
      }
      S.loading = false;
      renderList();
    }
  } catch (e) {
    bootDone = true;
    await cacheHydrate;
    if (bootSeq === S.listSeq) S.loading = false;
    toast(e.message, { bad: true });
    if (bootSeq === S.listSeq && loc.view !== "search" && !hydratedBoot) renderList();
  }
}

start();
