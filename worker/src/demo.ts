/**
 * Standalone, zero-auth, stateless live demo Worker for Cloudmail (`cloudmail-demo.ferdousbhai.com`).
 * Serves the exact production Web PWA assets under the same strict nonce-based CSP and security headers, backed by
 * 100% synthetic `.example` mail. Never binds D1, R2, Email Sending, or Durable Objects; visitor edits live strictly
 * inside each browser tab so visitors never leak state to each other and reloads reset cleanly.
 */
import { createDemoEngine } from "../demo/engine.js";
import demoClientJs from "../demo/client.js?raw";
import demoEngineJs from "../demo/engine.js?raw";
import appCss from "../web/app.css?raw";
import appJs from "../web/app.js?raw";
import iconSvg from "../web/icon.svg?raw";
import indexHtml from "../web/index.html?raw";
import manifest from "../web/manifest.webmanifest?raw";
import { error, json, PERMISSIONS_POLICY } from "./util";

/** Fast 64-bit FNV-1a pair as 16 hex chars for asset cache-busting and ETags. */
function assetHash(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function asset(body: string, type: string) {
  const hash = assetHash(body);
  return { body, type, hash, etag: `"${hash}"` };
}

const DEMO_CSS = `.demo-pill{margin-left:auto;font-size:10px;text-transform:uppercase;letter-spacing:.08em;padding:1px 6px;border-radius:99px;border:1px solid var(--line);color:var(--muted);font-weight:600}.demo-github{text-decoration:none;color:var(--muted)}.demo-github:hover{color:var(--fg)}`;
const MAIL_STYLE = `html{background:#fff;color:#1f2328;color-scheme:light}body{margin:0;padding:16px 18px;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}blockquote{margin:0 0 0 .6em;padding-left:.8em;border-left:3px solid #d0d7de;color:#57606a}a{color:#0969da}`;
// Minimal pass-through Service Worker for the demo: never caches stale pages or cross-reload mail bodies.
const DEMO_SW = `self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k)))).then(()=>self.clients.claim())));`;
const DEMO_JS_BUNDLE = `${demoEngineJs}\n${demoClientJs}\nbootDemo(createDemoEngine);\n`;

const FILES: Record<string, ReturnType<typeof asset>> = {
  "/app.js": asset(appJs, "text/javascript; charset=utf-8"),
  "/demo.js": asset(DEMO_JS_BUNDLE, "text/javascript; charset=utf-8"),
  "/app.css": asset(appCss, "text/css; charset=utf-8"),
  "/mail.css": asset(MAIL_STYLE, "text/css; charset=utf-8"),
  "/sw.js": asset(DEMO_SW, "text/javascript; charset=utf-8"),
  "/icon.svg": asset(iconSvg, "image/svg+xml"),
  "/manifest.webmanifest": asset(manifest, "application/manifest+json"),
};

// Inject `/demo.js` right before `/app.js` with the same per-request CSP nonce so fetch/WS interception is ready before boot.
const PAGE_TEMPLATE = indexHtml
  .replace("{{css}}", () => `${appCss}\n${DEMO_CSS}`)
  .replace(
    `<script type="module" src="/app.js?v={{jsVersion}}" nonce="{{nonce}}"></script>`,
    () =>
      `<script type="module" src="/demo.js?v=${FILES["/demo.js"].hash}" nonce="{{nonce}}"></script>\n<script type="module" src="/app.js?v=${FILES["/app.js"].hash}" nonce="{{nonce}}"></script>`,
  );

const COMMON_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": PERMISSIONS_POLICY,
};

/** Exact production page CSP (matching worker/src/web.ts). */
export function demoPagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    `style-src 'nonce-${nonce}' 'self'`,
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "frame-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/** Exact production message body iframe CSP (matching worker/src/extras.ts). */
export function demoBodyPolicy(remote: boolean): string {
  return [
    "default-src 'none'",
    `img-src data:${remote ? " https: http:" : ""}`,
    "style-src 'unsafe-inline'",
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
  ].join("; ");
}

const DROPPED = "script, noscript, iframe, frame, frameset, object, embed, applet, meta, base, link, input, button, select, textarea, portal, template";
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "background", "poster", "srcset"]);

async function sanitizeHtml(html: string): Promise<string> {
  const rewriter = new HTMLRewriter()
    .on(DROPPED, { element: (e) => void e.remove() })
    .on("form", { element: (e) => void e.removeAndKeepContent() })
    .on("*", {
      element(e) {
        const drop: string[] = [];
        for (const [name, value] of e.attributes) {
          const n = name.toLowerCase();
          if (n.startsWith("on")) drop.push(name);
          else if (URL_ATTRS.has(n) && /^\s*(javascript|vbscript|data:(?!image\/(png|jpe?g|gif|webp|avif|bmp)))/i.test(value)) drop.push(name);
        }
        for (const name of drop) e.removeAttribute(name);
      },
    })
    .on("a", {
      element(e) {
        e.setAttribute("target", "_blank");
        e.setAttribute("rel", "noopener noreferrer");
      },
    });
  return rewriter.transform(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })).text();
}

const PREVIEWABLE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|text\/csv)$/;
const APP_PATHS = new Set([
  "/",
  "/screener",
  "/reply-later",
  "/set-aside",
  "/snoozed",
  "/starred",
  "/label",
  "/drafts",
  "/sent",
  "/archive",
  "/search",
]);

function withHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(COMMON_HEADERS)) if (!headers.has(k)) headers.set(k, v);
  if (!headers.has("cache-control")) headers.set("cache-control", "private, no-store");
  return new Response(res.body, { status: res.status, headers });
}

