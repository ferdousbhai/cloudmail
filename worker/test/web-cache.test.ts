import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const APP_JS = readFileSync(join(import.meta.dir, "..", "web", "app.js"), "utf8");
const SW_JS = readFileSync(join(import.meta.dir, "..", "web", "sw.js"), "utf8");

/** Minimal in-memory IndexedDB matching the subset used by app.js and sw.js (stores, indexes, prev/next cursors). */
class FakeIndexedDB {
  /** @type {Map<string, {keyPath: string, indexes: Map<string, string>, rows: Map<string, any>}>} */
  stores = new Map();

  open(_name: string, _ver: number) {
    const req: any = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    const db = this.makeDb();
    queueMicrotask(() => {
      req.result = db;
      if (this.stores.size === 0) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  }

  private makeDb() {
    const self = this;
    return {
      objectStoreNames: {
        contains: (name: string) => self.stores.has(name),
      },
      createObjectStore: (name: string, opts: { keyPath: string }) => {
        const s = { keyPath: opts.keyPath, indexes: new Map<string, string>(), rows: new Map<string, any>() };
        self.stores.set(name, s);
        return {
          createIndex: (idxName: string, field: string) => {
            s.indexes.set(idxName, field);
          },
        };
      },
      transaction: (names: string | string[], _mode: string) => {
        const list = Array.isArray(names) ? names : [names];
        const tx: any = { oncomplete: null, onerror: null, onabort: null };
        let pending = 0;
        let doneScheduled = false;
        const finishIfIdle = () => {
          if (pending === 0 && !doneScheduled) {
            doneScheduled = true;
            queueMicrotask(() => tx.oncomplete?.());
          }
        };
        const runOp = (fn: () => any) => {
          pending++;
          const opReq: any = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            try {
              opReq.result = fn();
              opReq.onsuccess?.();
            } catch (e) {
              opReq.error = e;
              opReq.onerror?.();
            } finally {
              pending--;
              finishIfIdle();
            }
          });
          return opReq;
        };
        const openCursor = (store: { keyPath: string; rows: Map<string, any> }, sortField?: string, dir = "next") => {
          pending++;
          const cReq: any = { result: null, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            const entries = [...store.rows.entries()];
            if (sortField) {
              entries.sort((a, b) => (a[1][sortField] ?? 0) - (b[1][sortField] ?? 0));
              if (dir === "prev") entries.reverse();
            }
            let idx = 0;
            const step = () => {
              if (idx >= entries.length) {
                cReq.result = null;
                cReq.onsuccess?.();
                pending--;
                finishIfIdle();
                return;
              }
              const [k, v] = entries[idx++];
              cReq.result = {
                key: k,
                value: structuredClone(v),
                delete: () => {
                  store.rows.delete(k);
                },
                continue: () => queueMicrotask(step),
              };
              cReq.onsuccess?.();
            };
            step();
          });
          return cReq;
        };
        tx.objectStore = (name: string) => {
          if (!list.includes(name)) throw new Error(`store ${name} not in tx`);
          const store = self.stores.get(name);
          if (!store) throw new Error(`missing store ${name}`);
          return {
            get: (key: string) => runOp(() => (store.rows.has(key) ? structuredClone(store.rows.get(key)) : undefined)),
            put: (val: any) =>
              runOp(() => {
                store.rows.set(val[store.keyPath], structuredClone(val));
                return val[store.keyPath];
              }),
            delete: (key: string) => runOp(() => store.rows.delete(key)),
            clear: () => runOp(() => store.rows.clear()),
            openCursor: () => openCursor(store),
            index: (idxName: string) => {
              const field = store.indexes.get(idxName);
              if (!field) throw new Error(`missing index ${idxName}`);
              return {
                openCursor: (_range: any, dir = "next") => openCursor(store, field, dir),
              };
            },
          };
        };
        queueMicrotask(finishIfIdle);
        return tx;
      },
      close() {},
      onversionchange: null,
    };
  }
}

/** Minimal in-memory DOM sufficient to execute worker/web/app.js and inspect live DOM node identity. */
class FakeNode {
  /** @type {FakeNode | null} */
  parentNode = null;
  /** @type {FakeNode[]} */
  childNodes = [];
  get isConnected() {
    let cur = /** @type {FakeNode | null} */ (this);
    while (cur) {
      if (cur instanceof FakeElement && cur.tagName === "BODY") return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.childNodes.indexOf(this);
    if (i >= 0) this.parentNode.childNodes.splice(i, 1);
    this.parentNode = null;
  }
  /** @param {FakeNode} next */
  replaceWith(next) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const i = parent.childNodes.indexOf(this);
    if (i < 0) return;
    next.remove();
    parent.childNodes[i] = next;
    next.parentNode = parent;
    this.parentNode = null;
  }
}

class FakeText extends FakeNode {
  /** @param {string} data */
  constructor(data) {
    super();
    this.data = data;
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
}

class FakeClassList {
  /** @param {FakeElement} el */
  constructor(el) {
    this.el = el;
  }
  /** @returns {string[]} */
  tokens() {
    return (this.el.className || "").split(/\s+/).filter(Boolean);
  }
  /** @param {string} c */
  contains(c) {
    return this.tokens().includes(c);
  }
  /** @param {string} c */
  add(c) {
    const t = this.tokens();
    if (!t.includes(c)) this.el.className = [...t, c].join(" ");
  }
  /** @param {string} c */
  remove(c) {
    this.el.className = this.tokens()
      .filter((x) => x !== c)
      .join(" ");
  }
  /** @param {string} c @param {boolean} [force] */
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : force;
    if (on) this.add(c);
    else this.remove(c);
  }
}

