import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { handleEmail } from "../src/ingest";
import worker from "../src/index";
import { createSession, b64url, sha256, unb64url } from "../src/signin";
import { NOTICE } from "../src/watchers";
import type { FakeSocket } from "./runtime";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

const HOST = "mail.example.org";
const OWNER_TOKEN = "owner-token";
const ME = "me@example.org";
const SARA = "sara@example.net";
const ADMIN_ID = "cf-user-admin";

let db: Database;
let env: Env;
let sent: Record<string, unknown>[];
let waits: Promise<unknown>[];
let ns: ReturnType<typeof watchers>;
const ctx = {
  waitUntil: (p: Promise<unknown>) => void waits.push(p),
  passThroughOnException() {},
  get exports() {
    return { Watchers: ns };
  },
} as unknown as ExecutionContext;

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me" });
  db.run("UPDATE web_signin SET cloudflare_client_id = 'cf-client', admin_cloudflare_id = ?, google_client_id = 'g-client'", [ADMIN_ID]);
  sessions = new Map();
  sent = [];
  waits = [];
  ns = watchers();
  env = {
    DB: d1(db),
    BUCKET: r2(),
    API_TOKEN: OWNER_TOKEN,
    EMAIL: {
      send: async (m: Record<string, unknown>) => {
        sent.push(m);
        return { messageId: `sent-${sent.length}@example.org` };
      },
    },
    WATCHERS: ns,
    WEB_HOST: HOST,
    GOOGLE_CLIENT_SECRET: "g-secret",
  } as unknown as Env;
  ns.bindEnv(env);
});

let sessions: Map<string, string>;

/**
 * A browser signed in as `email`: the admin's address is the admin's Cloudflare sign-in, any other a Google sign-in
 * (signin.test.ts follows the sign-ins themselves). One session per address and test.
 */
async function sessionCookie(email: string): Promise<string> {
  let cookie = sessions.get(email);
  if (!cookie) {
    const user = (db.query("SELECT user_id FROM web_logins WHERE email = ?").get(email) as { user_id: string } | null)?.user_id ?? "u_nobody";
    const set = email === ME ? await createSession(env, "owner", "cloudflare", ADMIN_ID) : await createSession(env, user, "google", email);
    cookie = set.split(";")[0];
    sessions.set(email, cookie);
  }
  return cookie;
}

