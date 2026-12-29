// Thin per-tab sandbox that wires the production Cloudmail Web PWA to an isolated in-memory demo engine.
// Visitor mutations stay strictly inside this browser tab (zero shared state, reload resets cleanly, nothing sends real mail).
// @ts-check

/**
 * Boots the in-tab demo interceptor before `app.js` runs.
 * All helpers remain inside this function so minified modules never collide on top-level identifiers.
 * @param {(now?: number, origin?: string) => any} createEngine
 */
export function bootDemo(createEngine) {
  const origin = location.origin;
  const engine = createEngine(Date.now(), origin);
  /** @type {Map<string, number>} */
  const sendTimers = new Map();
  /** @type {Map<string, string>} */
  const blobUrls = new Map();

  // Clear any cached IndexedDB state from an earlier visit so every reload begins from a clean demo inbox.
  try {
    indexedDB.deleteDatabase("cloudmail-cache");
  } catch {
    // Private browsing or blocked storage: continue in memory.
  }

  /** @param {string} id @returns {string|null} */
  function localBlobUrl(id) {
    const cached = blobUrls.get(id);
    if (cached) return cached;
    const att = engine.getAttachment(id);
    if (!att) return null;
    const url = URL.createObjectURL(new Blob([att.bytes], { type: att.mime_type }));
    blobUrls.set(id, url);
    return url;
  }

  /** @param {any} msg */
  function localBodyDoc(msg) {
    const html = engine.textToHtml(msg.text ?? "");
    return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><link rel="stylesheet" href="/mail.css"></head><body>${html}</body></html>`;
  }

  const realFetch = window.fetch.bind(window);

  /** @param {RequestInfo | URL} input @param {RequestInit} [init] */
  window.fetch = async function demoFetch(input, init) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, origin);
    if (url.origin !== origin) return realFetch(input, init);
    const path = url.pathname;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    // Seeded attachment previews/downloads come from the Worker; local demo-uploaded files resolve from tab memory.
    let m;
    if (method === "GET" && (m = path.match(/^\/api\/attachments\/([\w-]+)(\/preview)?$/))) {
      const att = engine.getAttachment(m[1]);
      if (att) {
        const isPreview = Boolean(m[2]);
        const type = isPreview && att.mime_type.startsWith("text/") ? "text/plain; charset=utf-8" : att.mime_type;
        return new Response(att.bytes, { status: 200, headers: { "content-type": type } });
      }
      return realFetch(input, init);
    }

    if (method === "GET" && /^\/api\/messages\/[\w-]+\/body$/.test(path)) {
      return realFetch(input, init);
    }

    if (!path.startsWith("/api/") && path !== "/auth/logout" && !path.startsWith("/auth/passkey/")) {
      return realFetch(input, init);
    }

    let body;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = undefined;
        }
      }
    }

    // Track in-tab undo-send timers so the 10-second Undo window commits cleanly without touching any network.
    const sched = path.match(/^\/api\/drafts\/([\w-]+)\/schedule$/);
    if (sched && method === "DELETE") {
      const tid = sendTimers.get(sched[1]);
      if (tid !== undefined) {
        clearTimeout(tid);
        sendTimers.delete(sched[1]);
      }
    }

    const res = engine.handle(method, path + url.search, body);

    if (sched && method === "POST" && res.status === 200 && res.data?.send_at) {
      const draftId = sched[1];
      const prev = sendTimers.get(draftId);
      if (prev !== undefined) clearTimeout(prev);
      const delayMs = Math.max(0, Number(res.data.send_at) - Date.now());
      sendTimers.set(
        draftId,
        window.setTimeout(() => {
          sendTimers.delete(draftId);
          engine.commitDraftSend(draftId);
        }, delayMs),
      );
    }

    const payload = res.error !== undefined ? { error: res.error } : (res.data ?? {});
    return new Response(JSON.stringify(payload), {
      status: res.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  };

  // Silent in-tab WebSocket for `/api/watch` so live push stays green with zero console errors or network noise.
  const RealWebSocket = window.WebSocket;
  class DemoWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    CONNECTING = 0;
    OPEN = 1;
    CLOSING = 2;
    CLOSED = 3;
    /** @type {number} */ readyState = 0;
    /** @type {string} */ url;
    /** @type {((ev: Event) => void) | null} */ onopen = null;
    /** @type {((ev: MessageEvent) => void) | null} */ onmessage = null;
    /** @type {((ev: CloseEvent) => void) | null} */ onclose = null;
    /** @type {((ev: Event) => void) | null} */ onerror = null;

    /** @param {string} url */
    constructor(url) {
      super();
      this.url = url;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        const ev = new Event("open");
        this.onopen?.(ev);
        this.dispatchEvent(ev);
      }, 0);
    }

    /** @param {any} data */
    send(data) {
      if (this.readyState !== 1) return;
      if (data === "ping") {
        setTimeout(() => {
          if (this.readyState !== 1) return;
          const ev = new MessageEvent("message", { data: "pong" });
          this.onmessage?.(ev);
          this.dispatchEvent(ev);
        }, 0);
      }
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const ev = new CloseEvent("close");
      this.onclose?.(ev);
      this.dispatchEvent(ev);
    }
  }

  /** @type {any} */ (window).WebSocket = function PatchedWebSocket(/** @type {string | URL} */ url, /** @type {any} */ protocols) {
    try {
      const parsed = new URL(String(url), origin);
      if (parsed.host === location.host && parsed.pathname === "/api/watch") {
        return new DemoWebSocket(parsed.href);
      }
    } catch {
      // Fall through to native WebSocket.
    }
    return protocols === undefined ? new RealWebSocket(url) : new RealWebSocket(url, protocols);
  };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

  // Render locally-sent demo message bodies & uploaded attachments cleanly in-tab without hitting the stateless Worker.
  /** @param {Node} node */
  function patchLocalElements(node) {
    if (!(node instanceof Element)) return;
    const frames = node.matches("iframe.body-frame") ? [node] : [...node.querySelectorAll("iframe.body-frame")];
    for (const el of frames) {
      const frame = /** @type {HTMLIFrameElement} */ (el);
      const src = frame.getAttribute("src") ?? "";
      const match = src.match(/^\/api\/messages\/([\w-]+)\/body/);
      if (!match) continue;
      const msg = engine.getMessage(match[1]);
      if (msg?.local) {
        frame.removeAttribute("src");
        frame.srcdoc = localBodyDoc(msg);
      }
    }
    const imgs = node.matches("img[src^='/api/attachments/da_demo_']")
      ? [node]
      : [...node.querySelectorAll("img[src^='/api/attachments/da_demo_']")];
    for (const img of imgs) {
      const match = (img.getAttribute("src") ?? "").match(/^\/api\/attachments\/([\w-]+)/);
      const url = match ? localBlobUrl(match[1]) : null;
      if (url) img.setAttribute("src", url);
    }
    const links = node.matches("a[href^='/api/attachments/da_demo_']")
      ? [node]
      : [...node.querySelectorAll("a[href^='/api/attachments/da_demo_']")];
    for (const link of links) {
      const match = (link.getAttribute("href") ?? "").match(/^\/api\/attachments\/([\w-]+)/);
      const url = match ? localBlobUrl(match[1]) : null;
      if (url) link.setAttribute("href", url);
    }
  }

  // Subtle demo cues in the sidebar: a quiet `demo` pill beside the brand, and `Reset` + `GitHub` in the footer.
  function patchSidebar() {
    const side = document.querySelector("#app > .side");
    if (!side) return;
    const brand = side.querySelector(".brand");
    if (brand && !brand.querySelector(".demo-pill")) {
      const pill = document.createElement("span");
      pill.className = "demo-pill";
      pill.textContent = "demo";
      brand.append(pill);
    }
    const who = side.querySelector(".who");
    if (who && !who.querySelector(".demo-github")) {
      const signOutBtn = who.querySelector("button[title*='Sign out']");
      if (signOutBtn) {
        signOutBtn.setAttribute("title", "Reset demo mail to its initial state");
        const label = signOutBtn.querySelector(".label");
        if (label) label.textContent = "Reset demo";
      }
      const gh = document.createElement("a");
      gh.className = "tool demo-github";
      gh.href = "https://github.com/ferdousbhai/cloudmail";
      gh.target = "_blank";
      gh.rel = "noopener noreferrer";
      gh.title = "Cloudmail on GitHub";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = "GitHub ↗";
      gh.append(label);
      (who.querySelector(".who-actions") ?? who).append(gh);
    }
  }

  const startObservers = () => {
    patchSidebar();
    const obs = new MutationObserver((records) => {
      let sawSide = false;
      for (const r of records) {
        if (r.target instanceof Element && r.target.closest(".side")) sawSide = true;
        for (const n of r.addedNodes) patchLocalElements(n);
      }
      if (sawSide) patchSidebar();
    });
    obs.observe(document.body, { childList: true, subtree: true });
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObservers, { once: true });
  else startObservers();
}
