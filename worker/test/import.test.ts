import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { decodeRfc2047, handleImportApi, MAX_IMPORT_BYTES, parseGmailLabels } from "../src/import";
import { handleEmail } from "../src/ingest";
import { type Caller, OWNER } from "../src/users";
import type { FakeSocket } from "./runtime";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

let db: Database;
let env: Env;
let bucket: ReturnType<typeof r2>;
let ns: ReturnType<typeof watchers>;
let sentCalls: unknown[];

const OWNER_TOKEN = "owner-token";
const ME = "me@example.org";
const SARA_EMAIL = "sara@example.org";

const OWNER_CALLER: Caller = { id: OWNER, name: OWNER, admin: true, machine: null };

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me", screen: true });
  ns = watchers();
  bucket = r2();
  sentCalls = [];
  env = {
    DB: d1(db),
    BUCKET: bucket,
    WATCHERS: ns,
    API_TOKEN: OWNER_TOKEN,
    EMAIL: {
      send: async (m: unknown) => {
        sentCalls.push(m);
        return { messageId: `sent-${sentCalls.length}@example.org` };
      },
    },
  } as unknown as Env;
  ns.bindEnv(env);
});

function buildEml(opts: {
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  date?: string;
  messageId?: string | null;
  inReplyTo?: string;
  references?: string;
  gmailLabels?: string | string[];
  extraHeaders?: string[];
  body?: string;
  contentType?: string;
}): string {
  const lines: string[] = [];
  if (opts.from !== undefined) lines.push(`From: ${opts.from}`);
  else lines.push("From: Alice <alice@other.net>");
  if (opts.to !== undefined) lines.push(`To: ${opts.to}`);
  else lines.push(`To: ${ME}`);
  if (opts.cc) lines.push(`Cc: ${opts.cc}`);
  if (opts.bcc) lines.push(`Bcc: ${opts.bcc}`);
  if (opts.subject !== undefined) lines.push(`Subject: ${opts.subject}`);
  else lines.push("Subject: Historical message");
  if (opts.date !== undefined) lines.push(`Date: ${opts.date}`);
  else lines.push("Date: Mon, 15 Jan 2018 10:30:00 +0000");
  if (opts.messageId !== null) {
    lines.push(`Message-ID: ${opts.messageId ?? `<${crypto.randomUUID()}@mail.gmail.com>`}`);
  }
  if (opts.inReplyTo) lines.push(`In-Reply-To: ${opts.inReplyTo}`);
  if (opts.references) lines.push(`References: ${opts.references}`);
  if (opts.gmailLabels !== undefined) {
    const list = Array.isArray(opts.gmailLabels) ? opts.gmailLabels : [opts.gmailLabels];
    for (const v of list) lines.push(`X-Gmail-Labels: ${v}`);
  }
  if (opts.extraHeaders) lines.push(...opts.extraHeaders);
  if (opts.contentType) lines.push(`Content-Type: ${opts.contentType}`);
  else lines.push("Content-Type: text/plain; charset=utf-8");
  return `${lines.join("\r\n")}\r\n\r\n${opts.body ?? "Hello from Takeout archive."}\r\n`;
}

async function importEml(
  raw: string | Uint8Array | ReadableStream<Uint8Array> | null,
  {
    query = "",
    caller = OWNER_CALLER,
    method = "POST",
    path = "/api/import",
    contentType = "message/rfc822" as string | null,
    extraHeaders = {} as Record<string, string>,
  } = {},
) {
  const url = new URL(`https://cloudmail.test.workers.dev${path}${query ? `?${query}` : ""}`);
  const headers: Record<string, string> = { ...extraHeaders };
  if (contentType !== null) headers["content-type"] = contentType;
  const body = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
  const req = new Request(url.toString(), {
    method,
    headers,
    body: body ?? undefined,
  });
  const res = await handleImportApi(req, env, caller, url);
  if (!res) return null;
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, res };
}

async function api<T = Record<string, unknown>>(method: string, path: string, body?: unknown, token = OWNER_TOKEN) {
  const res = await request(env, token, method, path, body);
  return { status: res.status, body: (await res.json()) as T };
}

async function createUserCaller(name: string, mailboxList: string[]): Promise<{ caller: Caller; token: string }> {
  const created = await api<{ invite: { code: string } }>("POST", "/api/users", { name, mailboxes: mailboxList });
  expect(created.status).toBe(200);
  const redeemed = await api<{ token: string }>("POST", "/api/connect", { code: created.body.invite.code }, "");
  expect(redeemed.status).toBe(200);
  const row = db.query("SELECT id FROM users WHERE name = ?").get(name) as { id: string };
  return {
    caller: { id: row.id, name, admin: false, machine: "k_test" },
    token: redeemed.body.token,
  };
}

// ---------- Unit tests: RFC 2047 & X-Gmail-Labels ----------