/** A request to the web client's host, signed in as `email` (or as nobody). */
async function web(email: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const cookie = email === null ? null : await sessionCookie(email);
  const res = await worker.fetch(
    new Request(`https://${HOST}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method === "GET" ? {} : { "x-cloudmail": "web", "sec-fetch-site": "same-origin", "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
  return res;
}

async function webJson<T = Record<string, unknown>>(email: string, method: string, path: string, body?: unknown) {
  const res = await web(email, method, path, body);
  return { status: res.status, body: (await res.json()) as T };
}

/** Delivers a message as Email Routing would. */
async function deliver(to: string, from: string, subject: string, text = "hello", extra: Record<string, string> = {}) {
  const headers = { From: from, To: to, Subject: subject, "Message-ID": `<${crypto.randomUUID()}@x>`, ...extra };
  const raw = `${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${text}\r\n`;
  await handleEmail(
    { from: from.match(/<(.+)>/)?.[1] ?? from, to, raw: new Response(raw).body, forward: async () => {} } as unknown as ForwardableEmailMessage,
    env,
  );
}

/** Invites Sara, whose mailbox's address is also her Google account. */
async function inviteSara() {
  const res = await request(env, OWNER_TOKEN, "POST", "/api/users", { name: "sara", mailboxes: [SARA] });
  expect(res.status).toBe(200);
  expect((await request(env, OWNER_TOKEN, "PUT", `/api/web/logins/${encodeURIComponent(SARA)}`, { user: "sara" })).status).toBe(200);
}

type Threads = { threads: { id: string; subject: string; unread: boolean; snoozed_until: number | null }[] };

// ---------- the page ----------

test("signed in, the page comes with a nonce'd CSP; signed out, nothing but the sign-in page", async () => {
  const res = await web(ME, "GET", "/");
  expect(res.status).toBe(200);
  const csp = res.headers.get("content-security-policy")!;
  const nonce = csp.match(/'nonce-([^']+)'/)![1];
  const html = await res.text();
  expect(html).toContain(`nonce="${nonce}"`);
  expect(html).not.toContain("{{nonce}}");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");
  // Another load, another nonce.
  expect((await web(ME, "GET", "/")).headers.get("content-security-policy")).not.toBe(csp);
  // Deep links are the app too; files are served from here.
  expect((await web(ME, "GET", "/archive")).headers.get("content-type")).toContain("text/html");
  expect((await web(ME, "GET", "/app.js")).headers.get("content-type")).toContain("javascript");
  expect((await web(ME, "GET", "/sw.js")).status).toBe(200);
  // Signed out: the sign-in page, and the API answers 401.
  expect((await web(null, "GET", "/")).status).toBe(401);
  expect((await web(null, "GET", "/api/threads")).status).toBe(401);
});

test("the API on the workers.dev host is the bearer-token API it was", async () => {
  expect((await request(env, OWNER_TOKEN, "GET", "/api/me")).status).toBe(200);
  const res = await worker.fetch(new Request("https://cloudmail.test.workers.dev/"), env, ctx);
  expect(res.status).toBe(404);
  // Web off: the host is just another host.
  env = { ...env, WEB_HOST: "" } as Env;
  expect((await worker.fetch(new Request(`https://${HOST}/`), env, ctx)).status).toBe(404);
});

test("every host web enable gave serves the web client; any other host does not", async () => {
  env = { ...env, WEB_HOST: `${HOST}, Mails.Example.org` } as Env;
  for (const host of [HOST, "mails.example.org"]) {
    const res = await worker.fetch(new Request(`https://${host}/`), env, ctx);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Sign in with Cloudflare");
  }
  expect((await worker.fetch(new Request("https://other.example.org/"), env, ctx)).status).toBe(404);
});

test("a signed-in user's session opens their own mail, and only that", async () => {
  await inviteSara();
  await deliver(ME, "Ann <ann@a.example>", "For me");
  await deliver(SARA, "Bob <bob@b.example>", "For Sara");
  const mine = (await request(env, OWNER_TOKEN, "GET", "/api/threads?folder=screener").then((r) => r.json())) as Threads;
  expect(mine.threads.map((t) => t.subject)).toEqual(["For me"]);

  expect((await webJson(ME, "GET", "/api/web/session")).body).toEqual({ user: { name: "owner" }, signed_in_with: "cloudflare", email: null });
  expect((await webJson(SARA, "GET", "/api/web/session")).body).toEqual({ user: { name: "sara" }, signed_in_with: "google", email: SARA });
  const logins = (await (await request(env, OWNER_TOKEN, "GET", "/api/web/logins")).json()) as { logins: unknown[] };
  expect(logins.logins).toEqual([{ email: SARA, user: "sara", source: "google" }]);

  const saras = await webJson<Threads>(SARA, "GET", "/api/threads?folder=screener");
  expect(saras.body.threads.map((t) => t.subject)).toEqual(["For Sara"]);
  expect((await webJson(SARA, "GET", `/api/threads/${mine.threads[0].id}`)).status).toBe(404);
  expect((await webJson(SARA, "GET", `/api/threads/${mine.threads[0].id}/state`)).status).toBe(404);
  expect((await webJson(SARA, "POST", `/api/threads/${mine.threads[0].id}/later`, { on: true })).status).toBe(404);

  // Revoked is out everywhere, the browser included; purged takes the sign-in address too.
  await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara");
  expect((await web(SARA, "GET", "/")).status).toBe(401);
  await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara?purge=1");
  expect(db.query("SELECT COUNT(*) AS n FROM web_logins").get()).toEqual({ n: 0 });
});

test("in the browser nobody is the admin, and a page elsewhere can't post here", async () => {
  for (const path of ["/api/users", "/api/machines", "/api/web/logins", "/api/web/signin"]) expect((await web(ME, "GET", path)).status).toBe(403);
  expect((await web(ME, "POST", "/api/machines")).status).toBe(403);
  expect((await web(ME, "POST", "/api/connect", { code: "x" })).status).toBe(403);
  // Only the admin, with a bearer token, says who may sign in.
  await inviteSara();
  const res = await request(env, "nope", "PUT", "/api/web/logins/a%40b.example", { user: "sara" });
  expect(res.status).toBe(401);

  await deliver(ME, "Ann <ann@a.example>", "Hello");
  const [t] = (await webJson<Threads>(ME, "GET", "/api/threads?folder=screener")).body.threads;
  // No header of ours, or sent from another site: refused.
  expect((await web(ME, "POST", `/api/threads/${t.id}/read`, { unread: true }, { "x-cloudmail": "" })).status).toBe(403);
  expect((await web(ME, "POST", `/api/threads/${t.id}/read`, { unread: true }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await web(ME, "POST", `/api/threads/${t.id}/read`, { unread: true })).status).toBe(200);
});

// ---------- HEY's piles and Gmail's snooze ----------

test("every approved sender's mail is in the Inbox: no Feed, no Paper Trail, no place per sender", async () => {
  for (const [from, subject] of [
    ["Ann <ann@a.example>", "Lunch?"],
    ["News <news@n.example>", "Weekly digest"],
    ["Shop <receipts@s.example>", "Your receipt"],
  ]) {
    await deliver(ME, from, subject);
    const email = from.match(/<(.+)>/)![1];
    expect((await webJson(ME, "POST", `/api/senders/${encodeURIComponent(email)}`, { status: "approved" })).status).toBe(200);
  }
  const view = async (v: string) => (await webJson<Threads>(ME, "GET", `/api/views/${v}`)).body.threads.map((t) => t.subject);
  expect((await view("inbox")).sort()).toEqual(["Lunch?", "Weekly digest", "Your receipt"]);
  for (const gone of ["imbox", "feed", "paper_trail", "nope"]) expect((await webJson(ME, "GET", `/api/views/${gone}`)).status).toBe(404);
  expect((await webJson(ME, "POST", "/api/senders/news%40n.example/category", { category: "feed" })).status).toBe(404);
  const counts = (await webJson<{ counts: Record<string, number> }>(ME, "GET", "/api/views")).body.counts;
  expect(counts).toMatchObject({ inbox_unread: 3 });
  expect(Object.keys(counts).filter((k) => /imbox|feed|paper/.test(k))).toEqual([]);
  // The senders table keeps no place for anyone's mail.
  expect(db.query("SELECT name FROM pragma_table_info('senders') WHERE name = 'category'").all()).toEqual([]);
  // The same mail as the CLI's Inbox.
  expect(((await (await request(env, OWNER_TOKEN, "GET", "/api/threads?folder=inbox")).json()) as Threads).threads).toHaveLength(3);
});

test("Reply Later and Set Aside take a thread out of the Inbox into a pile; snooze until a time, or new mail", async () => {
  await deliver(ME, "Ann <ann@a.example>", "Question");
  await webJson(ME, "POST", "/api/senders/ann%40a.example", { status: "approved" });
  const [t] = (await webJson<Threads>(ME, "GET", "/api/views/inbox")).body.threads;
  const view = async (v: string) => (await webJson<Threads>(ME, "GET", `/api/views/${v}`)).body.threads.map((x) => x.id);

  expect((await webJson(ME, "POST", `/api/threads/${t.id}/later`, { on: true })).status).toBe(200);
  expect(await view("inbox")).toEqual([]);
  expect(await view("reply_later")).toEqual([t.id]);
  expect((await webJson(ME, "GET", `/api/threads/${t.id}/state`)).body).toEqual({ reply_later: true, set_aside: false, snoozed_until: null });
  await webJson(ME, "POST", `/api/threads/${t.id}/later`, { on: false });
  await webJson(ME, "POST", `/api/threads/${t.id}/aside`, { on: true });
  expect(await view("set_aside")).toEqual([t.id]);
  await webJson(ME, "POST", `/api/threads/${t.id}/aside`, { on: false });
  expect((await webJson(ME, "POST", `/api/threads/${t.id}/aside`, { on: "yes" })).status).toBe(400);

  const until = Date.now() + 3600_000;
  expect((await webJson(ME, "POST", `/api/threads/${t.id}/snooze`, { until: Date.now() - 1 })).status).toBe(400);
  expect((await webJson(ME, "POST", `/api/threads/${t.id}/snooze`, { until })).status).toBe(200);
  expect(await view("inbox")).toEqual([]);
  expect(await view("snoozed")).toEqual([t.id]);
  // Its time comes: back, at the top.
  db.run("UPDATE threads SET snoozed_until = ? WHERE id = ?", [Date.now() - 1000, t.id]);
  const back = (await webJson<{ threads: { id: string; sort_at: number }[] }>(ME, "GET", "/api/views/inbox")).body.threads;
  expect(back.map((x) => x.id)).toEqual([t.id]);
  // Or someone writes in it first.
  await webJson(ME, "POST", `/api/threads/${t.id}/snooze`, { until });
  expect(await view("inbox")).toEqual([]);
  await deliver(ME, "Ann <ann@a.example>", "Re: Question", "one more thing", { "In-Reply-To": "<none@x>" });
  db.run("UPDATE threads SET unread = 1 WHERE id = ?", [t.id]);
  expect(await view("inbox")).toContain(t.id);
  expect(await view("snoozed")).toEqual([]);
});

// ---------- reading ----------

test("a message's body is its own page: no scripts, no handlers, no remote images until asked", async () => {
  const html = `<p onclick="steal()">Hi <a href="javascript:alert(1)">x</a> <a href="https://ok.example/">ok</a></p><script>steal()</script>
    <img src="https://tracker.example/p.gif"><iframe src="https://x.example"></iframe><form action="https://x.example"><input name=a>keep</form>
    <meta http-equiv="refresh" content="0;url=https://x.example">`;
  await deliver(ME, "Ann <ann@a.example>", "HTML", `--b\r\nContent-Type: text/html\r\n\r\n${html}\r\n--b--`, {
    "MIME-Version": "1.0",
    "Content-Type": 'multipart/alternative; boundary="b"',
  });
  const [t] = (await webJson<Threads>(ME, "GET", "/api/threads?folder=screener")).body.threads;
  const { messages } = (await webJson<{ messages: { id: string }[] }>(ME, "GET", `/api/threads/${t.id}`)).body;
  const res = await web(ME, "GET", `/api/messages/${messages[0].id}/body`);
  expect(res.status).toBe(200);
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("img-src data:;");
  expect(csp).toContain("sandbox allow-same-origin allow-popups");
  expect(csp).not.toContain("script-src");
  const page = await res.text();
  for (const gone of ["<script", "onclick", "javascript:", "<iframe", "<form", "<input", "http-equiv"]) expect(page).not.toContain(gone);
  expect(page).toContain("keep");
  expect(page).toContain('href="https://ok.example/" target="_blank" rel="noopener noreferrer"');
  expect((await web(ME, "GET", `/api/messages/${messages[0].id}/body?images=1`)).headers.get("content-security-policy")).toContain("img-src data: https: http:");
  // A malformed inline attachment MIME type cannot break out of its cid: data URI.
  await env.BUCKET.put("cid/bad", "png");
  db.run("INSERT INTO attachments (id, message_id, filename, mime_type, size, content_id, inline, r2_key) VALUES (?, ?, ?, ?, ?, ?, 1, ?)", [
    "a_bad",
    messages[0].id,
    "p.png",
    'image/png" onload="x',
    3,
    "badcid@example",
    "cid/bad",
  ]);
  db.run("UPDATE messages SET html_body = ? WHERE id = ?", ['<img src="cid:badcid@example">', messages[0].id]);
  const loaded = (await webJson<{ messages: { html: string }[] }>(ME, "GET", `/api/threads/${t.id}`)).body.messages[0];
  expect(loaded.html).toContain('src="data:application/octet-stream;base64,cG5n"');
  expect(loaded.html).not.toContain("onload");
  // Not someone else's.
  await inviteSara();
  expect((await web(SARA, "GET", `/api/messages/${messages[0].id}/body`)).status).toBe(404);
});

test("pictures, PDFs and text are shown; anything that could run is only downloaded", async () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const res = await webJson<{ message: { attachments: { id: string; filename: string }[] } }>(ME, "POST", "/api/send", {
    to: ["ann@a.example"],
    subject: "Files",
    text: "see",
    attachments: [
      { filename: "a.png", mime_type: "image/png", content: b64("png") },
      { filename: "b.svg", mime_type: "image/svg+xml", content: b64("<svg onload=alert(1)>") },
      { filename: "c.html", mime_type: "text/html", content: b64("<script>") },
      { filename: "d.txt", mime_type: "text/plain", content: b64("plain") },
    ],
  });
  expect(res.status).toBe(200);
  const [png, svg, html, txt] = res.body.message.attachments;
  const shown = await web(ME, "GET", `/api/attachments/${png.id}/preview`);
  expect(shown.status).toBe(200);
  expect(shown.headers.get("content-disposition")).toStartWith("inline");
  expect(shown.headers.get("content-security-policy")).toContain("sandbox");
  expect(shown.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await web(ME, "GET", `/api/attachments/${svg.id}/preview`)).status).toBe(415);
  expect((await web(ME, "GET", `/api/attachments/${html.id}/preview`)).status).toBe(415);
  const text = await web(ME, "GET", `/api/attachments/${txt.id}/preview`);
  expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await text.text()).toBe("plain");
  await inviteSara();
  expect((await web(SARA, "GET", `/api/attachments/${png.id}/preview`)).status).toBe(404);
});