class FakeElement extends FakeNode {
  /** @param {string} tag */
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    /** @type {Record<string, string>} */
    this.attrs = {};
    /** @type {Record<string, string>} */
    this.dataset = {};
    /** @type {Record<string, ((e: any) => void)[]>} */
    this.listeners = {};
    this.className = "";
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.open = false;
    this.value = "";
    this.style = /** @type {Record<string, string>} */ ({});
    this.contentDocument = { documentElement: { scrollHeight: 120 } };
  }
  click() {
    for (const fn of this.listeners.click ?? []) fn({});
  }
  get children() {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }
  get src() {
    return this.attrs.src ?? "";
  }
  set src(v) {
    this.attrs.src = String(v);
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.replaceChildren(String(v));
  }
  /** @param {string} k @param {string} v */
  setAttribute(k, v) {
    this.attrs[k] = v;
    if (k === "class") this.className = v;
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }
  /** @param {string} k */
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  /** @param {string} type @param {(e: any) => void} fn */
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  /** @param {...(FakeNode | string)} kids */
  append(...kids) {
    for (const k of kids) {
      const node = typeof k === "string" ? new FakeText(k) : k;
      node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  /** @param {FakeNode} node @param {FakeNode | null} before */
  insertBefore(node, before) {
    node.remove();
    const i = before ? this.childNodes.indexOf(before) : -1;
    node.parentNode = this;
    if (i < 0) this.childNodes.push(node);
    else this.childNodes.splice(i, 0, node);
    return node;
  }
  /** @param {...(FakeNode | string)} kids */
  replaceChildren(...kids) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...kids);
  }
  /** @param {boolean} [deep] */
  cloneNode(deep = false) {
    const copy = new FakeElement(this.tagName);
    copy.className = this.className;
    copy.attrs = { ...this.attrs };
    copy.dataset = { ...this.dataset };
    if (deep) {
      for (const c of this.childNodes) {
        copy.append(c instanceof FakeElement ? c.cloneNode(true) : new FakeText((/** @type {FakeText} */ (c)).data));
      }
    }
    return copy;
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  closest() {
    return null;
  }
  /** @param {string} sel @returns {boolean} */
  matchesSelector(sel) {
    const parts = sel.trim().split(/(?=[.#\[])|(?<=\])/);
    let tag = "";
    /** @type {string[]} */
    const classes = [];
    /** @type {[string, string][]} */
    const attrs = [];
    for (const p of parts) {
      if (!p) continue;
      if (p.startsWith(".")) classes.push(p.slice(1));
      else if (p.startsWith("#")) attrs.push(["id", p.slice(1)]);
      else if (p.startsWith("[")) {
        const m = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (m) attrs.push([m[1], m[2] ?? ""]);
      } else tag = p.toUpperCase();
    }
    if (tag && this.tagName !== tag) return false;
    for (const c of classes) if (!this.classList.contains(c)) return false;
    for (const [k, v] of attrs) if ((this.attrs[k] ?? null) !== v) return false;
    return true;
  }
  /** @param {string} selector @returns {FakeElement[]} */
  querySelectorAll(selector) {
    if (selector.includes(",")) {
      const seen = new Set<FakeElement>();
      for (const part of selector.split(",")) {
        for (const el of this.querySelectorAll(part.trim())) seen.add(el);
      }
      return [...seen];
    }
    /** @type {FakeElement[]} */
    const out = [];
    const direct = selector.includes(">");
    const segs = selector.split(/\s*>\s*/).map((s) => s.trim());
    /** @param {FakeElement} root */
    const walk = (root) => {
      for (const child of root.children) {
        if (direct) {
          if (segs.length === 2 && root.matchesSelector(segs[0]) && child.matchesSelector(segs[1])) out.push(child);
        } else if (child.matchesSelector(selector)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  /** @param {string} selector */
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("PWA RAM cache reuses threads and mounted iframes, patches incrementally, suppresses self-echo, and wipes on sign-out", async () => {
  const body = new FakeElement("body");
  const appEl = new FakeElement("div");
  appEl.attrs.id = "app";
  body.append(appEl);

  /** @type {Record<string, ((e?: any) => void)[]>} */
  const winListeners = {};
  /** @type {Record<string, ((e?: any) => void)[]>} */
  const docListeners = {};
  let wsInstance = /** @type {any} */ (null);

  const threadRows = [
    {
      id: "tA",
      subject: "Thread A",
      folder: "inbox",
      snippet: "Latest A",
      from: { name: "Ann", email: "ann@example.com" },
      to_address: "me@example.org",
      message_count: 2,
      unread: false,
      has_attachments: false,
      last_at: 2000,
      starred: false,
      labels: [],
      reply_later: false,
      set_aside: false,
      snoozed_until: null,
    },
    {
      id: "tB",
      subject: "Thread B",
      folder: "inbox",
      snippet: "Latest B",
      from: { name: "Bo", email: "bo@example.com" },
      to_address: "me@example.org",
      message_count: 1,
      unread: false,
      has_attachments: false,
      last_at: 1000,
      starred: false,
      labels: [],
      reply_later: false,
      set_aside: false,
      snoozed_until: null,
    },
  ];
  /** @type {Record<string, any>} */
  const threadDetails = {
    tA: {
      thread: { ...threadRows[0] },
      state: { reply_later: false, set_aside: false, snoozed_until: null },
      messages: [
        { id: "mA1", from: { name: "Ann", email: "ann@example.com" }, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 1500, text: "First A", html: "<p>First A</p>", attachments: [] },
        { id: "mA2", from: { name: "Ann", email: "ann@example.com" }, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 2000, text: "Second A", html: "<p>Second A</p>", attachments: [] },
      ],
    },
    tB: {
      thread: { ...threadRows[1] },
      state: { reply_later: false, set_aside: false, snoozed_until: null },
      messages: [
        { id: "mB1", from: { name: "Bo", email: "bo@example.com" }, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 1000, text: "Only B", html: "<p>Only B</p>", attachments: [] },
      ],
    },
  };

  /** @type {string[]} */
  const fetches = [];
  const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    const method = init.method ?? "GET";
    fetches.push(`${method} ${url}`);
    const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
    if (url.startsWith("/api/web/boot")) {
      return respond({
        user: { name: "owner" },
        identities: [{ name: "Me", email: "me@example.org" }],
        counts: { inbox_unread: 0, screener: 0, drafts: 0, reply_later: 0, set_aside: 0, snoozed: 0 },
        labels: [],
        threads: threadRows.map((r) => ({ ...r })),
      });
    }
    if (url.startsWith("/api/views/inbox")) return respond({ threads: threadRows.map((r) => ({ ...r })) });
    if (url === "/api/views") return respond({ counts: { inbox_unread: 0, screener: 0, drafts: 0, reply_later: 0, set_aside: 0, snoozed: 0 } });
    if (url === "/api/labels") return respond({ labels: [] });
    if (url === "/api/threads/tA?state=1") return respond(structuredClone(threadDetails.tA));
    if (url === "/api/threads/tB?state=1") return respond(structuredClone(threadDetails.tB));
    if (url === "/api/threads/tA/star" && method === "POST") {
      threadRows[0].starred = !threadRows[0].starred;
      return respond({ ok: true, starred: threadRows[0].starred });
    }
    return respond({ ok: true });
  };

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      wsInstance = this;
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const loc = { href: "https://mail.example.com/", pathname: "/", search: "", protocol: "https:", host: "mail.example.com", assign: () => {}, reload: () => {} };
  const sandbox = {
    window: /** @type {any} */ (null),
    document: {
      body,
      hidden: false,
      getElementById: (/** @type {string} */ id) => (id === "app" ? appEl : null),
      createElement: (/** @type {string} */ tag) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      querySelector: (/** @type {string} */ sel) => body.querySelector(sel),
      querySelectorAll: (/** @type {string} */ sel) => body.querySelectorAll(sel),
      addEventListener: (/** @type {string} */ type, /** @type {(e?: any) => void} */ fn) => (docListeners[type] ??= []).push(fn),
    },
    Node: FakeNode,
    Element: FakeElement,
    location: loc,
    history: {
      pushState: (_s: unknown, _t: string, next: string) => {
        const u = new URL(next, "https://mail.example.com");
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
      },
      replaceState: (_s: unknown, _t: string, next: string) => {
        const u = new URL(next, "https://mail.example.com");
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
      },
    },
    navigator: {},
    fetch: fakeFetch,
    WebSocket: FakeWebSocket,
    CSS: { escape: (/** @type {string} */ s) => s },
    matchMedia: () => ({ matches: false }),
    addEventListener: (/** @type {string} */ type, /** @type {(e?: any) => void} */ fn) => (winListeners[type] ??= []).push(fn),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    Intl,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    Boolean,
    Number,
    String,
    RegExp,
    Error,
    confirm: () => true,
  };
  sandbox.window = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${APP_JS}\n;globalThis.__test = { S, els, openThread, act, renderThread, signedOut, threadCache, threadPanes };`, ctx);
  await flush();

  const api = /** @type {any} */ (sandbox).__test;
  wsInstance.onopen();
  expect(api.S.live).toBe(true);

  // Focus & visibilitychange while S.live === true must NOT trigger refresh().
  fetches.length = 0;
  for (const fn of winListeners.focus ?? []) fn();
  for (const fn of docListeners.visibilitychange ?? []) fn();
  await flush();
  expect(fetches).toEqual([]);

  // Open Thread A -> 1 fetch, iframe mA2 mounted, mA1 folded.
  await api.openThread("tA");
  expect(fetches).toEqual(["GET /api/threads/tA?state=1"]);
  const paneA = api.threadPanes.get("tA");
  const frameA2 = paneA.querySelector("iframe.body-frame");
  expect(frameA2).toBeTruthy();
  expect(frameA2.src).toBe("/api/messages/mA2/body");

  // Star Thread A: patches incrementally without replacing frameA2, and suppresses own WS echo.
  fetches.length = 0;
  await api.act("star");
  wsInstance.onmessage({ data: JSON.stringify({ event: "changed" }) });
  await flush();
  expect(paneA.querySelector("iframe.body-frame")).toBe(frameA2);
  expect(fetches.filter((f) => f.startsWith("GET /api/views/inbox"))).toEqual([]);

  // Unfold earlier message mA1: adds mA1 iframe while keeping mA2 iframe reference identical.
  api.S.unfolded.add("mA1");
  api.renderThread();
  const framesAfterUnfold = paneA.querySelectorAll("iframe.body-frame");
  expect(framesAfterUnfold).toHaveLength(2);
  expect(framesAfterUnfold[1]).toBe(frameA2);

  // Switch Thread A -> Thread B -> Thread A: zero re-fetch for tA, exact same mounted pane & iframe reused!
  fetches.length = 0;
  await api.openThread("tB");
  expect(fetches).toEqual(["GET /api/threads/tB?state=1"]);
  expect(paneA.hidden).toBe(true);
  fetches.length = 0;
  await api.openThread("tA");
  expect(fetches).toEqual([]);
  expect(paneA.hidden).toBe(false);
  expect(paneA.querySelectorAll("iframe.body-frame")[1]).toBe(frameA2);

  // External WS notice with a newly arrived message on tA evicts stale cache and refetches tA.
  fetches.length = 0;
  threadRows[0].message_count = 3;
  threadRows[0].last_at = 3000;
  threadDetails.tA.thread.message_count = 3;
  threadDetails.tA.thread.last_at = 3000;
  threadDetails.tA.messages.push({
    id: "mA3",
    from: { name: "Ann", email: "ann@example.com" },
    to: [{ name: "Me", email: "me@example.org" }],
    cc: [],
    date: 3000,
    text: "Third A",
    html: "<p>Third A</p>",
    attachments: [],
  });
  wsInstance.onmessage({ data: JSON.stringify({ event: "changed" }) });
  await flush();
  await flush();
  expect(fetches).toContain("GET /api/threads/tA?state=1");
  expect(api.S.open.messages).toHaveLength(3);

  // Sign-out / session expiry wipes RAM cache and removes every mounted thread pane from DOM.
  api.signedOut();
  expect(api.threadCache.size).toBe(0);
  expect(api.threadPanes.size).toBe(0);
  expect(api.els.read.querySelectorAll(".thread-pane")).toHaveLength(0);
});

/** Helper to mount app.js in a fresh fake browser tab with optional shared FakeIndexedDB and custom fetch. */
function bootAppTab(opts: {
  idb: FakeIndexedDB;
  fetch: (url: string, init?: any) => Promise<any>;
  location?: string;
  extraGlobals?: Record<string, any>;
}) {
  const body = new FakeElement("body");
  const appEl = new FakeElement("div");
  appEl.attrs.id = "app";
  body.append(appEl);
  const startUrl = new URL(opts.location ?? "https://mail.example.com/");
  const assigned: string[] = [];
  const loc = {
    href: startUrl.href,
    origin: startUrl.origin,
    pathname: startUrl.pathname,
    search: startUrl.search,
    protocol: startUrl.protocol,
    host: startUrl.host,
    assign: (next: string) => assigned.push(next),
    reload: () => {},
  };
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    send() {}
    close() {}
  }
  const winListeners: Record<string, ((e?: any) => void)[]> = {};
  const sandbox: any = {
    window: null,
    document: {
      body,
      hidden: false,
      getElementById: (id: string) => (id === "app" ? appEl : null),
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      querySelector: (sel: string) => body.querySelector(sel),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      addEventListener: () => {},
    },
    Node: FakeNode,
    Element: FakeElement,
    location: loc,
    history: {
      pushState: (_s: unknown, _t: string, next: string) => {
        const u = new URL(next, "https://mail.example.com");
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
      },
      replaceState: (_s: unknown, _t: string, next: string) => {
        const u = new URL(next, "https://mail.example.com");
        loc.href = u.href;
        loc.pathname = u.pathname;
        loc.search = u.search;
      },
    },
    navigator: {},
    indexedDB: opts.idb,
    fetch: opts.fetch,
    WebSocket: FakeWebSocket,
    CSS: { escape: (s: string) => s },
    matchMedia: () => ({ matches: false }),
    addEventListener: (type: string, fn: (e?: any) => void) => (winListeners[type] ??= []).push(fn),
    removeEventListener: (type: string, fn: (e?: any) => void) => {
      const list = winListeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    Intl,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    Boolean,
    Number,
    String,
    RegExp,
    Error,
    BigInt,
    AbortController,
    Uint8Array,
    DataView,
    TextDecoder,
    TextEncoder,
    Blob,
    ReadableStream,
    DecompressionStream,
    CompressionStream,
    confirm: () => true,
    ...(opts.extraGlobals ?? {}),
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    `${APP_JS}\n;globalThis.__test = { S, els, go, openThread, act, signOut, signedOut, togglePush, passkeysDialog, importDialog, streamMboxMessages, isMboxFromSeparator, unescapeMboxrdLine, isMailImportPath, readZipMailEntries, openZipEntryStream, streamTarMailEntries, collectDroppedEntries, threadCache, threadPanes, loadList, save, closeCompose, C: () => C };`,
    ctx,
  );
  return { api: sandbox.__test, assigned, body, winListeners };
}

test("PWA IndexedDB stale-while-revalidate hydrates cold boot/views/threads at 0ms and wipes on account switch or sign-out", async () => {
  const idb = new FakeIndexedDB();
  const rowA = {
    id: "tA",
    subject: "Cached A",
    folder: "inbox",
    snippet: "Hello A",
    from: { name: "Ann", email: "ann@example.com" },
    to_address: "me@example.org",
    message_count: 1,
    unread: false,
    has_attachments: false,
    last_at: 2000,
    starred: false,
    labels: [],
  };
  const rowB = {
    id: "tB",
    subject: "Stale B",
    folder: "inbox",
    snippet: "Old B",
    from: { name: "Bo", email: "bo@example.com" },
    to_address: "me@example.org",
    message_count: 1,
    unread: false,
    has_attachments: false,
    last_at: 1000,
    starred: false,
    labels: [],
  };
  const detailA = {
    thread: { ...rowA },
    state: { reply_later: false, set_aside: false, snoozed_until: null },
    messages: [{ id: "mA1", from: rowA.from, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 2000, text: "Body A", html: "<p>Body A</p>", attachments: [] }],
  };
  const detailBOld = {
    thread: { ...rowB },
    state: { reply_later: false, set_aside: false, snoozed_until: null },
    messages: [{ id: "mB1", from: rowB.from, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 1000, text: "Old B", html: "<p>Old B</p>", attachments: [] }],
  };
  const detailBNew = {
    thread: { ...rowB, message_count: 2, last_at: 2500 },
    state: { reply_later: false, set_aside: false, snoozed_until: null },
    messages: [
      ...detailBOld.messages,
      { id: "mB2", from: rowB.from, to: [{ name: "Me", email: "me@example.org" }], cc: [], date: 2500, text: "New B", html: "<p>New B</p>", attachments: [] },
    ],
  };

  // Seed IndexedDB as if from a previous browser session for "owner".
  idb.stores.set("meta", {
    keyPath: "key",
    indexes: new Map(),
    rows: new Map([
      ["boot", { key: "boot", account: "owner", identities: [{ name: "Me", email: "me@example.org" }], counts: { inbox_unread: 0 }, labels: [], updatedAt: 1000 }],
    ]),
  });
  idb.stores.set("views", {
    keyPath: "key",
    indexes: new Map(),
    rows: new Map([["inbox", { key: "inbox", items: [rowA, rowB], hasMore: false, updatedAt: 1000 }]]),
  });
  idb.stores.set("threads", {
    keyPath: "id",
    indexes: new Map([["by_access", "accessedAt"]]),
    rows: new Map([
      ["tA", { id: "tA", data: detailA, size: 300, accessedAt: 1001 }],
      ["tB", { id: "tB", data: detailBOld, size: 300, accessedAt: 1000 }],
    ]),
  });
  idb.stores.set("bodies", {
    keyPath: "key",
    indexes: new Map([["by_access", "accessedAt"]]),
    rows: new Map([["mA1:0", { key: "mA1:0", html: "<p>Body A</p>", csp: "default-src 'none'; sandbox", size: 13, accessedAt: 1001 }]]),
  });

  // Hold /api/web/boot pending while verifying 0ms IndexedDB hydration!
  let resolveBoot!: (v: any) => void;
  const bootGate = new Promise((r) => (resolveBoot = r));
  let resolveThreadB!: (v: any) => void;
  const threadBGate = new Promise((r) => (resolveThreadB = r));
  const fetches: string[] = [];
  const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });

  const tab1 = bootAppTab({
    idb,
    fetch: async (url, init = {}) => {
      fetches.push(`${init.method ?? "GET"} ${url}`);
      if (url.startsWith("/api/web/boot")) return bootGate;
      if (url === "/api/threads/tB?state=1") return threadBGate;
      return respond({ ok: true });
    },
  });
  await flush();

  // Before /api/web/boot resolves, cold start already painted sidebar + inbox from IndexedDB!
  expect(tab1.api.S.me).toBe("owner");
  expect(tab1.api.S.loading).toBe(false);
  expect(tab1.api.S.threads.map((t: any) => t.id)).toEqual(["tA", "tB"]);
  expect(tab1.api.els.rows.querySelectorAll(".row")).toHaveLength(2);

  // Opening fresh cached thread tA renders from IndexedDB with ZERO network fetch!
  await tab1.api.openThread("tA");
  expect(tab1.api.S.open.thread.id).toBe("tA");
  expect(fetches.filter((f) => f.includes("/api/threads/tA"))).toEqual([]);

  // Resolve live boot where tB now has a newer message (message_count: 2).
  resolveBoot(
    respond({
      user: { name: "owner" },
      identities: [{ name: "Me", email: "me@example.org" }],
      counts: { inbox_unread: 1 },
      labels: [],
      threads: [rowA, { ...rowB, message_count: 2, last_at: 2500 }],
    }),
  );
  await flush();
  await flush();

  // Opening stale tB paints cached 1-message body IMMEDIATELY (no "Loading…") and revalidates in background.
  const openBP = tab1.api.openThread("tB");
  await flush();
  expect(tab1.api.S.open.thread.id).toBe("tB");
  expect(tab1.api.S.open.messages).toHaveLength(1);
  expect(tab1.api.els.placeholder?.hidden).toBe(true);
  resolveThreadB(respond(structuredClone(detailBNew)));
  await openBP;
  expect(tab1.api.S.open.messages).toHaveLength(2);
  expect(fetches).toContain("GET /api/threads/tB?state=1");

  // Account switch in a new tab ("sara" signs in on the same browser) wipes all of "owner"'s IndexedDB stores!
  const tab2 = bootAppTab({
    idb,
    fetch: async (url) => {
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "sara" },
          identities: [{ name: "Sara", email: "sara@example.net" }],
          counts: { inbox_unread: 0 },
          labels: [],
          threads: [],
        });
      }
      return respond({ ok: true });
    },
  });
  await flush();
  await flush();
  expect(tab2.api.S.me).toBe("sara");
  expect(idb.stores.get("meta")!.rows.get("boot").account).toBe("sara");
  expect(idb.stores.get("threads")!.rows.size).toBe(0);
  expect(idb.stores.get("bodies")!.rows.size).toBe(0);

  // Explicit signOut() wipes all IndexedDB stores, RAM cache, and DOM panes before redirecting.
  await tab2.api.signOut();
  expect(idb.stores.get("meta")!.rows.size).toBe(0);
  expect(idb.stores.get("views")!.rows.size).toBe(0);
  expect(idb.stores.get("threads")!.rows.size).toBe(0);
  expect(idb.stores.get("bodies")!.rows.size).toBe(0);
  expect(tab2.assigned).toEqual(["/"]);
});

test("sw.js caches sanitized /api/messages/:id/body with exact CSP, separates images=1, passes through other API calls, and wipes on 401", async () => {
  const idb = new FakeIndexedDB();
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const networkCalls: string[] = [];
  const cspBlocked =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox";
  const cspRemote =
    "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox";

  const fakeFetch = async (req: Request) => {
    const u = new URL(req.url);
    networkCalls.push(u.pathname + u.search);
    if (u.pathname === "/api/messages/m1/body") {
      const remote = u.searchParams.get("images") === "1";
      return new Response(remote ? "<p>Remote OK</p>" : "<p>Blocked</p>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": remote ? cspRemote : cspBlocked,
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "private, no-store",
        },
      });
    }
    if (u.pathname === "/api/messages/m401/body") {
      return new Response("unauthorized", { status: 401 });
    }
    return new Response("ok", { status: 200 });
  };

  const sandbox: any = {
    self: null,
    location: { origin: "https://mail.example.com" },
    indexedDB: idb,
    fetch: fakeFetch,
    caches: {
      open: async () => ({ addAll: async () => {}, match: async () => null, put: async () => {} }),
      keys: async () => [],
      delete: async () => true,
      match: async () => null,
    },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] ??= []).push(fn),
    Response,
    Request,
    URL,
    Promise,
    Date,
    Math,
    RegExp,
    Error,
  };
  sandbox.self = sandbox;
  vm.runInContext(SW_JS, vm.createContext(sandbox));

  const dispatchFetch = async (url: string, method = "GET") => {
    let responded: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    const ev = {
      request: new Request(url, { method }),
      respondWith: (p: Promise<Response>) => (responded = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    };
    for (const fn of listeners.fetch ?? []) fn(ev);
    const res = responded ? await responded : null;
    await Promise.all(waits);
    return res;
  };

  // Non-body /api/*, /auth/*, and /invite/* requests pass straight through untouched.
  expect(await dispatchFetch("https://mail.example.com/api/threads")).toBeNull();
  expect(await dispatchFetch("https://mail.example.com/auth/logout", "POST")).toBeNull();
  expect(await dispatchFetch("https://mail.example.com/invite/inv_0123456789abcdef")).toBeNull();

  // First load of m1 body hits network and caches HTML + exact Worker CSP in IndexedDB.
  const first = (await dispatchFetch("https://mail.example.com/api/messages/m1/body"))!;
  expect(first.status).toBe(200);
  expect(await first.text()).toBe("<p>Blocked</p>");
  expect(first.headers.get("content-security-policy")).toBe(cspBlocked);
  expect(networkCalls).toEqual(["/api/messages/m1/body"]);

  // Second load of m1 body hits IndexedDB with ZERO network fetch and identical security headers!
  const second = (await dispatchFetch("https://mail.example.com/api/messages/m1/body"))!;
  expect(second.status).toBe(200);
  expect(await second.text()).toBe("<p>Blocked</p>");
  expect(second.headers.get("content-security-policy")).toBe(cspBlocked);
  expect(second.headers.get("cache-control")).toBe("private, no-store");
  expect(second.headers.get("x-content-type-options")).toBe("nosniff");
  expect(second.headers.get("referrer-policy")).toBe("no-referrer");
  expect(networkCalls).toEqual(["/api/messages/m1/body"]);

  // images=1 uses a separate cache key and preserves remote-images CSP.
  const remoteRes = (await dispatchFetch("https://mail.example.com/api/messages/m1/body?images=1"))!;
  expect(await remoteRes.text()).toBe("<p>Remote OK</p>");
  expect(remoteRes.headers.get("content-security-policy")).toBe(cspRemote);
  expect(networkCalls).toEqual(["/api/messages/m1/body", "/api/messages/m1/body?images=1"]);

  // A 401 wipes ALL 4 IndexedDB stores immediately.
  idb.stores.get("meta")!.rows.set("boot", { key: "boot", account: "owner" });
  const expired = (await dispatchFetch("https://mail.example.com/api/messages/m401/body"))!;
  expect(expired.status).toBe(401);
  expect(idb.stores.get("bodies")!.rows.size).toBe(0);
  expect(idb.stores.get("meta")!.rows.size).toBe(0);
});

test("the web client lists drafts a page at a time from their summaries, and opens one by fetching it whole", async () => {
  // 130 drafts saved in one millisecond, listed as the worker lists them: newest first, then by ID.
  const ids = Array.from({ length: 130 }, (_, i) => `d_${String(129 - i).padStart(3, "0")}`);
  const row = (id: string) => ({ id, from: "", to: [{ name: "Ann", email: "ann@example.com" }], cc: [], bcc: [], subject: `Subject ${id}`, snippet: `Start of ${id}`, attachment_count: id === "d_129" ? 2 : 0, reply_to_message_id: null, thread_id: null, updated_at: 1000 });
  const page = (url: string) => {
    const q = new URL(url, "https://mail.example.com").searchParams;
    const from = q.get("cursor") ? ids.indexOf((q.get("cursor") as string).split(".")[1]) + 1 : 0;
    const to = from + Math.min(Number(q.get("limit") ?? 50), 200);
    return { drafts: ids.slice(from, to).map(row), ...(to < ids.length ? { next_cursor: `1000.${ids[to - 1]}` } : {}) };
  };
  const fetches: string[] = [];
  const idb = new FakeIndexedDB();
  const tab = bootAppTab({
    idb,
    location: "https://mail.example.com/drafts",
    fetch: async (url, init = {}) => {
      fetches.push(`${init.method ?? "GET"} ${url}`);
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) return respond({ user: { name: "owner" }, identities: [], counts: { drafts: ids.length }, labels: [], view: "drafts", ...page("/api/drafts") });
      if (url.startsWith("/api/drafts?")) return respond(page(url));
      if (url.startsWith("/api/drafts/")) {
        const { snippet, attachment_count, ...head } = row(url.slice("/api/drafts/".length));
        return respond({ draft: { ...head, text: `${snippet}, and all the rest of it.`, attachments: [] } });
      }
      return respond({ counts: {}, labels: [] });
    },
  });
  await flush();
  const listed = () => tab.api.els.rows.querySelectorAll(".row").map((r: FakeElement) => r.querySelector(".subj")?.textContent.replace("Subject ", ""));
  const more = () => tab.api.els.rows.querySelector(".more");
  expect(listed()).toEqual(ids.slice(0, 50));
  expect(tab.api.els.head.querySelector("p").textContent).toBe("130 drafts");
  const top = tab.api.els.rows.querySelector(".row");
  expect(top.querySelector(".snip").textContent).toBe("Start of d_129");
  expect(top.querySelector(".when").querySelector("svg")).toBeTruthy();
  // The list kept in the browser for the next start holds no draft's text.
  expect(JSON.stringify([...(idb.stores.get("views")?.rows.values() ?? [])])).not.toContain("all the rest");

  for (const shown of [100, 130]) {
    more().listeners.click[0]({});
    await flush();
    expect(listed()).toEqual(ids.slice(0, shown));
  }
  expect(more()).toBeNull();

  // A draft is fetched whole when it is opened, from the last page too.
  fetches.length = 0;
  tab.api.els.rows.querySelectorAll(".row")[129].listeners.click[0]({});
  await flush();
  expect(fetches).toEqual(["GET /api/drafts/d_000"]);
  expect(tab.api.C().text).toBe("Start of d_000, and all the rest of it.");

  // Read again, as after one is closed, the list keeps the pages that were on show.
  await tab.api.loadList();
  expect(listed()).toEqual(ids);
  expect(more()).toBeNull();
});

test("opening a thread renders waiting drafts inline like Gmail, and Edit/Discard keep the thread in sync", async () => {
  const idb = new FakeIndexedDB();
  let draft: any = {
    id: "d_reply",
    from: "info@lokahsamastah.com",
    to: [{ name: "Eric Levy", email: "eric@tsi.sg" }],
    cc: [],
    bcc: [],
    subject: "Re: Visuals",
    text: "Attached the four visuals.\n\nOn Sun, Eric wrote:\n> Can you send visuals?",
    reply_to_message_id: "m_1",
    thread_id: "t_1",
    attachments: [{ id: "da_1", filename: "Concept.jpg", mime_type: "image/jpeg", size: 24_000, inline: false }],
    updated_at: 2000,
  };
  const summary = () => ({
    id: "t_1",
    subject: "Visuals",
    folder: "inbox",
    snippet: "Can you send visuals?",
    from: { name: "Eric Levy", email: "eric@tsi.sg" },
    to_address: "info@lokahsamastah.com",
    message_count: 1,
    unread: false,
    has_attachments: false,
    last_at: 1000,
    starred: false,
    has_draft: Boolean(draft),
    labels: [],
  });
  const detail = () => ({
    thread: summary(),
    messages: [
      {
        id: "m_1",
        thread_id: "t_1",
        outgoing: false,
        from: { name: "Eric Levy", email: "eric@tsi.sg" },
        to: [{ name: "", email: "info@lokahsamastah.com" }],
        cc: [],
        reply_to: [],
        subject: "Visuals",
        date: 1000,
        text: "Can you send visuals?",
        html: null,
        attachments: [],
      },
    ],
    drafts: draft ? [draft] : [],
    state: { reply_later: false, set_aside: false, snoozed_until: null },
  });
  const fetches: string[] = [];
  const tab = bootAppTab({
    idb,
    fetch: async (url, init = {}) => {
      const method = init.method ?? "GET";
      fetches.push(`${method} ${url}`);
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "owner" },
          identities: [{ name: "Lokah", email: "info@lokahsamastah.com" }],
          counts: { inbox_unread: 0, drafts: draft ? 1 : 0 },
          labels: [],
          view: "inbox",
          threads: [summary()],
        });
      }
      if (url.startsWith("/api/threads/t_1")) return respond(detail());
      if (url === "/api/drafts/d_reply" && method === "GET") return respond({ draft });
      if (url === "/api/drafts/d_reply" && method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}"));
        draft = { ...draft, text: body.text ?? draft.text, updated_at: 3000 };
        return respond({ ok: true, draft });
      }
      if (url === "/api/drafts/d_reply" && method === "DELETE") {
        draft = null;
        return respond({ ok: true });
      }
      if (url === "/api/views/counts") return respond({ counts: { inbox_unread: 0, drafts: draft ? 1 : 0 }, labels: [] });
      if (url.startsWith("/api/drafts?")) {
        return respond({
          drafts: draft
            ? [{ ...draft, snippet: "Minimalist reply.", attachment_count: draft.attachments.length }]
            : [],
        });
      }
      if (url.startsWith("/api/views/inbox")) return respond({ view: "inbox", threads: [summary()] });
      return respond({});
    },
  });
  await flush();

  // Open the thread: draft card appears right below the messages with badge, body, quoted block, attachment, and actions.
  await tab.api.openThread("t_1");
  await flush();
  const pane = tab.api.els.read.querySelector('.thread-pane[data-thread-id="t_1"]');
  const card = pane.querySelector(".draft-card");
  expect(card).toBeTruthy();
  expect(card.querySelector(".draft-badge").textContent).toBe("Draft");
  expect(card.querySelector(".plain").textContent).toContain("Attached the four visuals.");
  expect(card.querySelector("details.quoted")).toBeTruthy();
  expect(card.querySelector(".atts").querySelector(".fname").textContent).toBe("Concept.jpg");

  // Clicking Edit opens the draft in compose; saving updates the inline draft card immediately.
  card.querySelector(".draft-btn").listeners.click[0]({});
  await flush();
  const c = tab.api.C();
  expect(c?.id).toBe("d_reply");
  c.text = "Minimalist reply.\n\nOn Sun, Eric wrote:\n> Can you send visuals?";
  c.dirty = true;
  await tab.api.save(c);
  await flush();
  expect(pane.querySelector(".draft-card").querySelector(".plain").textContent).toContain("Minimalist reply.");

  // Switching to Drafts shows the count subtitle, marks reply drafts, and clicking one opens its parent thread too.
  tab.api.S.open = null;
  tab.api.go("drafts");
  await flush();
  expect(tab.api.els.head.querySelector("p").textContent).toBe("1 draft");
  const draftRow = tab.api.els.rows.querySelector(".row");
  expect(draftRow.querySelector(".tag").textContent).toBe("Reply");
  draftRow.listeners.click[0]({});
  await flush();
  expect(tab.api.S.open?.thread.id).toBe("t_1");
  expect(tab.api.C()?.id).toBe("d_reply");
  tab.api.go("inbox");
  await flush();
  await tab.api.openThread("t_1");
  await flush();

  // Clicking Discard deletes the draft and removes the inline draft card + list Draft mark.
  const reopened = tab.api.els.read.querySelector('.thread-pane[data-thread-id="t_1"]');
  reopened.querySelector(".draft-card").querySelector(".draft-discard").listeners.click[0]({});
  await flush();
  expect(reopened.querySelector(".draft-card")).toBeNull();
  expect(tab.api.S.threads[0].has_draft).toBe(false);
  expect(fetches).toContain("DELETE /api/drafts/d_reply");
});

test("sw.js handles push notifications and notificationclick (focus existing app window or open /?thread=)", async () => {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const notifications: { title: string; opts: any }[] = [];
  const opened: string[] = [];
  const posted: any[] = [];
  let focused = 0;
  let windowClients: any[] = [];

  const sandbox: any = {
    self: null,
    location: { origin: "https://mail.example.com" },
    registration: {
      showNotification: async (title: string, opts: any) => {
        notifications.push({ title, opts });
      },
    },
    clients: {
      matchAll: async () => windowClients,
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] ??= []).push(fn),
    URL,
    Promise,
    Date,
    Math,
    RegExp,
    Error,
  };
  sandbox.self = sandbox;
  vm.runInContext(SW_JS, vm.createContext(sandbox));

  // Push event shows notification with sender, subject, tag, and thread_id.
  const waits: Promise<unknown>[] = [];
  for (const fn of listeners.push ?? []) {
    fn({
      data: { json: () => ({ thread_id: "t_99", sender: "Maya Chen", subject: "Lunch?" }) },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
  }
  await Promise.all(waits);
  expect(notifications).toEqual([
    {
      title: "Maya Chen",
      opts: { body: "Lunch?", icon: "/icon.svg", badge: "/icon.svg", tag: "t_99", data: { thread_id: "t_99" } },
    },
  ]);

  // Empty sender falls back to "Cloudmail".
  notifications.length = 0;
  waits.length = 0;
  for (const fn of listeners.push ?? []) {
    fn({
      data: { json: () => ({ thread_id: "t_100", sender: "", subject: "Hello" }) },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
  }
  await Promise.all(waits);
  expect(notifications[0].title).toBe("Cloudmail");

  // notificationclick with no app window (only an /invite/ window) opens /?thread=t_99.
  let closed = 0;
  windowClients = [{ url: "https://mail.example.com/invite/inv_abc", focus: async () => void focused++ }];
  waits.length = 0;
  for (const fn of listeners.notificationclick ?? []) {
    fn({
      notification: { data: { thread_id: "t_99" }, close: () => void closed++ },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
  }
  await Promise.all(waits);
  expect(closed).toBe(1);
  expect(opened).toEqual(["/?thread=t_99"]);
  expect(focused).toBe(0);

  // notificationclick with an open Cloudmail window focuses it and posts open-thread message.
  windowClients = [
    {
      url: "https://mail.example.com/",
      postMessage: (msg: any) => posted.push(msg),
      focus: async () => void focused++,
    },
  ];
  waits.length = 0;
  for (const fn of listeners.notificationclick ?? []) {
    fn({
      notification: { data: { thread_id: "t_99" }, close: () => void closed++ },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
  }
  await Promise.all(waits);
  expect(focused).toBe(1);
  expect(posted).toEqual([{ type: "open-thread", thread_id: "t_99" }]);
});

test("PWA opens /?thread= deep link, renders .ics invite card with RSVP, and shows collab bar only on shared mailbox threads", async () => {
  const idb = new FakeIndexedDB();
  const sharedRow = {
    id: "t_shared",
    subject: "Design Review",
    folder: "inbox",
    snippet: "See invite",
    from: { name: "Maya", email: "maya@chen.example" },
    to_address: "support@example.org",
    message_count: 1,
    unread: false,
    has_attachments: true,
    last_at: 2000,
    starred: false,
    labels: [],
  };
  const personalRow = { ...sharedRow, id: "t_personal", subject: "Personal", to_address: "me@example.org", has_attachments: false };
  const fetches: string[] = [];
  const rsvpCalls: string[] = [];

  const tab = bootAppTab({
    idb,
    location: "https://mail.example.com/?thread=t_shared",
    fetch: async (url, init = {}) => {
      const method = init.method ?? "GET";
      fetches.push(`${method} ${url}`);
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "owner" },
          identities: [
            { name: "Me", email: "me@example.org" },
            { name: "Support", email: "support@example.org" },
          ],
          shared_mailboxes: ["support@example.org"],
          counts: { inbox_unread: 0 },
          labels: [],
          view: "inbox",
          threads: [sharedRow, personalRow],
        });
      }
      if (url === "/api/threads/t_shared?state=1") {
        return respond({
          thread: sharedRow,
          state: { reply_later: false, set_aside: false, snoozed_until: null },
          messages: [
            {
              id: "m_cal",
              from: { name: "Maya", email: "maya@chen.example" },
              to: [{ name: "Support", email: "support@example.org" }],
              cc: [],
              date: 2000,
              text: "See invite",
              html: null,
              attachments: [{ id: "att_ics", filename: "invite.ics", mime_type: "text/calendar", size: 320, inline: false }],
            },
          ],
          drafts: [],
        });
      }
      if (url === "/api/threads/t_personal?state=1") {
        return respond({
          thread: personalRow,
          state: { reply_later: false, set_aside: false, snoozed_until: null },
          messages: [
            {
              id: "m_p",
              from: { name: "Maya", email: "maya@chen.example" },
              to: [{ name: "Me", email: "me@example.org" }],
              cc: [],
              date: 2000,
              text: "Hey",
              html: null,
              attachments: [],
            },
          ],
          drafts: [],
        });
      }
      if (url === "/api/messages/m_cal/invite") {
        return respond({
          invite: {
            uid: "evt-1",
            method: "REQUEST",
            summary: "Design Review",
            start: "2026-05-12T15:00:00Z",
            end: "2026-05-12T16:00:00Z",
            tzid: null,
            all_day: false,
            location: "Room 4",
            organizer: { name: "Maya", email: "maya@chen.example" },
            attendees: [{ name: "Support", email: "support@example.org", partstat: "NEEDS-ACTION", role: "REQ-PARTICIPANT" }],
            status: "CONFIRMED",
          },
          attachment_id: "att_ics",
          filename: "invite.ics",
        });
      }
      if (url === "/api/messages/m_cal/rsvp" && method === "POST") {
        rsvpCalls.push(String(init.body));
        return respond({ ok: true, status: "accepted" });
      }
      if (url === "/api/threads/t_shared/collab") {
        return respond({
          shared: true,
          mailbox: "support@example.org",
          members: ["owner", "sam"],
          assignee: null,
          notes: [{ id: "n_1", author: "sam", body: "Check invoice first", created_at: 1900, mine: false }],
          drafting: [{ user: "sam", updated_at: 2000 }],
        });
      }
      return respond({ ok: true });
    },
  });
  await flush();
  await flush();

  // Deep-link ?thread=t_shared opened automatically with collab bar, drafting warning, and .ics invite card.
  expect(tab.api.S.open?.thread.id).toBe("t_shared");
  const sharedPane = tab.api.els.read.querySelector('.thread-pane[data-thread-id="t_shared"]');
  expect(sharedPane.querySelector(".collab-drafting")?.textContent).toBe("sam is drafting a reply");
  expect(sharedPane.querySelector(".collab-notes-btn")?.textContent).toContain("Notes (1)");
  const inviteCard = sharedPane.querySelector(".invite-card");
  expect(inviteCard).toBeTruthy();
  expect(inviteCard.querySelector(".invite-title")?.textContent).toBe("Design Review");

  // Clicking Accept triggers POST /api/messages/m_cal/rsvp.
  const acceptBtn = inviteCard.querySelector(".rsvp-btn");
  acceptBtn.listeners.click[0]({});
  await flush();
  expect(rsvpCalls).toEqual([JSON.stringify({ status: "accepted" })]);

  // Switching to personal thread makes ZERO /collab or /invite fetches and renders no collab bar!
  fetches.length = 0;
  await tab.api.openThread("t_personal");
  await flush();
  expect(fetches).toEqual(["GET /api/threads/t_personal?state=1"]);
  const personalPane = tab.api.els.read.querySelector('.thread-pane[data-thread-id="t_personal"]');
  expect(personalPane.querySelector(".collab")).toBeNull();
});

test("signOut and togglePush never hang when no Service Worker is registered, and signedOut clears open scrim modals", async () => {
  const idb = new FakeIndexedDB();
  const fetches: string[] = [];
  const never = new Promise(() => {});
  const tab = bootAppTab({
    idb,
    fetch: async (url, init = {}) => {
      fetches.push(`${init.method ?? "GET"} ${url}`);
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "owner" },
          identities: [{ name: "Me", email: "me@example.org" }],
          shared_mailboxes: [],
          counts: { inbox_unread: 0 },
          labels: [],
          view: "inbox",
          threads: [],
        });
      }
      if (url === "/api/web/passkeys") return respond({ passkeys: [] });
      return respond({ ok: true });
    },
    extraGlobals: {
      PushManager: function PushManager() {},
      Notification: { permission: "default", requestPermission: async () => "denied" },
      navigator: {
        serviceWorker: {
          ready: never,
          getRegistration: async () => undefined,
          register: async () => {
            throw new Error("SW blocked in private browsing");
          },
          addEventListener: () => {},
        },
      },
    },
  });
  await flush();

  // togglePush fails cleanly into catch and resets S.pushBusy (never hangs on .ready).
  await tab.api.togglePush();
  expect(tab.api.S.pushBusy).toBe(false);
  expect(tab.api.S.pushOn).toBe(false);

  // Opening Passkeys modal then expiring session closes the .scrim modal so the sign-in banner is unobstructed.
  tab.api.passkeysDialog();
  await flush();
  expect(tab.body.querySelector(".scrim")).toBeTruthy();
  tab.api.signedOut();
  expect(tab.body.querySelector(".scrim")).toBeNull();
  expect(tab.body.querySelector(".banner")).toBeTruthy();

  // signOut resolves immediately even when serviceWorker.ready never settles.
  fetches.length = 0;
  await tab.api.signOut();
  expect(fetches).toContain("POST /auth/logout");
  expect(tab.assigned).toEqual(["/"]);
});

test("PWA streaming .mbox splitter handles chunk boundaries, CRLF/LF, mboxrd >From unescaping, oversized cap, and Import modal uploads", async () => {
  const idb = new FakeIndexedDB();
  const importedPayloads: { url: string; ct: string; csrf: string; body: string }[] = [];
  const statuses = ["imported", "duplicate", "skipped"];
  let call = 0;
  const tab = bootAppTab({
    idb,
    fetch: async (url, init = {}) => {
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "owner" },
          identities: [{ name: "Me", email: "me@example.org" }],
          shared_mailboxes: [],
          counts: { inbox_unread: 0 },
          labels: [],
          view: "inbox",
          threads: [],
        });
      }
      if (url.startsWith("/api/import")) {
        const bytes = init.body as Uint8Array;
        importedPayloads.push({
          url,
          ct: init.headers?.["content-type"] ?? "",
          csrf: init.headers?.["x-cloudmail"] ?? "",
          body: new TextDecoder().decode(bytes),
        });
        return respond({ ok: true, status: statuses[call++] ?? "imported", thread_id: `t_${call}` });
      }
      if (url === "/api/views") return respond({ counts: { inbox_unread: 1 } });
      if (url === "/api/labels") return respond({ labels: [] });
      if (url.startsWith("/api/views/inbox")) return respond({ threads: [] });
      return respond({ ok: true });
    },
  });
  for (let i = 0; i < 4; i++) await flush();

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // Separator detection & mboxrd unescaping unit checks.
  expect(tab.api.isMboxFromSeparator(enc.encode("From 1789@xxx Mon Jan 01 12:34:56 +0000 2024\r\n"))).toBe(true);
  expect(tab.api.isMboxFromSeparator(enc.encode("From a@b.com 2024-01-01T00:00:00Z\n"))).toBe(true);
  expect(tab.api.isMboxFromSeparator(enc.encode("From the desk of Alice\n"))).toBe(false);
  expect(dec.decode(tab.api.unescapeMboxrdLine(enc.encode(">From prose\n")))).toBe("From prose\n");
  expect(dec.decode(tab.api.unescapeMboxrdLine(enc.encode(">>From nested\r\n")))).toBe(">From nested\r\n");
  expect(dec.decode(tab.api.unescapeMboxrdLine(enc.encode("> quoted reply\n")))).toBe("> quoted reply\n");

  // Stream a 3-message mbox (with BOM, CRLF & LF, mboxrd >From / >>From, prose From, and an oversized middle message)
  // using tiny 17-byte slices to stress chunk boundaries.
  const mboxText =
    "\uFEFFFrom 1@xxx Mon Jan 01 10:00:00 +0000 2024\r\n" +
    "From: Ann <ann@a.example>\r\n" +
    "Subject: First\r\n" +
    "\r\n" +
    ">From the top\r\n" +
    ">>From nested\r\n" +
    "From prose inside body\r\n" +
    "\r\n" +
    "From 2@xxx Tue Jan 02 10:00:00 +0000 2024\n" +
    "From: Big <big@b.example>\n" +
    "Subject: Huge\n" +
    "\n" +
    "X".repeat(300) +
    "\n\n" +
    "From 3@xxx Wed Jan 03 10:00:00 +0000 2024\n" +
    "From: Bo <bo@b.example>\n" +
    "Subject: Third\n" +
    "\n" +
    "Done.\n";
  const blob = new Blob([mboxText]);
  const items: { index: number; text?: string; tooLarge?: boolean }[] = [];
  await tab.api.streamMboxMessages(
    blob,
    async (item: any) => {
      items.push(item.tooLarge ? { index: item.index, tooLarge: true } : { index: item.index, text: dec.decode(item.bytes) });
    },
    { chunkBytes: 17, maxBytes: 250 },
  );
  expect(items).toHaveLength(3);
  expect(items[0].text).toContain("From the top\r\n>From nested\r\nFrom prose inside body\r\n");
  expect(items[0].text).not.toContain(">>From nested");
  expect(items[1]).toEqual({ index: 2, tooLarge: true });
  expect(items[2].text).toContain("Subject: Third\n\nDone.\n");

  // Exercise Import modal end-to-end: empty-inbox discovery opens modal, auto-starts on file selection,
  // streams .mbox + .eml, tracks progress + beforeunload guard, and renders human completion summary.
  const emptyImportBtn = tab.api.els.rows.querySelector(".empty-import");
  expect(emptyImportBtn).toBeTruthy();
  expect(emptyImportBtn.textContent).toContain("Import from Gmail");
  emptyImportBtn.click();

  const dialog = tab.body.querySelector(".import-dialog");
  expect(dialog).toBeTruthy();
  const gmailLink = dialog.querySelector("a.imp-gmail");
  expect(gmailLink?.attrs.href).toBe("https://takeout.google.com/settings/takeout/custom/gmail");
  const fileInput = dialog.querySelector("input");
  expect(fileInput.attrs.accept).toContain(".zip");
  expect(fileInput.attrs.accept).toContain(".tgz");
  const mboxFile = Object.assign(
    new Blob([
      "From 1@xxx Mon Jan 01 10:00:00 +0000 2024\nFrom: a@a.example\nSubject: One\n\n>From hi\n\n" +
        "From 2@xxx Tue Jan 02 10:00:00 +0000 2024\nFrom: b@b.example\nSubject: Two\n\nSecond\n",
    ]),
    { name: "Mail.mbox" },
  );
  const emlFile = Object.assign(new Blob(["From: c@c.example\r\nSubject: Three\r\n\r\nThird\r\n"]), { name: "single.eml" });
  // Options is closed by default, so picking files auto-starts without an extra click.
  fileInput.listeners.change[0]({ target: { files: [mboxFile, emlFile], value: "Mail.mbox" } });
  for (let i = 0; i < 12; i++) await flush();

  expect(importedPayloads).toHaveLength(3);
  for (const p of importedPayloads) {
    expect(p.url).toBe("/api/import?folder=auto");
    expect(p.ct).toBe("message/rfc822");
    expect(p.csrf).toBe("web");
  }
  expect(importedPayloads[0].body).toContain("\nFrom hi\n");
  expect(dialog.querySelector(".imp-status")?.textContent).toBe("Imported 1 email");
  expect(dialog.querySelector(".imp-summary")?.textContent).toBe("1 duplicate skipped · 1 spam/trash skipped");
  expect(dialog.querySelector(".imp-errors")?.hidden).toBe(true);
  expect(tab.winListeners.beforeunload ?? []).toHaveLength(0);
});

/** Builds a spec-compliant ZIP archive (stored method 0, deflate method 8, or custom method, with optional ZIP64). */
async function buildTestZip(
  entries: { name: string; data: Uint8Array; method?: number }[],
  opts: { zip64?: boolean } = {},
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const method = entry.method ?? 0;
    let comp = entry.data;
    if (method === 8) {
      const cs = new CompressionStream("deflate-raw");
      comp = new Uint8Array(await new Response(new Blob([entry.data]).stream().pipeThrough(cs)).arrayBuffer());
    }
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, opts.zip64 ? 45 : 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    parts.push(lfh, comp);

    const extra = opts.zip64 ? new Uint8Array(28) : new Uint8Array(0);
    if (opts.zip64) {
      const ev = new DataView(extra.buffer);
      ev.setUint16(0, 0x0001, true);
      ev.setUint16(2, 24, true);
      ev.setBigUint64(4, BigInt(entry.data.length), true);
      ev.setBigUint64(12, BigInt(comp.length), true);
      ev.setBigUint64(20, BigInt(offset), true);
    }
    const cd = new Uint8Array(46 + nameBytes.length + extra.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, opts.zip64 ? 45 : 20, true);
    cv.setUint16(6, opts.zip64 ? 45 : 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, opts.zip64 ? 0xffffffff : comp.length, true);
    cv.setUint32(24, opts.zip64 ? 0xffffffff : entry.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, extra.length, true);
    cv.setUint32(42, opts.zip64 ? 0xffffffff : offset, true);
    cd.set(nameBytes, 46);
    cd.set(extra, 46 + nameBytes.length);
    cdParts.push(cd);

    offset += lfh.length + comp.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, b) => s + b.length, 0);
  parts.push(...cdParts);
  offset += cdSize;

  if (opts.zip64) {
    const z64Offset = offset;
    const z64 = new Uint8Array(56);
    const zv = new DataView(z64.buffer);
    zv.setUint32(0, 0x06064b50, true);
    zv.setBigUint64(4, 44n, true);
    zv.setUint16(12, 45, true);
    zv.setUint16(14, 45, true);
    zv.setBigUint64(24, BigInt(entries.length), true);
    zv.setBigUint64(32, BigInt(entries.length), true);
    zv.setBigUint64(40, BigInt(cdSize), true);
    zv.setBigUint64(48, BigInt(cdOffset), true);
    const loc = new Uint8Array(20);
    const ldv = new DataView(loc.buffer);
    ldv.setUint32(0, 0x07064b50, true);
    ldv.setBigUint64(8, BigInt(z64Offset), true);
    ldv.setUint32(16, 1, true);
    parts.push(z64, loc);
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, opts.zip64 ? 0xffff : entries.length, true);
  ev.setUint16(10, opts.zip64 ? 0xffff : entries.length, true);
  ev.setUint32(12, opts.zip64 ? 0xffffffff : cdSize, true);
  ev.setUint32(16, opts.zip64 ? 0xffffffff : cdOffset, true);
  parts.push(eocd);

  const total = parts.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** Builds a gzipped USTAR/PAX `.tgz` archive for streaming tar import tests. */
async function buildTestTgz(entries: { name: string; data: Uint8Array; paxPath?: string }[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const blocks: Uint8Array[] = [];

  const pushHeader = (name: string, size: number, type: number) => {
    const hdr = new Uint8Array(512);
    hdr.set(enc.encode(name).subarray(0, 100), 0);
    hdr.set(enc.encode("0000644\0"), 100);
    hdr.set(enc.encode("0000000\0"), 108);
    hdr.set(enc.encode("0000000\0"), 116);
    hdr.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
    hdr.set(enc.encode("00000000000\0"), 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = type;
    hdr.set(enc.encode("ustar\0"), 257);
    hdr.set(enc.encode("00"), 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    blocks.push(hdr);
  };
  const pushData = (data: Uint8Array) => {
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) blocks.push(new Uint8Array(pad));
  };

  for (const e of entries) {
    if (e.paxPath) {
      // Compute exact PAX record length (`<len> path=<value>\n`).
      const rawTail = enc.encode(` path=${e.paxPath}\n`);
      let len = rawTail.length + 1;
      while (String(len).length + rawTail.length !== len) len = String(len).length + rawTail.length;
      const paxBytes = enc.encode(`${len} path=${e.paxPath}\n`);
      pushHeader("PaxHeader", paxBytes.length, 0x78);
      pushData(paxBytes);
    }
    pushHeader(e.name, e.data.length, 0x30);
    pushData(e.data);
  }
  blocks.push(new Uint8Array(1024));

  const total = blocks.reduce((s, b) => s + b.length, 0);
  const tar = new Uint8Array(total);
  let pos = 0;
  for (const b of blocks) {
    tar.set(b, pos);
    pos += b.length;
  }
  const gz = new CompressionStream("gzip");
  return new Uint8Array(await new Response(new Blob([tar]).stream().pipeThrough(gz)).arrayBuffer());
}

test("PWA Google Takeout .zip (stored, deflate, ZIP64), .tgz (PAX+USTAR), dropped folders, auto-start, progress & beforeunload", async () => {
  const idb = new FakeIndexedDB();
  const imported: { url: string; body: string }[] = [];
  let pendingResolve: (() => void) | null = null;
  let holdFirstImport = false;
  let forceDuplicate = false;
  let responseFolder = "inbox";
  let lastView = "inbox";

  const tab = bootAppTab({
    idb,
    fetch: async (url, init = {}) => {
      const respond = (data: unknown) => ({ ok: true, status: 200, statusText: "OK", type: "basic", json: async () => data });
      if (url.startsWith("/api/web/boot")) {
        return respond({
          user: { name: "owner" },
          identities: [{ name: "Me", email: "me@example.org" }],
          shared_mailboxes: [],
          counts: { inbox_unread: 0 },
          labels: [],
          view: "inbox",
          threads: [],
        });
      }
      if (url.startsWith("/api/import")) {
        if (holdFirstImport) {
          holdFirstImport = false;
          await new Promise<void>((resolve) => {
            pendingResolve = resolve;
          });
        }
        const body = new TextDecoder().decode(init.body as Uint8Array);
        imported.push({ url, body });
        if (forceDuplicate) return respond({ ok: true, status: "duplicate", thread_id: "t_dup" });
        return respond({ ok: true, status: "imported", thread_id: `t_${imported.length}`, folder: responseFolder });
      }
      if (url === "/api/views") return respond({ counts: { inbox_unread: 1 } });
      if (url === "/api/labels") return respond({ labels: [] });
      if (url.startsWith("/api/views/")) {
        lastView = url.split("/api/views/")[1].split("?")[0];
        return respond({ threads: [] });
      }
      if (url.startsWith("/api/threads?")) {
        lastView = new URL(url, "https://mail.example.com").searchParams.get("folder") ?? "";
        return respond({ threads: [] });
      }
      return respond({ ok: true });
    },
  });
  await flush();

  const enc = new TextEncoder();
  const mbox1 = enc.encode(
    "From 1@xxx Mon Jan 01 10:00:00 +0000 2024\nFrom: ann@a.example\nSubject: Stored Zip\n\nHi stored\n\n" +
      "From 2@xxx Tue Jan 02 10:00:00 +0000 2024\nFrom: bo@b.example\nSubject: Second Zip\n\nHi second\n",
  );
  const mboxDeflate = enc.encode(
    "From 3@xxx Wed Jan 03 10:00:00 +0000 2024\nFrom: cat@c.example\nSubject: Deflate Zip\n\n" + "Body text ".repeat(40) + "\n",
  );
  const emlBytes = enc.encode("From: dan@d.example\r\nSubject: Loose EML\r\n\r\nSingle eml\r\n");

  // 1. ZIP reader: stored (method 0) + deflate (method 8) + ZIP64 + skips non-mail & __MACOSX/._*.
  const zipBytes = await buildTestZip(
    [
      { name: "Takeout/archive_browser.html", data: enc.encode("<html>index</html>"), method: 8 },
      { name: "__MACOSX/Takeout/Mail/._All mail.mbox", data: mbox1, method: 0 },
      { name: "Takeout/Mail/Stored.mbox", data: mbox1, method: 0 },
      { name: "Takeout/Mail/All mail.mbox", data: mboxDeflate, method: 8 },
      { name: "Takeout/Mail/note.eml", data: emlBytes, method: 8 },
    ],
    { zip64: true },
  );
  const zipFile = Object.assign(new Blob([zipBytes]), { name: "takeout-001.zip" });
  const zipEntries = await tab.api.readZipMailEntries(zipFile);
  expect(zipEntries.map((e: any) => e.name)).toEqual([
    "Takeout/Mail/Stored.mbox",
    "Takeout/Mail/All mail.mbox",
    "Takeout/Mail/note.eml",
  ]);

  // Stream deflate entry into streamMboxMessages and verify onProgress callback advances cleanly.
  const progMarks: number[] = [];
  const streamedFromZip: string[] = [];
  const defStream = await tab.api.openZipEntryStream(zipFile, zipEntries[1]);
  await tab.api.streamMboxMessages(
    defStream,
    async (item: any) => {
      streamedFromZip.push(new TextDecoder().decode(item.bytes));
    },
    {
      name: zipEntries[1].name,
      size: zipEntries[1].uncompSize,
      onProgress: (done: number) => progMarks.push(done),
    },
  );
  expect(streamedFromZip).toHaveLength(1);
  expect(streamedFromZip[0]).toContain("Subject: Deflate Zip");
  expect(progMarks.length).toBeGreaterThan(0);
  expect(progMarks[progMarks.length - 1]).toBe(mboxDeflate.length);

  // 2. Drag-and-drop .zip onto .imp-pick: auto-starts, tracks <progress>, attaches beforeunload while running & removes on finish.
  tab.api.importDialog();
  const dialog = tab.body.querySelector(".import-dialog");
  const pickBox = dialog.querySelector(".imp-pick");
  const progressBar = dialog.querySelector("progress.imp-bar");
  expect(pickBox).toBeTruthy();
  expect(progressBar).toBeTruthy();

  pickBox.listeners.dragenter[0]({ preventDefault() {} });
  expect(pickBox.classList.contains("drag")).toBe(true);
  pickBox.listeners.dragleave[0]({ preventDefault() {} });
  expect(pickBox.classList.contains("drag")).toBe(false);

  holdFirstImport = true;
  pickBox.listeners.drop[0]({
    preventDefault() {},
    dataTransfer: { files: [zipFile] },
  });
  for (let i = 0; i < 6; i++) await flush();

  // While running: beforeunload listener is active and status instructs user to keep tab open.
  expect(tab.winListeners.beforeunload ?? []).toHaveLength(1);
  expect(dialog.querySelector(".imp-status")?.textContent).toContain("Keep this tab open");
  expect(progressBar.hidden).toBe(false);

  pendingResolve?.();
  for (let i = 0; i < 20; i++) await flush();

  // After completion: 4 messages imported (2 from Stored.mbox + 1 from All mail.mbox + 1 from note.eml),
  // beforeunload removed, clean headline without 0-count noise.
  expect(imported).toHaveLength(4);
  expect(tab.winListeners.beforeunload ?? []).toHaveLength(0);
  expect(dialog.querySelector(".imp-status")?.textContent).toBe("Imported 4 emails");
  expect(dialog.querySelector(".imp-summary")?.hidden).toBe(true);
  expect(progressBar.hidden).toBe(true);

  // 3. Empty/non-mail .zip and unsupported compression .zip produce clear human errors.
  const emptyZipBytes = await buildTestZip([{ name: "Takeout/archive_browser.html", data: enc.encode("<html/>"), method: 0 }]);
  const emptyZip = Object.assign(new Blob([emptyZipBytes]), { name: "drive-only.zip" });
  pickBox.listeners.drop[0]({ preventDefault() {}, dataTransfer: { files: [emptyZip] } });
  for (let i = 0; i < 10; i++) await flush();
  expect(dialog.querySelector(".imp-status")?.textContent).toBe("No mail (.mbox or .eml) found inside drive-only.zip.");

  const badMethodZipBytes = await buildTestZip([{ name: "Takeout/Mail/All.mbox", data: mbox1, method: 99 }]);
  const badMethodZip = Object.assign(new Blob([badMethodZipBytes]), { name: "bzip.zip" });
  pickBox.listeners.drop[0]({ preventDefault() {}, dataTransfer: { files: [badMethodZip] } });
  for (let i = 0; i < 10; i++) await flush();
  expect(dialog.querySelector(".imp-status")?.textContent).toContain("unzip it and pick the .mbox file");

  // 4. .tgz / .tar.gz with PAX extended path + USTAR entry + ignored metadata & __MACOSX.
  imported.length = 0;
  const tgzBytes = await buildTestTgz([
    { name: "Takeout/archive_browser.html", data: enc.encode("<html/>") },
    { name: "__MACOSX/Takeout/Mail/._junk.mbox", data: mbox1 },
    {
      name: "truncated.mbox",
      paxPath: "Takeout/Mail/All mail Including Spam and Trash.mbox",
      data: mboxDeflate,
    },
    { name: "Takeout/Mail/single.eml", data: emlBytes },
  ]);
  const tgzFile = Object.assign(new Blob([tgzBytes]), { name: "takeout-001.tgz" });
  pickBox.listeners.drop[0]({ preventDefault() {}, dataTransfer: { files: [tgzFile] } });
  for (let i = 0; i < 20; i++) await flush();
  expect(imported).toHaveLength(2);
  expect(imported[0].body).toContain("Subject: Deflate Zip");
  expect(imported[1].body).toContain("Subject: Loose EML");
  expect(dialog.querySelector(".imp-status")?.textContent).toBe("Imported 2 emails");

  // 5. Dropped folder via webkitGetAsEntry (Safari auto-unzipped Takeout/ + Apple Mail INBOX.mbox/mbox bundle)
  // AND Options-open manual flow routing to Archive + View mail switching straight to archive!
  imported.length = 0;
  responseFolder = "archive";
  const fakeFileEntry = (name: string, blob: Blob) => ({
    name,
    isFile: true,
    isDirectory: false,
    file: (ok: (f: any) => void) => ok(Object.assign(blob, { name })),
  });
  const fakeDirEntry = (name: string, batches: any[][]) => ({
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let i = 0;
      return { readEntries: (ok: (xs: any[]) => void) => ok(i < batches.length ? batches[i++] : []) };
    },
  });
  const takeoutDir = fakeDirEntry("Takeout", [
    [fakeFileEntry("archive_browser.html", new Blob(["<html/>"])), fakeDirEntry("__MACOSX", [[fakeFileEntry("._bad.mbox", new Blob([mbox1]))]])],
    [
      fakeDirEntry("Mail", [[fakeFileEntry("All mail.mbox", new Blob([mboxDeflate]))]]),
      fakeDirEntry("INBOX.mbox", [[fakeFileEntry("mbox", new Blob([mbox1])), fakeFileEntry("table_of_contents", new Blob(["toc"]))]]),
    ],
  ]);

  const optsDetails = dialog.querySelector("details.imp-opts");
  const folderSel = dialog.querySelector("#imp-folder");
  const spamCheck = dialog.querySelectorAll('input[type="checkbox"]')[0];
  optsDetails.open = true;
  optsDetails.listeners.toggle[0]({});
  folderSel.value = "archive";
  spamCheck.checked = true;

  pickBox.listeners.drop[0]({
    preventDefault() {},
    dataTransfer: { items: [{ webkitGetAsEntry: () => takeoutDir }], files: [] },
  });
  for (let i = 0; i < 8; i++) await flush();
  // Because Options was open, drop did NOT auto-start — user clicks Import manually.
  expect(imported).toHaveLength(0);
  const startBtn = dialog.querySelectorAll("button.send")[0];
  expect(startBtn.disabled).toBe(false);
  startBtn.click();
  for (let i = 0; i < 20; i++) await flush();

  expect(imported).toHaveLength(3);
  expect(imported[0].url).toBe("/api/import?folder=archive&include_spam=1");
  expect(dialog.querySelector(".imp-status")?.textContent).toBe("Imported 3 emails");
  const viewBtn = dialog.querySelectorAll("button.send")[1];
  expect(viewBtn.hidden).toBe(false);
  expect(viewBtn.textContent).toBe("View mail");
  viewBtn.click();
  for (let i = 0; i < 6; i++) await flush();
  expect(tab.api.S.view).toBe("archive");
  expect(lastView).toBe("archive");

  // 6. All-duplicates completion copy + cancel removes beforeunload cleanly.
  tab.api.importDialog();
  const d2 = tab.body.querySelector(".import-dialog");
  const p2 = d2.querySelector(".imp-pick");
  forceDuplicate = true;
  p2.listeners.drop[0]({ preventDefault() {}, dataTransfer: { files: [Object.assign(new Blob([emlBytes]), { name: "dup.eml" })] } });
  for (let i = 0; i < 10; i++) await flush();
  expect(d2.querySelector(".imp-status")?.textContent).toBe("All emails in this file are already in Cloudmail");

  // Cancel mid-flight removes beforeunload guard immediately.
  forceDuplicate = false;
  holdFirstImport = true;
  p2.listeners.drop[0]({ preventDefault() {}, dataTransfer: { files: [Object.assign(new Blob([mbox1]), { name: "cancel.mbox" })] } });
  for (let i = 0; i < 5; i++) await flush();
  expect(tab.winListeners.beforeunload ?? []).toHaveLength(1);
  const cancelBtn = d2.querySelector(".dialog-foot").querySelector("button.tool");
  cancelBtn.click();
  pendingResolve?.();
  for (let i = 0; i < 10; i++) await flush();
  expect(tab.winListeners.beforeunload ?? []).toHaveLength(0);
  expect(d2.querySelector(".imp-status")?.textContent).toContain("Import cancelled");
});