test("parseGmailLabels decodes RFC 2047 Q/B, folded multi-byte UTF-8, quoted commas, and multiple headers", () => {
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: "Inbox,Important,Opened,Category Personal" },
    ]),
  ).toEqual(["Inbox", "Important", "Opened", "Category Personal"]);

  // Entire header Q-encoded with literal space (real Gmail Takeout format)
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: "=?UTF-8?Q?Inbox,Category Personal,Work/Clients,Caf=C3=A9?=" },
    ]),
  ).toEqual(["Inbox", "Category Personal", "Work/Clients", "Café"]);

  // Multi-chunk Q-encoded UTF-8 sequence split mid-character across fold
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: "=?UTF-8?Q?Inbox,Caf=C3?= =?UTF-8?Q?=A9,Starred?=" },
    ]),
  ).toEqual(["Inbox", "Café", "Starred"]);

  // Mixed quoted comma token + Base64 Japanese label + escaped quotes
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: 'Inbox,"Tax, 2025",=?UTF-8?B?5pel5pys6Kqe?=,"Team ""Alpha""",Starred' },
    ]),
  ).toEqual(["Inbox", "Tax, 2025", "日本語", 'Team "Alpha"', "Starred"]);

  // Quoted RFC 2047 token containing encoded comma (=2C)
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: '"=?UTF-8?Q?Receipts=2C_2024?=",Unread' },
    ]),
  ).toEqual(["Receipts, 2024", "Unread"]);

  // ISO-8859-1 + RFC 2231 language tag + multiple headers + case-insensitive dedupe
  expect(
    parseGmailLabels([
      { key: "x-gmail-labels", value: "=?ISO-8859-1*fr?Q?Caf=E9?=,work_projects" },
      { key: "x-gmail-labels", value: "WORK_PROJECTS,Starred" },
    ]),
  ).toEqual(["Café", "work_projects", "Starred"]);

  // Malformed base64 degrades gracefully without throwing
  expect(decodeRfc2047("=?UTF-8?B?!!!invalid!!!?=")).toBe("=?UTF-8?B?!!!invalid!!!?=");
});

// ---------- Routing, HTTP methods, Content-Type, query validation, 25 MiB cap ----------

test("routing, HTTP method, Content-Type, query param validation, and 25 MiB size cap", async () => {
  // Non-matching path returns null
  expect(await importEml(buildEml({}), { path: "/api/threads" })).toBeNull();

  // Non-POST on /api/import returns 405
  for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
    const res = await importEml(null, { method });
    expect(res?.status).toBe(405);
  }

  // Invalid Content-Type returns 415; valid variants (empty, message/rfc822; charset=..., application/octet-stream) succeed
  const badCt = await importEml(buildEml({}), { contentType: "application/json" });
  expect(badCt?.status).toBe(415);

  const ctParams = await importEml(buildEml({ messageId: "<ct-1@x>" }), {
    contentType: "message/rfc822; charset=utf-8",
  });
  expect(ctParams?.status).toBe(200);

  const ctOctet = await importEml(buildEml({ messageId: "<ct-2@x>" }), {
    contentType: "application/octet-stream",
  });
  expect(ctOctet?.status).toBe(200);

  const ctEmpty = await importEml(buildEml({ messageId: "<ct-3@x>" }), {
    contentType: null,
  });
  expect(ctEmpty?.status).toBe(200);

  // Invalid folder and boolean flags return 400
  expect((await importEml(buildEml({}), { query: "folder=screener" }))?.status).toBe(400);
  expect((await importEml(buildEml({}), { query: "folder=blocked" }))?.status).toBe(400);
  expect((await importEml(buildEml({}), { query: "include_spam=yes" }))?.status).toBe(400);
  expect((await importEml(buildEml({}), { query: "preserve_labels=2" }))?.status).toBe(400);
  expect((await importEml(buildEml({}), { query: "approve_sent=nope" }))?.status).toBe(400);

  // Empty body returns 400
  expect((await importEml(null))?.status).toBe(400);
  expect((await importEml(new Uint8Array(0)))?.status).toBe(400);

  // 25 MiB cap via Content-Length header -> 413 immediately
  const tooBigHeader = await importEml(buildEml({}), {
    extraHeaders: { "content-length": String(MAX_IMPORT_BYTES + 1) },
  });
  expect(tooBigHeader?.status).toBe(413);

  // 25 MiB cap via actual streamed byte length (no Content-Length header) -> 413
  let pushed = 0;
  const chunkSize = 1024 * 1024;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pushed >= MAX_IMPORT_BYTES + chunkSize) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(chunkSize));
      pushed += chunkSize;
    },
  });
  const tooBigStream = await importEml(oversizedStream);
  expect(tooBigStream?.status).toBe(413);
});

// ---------- X-Gmail-Labels semantics: Inbox, Sent, Starred, Unread, Skip, Custom Labels ----------