// ---------- undo send ----------

type Schedule = { state: string; error: string | null; send_at: number | null };

test("a draft given a delay is sent by Watchers DO alarm when due, once, unless cancelled first", async () => {
  const mine = (await web(ME, "GET", "/api/watch", undefined, { upgrade: "websocket", origin: `https://${HOST}` })) as Response & { webSocket: FakeSocket };
  const draft = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { to: ["ann@a.example"], subject: "Hi", text: "hello" })).body.draft;
  // Taken back in time: alarm is cleared and nothing goes.
  expect((await webJson(ME, "POST", `/api/drafts/${draft.id}/schedule`, { delay: 10 })).status).toBe(200);
  expect(ns.alarmTime("owner")).not.toBeNull();
  expect((await webJson<Schedule>(ME, "GET", `/api/drafts/${draft.id}/schedule`)).body.state).toBe("scheduled");
  expect((await webJson(ME, "DELETE", `/api/drafts/${draft.id}/schedule`)).status).toBe(200);
  await Promise.all(waits);
  expect(ns.alarmTime("owner")).toBeNull();
  expect(await ns.runDueAlarms(Date.now() + 60_000)).toBe(0);
  expect(sent).toHaveLength(0);
  expect((await webJson<Schedule>(ME, "GET", `/api/drafts/${draft.id}/schedule`)).body.state).toBe("draft");

  // Left alone: Watchers DO alarm sends it and notifies connected sockets.
  await webJson(ME, "POST", `/api/drafts/${draft.id}/schedule`, { delay: 0 });
  expect(ns.alarmTime("owner")).not.toBeNull();
  expect(await ns.runDueAlarms(Date.now() + 1000)).toBe(1);
  expect(sent).toHaveLength(1);
  expect(mine.webSocket.received).toContain(NOTICE);
  expect(ns.alarmTime("owner")).toBeNull();
  expect((await webJson<Schedule>(ME, "GET", `/api/drafts/${draft.id}/schedule`)).body.state).toBe("sent");
  // Too late to take back, and subsequent requests send nothing twice.
  expect((await webJson(ME, "DELETE", `/api/drafts/${draft.id}/schedule`)).status).toBe(404);
  await webJson(ME, "GET", "/api/views");
  await Promise.all(waits);
  expect(sent).toHaveLength(1);

  expect((await webJson(ME, "POST", `/api/drafts/${draft.id}/schedule`, { delay: 0 })).status).toBe(404);
  const other = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { to: ["ann@a.example"], text: "x" })).body.draft;
  expect((await webJson(ME, "POST", `/api/drafts/${other.id}/schedule`, { delay: 600 })).status).toBe(400);
});

test("multiple scheduled drafts share one Watchers DO alarm, re-arming for the next, and normal web API calls do not poll overdue drafts", async () => {
  const first = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { to: ["ann@a.example"], subject: "First", text: "1" })).body.draft;
  const second = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { to: ["ann@a.example"], subject: "Second", text: "2" })).body.draft;

  // Schedule the later one first, then an earlier one: DO alarm moves to the earlier timestamp.
  const s2 = (await webJson<{ send_at: number }>(ME, "POST", `/api/drafts/${second.id}/schedule`, { delay: 20 })).body.send_at;
  expect(ns.alarmTime("owner")).toBe(s2);
  const s1 = (await webJson<{ send_at: number }>(ME, "POST", `/api/drafts/${first.id}/schedule`, { delay: 0 })).body.send_at;
  expect(ns.alarmTime("owner")).toBe(s1);

  // First alarm fires: sends only `first`, then re-arms the alarm for `second`.
  expect(await ns.runDueAlarms(Date.now() + 1000)).toBe(1);
  expect(sent.map((m) => m.subject)).toEqual(["First"]);
  expect(ns.alarmTime("owner")).toBeGreaterThanOrEqual(s2);

  // Cancelling `second` clears the re-armed alarm.
  expect((await webJson(ME, "DELETE", `/api/drafts/${second.id}/schedule`)).status).toBe(200);
  await Promise.all(waits);
  expect(ns.alarmTime("owner")).toBeNull();

  // Normal web API requests no longer fire a per-request D1 `sendOverdue` query on `drafts`.
  const queries: string[] = [];
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = ((sql: string) => {
    queries.push(sql);
    return origPrepare(sql);
  }) as typeof env.DB.prepare;
  waits.length = 0;
  await webJson(ME, "GET", "/api/labels");
  await Promise.all(waits);
  expect(queries.some((q) => q.includes("drafts") && q.includes("send_at"))).toBe(false);
});

