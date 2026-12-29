import { expect, test } from "bun:test";
import { createDemoEngine } from "../demo/engine.js";
import demoWorker, { demoBodyPolicy, demoPagePolicy, handleDemo } from "../src/demo";

const ORIGIN = "https://cloudmail-demo.ferdousbhai.com";

function req(path: string, init: RequestInit = {}) {
  return handleDemo(new Request(`${ORIGIN}${path}`, init));
}

function post(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return req(path, {
    method: "POST",
    headers: {
      "x-cloudmail": "web",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("demo HTML page ships strict per-request nonce CSP, security headers, and deep links", async () => {
  const res = await req("/");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.get("permissions-policy")).toContain("camera=()");
  expect(res.headers.get("cache-control")).toBe("no-store");

  const csp = res.headers.get("content-security-policy")!;
  const nonce = csp.match(/'nonce-([^']+)'/)![1];
  expect(csp).toBe(demoPagePolicy(nonce));
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");

  const html = await res.text();
  expect(html).not.toContain("{{nonce}}");
  expect(html).not.toContain("{{css}}");
  expect(html).not.toContain("{{jsVersion}}");
  expect(html).toContain(`src="/demo.js?v=`);
  expect(html).toContain(`src="/app.js?v=`);
  expect(html.indexOf("/demo.js")).toBeLessThan(html.indexOf("/app.js"));
  expect(html.match(new RegExp(`nonce="${nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "g"))?.length).toBe(3);

  // Per-request fresh nonce.
  expect((await req("/")).headers.get("content-security-policy")).not.toBe(csp);

  // Deep links all serve the app shell; unknown paths 404; non-GET returns 405.
  for (const route of ["/screener", "/reply-later", "/set-aside", "/snoozed", "/starred", "/label", "/drafts", "/sent", "/archive", "/search"]) {
    const r = await req(route);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
  }
  expect((await req("/does-not-exist")).status).toBe(404);
  expect((await req("/", { method: "POST" })).status).toBe(405);
});

test("static demo assets cache cleanly with ETag and /demo.js is valid ES module syntax", async () => {
  const html = await (await req("/")).text();
  const demoSrc = html.match(/src="(\/demo\.js\?v=[^"]+)"/)![1];
  const appSrc = html.match(/src="(\/app\.js\?v=[^"]+)"/)![1];

  const demoRes = await req(demoSrc);
  expect(demoRes.status).toBe(200);
  expect(demoRes.headers.get("content-type")).toContain("javascript");
  expect(demoRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  const etag = demoRes.headers.get("etag")!;
  const notModified = await req(demoSrc, { headers: { "if-none-match": etag } });
  expect(notModified.status).toBe(304);

  const demoCode = await demoRes.text();
  // Ensure the combined engine + client module parses cleanly without duplicate top-level identifiers.
  const transpiler = new Bun.Transpiler({ loader: "js" });
  expect(() => transpiler.transformSync(demoCode)).not.toThrow();

  const appRes = await req(appSrc);
  expect(appRes.status).toBe(200);
  expect(appRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

  const swRes = await req("/sw.js");
  expect(swRes.status).toBe(200);
  expect(swRes.headers.get("cache-control")).toBe("public, no-cache");

  const mailCss = await req("/mail.css");
  expect(mailCss.status).toBe(200);
  expect(mailCss.headers.get("content-type")).toContain("text/css");
});

test("seeded dataset is 100% synthetic .example mail showcasing Screener DMARC, piles, catch-all, labels, drafts, and reply_notes", async () => {
  const boot = (await (await req("/api/web/boot?view=inbox")).json()) as {
    user: { name: string };
    identities: { name: string; email: string }[];
    counts: Record<string, number>;
    labels: { id: string; name: string; color: string; threads: number; unread: number }[];
    threads: { id: string; unread: boolean; has_draft: boolean; from: { email: string }; to_address: string }[];
  };
  expect(boot.user.name).toBe("Alex Rivera");
  expect(boot.identities.some((i) => i.email === "*@acme.example")).toBe(true);
  expect(boot.counts.screener).toBe(3);
  expect(boot.counts.inbox_unread).toBe(3);
  expect(boot.counts.reply_later).toBe(2);
  expect(boot.counts.set_aside).toBe(1);
  expect(boot.counts.snoozed).toBe(1);
  expect(boot.counts.drafts).toBe(2);
  expect(boot.labels.length).toBe(4);
  expect(boot.threads.some((t) => t.unread)).toBe(true);
  expect(boot.threads.some((t) => !t.unread)).toBe(true);
  expect(boot.threads.some((t) => t.has_draft)).toBe(true);

  // Verify every single email address across all threads and identities uses RFC 2606 .example domains (zero PII).
  const all = (await (await req("/api/threads?folder=all&limit=200")).json()) as { threads: { id: string; from: { email: string }; to_address: string }[] };
  for (const id of boot.identities) expect(id.email.endsWith(".example")).toBe(true);
  for (const t of all.threads) {
    expect(t.from.email.endsWith(".example")).toBe(true);
    expect(t.to_address.endsWith(".example")).toBe(true);
  }

  // Screener includes spoofed / unverified DMARC sender.
  const screener = (await (await req("/api/screener")).json()) as { senders: { email: string; last_thread_id: string }[] };
  expect(screener.senders.length).toBe(3);
  const spoofThread = (await (await req("/api/threads/t_spoof?state=1")).json()) as {
    thread: { folder: string; to_address: string };
    messages: { auth: { verified: boolean; dmarc: string } }[];
    reply_notes: string;
  };
  expect(spoofThread.thread.folder).toBe("screener");
  expect(spoofThread.thread.to_address).toBe("billing@acme.example");
  expect(spoofThread.messages[0].auth.verified).toBe(false);
  expect(spoofThread.messages[0].auth.dmarc).toBe("fail");
  expect(spoofThread.reply_notes).toContain("catch-all");

  // Support mailbox thread carries mailbox-specific reply_notes.
  const inv = (await (await req("/api/threads/t_invoice?state=1")).json()) as { reply_notes: string; messages: unknown[] };
  expect(inv.reply_notes).toContain("Acme Support");
  expect(inv.messages.length).toBe(3);

  // Thread with waiting reply draft exposes it inline.
  const roadmap = (await (await req("/api/threads/t_roadmap?state=1")).json()) as { drafts: { id: string }[] };
  expect(roadmap.drafts.map((d) => d.id)).toEqual(["d_reply_roadmap"]);
});

test("message bodies are sanitized with strict sandboxed CSP and attachments + cover PNG serve validly", async () => {
  const blocked = await req("/api/messages/m_fernhill_1/body");
  expect(blocked.status).toBe(200);
  expect(blocked.headers.get("content-security-policy")).toBe(demoBodyPolicy(false));
  expect(blocked.headers.get("x-content-type-options")).toBe("nosniff");
  expect(blocked.headers.get("referrer-policy")).toBe("no-referrer");
  expect(blocked.headers.get("cache-control")).toBe("private, no-store");
  const blockedHtml = await blocked.text();
  expect(blockedHtml).toContain(`${ORIGIN}/assets/fernhill-cover.png`);
  expect(blockedHtml).toContain('target="_blank"');
  expect(blockedHtml).toContain('rel="noopener noreferrer"');

  const allowed = await req("/api/messages/m_fernhill_1/body?images=1");
  expect(allowed.headers.get("content-security-policy")).toBe(demoBodyPolicy(true));

  // Procedural PNG attachments and cover image have valid PNG headers.
  const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (const path of ["/api/attachments/att_trail_map/preview", "/assets/fernhill-cover.png"]) {
    const r = await req(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([...bytes.slice(0, 8)]).toEqual(pngSig);
  }

  const txtPreview = await req("/api/attachments/att_packing_list/preview");
  expect(txtPreview.status).toBe(200);
  expect(txtPreview.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(txtPreview.headers.get("content-disposition")).toContain("inline;");
  expect(txtPreview.headers.get("content-security-policy")).toContain("sandbox");
  expect(await txtPreview.text()).toContain("Saturday Ridge Loop");

  const download = await req("/api/attachments/att_trail_map");
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toContain("attachment;");
});

test("Worker enforces CSRF/CLI guards, stays stateless across visitors, and handles same-origin /api/watch WebSocket", async () => {
  // Missing x-cloudmail header or cross-site sec-fetch-site refused.
  expect((await req("/api/threads/t_dinner/move", { method: "POST", body: JSON.stringify({ folder: "archive" }) })).status).toBe(403);
  expect((await post("/api/threads/t_dinner/move", { folder: "archive" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);

  // CLI-only admin endpoints refused.
  for (const path of ["/api/users", "/api/machines", "/api/connect", "/api/web/logins", "/api/web/signin"]) {
    expect((await req(path)).status).toBe(403);
  }

  // Stateless isolation: mutating via POST does not persist to the next request.
  expect((await post("/api/threads/t_dinner/move", { folder: "archive" })).status).toBe(200);
  const nextBoot = (await (await req("/api/web/boot?view=inbox")).json()) as { threads: { id: string }[] };
  expect(nextBoot.threads.some((t) => t.id === "t_dinner")).toBe(true);

  // /api/watch rejects cross-origin and answers ping/pong on same-origin.
  expect((await req("/api/watch", { headers: { origin: "https://evil.example", upgrade: "websocket" } })).status).toBe(403);
  expect((await req("/api/watch", { headers: { origin: ORIGIN } })).status).toBe(426);
  const wsRes = await demoWorker.fetch(new Request(`${ORIGIN}/api/watch`, { headers: { origin: ORIGIN, upgrade: "websocket" } }));
  expect(wsRes.status).toBe(101);
});

test("interactive demo engine handles Screener, piles, snooze, labels, search, catch-all aliases, forwarding, and undo send", () => {
  const now = Date.now();
  const engine = createDemoEngine(now, ORIGIN);

  // Screener Yes moves Jordan Pike to Inbox unread; No blocks spoofed billing sender.
  expect(engine.handle("POST", "/api/senders/jordan%40pike-studio.example", { status: "approved" }).status).toBe(200);
  expect(engine.handle("POST", "/api/senders/billing%40cloud-verify.example", { status: "blocked" }).status).toBe(200);
  const afterScreen = engine.handle("GET", "/api/views").data as { counts: Record<string, number> };
  expect(afterScreen.counts.screener).toBe(1);
  expect(afterScreen.counts.inbox_unread).toBe(4);

  // Reply Later, Set Aside, Snooze, Star, Archive.
  expect(engine.handle("POST", "/api/threads/t_dinner/later", { on: true }).status).toBe(200);
  expect(engine.handle("POST", "/api/threads/t_trail/aside", { on: true }).status).toBe(200);
  expect(engine.handle("POST", "/api/threads/t_fernhill/snooze", { until: now + 7_200_000 }).status).toBe(200);
  expect(engine.handle("POST", "/api/threads/t_invoice/star", { starred: true }).status).toBe(200);
  expect(engine.handle("POST", "/api/threads/t_receipt/move", { folder: "archive" }).status).toBe(200);

  const { counts } = engine.handle("GET", "/api/views").data as { counts: Record<string, number> };
  expect(counts.reply_later).toBe(3);
  expect(counts.set_aside).toBe(2);
  expect(counts.snoozed).toBe(2);

  // Unsnooze brings thread back out of Snoozed.
  expect(engine.handle("POST", "/api/threads/t_fernhill/snooze", { until: null }).status).toBe(200);
  expect((engine.handle("GET", "/api/views/snoozed").data as { threads: unknown[] }).threads.length).toBe(1);

  // Labels CRUD + thread tagging.
  const made = engine.handle("POST", "/api/labels", { name: "Urgent", color: "#b60205" });
  expect(made.status).toBe(200);
  const lid = (made.data as { label: { id: string } }).label.id;
  expect(engine.handle("POST", "/api/threads/t_dinner/labels", { add: [lid] }).status).toBe(200);
  expect((engine.handle("GET", `/api/threads?label=${encodeURIComponent("urgent")}`).data as { threads: { id: string }[] }).threads.map((t) => t.id)).toEqual(["t_dinner"]);
  expect(engine.handle("PATCH", `/api/labels/${lid}`, { name: "Priority" }).status).toBe(200);
  expect(engine.handle("DELETE", `/api/labels/${lid}`).status).toBe(200);

  // Search operators: from:, to:, attachment=images, starred=1, exact, none.
  const imgSearch = engine.handle("GET", "/api/threads?attachment=images").data as { threads: { id: string }[] };
  expect(imgSearch.threads.map((t) => t.id)).toEqual(["t_trail"]);
  const toSearch = engine.handle("GET", "/api/threads?to=travel%40acme.example").data as { threads: { id: string }[] };
  expect(toSearch.threads.length).toBe(2);
  const textSearch = engine.handle("GET", "/api/threads?q=Lebanese").data as { threads: { id: string }[] };
  expect(textSearch.threads.map((t) => t.id)).toEqual(["t_dinner"]);

  // Forward thread into a draft + catch-all custom From alias + undo send cancel + commit to Sent.
  const fwd = engine.handle("POST", "/api/drafts", { forward_thread_id: "t_dinner", from: "Alex Rivera <events@acme.example>" });
  expect(fwd.status).toBe(200);
  const did = (fwd.data as { draft: { id: string; subject: string; text: string } }).draft.id;
  expect((fwd.data as { draft: { subject: string; text: string } }).draft.subject).toBe("Fwd: Re: Dinner on Friday?");
  expect((fwd.data as { draft: { text: string } }).draft.text).toContain("---------- Forwarded message ---------");

  // Invalid From domain rejected; any *@acme.example accepted.
  expect(engine.handle("PATCH", `/api/drafts/${did}`, { from: "spoof@other.example" }).status).toBe(400);
  expect(engine.handle("PATCH", `/api/drafts/${did}`, { to: ["offers@metricpulse.example"], from: "events@acme.example" }).status).toBe(200);

  // Schedule 10s undo -> cancel -> reschedule -> commit.
  expect(engine.handle("POST", `/api/drafts/${did}/schedule`, { delay: 10 }).status).toBe(200);
  expect((engine.handle("GET", `/api/drafts/${did}/schedule`).data as { state: string }).state).toBe("scheduled");
  expect(engine.handle("DELETE", `/api/drafts/${did}/schedule`).status).toBe(200);
  expect((engine.handle("GET", `/api/drafts/${did}/schedule`).data as { state: string }).state).toBe("draft");
  expect(engine.handle("POST", `/api/drafts/${did}/schedule`, { delay: 10 }).status).toBe(200);
  expect(engine.commitDraftSend(did)).toBe(true);
  expect((engine.handle("GET", `/api/drafts/${did}/schedule`).data as { state: string }).state).toBe("sent");

  // Sent folder now contains the forwarded thread, and recipient was screened in.
  const sent = engine.handle("GET", "/api/threads?folder=sent").data as { threads: { subject: string }[] };
  expect(sent.threads.some((t) => t.subject === "Fwd: Re: Dinner on Friday?")).toBe(true);
  expect(engine.handle("GET", "/api/screener").data).toEqual({ senders: [] });
});

test("demo handles optional contacts, collab, invite, push, and passkey routes gracefully without 404s", async () => {
  const contacts = (await (await req("/api/contacts?q=maya")).json()) as { contacts: { email: string; name: string }[] };
  expect(contacts.contacts.some((c) => c.email === "maya@chen.example")).toBe(true);
  expect(await (await req("/api/threads/t_dinner/collab")).json()).toEqual({ shared: false });
  expect(await (await req("/api/messages/m_dinner_1/invite")).json()).toEqual({ invite: null });
  expect(await (await req("/api/push/key")).json()).toEqual({ public_key: "" });
  expect(await (await req("/api/push/subscriptions")).json()).toEqual({ subscriptions: [] });
  expect(await (await req("/api/web/passkeys")).json()).toEqual({ passkeys: [] });
  expect((await post("/auth/passkey/register/options", {})).status).toBe(400);
  expect((await post("/api/import?folder=auto", undefined, { "content-type": "message/rfc822" })).status).toBe(400);
});