test("X-Gmail-Labels maps Inbox, Sent, Starred, Unread, system skips, include_spam/trash, and custom UTF-8 labels", async () => {
  // 1. Spam, Trash, Draft skipped by default (0 DB rows, 0 R2 objects)
  const spamRes = await importEml(buildEml({ gmailLabels: "Spam,Important", messageId: "<spam-1@x>" }));
  expect(spamRes?.status).toBe(200);
  expect(spamRes?.body).toEqual({ ok: true, status: "skipped", reason: "spam" });

  const trashRes = await importEml(buildEml({ gmailLabels: "Trash,Category Promotions", messageId: "<trash-1@x>" }));
  expect(trashRes?.status).toBe(200);
  expect(trashRes?.body).toEqual({ ok: true, status: "skipped", reason: "trash" });

  const draftRes = await importEml(
    buildEml({ gmailLabels: "Draft,Work", messageId: "<draft-1@x>" }),
    { query: "include_spam=1&include_trash=1" },
  );
  expect(draftRes?.status).toBe(200);
  expect(draftRes?.body).toEqual({ ok: true, status: "skipped", reason: "draft" });

  expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  expect(bucket.objects.size).toBe(0);

  // 2. include_spam=1 and include_trash=1 import them into archive without creating Spam/Trash labels
  const spamIncluded = await importEml(buildEml({ gmailLabels: "Spam,Category Social", messageId: "<spam-2@x>" }), {
    query: "include_spam=1",
  });
  expect(spamIncluded?.body).toMatchObject({ ok: true, status: "imported" });

  const trashIncluded = await importEml(buildEml({ gmailLabels: "Trash", messageId: "<trash-2@x>" }), {
    query: "include_trash=1",
  });
  expect(trashIncluded?.body).toMatchObject({ ok: true, status: "imported" });

  const spamThread = (await api<{ thread: { folder: string; unread: boolean; labels: unknown[] } }>(
    "GET",
    `/api/threads/${spamIncluded!.body.thread_id}`,
  )).body.thread;
  expect(spamThread.folder).toBe("archive");
  expect(spamThread.unread).toBe(false);
  expect(spamThread.labels).toEqual([]);

  // 3. Read Inbox message (no Unread label -> unread=false!) + Starred + Category Promotions ignored + custom RFC 2047 UTF-8 labels
  const tooLongLabel = "x".repeat(130);
  const readInbox = await importEml(
    buildEml({
      messageId: "<inbox-read@x>",
      subject: "Q4 Planning",
      gmailLabels: `=?UTF-8?Q?Inbox,Starred,Important,Opened,Archived,Chat,Snoozed,Category Promotions,Work/Clients,Caf=C3=A9?=,"Tax, 2025",=?UTF-8?B?5pel5pys6Kqe?=,${tooLongLabel}`,
    }),
  );
  expect(readInbox?.status).toBe(200);
  expect(readInbox?.body).toMatchObject({ ok: true, status: "imported" });

  const tRead = (await api<{
    thread: { folder: string; unread: boolean; starred: boolean; labels: { name: string; color: string }[] };
  }>("GET", `/api/threads/${readInbox!.body.thread_id}`)).body.thread;
  expect(tRead.folder).toBe("inbox");
  expect(tRead.unread).toBe(false);
  expect(tRead.starred).toBe(true);
  expect(tRead.labels.map((l) => l.name)).toEqual(["Café", "Tax, 2025", "Work/Clients", "日本語"]);
  // Distinct palette colors assigned across newly created labels
  expect(new Set(tRead.labels.map((l) => l.color)).size).toBe(4);

  // Searchable by custom label & starred=1
  const byLabel = await api<{ threads: { id: string }[] }>("GET", `/api/threads?label=${encodeURIComponent("Café")}`);
  expect(byLabel.body.threads.map((t) => t.id)).toEqual([readInbox!.body.thread_id]);
  const byStar = await api<{ threads: { id: string }[] }>("GET", "/api/threads?starred=1");
  expect(byStar.body.threads.map((t) => t.id)).toEqual([readInbox!.body.thread_id]);

  // Existing custom label matched case-insensitively without creating duplicates
  const reuseLabel = await importEml(
    buildEml({
      messageId: "<reuse-label@x>",
      gmailLabels: "Inbox,WORK/CLIENTS",
    }),
  );
  expect(reuseLabel?.body).toMatchObject({ ok: true, status: "imported" });
  const labelNames = (await api<{ labels: { name: string }[] }>("GET", "/api/labels")).body.labels.map((l) => l.name);
  expect(labelNames).toEqual(["Café", "Tax, 2025", "Work/Clients", "日本語"]);

  // 4. Unread Inbox message -> unread=true
  const unreadInbox = await importEml(
    buildEml({
      messageId: "<inbox-unread@x>",
      gmailLabels: "Inbox,Unread",
    }),
  );
  const tUnread = (await api<{ thread: { folder: string; unread: boolean; starred: boolean } }>(
    "GET",
    `/api/threads/${unreadInbox!.body.thread_id}`,
  )).body.thread;
  expect(tUnread.folder).toBe("inbox");
  expect(tUnread.unread).toBe(true);
  expect(tUnread.starred).toBe(false);

  // 5. preserve_labels=0 skips custom labels while keeping folder/star/unread
  const noLabels = await importEml(
    buildEml({
      messageId: "<no-labels@x>",
      gmailLabels: "Inbox,Starred,ShouldNotExist",
    }),
    { query: "preserve_labels=0" },
  );
  const tNoLabels = (await api<{ thread: { folder: string; starred: boolean; labels: unknown[] } }>(
    "GET",
    `/api/threads/${noLabels!.body.thread_id}`,
  )).body.thread;
  expect(tNoLabels.folder).toBe("inbox");
  expect(tNoLabels.starred).toBe(true);
  expect(tNoLabels.labels).toEqual([]);
  const allLabels = (await api<{ labels: { name: string }[] }>("GET", "/api/labels")).body.labels;
  expect(allLabels.map((l) => l.name)).not.toContain("ShouldNotExist");

  // 6. Sent message (even from old Gmail address) -> outgoing=true, archive, last_sent_at set
  const sentRes = await importEml(
    buildEml({
      from: "Me Old <old.me@gmail.com>",
      to: "Friend <friend@partner.org>",
      date: "Wed, 14 Feb 2019 12:00:00 +0000",
      messageId: "<sent-1@x>",
      gmailLabels: "Sent,Opened",
    }),
  );
  const sentDetail = (await api<{
    thread: { folder: string; unread: boolean; last_at: number };
    messages: { outgoing: boolean; date: number }[];
  }>("GET", `/api/threads/${sentRes!.body.thread_id}`)).body;
  expect(sentDetail.thread.folder).toBe("archive");
  expect(sentDetail.thread.unread).toBe(false);
  expect(sentDetail.messages[0].outgoing).toBe(true);
  expect(sentDetail.thread.last_at).toBe(Date.parse("Wed, 14 Feb 2019 12:00:00 +0000"));
  const sentList = (await api<{ threads: { id: string }[] }>("GET", "/api/threads?folder=sent")).body.threads;
  expect(sentList.map((t) => t.id)).toContain(sentRes!.body.thread_id);

  // 7. Sent + Inbox with folder=auto -> outgoing=true AND lands in inbox; with folder=archive -> archive
  const sentInboxAuto = await importEml(
    buildEml({
      from: "old.me@gmail.com",
      to: "old.me@gmail.com",
      messageId: "<sent-inbox-auto@x>",
      gmailLabels: "Sent,Inbox",
    }),
  );
  const tSentInbox = (await api<{ thread: { folder: string }; messages: { outgoing: boolean }[] }>(
    "GET",
    `/api/threads/${sentInboxAuto!.body.thread_id}`,
  )).body;
  expect(tSentInbox.thread.folder).toBe("inbox");
  expect(tSentInbox.messages[0].outgoing).toBe(true);

  const sentInboxArchive = await importEml(
    buildEml({
      from: "old.me@gmail.com",
      to: "old.me@gmail.com",
      messageId: "<sent-inbox-arch@x>",
      gmailLabels: "Sent,Inbox",
    }),
    { query: "folder=archive" },
  );
  const tSentArch = (await api<{ thread: { folder: string } }>(
    "GET",
    `/api/threads/${sentInboxArchive!.body.thread_id}`,
  )).body;
  expect(tSentArch.thread.folder).toBe("archive");

  // 8. folder=inbox and folder=archive override for incoming messages
  const forcedInbox = await importEml(
    buildEml({ messageId: "<forced-inbox@x>", gmailLabels: "Archived" }),
    { query: "folder=inbox" },
  );
  expect(
    (await api<{ thread: { folder: string } }>("GET", `/api/threads/${forcedInbox!.body.thread_id}`)).body.thread.folder,
  ).toBe("inbox");

  const forcedArchive = await importEml(
    buildEml({ messageId: "<forced-archive@x>", gmailLabels: "Inbox" }),
    { query: "folder=archive" },
  );
  expect(
    (await api<{ thread: { folder: string } }>("GET", `/api/threads/${forcedArchive!.body.thread_id}`)).body.thread.folder,
  ).toBe("archive");

  // 9. Outgoing detection via concrete mailbox From vs self-received in Inbox vs catch-all
  addMailbox(db, "*@wild.example", { name: "Wild", position: 1 });
  const ownSentNoLabel = await importEml(
    buildEml({ from: ME, to: "bob@other.net", messageId: "<own-concrete@x>" }),
  );
  const tOwnSent = (await api<{ thread: { folder: string }; messages: { outgoing: boolean }[] }>(
    "GET",
    `/api/threads/${ownSentNoLabel!.body.thread_id}`,
  )).body;
  expect(tOwnSent.messages[0].outgoing).toBe(true);
  expect(tOwnSent.thread.folder).toBe("archive");

  const selfInbox = await importEml(
    buildEml({ from: ME, to: ME, messageId: "<self-inbox@x>", gmailLabels: "Inbox" }),
  );
  const tSelfInbox = (await api<{ thread: { folder: string }; messages: { outgoing: boolean }[] }>(
    "GET",
    `/api/threads/${selfInbox!.body.thread_id}`,
  )).body;
  expect(tSelfInbox.messages[0].outgoing).toBe(false);
  expect(tSelfInbox.thread.folder).toBe("inbox");

  const wildFrom = await importEml(
    buildEml({ from: "random@wild.example", to: ME, messageId: "<wild-from@x>", gmailLabels: "Inbox" }),
  );
  expect(
    (await api<{ messages: { outgoing: boolean }[] }>("GET", `/api/threads/${wildFrom!.body.thread_id}`)).body
      .messages[0].outgoing,
  ).toBe(false);
});