test("legacy overdue drafts are drained safely on upgrade; a send that fails stays a draft, saying why", async () => {
  const draft = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { to: ["ann@a.example"], text: "late" })).body.draft;
  db.run("UPDATE drafts SET send_at = ? WHERE id = ?", [Date.now() - 60_000, draft.id]);
  await webJson(ME, "GET", "/api/views");
  await Promise.all(waits);
  expect(sent).toHaveLength(1);
  // Internal sentinel must never leak in the public counts payload.
  const views = await webJson<{ counts: Record<string, unknown> }>(ME, "GET", "/api/views");
  expect("has_overdue_send" in views.body.counts).toBe(false);

  const empty = (await webJson<{ draft: { id: string } }>(ME, "POST", "/api/drafts", { text: "nobody" })).body.draft;
  await webJson(ME, "POST", `/api/drafts/${empty.id}/schedule`, { delay: 0 });
  await ns.runDueAlarms(Date.now() + 1000);
  expect((await webJson<Schedule>(ME, "GET", `/api/drafts/${empty.id}/schedule`)).body).toEqual({ state: "failed", send_at: null, error: "no recipients" });
  expect((await webJson(ME, "GET", `/api/drafts/${empty.id}`)).status).toBe(200);

  // Someone else's draft is nobody's to schedule, and a revoked user's alarm sends nothing.
  await inviteSara();
  expect((await webJson(SARA, "POST", `/api/drafts/${draft.id}/schedule`, { delay: 0 })).status).toBe(404);
  const saraDraft = (await webJson<{ draft: { id: string } }>(SARA, "POST", "/api/drafts", { to: ["ann@a.example"], text: "bye" })).body.draft;
  expect((await webJson(SARA, "POST", `/api/drafts/${saraDraft.id}/schedule`, { delay: 0 })).status).toBe(200);
  await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara");
  await ns.runDueAlarms(Date.now() + 1000);
  expect(sent).toHaveLength(1);
});

// ---------- stars, labels and forwarding ----------

test("in the browser a thread is starred, labelled and forwarded, the forward sent after the undo window", async () => {
  await deliver(ME, "Ann <ann@a.example>", "Trail map", "Route attached.");
  await webJson(ME, "POST", "/api/senders/ann%40a.example", { status: "approved" });
  const [t] = (await webJson<Threads>(ME, "GET", "/api/views/inbox")).body.threads;

  expect((await webJson(ME, "POST", `/api/threads/${t.id}/star`, { starred: true })).status).toBe(200);
  expect((await webJson(ME, "POST", "/api/labels", { name: "Travel", color: "#1d76db" })).status).toBe(200);
  expect((await webJson(ME, "POST", `/api/threads/${t.id}/labels`, { add: ["Travel"] })).status).toBe(200);
  // The Inbox shows both; the Starred view and the label's are searches.
  const [inInbox] = (await webJson<{ threads: { starred: boolean; labels: { name: string }[] }[] }>(ME, "GET", "/api/views/inbox")).body.threads;
  expect(inInbox.starred).toBe(true);
  expect(inInbox.labels.map((l) => l.name)).toEqual(["Travel"]);
  expect((await webJson<Threads>(ME, "GET", "/api/threads?starred=1")).body.threads.map((x) => x.id)).toEqual([t.id]);
  expect((await webJson<Threads>(ME, "GET", "/api/threads?label=Travel")).body.threads.map((x) => x.id)).toEqual([t.id]);
  // A page elsewhere can't change them.
  expect((await web(ME, "POST", `/api/threads/${t.id}/star`, { starred: false }, { "x-cloudmail": "" })).status).toBe(403);

  const { messages } = (await webJson<{ messages: { id: string }[] }>(ME, "GET", `/api/threads/${t.id}`)).body;
  const made = await webJson<{ draft: { id: string; subject: string; text: string } }>(ME, "POST", "/api/drafts", {
    forward_message_id: messages[0].id,
    time_zone: "Europe/Copenhagen",
  });
  expect(made.body.draft.subject).toBe("Fwd: Trail map");
  expect(made.body.draft.text).toContain("---------- Forwarded message ---------\nFrom: Ann <ann@a.example>");
  await webJson(ME, "PATCH", `/api/drafts/${made.body.draft.id}`, { to: ["bo@b.example"], text: `See below.${made.body.draft.text}` });
  await webJson(ME, "POST", `/api/drafts/${made.body.draft.id}/schedule`, { delay: 0 });
  await ns.runDueAlarms(Date.now() + 1000);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ subject: "Fwd: Trail map", to: ["bo@b.example"] });
  expect(String(sent[0].text)).toStartWith("See below.\n\n---------- Forwarded message");
});