function page(): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(PAGE_TEMPLATE.replaceAll("{{nonce}}", nonce), {
    headers: {
      ...COMMON_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": demoPagePolicy(nonce),
      "x-frame-options": "DENY",
      "cache-control": "no-store",
      link: `</demo.js?v=${FILES["/demo.js"].hash}>; rel=modulepreload, </app.js?v=${FILES["/app.js"].hash}>; rel=modulepreload`,
    },
  });
}

function staticFile(req: Request, path: string, url: URL, file: ReturnType<typeof asset>): Response {
  const versioned = path !== "/sw.js" && url.searchParams.get("v") === file.hash;
  const cacheControl = versioned ? "public, max-age=31536000, immutable" : "public, no-cache";
  const inm = req.headers.get("if-none-match");
  if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === file.etag)) {
    return new Response(null, { status: 304, headers: { ...COMMON_HEADERS, etag: file.etag, "cache-control": cacheControl } });
  }
  return new Response(file.body, {
    headers: { ...COMMON_HEADERS, "content-type": file.type, etag: file.etag, "cache-control": cacheControl },
  });
}

export async function handleDemo(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  if ((method === "GET" || method === "HEAD") && path === "/health") {
    const res = withHeaders(json({ ok: true, demo: true }));
    return method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }

  // Synthetic cover artwork for the Fernhill Press newsletter (only loaded when visitor clicks "Load them (L)").
  if ((method === "GET" || method === "HEAD") && path === "/assets/fernhill-cover.png") {
    const bytes = createDemoEngine(Date.now(), url.origin).getCoverPng();
    return new Response(method === "HEAD" ? null : bytes, {
      headers: {
        ...COMMON_HEADERS,
        "content-type": "image/png",
        "cache-control": "public, max-age=86400",
      },
    });
  }

  // Static PWA assets & HTML app routes.
  if (!path.startsWith("/api/") && path !== "/auth/logout" && !path.startsWith("/auth/passkey/")) {
    if (method !== "GET" && method !== "HEAD") return withHeaders(error("method not allowed", 405));
    const file = FILES[path];
    if (file) return staticFile(req, path, url, file);
    const clean = path.replace(/\/+$/, "") || "/";
    if (APP_PATHS.has(clean)) return page();
    return withHeaders(error("not found", 404));
  }

  // Same-origin CSRF check on mutations (matching worker/src/web.ts).
  if (method !== "GET" && method !== "HEAD") {
    const site = req.headers.get("sec-fetch-site");
    if (req.headers.get("x-cloudmail") !== "web" || (site && site !== "same-origin")) {
      return withHeaders(error("cross-site request refused", 403));
    }
  }

  // Same-origin WebSocket responder for `/api/watch` (keeps live indicator quiet if reached directly).
  if (path === "/api/watch") {
    if (req.headers.get("origin") !== url.origin) return withHeaders(error("cross-site request refused", 403));
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return withHeaders(error("upgrade required", 426));
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (typeof server.accept === "function") server.accept();
    if (typeof server.addEventListener === "function") {
      server.addEventListener("message", (ev) => {
        if (ev.data === "ping") server.send("pong");
      });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // Fresh stateless engine per request: mutations never leak between visitors or across isolates.
  const engine = createDemoEngine(Date.now(), url.origin);
  let m: RegExpMatchArray | null;

  if ((method === "GET" || method === "HEAD") && (m = path.match(/^\/api\/messages\/([\w-]+)\/body$/))) {
    const msg = engine.getMessage(m[1]);
    if (!msg) return withHeaders(error("not found", 404));
    const remote = url.searchParams.get("images") === "1";
    const html = msg.html ?? engine.textToHtml(msg.text ?? "");
    const doc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>${MAIL_STYLE}</style></head><body>${await sanitizeHtml(html)}</body></html>`;
    return new Response(method === "HEAD" ? null : doc, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": demoBodyPolicy(remote),
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "permissions-policy": PERMISSIONS_POLICY,
        "cache-control": "private, no-store",
      },
    });
  }

  if ((method === "GET" || method === "HEAD") && (m = path.match(/^\/api\/attachments\/([\w-]+)\/preview$/))) {
    const att = engine.getAttachment(m[1]);
    if (!att) return withHeaders(error("not found", 404));
    const type = att.mime_type.toLowerCase();
    if (!PREVIEWABLE.test(type)) return withHeaders(error("this kind of file can't be previewed; download it", 415));
    const pdf = type === "application/pdf";
    return new Response(method === "HEAD" ? null : att.bytes, {
      headers: {
        "content-type": type.startsWith("text/") ? "text/plain; charset=utf-8" : type,
        "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "permissions-policy": PERMISSIONS_POLICY,
        "content-security-policy": pdf
          ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
          : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
        "cache-control": "private, no-store",
      },
    });
  }

  if ((method === "GET" || method === "HEAD") && (m = path.match(/^\/api\/attachments\/([\w-]+)$/))) {
    const att = engine.getAttachment(m[1]);
    if (!att) return withHeaders(error("not found", 404));
    return new Response(method === "HEAD" ? null : att.bytes, {
      headers: {
        "content-type": att.mime_type,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "permissions-policy": PERMISSIONS_POLICY,
        "cache-control": "private, no-store",
      },
    });
  }

  let body: unknown;
  if (method !== "GET" && method !== "HEAD") {
    try {
      body = await req.json();
    } catch {
      body = undefined;
    }
  }
  const result = engine.handle(method, path + url.search, body);
  if (result.error !== undefined) return withHeaders(error(result.error, result.status));
  return withHeaders(json(result.data ?? {}, result.status));
}

export default {
  async fetch(req: Request): Promise<Response> {
    try {
      return await handleDemo(req);
    } catch (err) {
      console.error("demo error", err);
      return withHeaders(error("internal error", 500));
    }
  },
};