// ---------- Historical dates, multi-message threading (forward & out-of-order), attachments, FTS5 ----------

test("preserves historical dates, threads forward and out-of-order imports accurately, saves attachments to R2, and indexes FTS5", async () => {
  const d1 = Date.parse("Mon, 10 Jun 2019 08:00:00 +0000");
  const d2 = Date.parse("Tue, 11 Jun 2019 09:30:00 +0000");
  const d3 = Date.parse("Wed, 12 Jun 2019 14:45:00 +0000");

  // Forward order: M1 (incoming, archive) -> M2 (outgoing reply, Sent) -> M3 (incoming reply, Inbox + Unread + Starred)
  const f1 = await importEml(
    buildEml({
      from: "Alice <alice@acme.test>",
      to: ME,
      subject: "Solar panel quote",
      date: "Mon, 10 Jun 2019 08:00:00 +0000",
      messageId: "<fwd-1@acme.test>",
      gmailLabels: "Archived",
      body: "Here is the initial solar estimate.",
    }),
  );
  const f2 = await importEml(
    buildEml({
      from: ME,
      to: "Alice <alice@acme.test>",
      subject: "Re: Solar panel quote",
      date: "Tue, 11 Jun 2019 09:30:00 +0000",
      messageId: "<fwd-2@example.org>",
      inReplyTo: "<fwd-1@acme.test>",
      references: "<fwd-1@acme.test>",
      gmailLabels: "Sent",
      body: "Looks good, what about inverter warranty?",
    }),
  );
  const f3 = await importEml(
    buildEml({
      from: "Alice <alice@acme.test>",
      to: ME,
      subject: "Re: Solar panel quote",
      date: "Wed, 12 Jun 2019 14:45:00 +0000",
      messageId: "<fwd-3@acme.test>",
      inReplyTo: "<fwd-2@example.org>",
      references: "<fwd-1@acme.test> <fwd-2@example.org>",
      gmailLabels: "Inbox,Unread,Starred",
      body: "The inverter warranty is 25 years.",
    }),
  );

  expect(f2?.body.thread_id).toBe(f1?.body.thread_id);
  expect(f3?.body.thread_id).toBe(f1?.body.thread_id);

  const fwdRow = db
    .query("SELECT folder, unread, starred, message_count, last_at, last_sent_at, snippet FROM threads WHERE id = ?")
    .get(f1!.body.thread_id as string) as {
    folder: string;
    unread: number;
    starred: number;
    message_count: number;
    last_at: number;
    last_sent_at: number;
    snippet: string;
  };
  expect(fwdRow).toEqual({
    folder: "inbox",
    unread: 1,
    starred: 1,
    message_count: 3,
    last_at: d3,
    last_sent_at: d2,
    snippet: "The inverter warranty is 25 years.",
  });

  // Out-of-order import: M3 (newest, Inbox, Unread, Starred) -> M1 (oldest root, read, archived) -> M2 (middle, Sent)
  const r3 = await importEml(
    buildEml({
      from: "Bob <bob@studio.test>",
      to: ME,
      subject: "Re: Studio lease renewal",
      date: "Wed, 12 Jun 2019 14:45:00 +0000",
      messageId: "<rev-3@studio.test>",
      inReplyTo: "<rev-2@example.org>",
      references: "<rev-1@studio.test> <rev-2@example.org>",
      gmailLabels: "Inbox,Unread,Starred",
      body: "Signed lease attached, see you Monday!",
    }),
  );
  const r1 = await importEml(
    buildEml({
      from: "Bob <bob@studio.test>",
      to: ME,
      subject: "Studio lease renewal",
      date: "Mon, 10 Jun 2019 08:00:00 +0000",
      messageId: "<rev-1@studio.test>",
      gmailLabels: "Archived",
      body: "Can we renew for another 12 months?",
    }),
  );
  const r2 = await importEml(
    buildEml({
      from: ME,
      to: "Bob <bob@studio.test>",
      subject: "Re: Studio lease renewal",
      date: "Tue, 11 Jun 2019 09:30:00 +0000",
      messageId: "<rev-2@example.org>",
      inReplyTo: "<rev-1@studio.test>",
      references: "<rev-1@studio.test>",
      gmailLabels: "Sent",
      body: "Yes, sending the countersigned PDF.",
    }),
  );

  // All three join the same thread despite reverse/out-of-order import!
  expect(r1?.body.thread_id).toBe(r3?.body.thread_id);
  expect(r2?.body.thread_id).toBe(r3?.body.thread_id);

  const revRow = db
    .query("SELECT folder, unread, starred, message_count, last_at, last_sent_at, snippet, from_email FROM threads WHERE id = ?")
    .get(r3!.body.thread_id as string) as {
    folder: string;
    unread: number;
    starred: number;
    message_count: number;
    last_at: number;
    last_sent_at: number;
    snippet: string;
    from_email: string;
  };
  expect(revRow).toEqual({
    folder: "inbox",
    unread: 1, // older read message must NOT clear thread unread!
    starred: 1, // older unstarred message must NOT clear thread star!
    message_count: 3,
    last_at: d3, // stays MAX historical date, never regresses to d1 or Date.now()
    last_sent_at: d2, // exact outgoing date, never Date.now()
    snippet: "Signed lease attached, see you Monday!", // keeps newest message's snippet
    from_email: "bob@studio.test",
  });

  // Unparseable Date falls back to Date.now()
  const beforeNow = Date.now();
  const badDateRes = await importEml(buildEml({ date: "not-a-valid-date", messageId: "<bad-date@x>" }));
  const afterNow = Date.now();
  const badDateRow = db.query("SELECT last_at FROM threads WHERE id = ?").get(badDateRes!.body.thread_id as string) as {
    last_at: number;
  };
  expect(badDateRow.last_at).toBeGreaterThanOrEqual(beforeNow);
  expect(badDateRow.last_at).toBeLessThanOrEqual(afterNow);

  // Multipart message with file attachment + inline CID image saved to R2 and FTS5 searchable
  const boundary = "----=_Part_Import_Test";
  const pdfText = "PDF-1.4 fake receipt bytes";
  const pngText = "PNGDATA";
  const multipartRaw = [
    "From: Billing <billing@cloud.test>",
    `To: ${ME}`,
    "Subject: UniqueQuasarInvoice 2019",
    "Date: Fri, 01 Nov 2019 16:00:00 +0000",
    "Message-ID: <att-1@cloud.test>",
    "X-Gmail-Labels: Inbox,Receipts",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Thanks for your <b>nebula</b> subscription. <img src="cid:logo1@cloud.test"></p>',
    `--${boundary}`,
    'Content-Type: application/pdf; name="invoice-nov.pdf"',
    'Content-Disposition: attachment; filename="invoice-nov.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    btoa(pdfText),
    `--${boundary}`,
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    "Content-ID: <logo1@cloud.test>",
    "Content-Transfer-Encoding: base64",
    "",
    btoa(pngText),
    `--${boundary}--`,
    "",
  ].join("\r\n");

  const attRes = await importEml(multipartRaw);
  expect(attRes?.status).toBe(200);
  const attThreadId = attRes!.body.thread_id as string;
  const attMsgId = attRes!.body.message_id as string;

  // Verify thread detail, attachments, inline CID rewrite, attachment download, raw .eml download, and FTS5 search
  const detail = (await api<{
    thread: { has_attachments: boolean; last_at: number };
    messages: { html: string; attachments: { id: string; filename: string; mime_type: string; inline: boolean }[] }[];
  }>("GET", `/api/threads/${attThreadId}`)).body;
  expect(detail.thread.has_attachments).toBe(true);
  expect(detail.thread.last_at).toBe(Date.parse("Fri, 01 Nov 2019 16:00:00 +0000"));
  expect(detail.messages[0].attachments).toHaveLength(2);
  const pdfAtt = detail.messages[0].attachments.find((a) => a.filename === "invoice-nov.pdf")!;
  const logoAtt = detail.messages[0].attachments.find((a) => a.filename === "logo.png")!;
  expect(pdfAtt.inline).toBe(false);
  expect(logoAtt.inline).toBe(true);
  expect(detail.messages[0].html).toContain(`data:image/png;base64,${btoa(pngText)}`);

  // Attachment bytes served from R2
  const dlPdf = await request(env, OWNER_TOKEN, "GET", `/api/attachments/${pdfAtt.id}`);
  expect(dlPdf.status).toBe(200);
  expect(await dlPdf.text()).toBe(pdfText);

  // Raw .eml served from R2
  const dlRaw = await request(env, OWNER_TOKEN, "GET", `/api/messages/${attMsgId}/raw`);
  expect(dlRaw.status).toBe(200);
  expect(await dlRaw.text()).toBe(multipartRaw);

  // FTS5 searchable by subject and body words
  const searchSubj = await api<{ threads: { id: string }[] }>("GET", "/api/threads?q=UniqueQuasarInvoice");
  expect(searchSubj.body.threads.map((t) => t.id)).toEqual([attThreadId]);
  const searchBody = await api<{ threads: { id: string }[] }>("GET", "/api/threads?q=nebula");
  expect(searchBody.body.threads.map((t) => t.id)).toEqual([attThreadId]);
});