test("the page sets no style attribute, which its CSP would refuse", async () => {
  const page = await (await web(ME, "GET", "/app.js")).text();
  expect(page).not.toMatch(/\bstyle:\s*[`"']/);
  expect(page).not.toMatch(/setAttribute\(\s*["']style/);
});

test("versioned assets cache immutably, unversioned ones revalidate with ETag, and /api/web/boot isolates per user", async () => {
  const root = await web(ME, "GET", "/");
  const html = await root.text();
  const ver = html.match(/\/app\.js\?v=([0-9a-f]+)/)?.[1];
  expect(ver).toBeTruthy();
  expect(root.headers.get("link")).toContain(`</app.js?v=${ver}>; rel=modulepreload`);
  expect(root.headers.get("link")).toContain("</api/web/boot?view=inbox>; rel=preload; as=fetch");
  expect((await web(ME, "GET", "/screener")).headers.get("link")).toContain("</api/web/boot?view=screener>; rel=preload; as=fetch");

  const immutable = await web(ME, "GET", `/app.js?v=${ver}`);
  expect(immutable.status).toBe(200);
  expect(immutable.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  const etag = immutable.headers.get("etag")!;
  expect(etag).toBe(`"${ver}"`);

  const unversioned = await web(ME, "GET", "/app.js");
  expect(unversioned.headers.get("cache-control")).toBe("private, no-cache");
  expect((await web(ME, "GET", "/app.js", undefined, { "if-none-match": etag })).status).toBe(304);
  // /sw.js is never immutable, even with a query string.
  expect((await web(ME, "GET", `/sw.js?v=${ver}`)).headers.get("cache-control")).toBe("private, no-cache");
  // /api/web/session carries private, no-store and security headers.
  const sess = await web(ME, "GET", "/api/web/session");
  expect(sess.headers.get("cache-control")).toBe("private, no-store");
  expect(sess.headers.get("x-content-type-options")).toBe("nosniff");

  // /api/web/boot returns only the signed-in user's data and refuses signed-out callers.
  await inviteSara();
  await deliver(ME, "Ann <ann@a.example>", "Mine");
  await deliver(SARA, "Bob <bob@b.example>", "Hers");
  await webJson(ME, "POST", "/api/senders/ann%40a.example", { status: "approved" });
  await webJson(ME, "POST", "/api/labels", { name: "Work", color: "#1d76db" });
  const [myThread] = (await webJson<Threads>(ME, "GET", "/api/views/inbox")).body.threads;
  await webJson(ME, "POST", `/api/threads/${myThread.id}/later`, { on: true });

  expect((await web(null, "GET", "/api/web/boot?view=inbox")).status).toBe(401);
  const myBoot = await webJson<{
    user: { name: string };
    identities: { email: string }[];
    counts: { reply_later: number; screener: number };
    labels: { name: string }[];
    threads: { subject: string }[];
  }>(ME, "GET", "/api/web/boot?view=reply_later");
  expect(myBoot.status).toBe(200);
  expect(myBoot.body.user).toEqual({ name: "owner" });
  expect(myBoot.body.identities.map((i) => i.email)).toEqual([ME]);
  expect(myBoot.body.counts).toMatchObject({ reply_later: 1, screener: 0 });
  expect(myBoot.body.labels.map((l) => l.name)).toEqual(["Work"]);
  expect(myBoot.body.threads.map((t) => t.subject)).toEqual(["Mine"]);

  const saraBoot = await webJson<{
    user: { name: string };
    identities: { email: string }[];
    counts: { reply_later: number; screener: number };
    labels: unknown[];
    senders: { email: string; last_thread_id: string }[];
  }>(SARA, "GET", "/api/web/boot?view=screener");
  expect(saraBoot.body.user).toEqual({ name: "sara" });
  expect(saraBoot.body.identities.map((i) => i.email)).toEqual([SARA]);
  expect(saraBoot.body.counts).toMatchObject({ reply_later: 0, screener: 1 });
  expect(saraBoot.body.labels).toEqual([]);
  expect(saraBoot.body.senders.map((s) => s.email)).toEqual(["bob@b.example"]);
  expect(saraBoot.body.senders[0].last_thread_id).toMatch(/^t_/);
  expect((await webJson(SARA, "GET", `/api/threads/${saraBoot.body.senders[0].last_thread_id}`)).status).toBe(200);

  // /api/web/boot?view=drafts gives the first page of drafts, where the next begins, and how many there are.
  const insertDraft = db.prepare(
    `INSERT INTO drafts (id, user_id, from_address, to_json, cc_json, bcc_json, subject, text_body, reply_to_message_id, created_at, updated_at)
     VALUES (?, 'owner', '', '[]', '[]', '[]', ?, 'body', NULL, ?, ?)`,
  );
  for (let i = 1; i <= 205; i++) insertDraft.run(`d_boot_${i}`, `Draft ${i}`, 1000 + i, 1000 + i);
  type DraftPage = { counts: { drafts: number }; drafts: { id: string; snippet: string; text?: string }[]; next_cursor?: string };
  const draftBoot = await webJson<DraftPage>(ME, "GET", "/api/web/boot?view=drafts");
  expect(draftBoot.status).toBe(200);
  expect(draftBoot.body.counts.drafts).toBe(205);
  expect(draftBoot.body.drafts).toHaveLength(50);
  expect(draftBoot.body.drafts[0]).toMatchObject({ id: "d_boot_205", snippet: "body" });
  expect(draftBoot.body.drafts[0].text).toBeUndefined();
  const nextDrafts = await webJson<DraftPage>(ME, "GET", `/api/drafts?limit=200&cursor=${draftBoot.body.next_cursor}`);
  expect(nextDrafts.body.drafts.map((d) => d.id)).toEqual(Array.from({ length: 155 }, (_, i) => `d_boot_${155 - i}`));
  expect(nextDrafts.body.next_cursor).toBeUndefined();
  expect((await webJson<DraftPage>(ME, "GET", "/api/web/boot?view=drafts&limit=5000")).body.drafts).toHaveLength(200);
  const saraDrafts = await webJson<DraftPage>(SARA, "GET", "/api/web/boot?view=drafts");
  expect(saraDrafts.body.drafts).toEqual([]);
  expect(saraDrafts.body.next_cursor).toBeUndefined();

  // GET /api/threads/:id?state=1 returns pile/snooze state in one request.
  const detail = await webJson<{ thread: { id: string }; state: { reply_later: boolean; set_aside: boolean; snoozed_until: number | null } }>(
    ME,
    "GET",
    `/api/threads/${myThread.id}?state=1`,
  );
  expect(detail.body.state).toEqual({ reply_later: true, set_aside: false, snoozed_until: null });
});

// ---------- live ----------

test("the browser hears of new mail on its user's own socket, opened only from its own page", async () => {
  await inviteSara();
  const open = (email: string, origin: string | null) =>
    web(email, "GET", "/api/watch", undefined, { upgrade: "websocket", ...(origin ? { origin } : {}) });
  expect((await open(ME, "https://evil.example")).status).toBe(403);
  expect((await open(ME, null)).status).toBe(403);
  const mine = await open(ME, `https://${HOST}`);
  expect(mine.status).toBe(101);
  const socket = (mine as Response & { webSocket: FakeSocket }).webSocket;
  expect(ns.sockets("owner").map((a) => a.tags)).toEqual([["machine:web"]]);
  expect(ns.sockets("u_none")).toEqual([]);

  await deliver(SARA, "Bob <bob@b.example>", "For Sara");
  expect(socket.received).toEqual([]);
  await deliver(ME, "Ann <ann@a.example>", "For me");
  expect(socket.received).toEqual([NOTICE]);
  // Signing the owner's machines out leaves the browser's socket; a revoked user loses theirs.
  const saraId = (db.query("SELECT id FROM users WHERE name = 'sara'").get() as { id: string }).id;
  const hers = (await open(SARA, `https://${HOST}`)) as Response & { webSocket: FakeSocket };
  expect(ns.sockets(saraId)).toHaveLength(1);
  await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara");
  expect(hers.webSocket.closed).toBe(4001);
});

test("web, API, attachment, raw and error responses carry security and Cache-Control headers and ignore spoofed X-Forwarded-*", async () => {
  const spoof = { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" };
  const page = await web(ME, "GET", "/", undefined, spoof);
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("permissions-policy")).toContain("camera=()");
  expect(page.headers.get("x-frame-options")).toBe("DENY");
  expect(page.headers.get("cache-control")).toBe("no-store");

  // 405 responses on the web host carry full security headers too.
  for (const res of [await web(null, "POST", "/", undefined, spoof), await web(ME, "POST", "/archive", undefined, spoof)]) {
    expect(res.status).toBe(405);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("permissions-policy")).toContain("camera=()");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  }

  // Direct API host responses (JSON, attachments, raw mail) include baseline security + no-store headers.
  await deliver(ME, "Ann <ann@a.example>", "Raw", "body");
  const listRes = await request(env, OWNER_TOKEN, "GET", "/api/threads?folder=screener");
  expect(listRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(listRes.headers.get("referrer-policy")).toBe("no-referrer");
  expect(listRes.headers.get("cache-control")).toBe("private, no-store");
  const [t] = ((await listRes.json()) as Threads).threads;
  const { messages } = (await (await request(env, OWNER_TOKEN, "GET", `/api/threads/${t.id}`)).json()) as { messages: { id: string }[] };
  const raw = await request(env, OWNER_TOKEN, "GET", `/api/messages/${messages[0].id}/raw`);
  expect(raw.status).toBe(200);
  expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
  expect(raw.headers.get("referrer-policy")).toBe("no-referrer");
  expect(raw.headers.get("cache-control")).toBe("private, no-store");

  const bodyRes = await web(ME, "GET", `/api/messages/${messages[0].id}/body`);
  expect(bodyRes.headers.get("permissions-policy")).toContain("camera=()");
  expect(bodyRes.headers.get("cache-control")).toBe("private, no-store");

  const sentAtt = await request(env, OWNER_TOKEN, "POST", "/api/send", {
    to: ["ann@a.example"],
    subject: "Att",
    text: "x",
    attachments: [{ filename: "f.txt", mime_type: "text/plain", content: Buffer.from("hi").toString("base64") }],
  });
  const attId = ((await sentAtt.json()) as { message: { attachments: { id: string }[] } }).message.attachments[0].id;
  const dl = await request(env, OWNER_TOKEN, "GET", `/api/attachments/${attId}`);
  expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
  expect(dl.headers.get("referrer-policy")).toBe("no-referrer");
  expect(dl.headers.get("cache-control")).toBe("private, no-store");
  const prev = await request(env, OWNER_TOKEN, "GET", `/api/attachments/${attId}/preview`);
  expect(prev.headers.get("referrer-policy")).toBe("no-referrer");
  expect(prev.headers.get("permissions-policy")).toContain("camera=()");
});

// ---------- Stage 2 end-to-end: Passkeys, Web Push, Contacts/.ics, Shared Collab ----------

function cborHead(major: number, n: number): Uint8Array {
  const m = major << 5;
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 0x100) return Uint8Array.of(m | 24, n);
  return Uint8Array.of(m | 25, n >> 8, n & 0xff);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeCborSimple(v: unknown): Uint8Array {
  const enc = new TextEncoder();
  if (typeof v === "number") return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (v instanceof Uint8Array) return concatBytes(cborHead(2, v.length), v);
  if (typeof v === "string") {
    const b = enc.encode(v);
    return concatBytes(cborHead(3, b.length), b);
  }
  if (v instanceof Map) {
    const entries: Uint8Array[] = [];
    for (const [k, val] of v) entries.push(encodeCborSimple(k), encodeCborSimple(val));
    return concatBytes(cborHead(5, v.size), ...entries);
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  return concatBytes(cborHead(5, keys.length), ...keys.flatMap((k) => [encodeCborSimple(k), encodeCborSimple(obj[k])]));
}

function p1363ToDer(sig: Uint8Array): Uint8Array {
  const encInt = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let t = b.subarray(i);
    if (t[0] & 0x80) t = concatBytes(Uint8Array.of(0), t);
    return concatBytes(Uint8Array.of(0x02, t.length), t);
  };
  const r = encInt(sig.subarray(0, 32));
  const s = encInt(sig.subarray(32, 64));
  return concatBytes(Uint8Array.of(0x30, r.length + s.length), r, s);
}

test("Passkeys flow end-to-end through worker.fetch: invite onboarding, sign-in page toggle, /api/web/passkeys CRUD, and session invalidation", async () => {
  // Before any passkey exists on HOST, signed-out page has no Passkey button.
  const beforePage = await web(null, "GET", "/");
  expect(beforePage.status).toBe(401);
  expect(await beforePage.text()).not.toContain("/auth/passkey");

  // Invite Sara (without Google login): web host serves passkey onboarding HTML; API host serves CLI text.
  const invited = (await (await request(env, OWNER_TOKEN, "POST", "/api/users", { name: "sara", mailboxes: [SARA] })).json()) as {
    invite: { code: string };
  };
  const inviteCode = invited.invite.code;
  const webInvite = await web(null, "GET", `/invite/${inviteCode}`);
  expect(webInvite.status).toBe(200);
  expect(webInvite.headers.get("content-type")).toContain("text/html");
  expect(await webInvite.text()).toContain("Create Passkey");

  const apiInvite = await worker.fetch(new Request(`https://cloudmail.test.workers.dev/invite/${inviteCode}`), env, ctx);
  expect(apiInvite.status).toBe(200);
  expect(apiInvite.headers.get("content-type")).toContain("text/plain");
  expect(await apiInvite.text()).toContain("cloudmail connect");

  // Register a real ES256 passkey using the invite code through worker.fetch.
  const optRes = await web(null, "POST", "/auth/passkey/register/options", { invite: inviteCode, name: "Sara Laptop" });
  expect(optRes.status).toBe(200);
  const regCookie = optRes.headers.get("set-cookie")!.split(";")[0];
  const regOpts = (await optRes.json()) as { challenge: string };

  const credId = crypto.getRandomValues(new Uint8Array(32));
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  const cose = new Map<number, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, unb64url(jwk.x!)],
    [-3, unb64url(jwk.y!)],
  ]);
  const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge: regOpts.challenge, origin: `https://${HOST}` }));
  const authData = concatBytes(await sha256(HOST), Uint8Array.of(0x45), new Uint8Array(4), new Uint8Array(16), Uint8Array.of(0, 32), credId, encodeCborSimple(cose));
  const attObj = encodeCborSimple({ fmt: "none", attStmt: {}, authData });

  const verRes = await web(
    null,
    "POST",
    "/auth/passkey/register/verify",
    {
      id: b64url(credId),
      rawId: b64url(credId),
      type: "public-key",
      name: "Sara Laptop",
      response: { clientDataJSON: b64url(clientData), attestationObject: b64url(attObj) },
    },
    { cookie: regCookie },
  );
  expect(verRes.status).toBe(200);
  const pkBody = (await verRes.json()) as { ok: boolean; passkey: { id: string; name: string }; redirect: string };
  expect(pkBody.ok).toBe(true);
  expect(pkBody.passkey.name).toBe("Sara Laptop");
  expect(pkBody.redirect).toBe("/");
  const passkeySession = verRes.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith("__Host-cloudmail-session="))!;
  expect(passkeySession).toBeTruthy();

  // Signed-out sign-in page now offers Passkey sign-in; GET /auth/passkey serves login page.
  const afterPage = await web(null, "GET", "/");
  expect(afterPage.status).toBe(401);
  expect(await afterPage.text()).toContain('href="/auth/passkey"');
  expect((await web(null, "GET", "/auth/passkey")).status).toBe(200);

  // /api/web/session reports signed_in_with: "passkey" and email: null; /api/web/passkeys is NOT blocked by CLI_ONLY.
  const sessRes = await web(null, "GET", "/api/web/session", undefined, { cookie: passkeySession });
  expect(sessRes.status).toBe(200);
  expect(await sessRes.json()).toEqual({ user: { name: "sara" }, signed_in_with: "passkey", email: null });

  const listRes = await web(null, "GET", "/api/web/passkeys", undefined, { cookie: passkeySession });
  expect(listRes.status).toBe(200);
  expect(((await listRes.json()) as { passkeys: { id: string; name: string }[] }).passkeys).toMatchObject([
    { id: pkBody.passkey.id, name: "Sara Laptop" },
  ]);

  // Sign in again with the passkey via /auth/passkey/login/{options,verify}.
  const loginOpt = await web(null, "POST", "/auth/passkey/login/options", {});
  expect(loginOpt.status).toBe(200);
  const loginChallengeCookie = loginOpt.headers.get("set-cookie")!.split(";")[0];
  const { challenge } = (await loginOpt.json()) as { challenge: string };
  const getClientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: `https://${HOST}` }));
  const getAuthData = concatBytes(await sha256(HOST), Uint8Array.of(0x05), Uint8Array.of(0, 0, 0, 1));
  const cdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", getClientData));
  const rawSig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, concatBytes(getAuthData, cdHash)));
  const loginVer = await web(
    null,
    "POST",
    "/auth/passkey/login/verify",
    {
      id: b64url(credId),
      rawId: b64url(credId),
      type: "public-key",
      response: {
        clientDataJSON: b64url(getClientData),
        authenticatorData: b64url(getAuthData),
        signature: b64url(p1363ToDer(rawSig)),
      },
    },
    { cookie: loginChallengeCookie },
  );
  expect(loginVer.status).toBe(200);
  const session2 = loginVer.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith("__Host-cloudmail-session="))!;
  expect(session2).toBeTruthy();

  // Deleting the passkey immediately invalidates its active sessions.
  const delRes = await web(null, "DELETE", `/api/web/passkeys/${pkBody.passkey.id}`, undefined, { cookie: session2 });
  expect(delRes.status).toBe(200);
  expect((await web(null, "GET", "/api/web/session", undefined, { cookie: session2 })).status).toBe(401);
});

