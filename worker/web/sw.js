// Cloudmail's service worker keeps the app's own files and a bounded per-account IndexedDB cache of sanitized
// message body pages (/api/messages/:id/body), preserving each response's exact Worker Content-Security-Policy.
// Every other /api/*, /auth/*, /oauth/*, /.well-known/*, /invite/* and /mcp request goes straight to the network, and any 401
// or sign-out wipes the local cache immediately.
const SHELL = "cloudmail-shell-v6";
const FILES = ["/", "/icon.svg", "/manifest.webmanifest"];
const DB_NAME = "cloudmail-cache";
const DB_VER = 1;
const STORES = ["meta", "views", "threads", "bodies"];
const BODY_RE = /^\/api\/messages\/[\w-]+\/body$/;
const BODY_MAX_ITEMS = 300;
const BODY_MAX_BYTES = 25 * 1024 * 1024;
const BODY_SINGLE_MAX = 4 * 1024 * 1024;

let dbPromise = null;
let lastTouchAt = 0;
const nextTouch = () => (lastTouchAt = Math.max(Date.now(), lastTouchAt + 1));

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VER);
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
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function clearCacheDb() {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES, "readwrite");
      for (const name of STORES) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
      tx.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

async function readBody(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction("bodies", "readonly").objectStore("bodies").get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function touchBody(entry) {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction("bodies", "readwrite");
      tx.objectStore("bodies").put({ ...entry, accessedAt: nextTouch() });
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

async function writeBody(key, html, csp) {
  const size = html.length;
  if (size > BODY_SINGLE_MAX) return;
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction("bodies", "readwrite");
      const store = tx.objectStore("bodies");
      store.put({ key, html, csp, size, accessedAt: nextTouch() });
      const cursorReq = store.index("by_access").openCursor(null, "prev");
      let count = 0;
      let bytes = 0;
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const entry = cursor.value;
        const entrySize = entry.size ?? entry.html?.length ?? 0;
        if (entry.key === key) {
          count++;
          bytes += entrySize;
        } else if (count + 1 > BODY_MAX_ITEMS || bytes + entrySize > BODY_MAX_BYTES) {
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

async function handleBody(event, request, key) {
  const hit = await readBody(key);
  if (hit && typeof hit.html === "string" && typeof hit.csp === "string" && hit.csp.includes("sandbox")) {
    event.waitUntil(touchBody(hit));
    return new Response(hit.html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": hit.csp,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "cache-control": "private, no-store",
      },
    });
  }
  const response = await fetch(request);
  if (response.status === 401 || response.type === "opaqueredirect") {
    event.waitUntil(clearCacheDb());
    return response;
  }
  const csp = response.headers.get("content-security-policy");
  if (response.ok && response.type !== "opaque" && csp && csp.includes("sandbox")) {
    const copy = response.clone();
    event.waitUntil(copy.text().then((html) => writeBody(key, html, csp)).catch(() => {}));
  }
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method === "GET" && url.origin === location.origin && BODY_RE.test(url.pathname)) {
    const id = url.pathname.slice("/api/messages/".length, -"/body".length);
    const key = `${id}:${url.searchParams.get("images") === "1" ? "1" : "0"}`;
    event.respondWith(handleBody(event, request, key));
    return;
  }
  // Signing in and out, invite onboarding, letting an app in (/oauth/), and JSON API calls are the network's alone:
  // a page kept from before must never stand in for them, nor theirs for the app's.
  const own = ["/api/", "/auth/", "/oauth/", "/.well-known/", "/invite/"].some((p) => url.pathname.startsWith(p)) || url.pathname === "/mcp";
  if (request.method !== "GET" || url.origin !== location.origin || own) return;
  // Content-hashed assets are immutable: serve from cache immediately once stored.
  if (url.pathname === "/app.js" && url.searchParams.has("v")) {
    event.respondWith(
      caches.open(SHELL).then((cache) =>
        cache.match(request).then((hit) =>
          hit ||
          fetch(request).then((response) => {
            if (response.ok && response.type === "basic") cache.put(request, response.clone());
            return response;
          }),
        ),
      ),
    );
    return;
  }
  const shell = request.mode === "navigate" ? "/" : FILES.includes(url.pathname) ? url.pathname : null;
  if (!shell) return;
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.status === 401) event.waitUntil(clearCacheDb());
        // Only the app itself: the sign-in page (a 401) or a redirect is not.
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(SHELL).then((cache) => cache.put(shell, copy));
        }
        return response;
      })
      .catch(() => caches.match(shell).then((hit) => hit || Response.error())),
  );
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    try {
      const text = event.data ? event.data.text() : "";
      if (text) data = { subject: text };
    } catch {
      data = {};
    }
  }
  const threadId = typeof data?.thread_id === "string" ? data.thread_id : "";
  const sender = typeof data?.sender === "string" && data.sender.trim() ? data.sender.trim() : "Cloudmail";
  const subject = typeof data?.subject === "string" ? data.subject : "";
  event.waitUntil(
    self.registration.showNotification(sender, {
      body: subject,
      icon: "/icon.svg",
      badge: "/icon.svg",
      tag: threadId || undefined,
      data: { thread_id: threadId },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const threadId = typeof event.notification?.data?.thread_id === "string" ? event.notification.data.thread_id : "";
  const target = threadId ? `/?thread=${encodeURIComponent(threadId)}` : "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        let u;
        try {
          u = new URL(client.url);
        } catch {
          continue;
        }
        if (u.origin !== location.origin) continue;
        if (["/auth/", "/invite/", "/oauth/"].some((p) => u.pathname.startsWith(p))) continue;
        if ("focus" in client) {
          if (threadId && "postMessage" in client) client.postMessage({ type: "open-thread", thread_id: threadId });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    }),
  );
});