// ---------- Idempotent & resumable deduplication ----------

test("re-importing identical messages (with or without Message-ID, or already delivered live) deduplicates with zero extra DB/R2 writes", async () => {
  // 1. With Message-ID
  const eml1 = buildEml({ messageId: "<dup-1@example.net>", subject: "Idempotent test", gmailLabels: "Inbox" });
  const first = await importEml(eml1);
  expect(first?.body).toMatchObject({ ok: true, status: "imported" });

  const msgCountAfterFirst = (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  const r2CountAfterFirst = bucket.objects.size;

  const second = await importEml(eml1);
  expect(second?.status).toBe(200);
  expect(second?.body).toEqual({
    ok: true,
    status: "duplicate",
    thread_id: first!.body.thread_id,
    message_id: first!.body.message_id,
  });
  expect((db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n).toBe(msgCountAfterFirst);
  expect(bucket.objects.size).toBe(r2CountAfterFirst);

  // 2. Without Message-ID -> deterministic synthetic <import-<32hex>@import.invalid>
  const noIdEml = buildEml({ messageId: null, subject: "Legacy message with no ID", body: "Same raw bytes every run." });
  const noIdFirst = await importEml(noIdEml);
  expect(noIdFirst?.body).toMatchObject({ ok: true, status: "imported" });
  const storedMid = (
    db.query("SELECT message_id FROM messages WHERE id = ?").get(noIdFirst!.body.message_id as string) as {
      message_id: string;
    }
  ).message_id;
  expect(storedMid).toMatch(/^<import-[0-9a-f]{32}@import\.invalid>$/);

  const countBeforeDup = (db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
  const r2BeforeDup = bucket.objects.size;

  const noIdSecond = await importEml(noIdEml);
  expect(noIdSecond?.body).toEqual({
    ok: true,
    status: "duplicate",
    thread_id: noIdFirst!.body.thread_id,
    message_id: noIdFirst!.body.message_id,
  });
  expect((db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n).toBe(countBeforeDup);
  expect(bucket.objects.size).toBe(r2BeforeDup);

  // Different content without Message-ID imports cleanly as a distinct message
  const noIdOther = buildEml({ messageId: null, subject: "Different legacy message", body: "Other bytes." });
  const noIdOtherRes = await importEml(noIdOther);
  expect(noIdOtherRes?.body).toMatchObject({ ok: true, status: "imported" });
  expect(noIdOtherRes?.body.message_id).not.toBe(noIdFirst!.body.message_id);

  // 3. Message previously delivered live via handleEmail is recognized as duplicate on import
  const liveRaw = buildEml({
    from: "Carol <carol@other.net>",
    to: ME,
    messageId: "<already-live@other.net>",
    subject: "Live message",
  });
  await handleEmail(
    { from: "carol@other.net", to: ME, raw: new Response(liveRaw).body, forward: async () => {} } as unknown as ForwardableEmailMessage,
    env,
  );
  const liveDup = await importEml(liveRaw);
  expect(liveDup?.body).toMatchObject({ ok: true, status: "duplicate" });
});

// ---------- Admin --user, non-admin 403, strict user_id isolation, approve_sent ----------

test("enforces admin-only --user, strict user_id isolation, and approve_sent without overwriting blocked senders", async () => {
  const { caller: saraCaller, token: saraToken } = await createUserCaller("sara", [SARA_EMAIL]);
  const { caller: revokedCaller } = await createUserCaller("exuser", ["ex@example.org"]);
  await api("DELETE", "/api/users/exuser"); // revoke without purge

  // Non-admin cannot pass ?user=...
  expect((await importEml(buildEml({}), { caller: saraCaller, query: "user=owner" }))?.status).toBe(403);
  expect((await importEml(buildEml({}), { caller: saraCaller, query: "user=sara" }))?.status).toBe(403);
  expect(revokedCaller.id).toBeTruthy();

  // Admin passing unknown or revoked user gets 404
  expect((await importEml(buildEml({}), { query: "user=ghost" }))?.status).toBe(404);
  expect((await importEml(buildEml({}), { query: "user=exuser" }))?.status).toBe(404);

  // Admin imports into Sara's account with custom label and shared Message-ID
  const sharedMid = "<same-mid-both-users@other.net>";
  const forSara = await importEml(
    buildEml({
      from: "Vendor <vendor@shop.test>",
      to: SARA_EMAIL,
      subject: "SaraSecretOrder",
      messageId: sharedMid,
      gmailLabels: "Inbox,SaraOrders",
    }),
    { query: "user=sara" },
  );
  expect(forSara?.status).toBe(200);
  expect(forSara?.body).toMatchObject({ ok: true, status: "imported" });

  // Owner cannot see Sara's thread, labels, or FTS5 hits — and can independently import the same Message-ID
  expect((await api<{ threads: unknown[] }>("GET", "/api/threads?folder=all")).body.threads).toEqual([]);
  expect((await api<{ threads: unknown[] }>("GET", "/api/threads?q=SaraSecretOrder")).body.threads).toEqual([]);
  expect((await api<{ labels: unknown[] }>("GET", "/api/labels")).body.labels).toEqual([]);

  const forOwner = await importEml(
    buildEml({
      from: "Vendor <vendor@shop.test>",
      to: ME,
      subject: "OwnerOrder",
      messageId: sharedMid,
      gmailLabels: "Inbox",
    }),
  );
  expect(forOwner?.body).toMatchObject({ ok: true, status: "imported" });

  // Sara sees ONLY her own thread and label
  const saraThreads = (await api<{ threads: { id: string; subject: string }[] }>("GET", "/api/threads?folder=all", undefined, saraToken))
    .body.threads;
  expect(saraThreads.map((t) => t.id)).toEqual([forSara!.body.thread_id]);
  const saraLabels = (await api<{ labels: { name: string }[] }>("GET", "/api/labels", undefined, saraToken)).body.labels;
  expect(saraLabels.map((l) => l.name)).toEqual(["SaraOrders"]);

  // Sara can import directly into her own account without ?user=
  const saraSelf = await importEml(
    buildEml({
      from: SARA_EMAIL,
      to: "Blocked Person <blocked@evil.test>, New Friend <friend@nice.test>",
      cc: "Colleague <colleague@nice.test>",
      bcc: "Hidden <hidden@nice.test>",
      messageId: "<sara-sent-1@x>",
      gmailLabels: "Sent",
    }),
    { caller: saraCaller },
  );
  expect(saraSelf?.status).toBe(200);

  // Pre-block a sender BEFORE importing another sent email to verify blocked status is NEVER overwritten!
  await api("POST", `/api/senders/${encodeURIComponent("stays-blocked@evil.test")}`, { status: "blocked" }, saraToken);
  const saraSent2 = await importEml(
    buildEml({
      from: SARA_EMAIL,
      to: `stays-blocked@evil.test, ${SARA_EMAIL}, ok-friend@nice.test`,
      messageId: "<sara-sent-2@x>",
      gmailLabels: "Sent",
    }),
    { caller: saraCaller },
  );
  expect(saraSent2?.status).toBe(200);

  const saraApproved = (await api<{ senders: { email: string }[] }>("GET", "/api/senders?status=approved", undefined, saraToken))
    .body.senders.map((s) => s.email);
  const saraBlocked = (await api<{ senders: { email: string }[] }>("GET", "/api/senders?status=blocked", undefined, saraToken))
    .body.senders.map((s) => s.email);

  expect(saraApproved).toContain("friend@nice.test");
  expect(saraApproved).toContain("colleague@nice.test");
  expect(saraApproved).toContain("hidden@nice.test");
  expect(saraApproved).toContain("ok-friend@nice.test");
  expect(saraApproved).not.toContain(SARA_EMAIL); // own mailbox excluded
  expect(saraApproved).not.toContain("stays-blocked@evil.test");
  expect(saraBlocked).toEqual(["stays-blocked@evil.test"]);

  // Owner's senders table stayed completely untouched by Sara's approve_sent
  expect((await api<{ senders: unknown[] }>("GET", "/api/senders?status=approved")).body.senders).toEqual([]);

  // approve_sent=0 skips approving recipients
  const noApprove = await importEml(
    buildEml({
      from: SARA_EMAIL,
      to: "unapproved@other.test",
      messageId: "<sara-sent-3@x>",
      gmailLabels: "Sent",
    }),
    { caller: saraCaller, query: "approve_sent=0" },
  );
  expect(noApprove?.status).toBe(200);
  const saraApprovedAfter = (
    await api<{ senders: { email: string }[] }>("GET", "/api/senders?status=approved", undefined, saraToken)
  ).body.senders.map((s) => s.email);
  expect(saraApprovedAfter).not.toContain("unapproved@other.test");
});

// ---------- Zero side-effect storm: no forwarding, no watchers, no Web Push, no shareSent ----------

test("triggers zero forwarding, zero watcher notifications, zero Web Push calls, and zero shared-mailbox fan-out", async () => {
  const { token: saraToken } = await createUserCaller("sara", [SARA_EMAIL]);

  // Share a team mailbox between owner and sara
  await api("PUT", "/api/mailboxes/team%40example.org", { name: "Team" });
  await api("POST", "/api/mailboxes/team%40example.org/members", { user: "sara" });

  // Configure forward_to on owner
  await api("PATCH", "/api/settings", { forward_to: "backup@external.test" });

  // Connect live WebSocket watchers for owner and sara
  const ownerWs = (
    (await request(env, OWNER_TOKEN, "GET", "/api/watch", undefined, { upgrade: "websocket" })) as Response & {
      webSocket: FakeSocket;
    }
  ).webSocket;
  const saraWs = (
    (await request(env, saraToken, "GET", "/api/watch", undefined, { upgrade: "websocket" })) as Response & {
      webSocket: FakeSocket;
    }
  ).webSocket;

  // Insert an active Web Push subscription for owner and spy on globalThis.fetch
  db.run(
    "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["ps_1", OWNER, "https://push.example.invalid/sub/1", "B".repeat(87), "A".repeat(22), "Desktop", Date.now()],
  );
  const originalFetch = globalThis.fetch;
  let pushFetchCalls = 0;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    pushFetchCalls++;
    return originalFetch(...args);
  }) as typeof fetch;

  try {
    // Import both incoming Inbox mail and outgoing mail from the shared mailbox
    const impIn = await importEml(
      buildEml({
        from: "Client <client@partner.test>",
        to: "team@example.org",
        messageId: "<silent-in@partner.test>",
        gmailLabels: "Inbox,Unread,Starred,VIP",
      }),
    );
    expect(impIn?.status).toBe(200);

    const impOut = await importEml(
      buildEml({
        from: "team@example.org",
        to: "Client <client@partner.test>",
        messageId: "<silent-out@example.org>",
        inReplyTo: "<silent-in@partner.test>",
        references: "<silent-in@partner.test>",
        gmailLabels: "Sent",
      }),
    );
    expect(impOut?.status).toBe(200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Zero emails forwarded/sent
  expect(sentCalls).toHaveLength(0);
  // Zero watcher notifications to owner or sara
  expect(ownerWs.received).toEqual([]);
  expect(saraWs.received).toEqual([]);
  // Zero Web Push HTTP calls
  expect(pushFetchCalls).toBe(0);
  // Zero shareSent fan-out to sara's copy of the shared mailbox
  expect((await api<{ threads: unknown[] }>("GET", "/api/threads?folder=all", undefined, saraToken)).body.threads).toEqual([]);
});