test("Web Push routes through worker.fetch, worker.email forwards ctx, and revokeUser deletes push_subscriptions", async () => {
  await inviteSara();
  const keyRes = await webJson<{ public_key: string }>(SARA, "GET", "/api/push/key");
  expect(keyRes.status).toBe(200);
  expect(unb64url(keyRes.body.public_key)).toHaveLength(65);

  const clientKeys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const p256dh = b64url(new Uint8Array((await crypto.subtle.exportKey("raw", clientKeys.publicKey)) as ArrayBuffer));
  const auth = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const endpoint = "https://fcm.googleapis.com/fcm/send/sub-sara-1";

  // CSRF check applies on web host.
  expect((await web(SARA, "POST", "/api/push/subscriptions", { endpoint, keys: { p256dh, auth } }, { "x-cloudmail": "" })).status).toBe(403);
  expect((await webJson(SARA, "POST", "/api/push/subscriptions", { endpoint, keys: { p256dh, auth }, label: "Browser" })).status).toBe(200);
  const subs = await webJson<{ subscriptions: { endpoint: string }[] }>(SARA, "GET", "/api/push/subscriptions");
  expect(subs.body.subscriptions.map((s) => s.endpoint)).toEqual([endpoint]);

  // worker.email passes ctx so push delivery runs via ctx.waitUntil without blocking ingest.
  await webJson(SARA, "POST", "/api/senders/ann%40a.example", { status: "approved" });
  const origFetch = globalThis.fetch;
  const pushedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    pushedUrls.push(u);
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  try {
    waits.length = 0;
    const raw = `From: Ann <ann@a.example>\r\nTo: ${SARA}\r\nSubject: Push test\r\nMessage-ID: <push-1@a.example>\r\n\r\nHello\r\n`;
    await worker.email(
      { from: "ann@a.example", to: SARA, raw: new Response(raw).body, forward: async () => {} } as unknown as ForwardableEmailMessage,
      env,
      ctx,
    );
    expect(waits.length).toBeGreaterThan(0);
    await Promise.all(waits);
    expect(pushedUrls).toEqual([endpoint]);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Revoking Sara deletes her push_subscriptions immediately.
  expect((await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara")).status).toBe(200);
  expect(db.query("SELECT COUNT(*) AS n FROM push_subscriptions").get()).toEqual({ n: 0 });
});

test("Contacts autocomplete and .ics calendar invite + RSVP work end-to-end through worker.fetch", async () => {
  await deliver(ME, "Maya Chen <maya@chen.example>", "Hello", "hi");
  await deliver(ME, "Spam <spam@bad.example>", "Buy now", "nope");
  await webJson(ME, "POST", "/api/senders/maya%40chen.example", { status: "approved" });
  await webJson(ME, "POST", "/api/senders/spam%40bad.example", { status: "blocked" });

  const contacts = await webJson<{ contacts: { email: string; name: string }[] }>(ME, "GET", "/api/contacts?q=maya");
  expect(contacts.status).toBe(200);
  expect(contacts.body.contacts).toEqual([{ email: "maya@chen.example", name: "Maya Chen" }]);
  const blocked = await webJson<{ contacts: { email: string }[] }>(ME, "GET", "/api/contacts?q=spam");
  expect(blocked.body.contacts).toEqual([]);

  // Inbound .ics calendar invite parsed via GET /api/messages/:id/invite and RSVP'd via POST /api/messages/:id/rsvp.
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    "UID:evt-web-1@chen.example",
    "DTSTART:20260512T150000Z",
    "DTEND:20260512T160000Z",
    "SUMMARY:Design Review",
    "LOCATION:Room 4",
    "ORGANIZER;CN=Maya Chen:mailto:maya@chen.example",
    `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION:mailto:${ME}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const mime = [
    "--cal",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See invite attached.",
    "--cal",
    'Content-Type: text/calendar; method=REQUEST; name="invite.ics"',
    'Content-Disposition: attachment; filename="invite.ics"',
    "",
    ics,
    "--cal--",
  ].join("\r\n");
  await deliver(ME, "Maya Chen <maya@chen.example>", "Invite: Design Review", mime, {
    "MIME-Version": "1.0",
    "Content-Type": 'multipart/mixed; boundary="cal"',
  });
  const [thread] = (await webJson<Threads>(ME, "GET", "/api/views/inbox")).body.threads;
  const { messages } = (await webJson<{ messages: { id: string }[] }>(ME, "GET", `/api/threads/${thread.id}`)).body;
  const msgId = messages[0].id;

  const inv = await webJson<{ invite: { summary: string; location: string; uid: string }; filename: string; attachment_id: string }>(
    ME,
    "GET",
    `/api/messages/${msgId}/invite`,
  );
  expect(inv.status).toBe(200);
  expect(inv.body.invite).toMatchObject({ summary: "Design Review", location: "Room 4", uid: "evt-web-1@chen.example" });
  expect(inv.body.filename).toBe("invite.ics");

  const rsvp = await webJson<{ ok: boolean; status: string }>(ME, "POST", `/api/messages/${msgId}/rsvp`, { status: "accepted" });
  expect(rsvp.status).toBe(200);
  expect(rsvp.body).toMatchObject({ ok: true, status: "accepted" });
  expect(sent).toHaveLength(1);
  expect(sent[0].subject).toBe("Accepted: Design Review");
});

test("Shared-mailbox collaboration routes through worker.fetch, notifies on reply drafts, and clears assignee on user purge", async () => {
  await inviteSara();
  const SUPPORT = "support@example.org";
  expect((await request(env, OWNER_TOKEN, "PUT", `/api/mailboxes/${encodeURIComponent(SUPPORT)}`, { name: "Support", screen: false })).status).toBe(200);
  expect((await request(env, OWNER_TOKEN, "POST", `/api/mailboxes/${encodeURIComponent(SUPPORT)}/members`, { user: "sara" })).status).toBe(200);

  // /api/web/boot exposes shared_mailboxes for shared members (empty for personal-only).
  const ownerBoot = await webJson<{ shared_mailboxes: string[] }>(ME, "GET", "/api/web/boot?view=inbox");
  expect(ownerBoot.body.shared_mailboxes).toEqual([SUPPORT]);
  const saraBoot = await webJson<{ shared_mailboxes: string[] }>(SARA, "GET", "/api/web/boot?view=inbox");
  expect(saraBoot.body.shared_mailboxes).toEqual([SUPPORT]);

  await deliver(SUPPORT, "Customer <cust@c.example>", "Need help", "Order #99");
  await deliver(ME, "Friend <friend@f.example>", "Personal", "hi");
  await webJson(ME, "POST", "/api/senders/friend%40f.example", { status: "approved" });

  const ownerInbox = (await webJson<Threads>(ME, "GET", "/api/views/inbox")).body.threads;
  const ownerShared = ownerInbox.find((t) => t.subject === "Need help")!;
  const ownerPersonal = ownerInbox.find((t) => t.subject === "Personal")!;
  const [saraShared] = (await webJson<Threads>(SARA, "GET", "/api/views/inbox")).body.threads;

  // Personal thread returns { shared: false }.
  expect((await webJson(ME, "GET", `/api/threads/${ownerPersonal.id}/collab`)).body).toEqual({ shared: false });

  // Assign + internal note sync across owner and sara's separate thread IDs.
  expect((await webJson(ME, "POST", `/api/threads/${ownerShared.id}/assign`, { user: "sara" })).status).toBe(200);
  const noteRes = await webJson<{ note: { id: string; body: string } }>(ME, "POST", `/api/threads/${ownerShared.id}/notes`, {
    body: "Refund approved internally",
  });
  expect(noteRes.status).toBe(200);

  // Sara starting a reply draft notifies owner's WS and appears in drafting collision guard.
  const ownerWs = (await web(ME, "GET", "/api/watch", undefined, { upgrade: "websocket", origin: `https://${HOST}` })) as Response & {
    webSocket: FakeSocket;
  };
  const { messages: saraMsgs } = (await webJson<{ messages: { id: string }[] }>(SARA, "GET", `/api/threads/${saraShared.id}`)).body;
  expect((await webJson(SARA, "POST", "/api/drafts", { to: ["cust@c.example"], subject: "Re: Need help", text: "On it", reply_to_message_id: saraMsgs[0].id })).status).toBe(200);
  await Promise.all(waits);
  expect(ownerWs.webSocket.received).toContain(NOTICE);

  const ownerCollab = await webJson<{
    shared: boolean;
    assignee: string | null;
    notes: { id: string; body: string; mine: boolean }[];
    drafting: { user: string }[];
  }>(ME, "GET", `/api/threads/${ownerShared.id}/collab`);
  expect(ownerCollab.body.shared).toBe(true);
  expect(ownerCollab.body.assignee).toBe("sara");
  expect(ownerCollab.body.notes).toMatchObject([{ id: noteRes.body.note.id, body: "Refund approved internally", mine: true }]);
  expect(ownerCollab.body.drafting.map((d) => d.user)).toEqual(["sara"]);

  // Purging Sara clears shared_thread_state.assignee_user_id.
  expect((await request(env, OWNER_TOKEN, "DELETE", "/api/users/sara?purge=1")).status).toBe(200);
  expect(db.query("SELECT assignee_user_id FROM shared_thread_state").all()).toEqual([{ assignee_user_id: null }]);
});

test("POST /api/import works end-to-end through worker.fetch for bearer CLI and Web PWA sessions with CSRF & admin guards", async () => {
  await inviteSara();
  const eml = [
    "From: Maya Chen <maya@chen.example>",
    `To: ${ME}`,
    "Subject: Imported receipt",
    "Date: Mon, 02 Feb 2026 10:00:00 +0000",
    "Message-ID: <imp-e2e-1@chen.example>",
    "X-Gmail-Labels: Inbox,Unread,Starred,Receipts",
    "",
    "Order #4412 confirmed.",
  ].join("\r\n");

  // 1. Web session missing CSRF header is refused (403); cross-site is refused (403).
  const cookie = await sessionCookie(ME);
  const noCsrf = await worker.fetch(
    new Request(`https://${HOST}/api/import?folder=auto`, {
      method: "POST",
      headers: { cookie, "content-type": "message/rfc822" },
      body: eml,
    }),
    env,
    ctx,
  );
  expect(noCsrf.status).toBe(403);

  // 2. Web session cannot use ?user=sara (browser sessions are never admin -> 403).
  const webOtherUser = await worker.fetch(
    new Request(`https://${HOST}/api/import?folder=auto&user=sara`, {
      method: "POST",
      headers: { cookie, "x-cloudmail": "web", "sec-fetch-site": "same-origin", "content-type": "message/rfc822" },
      body: eml,
    }),
    env,
    ctx,
  );
  expect(webOtherUser.status).toBe(403);

  // 3. Valid Web session POST imports the message, creates custom label, and deduplicates on retry.
  const webImp = await worker.fetch(
    new Request(`https://${HOST}/api/import?folder=auto`, {
      method: "POST",
      headers: { cookie, "x-cloudmail": "web", "sec-fetch-site": "same-origin", "content-type": "message/rfc822" },
      body: eml,
    }),
    env,
    ctx,
  );
  expect(webImp.status).toBe(200);
  const impData = (await webImp.json()) as { ok: boolean; status: string; thread_id: string };
  expect(impData).toMatchObject({ ok: true, status: "imported" });
  expect(impData.thread_id).toMatch(/^t_/);

  const webDup = await worker.fetch(
    new Request(`https://${HOST}/api/import?folder=auto`, {
      method: "POST",
      headers: { cookie, "x-cloudmail": "web", "sec-fetch-site": "same-origin", "content-type": "message/rfc822" },
      body: eml,
    }),
    env,
    ctx,
  );
  expect(webDup.status).toBe(200);
  expect(await webDup.json()).toMatchObject({ ok: true, status: "duplicate", thread_id: impData.thread_id });

  const inbox = (await webJson<{ threads: { id: string; starred: boolean; unread: boolean; labels: { name: string }[] }[] }>(ME, "GET", "/api/views/inbox")).body.threads;
  expect(inbox).toHaveLength(1);
  expect(inbox[0]).toMatchObject({ id: impData.thread_id, starred: true, unread: true });
  expect(inbox[0].labels.map((l) => l.name)).toEqual(["Receipts"]);

  // 4. Admin bearer token can import directly into Sara's mailbox via ?user=sara.
  const saraEml = eml.replace(ME, SARA).replace("<imp-e2e-1@chen.example>", "<imp-e2e-sara@chen.example>");
  const adminImp = await worker.fetch(
    new Request("https://cloudmail.test.workers.dev/api/import?folder=auto&user=sara", {
      method: "POST",
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "message/rfc822" },
      body: saraEml,
    }),
    env,
    ctx,
  );
  expect(adminImp.status).toBe(200);
  expect(await adminImp.json()).toMatchObject({ ok: true, status: "imported" });
  const saraInbox = (await webJson<Threads>(SARA, "GET", "/api/views/inbox")).body.threads;
  expect(saraInbox.map((t) => t.subject)).toEqual(["Imported receipt"]);
});
