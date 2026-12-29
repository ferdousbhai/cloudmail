import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import {
  type CollabNote,
  type CollabState,
  handleCollabApi,
  resolveSharedThread,
  sharedAssignmentsForThreads,
} from "../src/collab";
import { handleEmail } from "../src/ingest";
import { authenticate, type Caller } from "../src/users";
import { NOTICE } from "../src/watchers";
import type { FakeSocket } from "./runtime";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

let db: Database;
let env: Env;
let ns: ReturnType<typeof watchers>;
let sent: Record<string, unknown>[];
let delivered = 0;

const OWNER_TOKEN = "owner-token";
const ME = "me@acme.example";
const SUPPORT = "support@acme.example";
const SARA = "sara@acme.example";
const BOB = "bob@acme.example";

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Owner", screen: false });
  addMailbox(db, SUPPORT, { name: "Acme Support", screen: false, position: 1 });
  ns = watchers();
  sent = [];
  delivered = 0;
  env = {
    DB: d1(db),
    BUCKET: r2(),
    WATCHERS: ns,
    API_TOKEN: OWNER_TOKEN,
    EMAIL: {
      send: async (m: Record<string, unknown>) => {
        sent.push(m);
        return { messageId: `sent-${sent.length}@acme.example` };
      },
    },
  } as unknown as Env;
});

async function api<T = Record<string, unknown>>(token: string, method: string, path: string, body?: unknown) {
  const res = await request(env, token, method, path, body);
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

async function callerFor(token: string): Promise<Caller> {
  const u = await authenticate(env, token);
  if (!u) throw new Error(`invalid test token ${token}`);
  return u;
}

async function collab<T = Record<string, unknown>>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  opts?: { rawBody?: string; headers?: Record<string, string>; ctx?: ExecutionContext; customEnv?: Env },
) {
  const targetEnv = opts?.customEnv ?? env;
  const u = await callerFor(token);
  const url = new URL(`https://cloudmail.test.workers.dev${path}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json", ...opts?.headers },
    body: opts?.rawBody !== undefined ? opts.rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleCollabApi(req, targetEnv, u, url, opts?.ctx);
  expect(res).not.toBeNull();
  return { status: res!.status, headers: res!.headers, body: (await res!.json()) as T };
}

async function deliver(to: string, headers: Record<string, string>, text = "hello") {
  const all =
    "Date" in headers ? headers : { ...headers, Date: new Date(Date.now() - 60_000 + ++delivered * 1000).toUTCString() };
  const raw = `${Object.entries(all).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${text}\r\n`;
  await handleEmail(
    {
      from: headers.From.match(/<(.+)>/)?.[1] ?? headers.From,
      to,
      raw: new Response(raw).body,
      forward: async () => {},
    } as unknown as ForwardableEmailMessage,
    env,
  );
}

async function invite(name: string, mailbox: string): Promise<{ token: string; id: string }> {
  const created = await api<{ invite: { code: string } }>(OWNER_TOKEN, "POST", "/api/users", { name, mailboxes: [mailbox] });
  expect(created.status).toBe(200);
  const token = (await api<{ token: string }>("", "POST", "/api/connect", { code: created.body.invite.code })).body.token;
  const row = db.query<{ id: string }, [string]>("SELECT id FROM users WHERE name = ?").get(name)!;
  return { token, id: row.id };
}

const share = (email: string, user: string) =>
  api(OWNER_TOKEN, "POST", `/api/mailboxes/${encodeURIComponent(email)}/members`, { user });
const unshare = (email: string, user: string) =>
  api(OWNER_TOKEN, "DELETE", `/api/mailboxes/${encodeURIComponent(email)}/members/${encodeURIComponent(user)}`);

async function threads(token: string, query = "folder=all") {
  return (await api<{ threads: { id: string; subject: string }[] }>(token, "GET", `/api/threads?${query}`)).body.threads;
}

async function firstMessageId(token: string, threadId: string): Promise<string> {
  const res = await api<{ messages: { id: string }[] }>(token, "GET", `/api/threads/${threadId}`);
  expect(res.status).toBe(200);
  return res.body.messages[0].id;
}

async function openWatch(token: string): Promise<FakeSocket> {
  const res = await request(env, token, "GET", "/api/watch", undefined, { upgrade: "websocket" });
  expect(res.status).toBe(101);
  return (res as Response & { webSocket: FakeSocket }).webSocket;
}

test("migration 0021 creates shared_thread_state, shared_thread_notes, and indexed lookups", () => {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
  );
  expect(tables.has("shared_thread_state")).toBe(true);
  expect(tables.has("shared_thread_notes")).toBe(true);

  const indexes = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name),
  );
  expect(indexes.has("shared_thread_notes_thread")).toBe(true);

  const notesPlan = db
    .query<{ detail: string }, [string, string]>(
      "EXPLAIN QUERY PLAN SELECT id, body FROM shared_thread_notes WHERE mailbox_email = ? AND thread_key = ? ORDER BY created_at ASC",
    )
    .all(SUPPORT, "<a@b>")
    .map((r) => r.detail)
    .join("\n");
  expect(notesPlan).toContain("shared_thread_notes_thread");

  const draftPlan = db
    .query<{ detail: string }, [string, string]>(
      `EXPLAIN QUERY PLAN
       SELECT d.user_id, MAX(d.updated_at) AS updated_at
       FROM drafts d
       JOIN messages dm ON dm.id = d.reply_to_message_id AND dm.user_id = d.user_id
       WHERE d.user_id IN (SELECT value FROM json_each(?1))
         AND d.reply_to_message_id IS NOT NULL
         AND (d.send_at IS NOT -1 OR d.send_error IS NULL)
         AND EXISTS (
           SELECT 1 FROM messages tm
           WHERE tm.thread_id = dm.thread_id
             AND +tm.user_id = d.user_id
             AND tm.message_id IS NOT NULL
             AND lower(trim(tm.message_id)) IN (SELECT value FROM json_each(?2))
         )
       GROUP BY d.user_id`,
    )
    .all(JSON.stringify(["u_1"]), JSON.stringify(["<a@b>"]))
    .map((r) => r.detail)
    .join("\n");
  expect(draftPlan).toContain("drafts_reply_to");
  expect(draftPlan).toContain("messages_thread");
});

test("personal (unshared) mailbox returns { shared: false } on GET and refuses assign/notes", async () => {
  await deliver(ME, { From: "Ann <ann@example.net>", To: ME, Subject: "Private", "Message-ID": "<priv-1@example.net>" });
  const [personal] = await threads(OWNER_TOKEN);

  expect(await resolveSharedThread(env, "owner", personal.id)).toEqual({ shared: false });
  expect(await resolveSharedThread(env, "owner", "t_missing")).toBeNull();

  const got = await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${personal.id}/collab`);
  expect(got.status).toBe(200);
  expect(got.body).toEqual({ shared: false });
  expect(got.headers.get("cache-control")).toBe("private, no-store");
  expect(got.headers.get("x-content-type-options")).toBe("nosniff");

  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${personal.id}/assign`, { user: "owner" })).status).toBe(404);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${personal.id}/notes`, { body: "internal" })).status).toBe(404);
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${personal.id}/notes/n_nope`)).status).toBe(404);
  expect(db.query("SELECT COUNT(*) AS n FROM shared_thread_state").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM shared_thread_notes").get()).toEqual({ n: 0 });
  expect(await sharedAssignmentsForThreads(env, "owner", [personal.id])).toEqual(new Map());
});

test("two teammates sharing a mailbox get different thread_ids that resolve to the exact same canonical (mailbox_email, thread_key)", async () => {
  const sara = await invite("sara", SARA);
  expect((await share(SUPPORT, "sara")).status).toBe(200);

  // 1. Standard RFC Message-ID (mixed case normalized lowercase/trimmed).
  await deliver(SUPPORT, {
    From: "Ann <ann@example.net>",
    To: SUPPORT,
    Subject: "Order 42",
    "Message-ID": "<Order-42@Customer.EXAMPLE>",
  });
  const ownerCopy = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Order 42")!;
  const saraCopy = (await threads(sara.token)).find((t) => t.subject === "Order 42")!;
  expect(ownerCopy.id).not.toBe(saraCopy.id);

  const rOwner = await resolveSharedThread(env, "owner", ownerCopy.id);
  const rSara = await resolveSharedThread(env, sara.id, saraCopy.id);
  expect(rOwner).toEqual({
    shared: true,
    mailbox: SUPPORT,
    threadKey: "<order-42@customer.example>",
    members: [
      { id: "owner", name: "owner" },
      { id: sara.id, name: "sara" },
    ],
  });
  expect(rSara).toEqual(rOwner);

  // Follow-up reply preserves the earliest message's canonical thread_key.
  await deliver(SUPPORT, {
    From: "Ann <ann@example.net>",
    To: SUPPORT,
    Subject: "Re: Order 42",
    "Message-ID": "<Order-42-reply@Customer.EXAMPLE>",
    "In-Reply-To": "<Order-42@Customer.EXAMPLE>",
  });
  expect(await resolveSharedThread(env, "owner", ownerCopy.id)).toEqual(rOwner);
  expect(await resolveSharedThread(env, sara.id, saraCopy.id)).toEqual(rSara);

  // 2. Fallback key when inbound mail carries no Message-ID header.
  await deliver(SUPPORT, { From: "Lee <LEE@Example.Net>", To: SUPPORT, Subject: "Re: Missing Header" });
  const ownerNoId = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Missing Header")!;
  const saraNoId = (await threads(sara.token)).find((t) => t.subject === "Missing Header")!;
  expect(ownerNoId.id).not.toBe(saraNoId.id);
  const noIdOwner = await resolveSharedThread(env, "owner", ownerNoId.id);
  const noIdSara = await resolveSharedThread(env, sara.id, saraNoId.id);
  expect(noIdOwner).toMatchObject({
    shared: true,
    mailbox: SUPPORT,
    threadKey: "subj:missing header|lee@example.net",
  });
  expect(noIdSara).toEqual(noIdOwner);

  // 3. Outbound conversation started from the shared mailbox (shareSent copies to teammate).
  const out = await api<{ thread_id: string; message: { message_id: string } }>(OWNER_TOKEN, "POST", "/api/send", {
    from: SUPPORT,
    to: "dan@example.net",
    subject: "Proactive check-in",
    text: "Checking in.",
  });
  expect(out.status).toBe(200);
  const saraOut = (await threads(sara.token)).find((t) => t.subject === "Proactive check-in")!;
  expect(saraOut.id).not.toBe(out.body.thread_id);
  expect(await resolveSharedThread(env, sara.id, saraOut.id)).toEqual(
    await resolveSharedThread(env, "owner", out.body.thread_id),
  );

  // 4. Shared catch-all (*@wild.example) matches both members while exact personal mailbox on same domain stays unshared.
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/*@wild.example", { name: "Wild", screen: false })).status).toBe(200);
  expect((await share("*@wild.example", "sara")).status).toBe(200);
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/solo@wild.example", { name: "Solo", screen: false })).status).toBe(200);

  await deliver("vip@wild.example", { From: "vip@customer.example", To: "vip@wild.example", Subject: "VIP", "Message-ID": "<vip-1@customer.example>" });
  await deliver("solo@wild.example", { From: "friend@customer.example", To: "solo@wild.example", Subject: "Solo", "Message-ID": "<solo-1@customer.example>" });
  const ownerVip = (await threads(OWNER_TOKEN)).find((t) => t.subject === "VIP")!;
  const saraVip = (await threads(sara.token)).find((t) => t.subject === "VIP")!;
  const ownerSolo = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Solo")!;

  const rOwnerVip = await resolveSharedThread(env, "owner", ownerVip.id);
  const rSaraVip = await resolveSharedThread(env, sara.id, saraVip.id);
  expect(rOwnerVip).toMatchObject({ shared: true, mailbox: "*@wild.example", threadKey: "<vip-1@customer.example>" });
  expect(rSaraVip).toEqual(rOwnerVip);
  expect(await resolveSharedThread(env, "owner", ownerSolo.id)).toEqual({ shared: false });
});

test("claim, reassign, reject non-member, unassign, and revoked member handling", async () => {
  const sara = await invite("sara", SARA);
  const bob = await invite("bob", BOB);
  await share(SUPPORT, "sara");

  await deliver(SUPPORT, { From: "ann@example.net", To: SUPPORT, Subject: "Billing", "Message-ID": "<bill-1@example.net>" });
  const [ownerThread] = await threads(OWNER_TOKEN);
  const [saraThread] = await threads(sara.token);

  // Initially unassigned.
  const initial = await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`);
  expect(initial.status).toBe(200);
  expect(initial.body).toEqual({
    shared: true,
    mailbox: SUPPORT,
    members: ["owner", "sara"],
    assignee: null,
    notes: [],
    drafting: [],
  });

  // Owner claims thread -> Sara immediately sees assignee: "owner".
  const claim = await collab<{ ok: boolean; assignee: string | null }>(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, {
    user: "owner",
  });
  expect(claim.status).toBe(200);
  expect(claim.body).toMatchObject({ ok: true, assignee: "owner" });
  expect((await collab<CollabState>(sara.token, "GET", `/api/threads/${saraThread.id}/collab`)).body).toMatchObject({
    shared: true,
    assignee: "owner",
  });

  // Reassign to Sara -> Owner immediately sees assignee: "sara".
  const reassign = await collab<{ ok: boolean; assignee: string | null }>(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, {
    user: "sara",
  });
  expect(reassign.status).toBe(200);
  expect(reassign.body.assignee).toBe("sara");
  expect((await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body).toMatchObject({
    assignee: "sara",
  });

  // Reject assigning non-member (bob), unknown user, empty string, wrong types, or bad JSON.
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "bob" })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "ghost" })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "" })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, {})).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: 123 })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, undefined, { rawBody: "{bad" })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, undefined, { rawBody: "[]" })).status).toBe(400);

  // Unassign with null -> both see assignee: null.
  const unassign = await collab<{ ok: boolean; assignee: string | null }>(sara.token, "POST", `/api/threads/${saraThread.id}/assign`, {
    user: null,
  });
  expect(unassign.status).toBe(200);
  expect(unassign.body.assignee).toBeNull();
  expect((await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body).toMatchObject({
    assignee: null,
  });

  // Add Bob, assign to Bob, then revoke Bob (without purge): Bob drops from active members and assignee clears to null.
  await share(SUPPORT, "bob");
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "bob" })).status).toBe(200);
  expect((await api(OWNER_TOKEN, "DELETE", "/api/users/bob")).status).toBe(200);
  expect((await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body).toMatchObject({
    shared: true,
    members: ["owner", "sara"],
    assignee: null,
  });
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "bob" })).status).toBe(400);

  // Revoke Sara too so only 1 active member (owner) remains -> becomes unshared ({ shared: false }).
  expect((await api(OWNER_TOKEN, "DELETE", "/api/users/sara")).status).toBe(200);
  expect((await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body).toEqual({ shared: false });
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "owner" })).status).toBe(404);
  expect(bob.id).toBeTruthy();
});

test("internal teammate notes: create, list, delete permissions, isolation, ex-member cutoff, and zero outbound emails", async () => {
  const sara = await invite("sara", SARA);
  const bob = await invite("bob", BOB);
  await share(SUPPORT, "sara");

  await deliver(SUPPORT, { From: "ann@example.net", To: SUPPORT, Subject: "Refund", "Message-ID": "<ref-1@example.net>" });
  await deliver(SUPPORT, { From: "ben@example.net", To: SUPPORT, Subject: "Other", "Message-ID": "<ref-2@example.net>" });
  const ownerThread = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Refund")!;
  const ownerOther = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Other")!;
  const saraThread = (await threads(sara.token)).find((t) => t.subject === "Refund")!;

  // Validation: empty, whitespace, wrong type, oversized UTF-8 (> 10,000 bytes).
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, { body: "" })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, { body: "  \n\t  " })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, { body: 42 })).status).toBe(400);
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, { body: "a".repeat(10_001) })).status).toBe(400);
  // 2,501 4-byte emoji = 10,004 UTF-8 bytes (< 10,000 JS chars, > 10,000 bytes).
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, { body: "😀".repeat(2501) })).status).toBe(400);

  // Exact 10,000-byte boundary succeeds.
  const exactMax = await collab<{ ok: boolean; note: CollabNote }>(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, {
    body: "a".repeat(10_000),
  });
  expect(exactMax.status).toBe(200);
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${ownerThread.id}/notes/${exactMax.body.note.id}`)).status).toBe(200);

  // Owner and Sara add internal notes; zero outbound emails sent.
  const n1 = await collab<{ ok: boolean; note: CollabNote }>(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, {
    body: "  Checking Stripe receipt.\r\nLooks eligible.  ",
  });
  expect(n1.status).toBe(200);
  expect(n1.body.note).toMatchObject({ author: "owner", body: "Checking Stripe receipt.\nLooks eligible.", mine: true });

  const n2 = await collab<{ ok: boolean; note: CollabNote }>(sara.token, "POST", `/api/threads/${saraThread.id}/notes`, {
    body: "I'll issue the refund now.",
  });
  expect(n2.status).toBe(200);
  expect(n2.body.note).toMatchObject({ author: "sara", body: "I'll issue the refund now.", mine: true });
  expect(sent).toHaveLength(0);

  // Both members see both notes with accurate `mine` flags.
  const ownerView = (await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body;
  const saraView = (await collab<Extract<CollabState, { shared: true }>>(sara.token, "GET", `/api/threads/${saraThread.id}/collab`)).body;
  expect(ownerView.notes.map(({ id, author, body, mine }) => ({ id, author, body, mine }))).toEqual([
    { id: n1.body.note.id, author: "owner", body: "Checking Stripe receipt.\nLooks eligible.", mine: true },
    { id: n2.body.note.id, author: "sara", body: "I'll issue the refund now.", mine: false },
  ]);
  expect(saraView.notes.map(({ id, author, body, mine }) => ({ id, author, body, mine }))).toEqual([
    { id: n1.body.note.id, author: "owner", body: "Checking Stripe receipt.\nLooks eligible.", mine: false },
    { id: n2.body.note.id, author: "sara", body: "I'll issue the refund now.", mine: true },
  ]);

  // Cross-thread IDOR guard: cannot delete n1 via another thread's endpoint.
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${ownerOther.id}/notes/${n1.body.note.id}`)).status).toBe(404);

  // Non-author teammate cannot delete someone else's note (403); author can delete their own.
  expect((await collab(sara.token, "DELETE", `/api/threads/${saraThread.id}/notes/${n1.body.note.id}`)).status).toBe(403);
  expect((await collab(sara.token, "DELETE", `/api/threads/${saraThread.id}/notes/${n2.body.note.id}`)).status).toBe(200);

  // Admin who IS a member of the shared mailbox can delete a teammate's note.
  const n3 = await collab<{ note: CollabNote }>(sara.token, "POST", `/api/threads/${saraThread.id}/notes`, { body: "Second note" });
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${ownerThread.id}/notes/${n3.body.note.id}`)).status).toBe(200);

  // Cross-user thread_id isolation: non-member Bob gets 404; Sara using Owner's thread_id gets 404.
  expect((await collab(bob.token, "GET", `/api/threads/${ownerThread.id}/collab`)).status).toBe(404);
  expect((await collab(bob.token, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "owner" })).status).toBe(404);
  expect((await collab(bob.token, "POST", `/api/threads/${ownerThread.id}/notes`, { body: "snooping" })).status).toBe(404);
  expect((await collab(bob.token, "DELETE", `/api/threads/${ownerThread.id}/notes/${n1.body.note.id}`)).status).toBe(404);
  expect((await collab(sara.token, "GET", `/api/threads/${ownerThread.id}/collab`)).status).toBe(404);

  // Purged author's note remains readable to remaining members with a safe fallback author name.
  const purgedNote = await collab<{ note: CollabNote }>(sara.token, "POST", `/api/threads/${saraThread.id}/notes`, {
    body: "Handing off before I leave",
  });
  expect(purgedNote.status).toBe(200);
  await share(SUPPORT, "bob");
  expect((await api(OWNER_TOKEN, "DELETE", "/api/users/sara?purge=1")).status).toBe(200);
  const afterPurge = (await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body;
  expect(afterPurge.notes.find((n) => n.id === purgedNote.body.note.id)).toMatchObject({
    author: "former member",
    body: "Handing off before I leave",
    mine: false,
  });

  // Re-invite Sara-like user Carol to test unshared ex-member cutoff on retained thread copy.
  const dave = await invite("dave", "dave@acme.example");
  await share(SUPPORT, "dave");
  await deliver(SUPPORT, { From: "zoe@example.net", To: SUPPORT, Subject: "Handoff", "Message-ID": "<hand-1@example.net>" });
  const ownerHandoff = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Handoff")!;
  const daveHandoff = (await threads(dave.token)).find((t) => t.subject === "Handoff")!;
  const handoffNote = await collab<{ note: CollabNote }>(OWNER_TOKEN, "POST", `/api/threads/${ownerHandoff.id}/notes`, { body: "Team secret" });
  expect(handoffNote.status).toBe(200);
  await unshare(SUPPORT, "dave");
  expect((await collab<CollabState>(dave.token, "GET", `/api/threads/${daveHandoff.id}/collab`)).body).toEqual({ shared: false });
  expect((await collab(dave.token, "POST", `/api/threads/${daveHandoff.id}/assign`, { user: "owner" })).status).toBe(404);
  expect((await collab(dave.token, "POST", `/api/threads/${daveHandoff.id}/notes`, { body: "still here?" })).status).toBe(404);
  expect((await collab(dave.token, "DELETE", `/api/threads/${daveHandoff.id}/notes/${handoffNote.body.note.id}`)).status).toBe(404);

  // Admin who is unshared from a shared mailbox (now shared only by bob & carol) also loses access.
  const carol = await invite("carol", "carol@acme.example");
  await share(SUPPORT, "carol");
  await unshare(SUPPORT, "owner");
  expect((await collab<CollabState>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body).toEqual({ shared: false });
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${ownerThread.id}/notes/${n1.body.note.id}`)).status).toBe(404);
  expect(carol.id).toBeTruthy();
  expect(sent).toHaveLength(0);
});

test("live drafting collision guard reports teammates' unsent reply drafts and clears on delete or send", async () => {
  const sara = await invite("sara", SARA);
  const bob = await invite("bob", BOB);
  await share(SUPPORT, "sara");
  await share(SUPPORT, "bob");

  await deliver(SUPPORT, { From: "ann@example.net", To: SUPPORT, Subject: "Outage", "Message-ID": "<out-1@example.net>" });
  await deliver(SUPPORT, { From: "other@example.net", To: SUPPORT, Subject: "Unrelated", "Message-ID": "<out-2@example.net>" });
  await deliver(SUPPORT, { From: "noid@example.net", To: SUPPORT, Subject: "No MsgId Thread" });

  const ownerThread = (await threads(OWNER_TOKEN)).find((t) => t.subject === "Outage")!;
  const saraThread = (await threads(sara.token)).find((t) => t.subject === "Outage")!;
  const bobThread = (await threads(bob.token)).find((t) => t.subject === "Outage")!;
  const saraUnrelated = (await threads(sara.token)).find((t) => t.subject === "Unrelated")!;
  const ownerNoId = (await threads(OWNER_TOKEN)).find((t) => t.subject === "No MsgId Thread")!;
  const saraNoId = (await threads(sara.token)).find((t) => t.subject === "No MsgId Thread")!;

  const ownerMsg = await firstMessageId(OWNER_TOKEN, ownerThread.id);
  const saraMsg = await firstMessageId(sara.token, saraThread.id);
  const bobMsg = await firstMessageId(bob.token, bobThread.id);
  const saraUnrelatedMsg = await firstMessageId(sara.token, saraUnrelated.id);
  const saraNoIdMsg = await firstMessageId(sara.token, saraNoId.id);

  // Standalone draft and reply draft on another thread do not trigger collision.
  await api(sara.token, "POST", "/api/drafts", { from: SUPPORT, to: ["ann@example.net"], subject: "Fresh", text: "hi" });
  await api(sara.token, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["other@example.net"],
    subject: "Re: Unrelated",
    text: "working",
    reply_to_message_id: saraUnrelatedMsg,
  });
  // Caller's own draft does not appear in caller's `drafting` list.
  const ownerDraft = await api<{ draft: { id: string; updated_at: number } }>(OWNER_TOKEN, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["ann@example.net"],
    subject: "Re: Outage",
    text: "my own draft",
    reply_to_message_id: ownerMsg,
  });
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body.drafting).toEqual([]);

  // Sara creates a reply draft on her copy -> Owner immediately sees Sara drafting; Sara sees Owner drafting.
  const saraDraft = await api<{ draft: { id: string; updated_at: number } }>(sara.token, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["ann@example.net"],
    subject: "Re: Outage",
    text: "Investigating now...",
    reply_to_message_id: saraMsg,
  });
  expect(saraDraft.status).toBe(200);
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body.drafting).toEqual([
    { user: "sara", updated_at: saraDraft.body.draft.updated_at },
  ]);
  expect((await collab<Extract<CollabState, { shared: true }>>(sara.token, "GET", `/api/threads/${saraThread.id}/collab`)).body.drafting).toEqual([
    { user: "owner", updated_at: ownerDraft.body.draft.updated_at },
  ]);

  // Bob also drafts (two drafts on same thread deduplicate to one entry per teammate with latest updated_at).
  const bobDraft1 = await api<{ draft: { id: string; updated_at: number } }>(bob.token, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["ann@example.net"],
    subject: "Re: Outage",
    text: "Draft A",
    reply_to_message_id: bobMsg,
  });
  const bobDraft2 = await api<{ draft: { id: string; updated_at: number } }>(bob.token, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["ann@example.net"],
    subject: "Re: Outage",
    text: "Draft B",
    reply_to_message_id: bobMsg,
  });
  const bothDrafting = (await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body.drafting;
  expect(bothDrafting.map((d) => d.user).sort()).toEqual(["bob", "sara"]);
  expect(bothDrafting.find((d) => d.user === "bob")?.updated_at).toBe(Math.max(bobDraft1.body.draft.updated_at, bobDraft2.body.draft.updated_at));

  // Deleting Sara's draft clears Sara immediately.
  expect((await api(sara.token, "DELETE", `/api/drafts/${saraDraft.body.draft.id}`)).status).toBe(200);
  expect(
    (await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body.drafting.map((d) => d.user),
  ).toEqual(["bob"]);

  // Sending Bob's drafts clears Bob immediately once all his drafts are gone.
  expect((await api(bob.token, "DELETE", `/api/drafts/${bobDraft1.body.draft.id}`)).status).toBe(200);
  expect((await api(bob.token, "POST", `/api/drafts/${bobDraft2.body.draft.id}/send`)).status).toBe(200);
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerThread.id}/collab`)).body.drafting).toEqual([]);

  // Fallback (no Message-ID) thread also detects teammate reply drafts and ignores tombstones (`send_at = -1 AND send_error IS NOT NULL`).
  const saraNoIdDraft = await api<{ draft: { id: string; updated_at: number } }>(sara.token, "POST", "/api/drafts", {
    from: SUPPORT,
    to: ["noid@example.net"],
    subject: "Re: No MsgId Thread",
    text: "Replying",
    reply_to_message_id: saraNoIdMsg,
  });
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerNoId.id}/collab`)).body.drafting).toEqual([
    { user: "sara", updated_at: saraNoIdDraft.body.draft.updated_at },
  ]);
  // A draft with a retryable send_error (`send_at IS NULL`) is still shown.
  db.run("UPDATE drafts SET send_at = NULL, send_error = 'rate limit' WHERE id = ?", [saraNoIdDraft.body.draft.id]);
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerNoId.id}/collab`)).body.drafting).toHaveLength(1);
  // An uncertain-send tombstone (`send_at = -1 AND send_error IS NOT NULL`) is excluded.
  db.run("UPDATE drafts SET send_at = -1, send_error = 'may have sent' WHERE id = ?", [saraNoIdDraft.body.draft.id]);
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerNoId.id}/collab`)).body.drafting).toEqual([]);

  // Unsharing Sara excludes her active drafts from remaining teammates' collision guard.
  db.run("UPDATE drafts SET send_at = NULL, send_error = NULL WHERE id = ?", [saraNoIdDraft.body.draft.id]);
  await unshare(SUPPORT, "sara");
  expect((await collab<Extract<CollabState, { shared: true }>>(OWNER_TOKEN, "GET", `/api/threads/${ownerNoId.id}/collab`)).body.drafting).toEqual([]);
});

test("assign, note creation, and note deletion notify all active members' Watchers DOs and offload to ctx.waitUntil", async () => {
  const sara = await invite("sara", SARA);
  const bob = await invite("bob", BOB);
  await share(SUPPORT, "sara");

  await deliver(SUPPORT, { From: "ann@example.net", To: SUPPORT, Subject: "Ping", "Message-ID": "<ping-1@example.net>" });
  const [ownerThread] = await threads(OWNER_TOKEN);

  const ownerSock = await openWatch(OWNER_TOKEN);
  const saraSock = await openWatch(sara.token);
  const bobSock = await openWatch(bob.token);

  // Assign notifies owner + sara, never non-member bob.
  expect((await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "sara" })).status).toBe(200);
  expect(ownerSock.received).toEqual([NOTICE]);
  expect(saraSock.received).toEqual([NOTICE]);
  expect(bobSock.received).toEqual([]);

  // Note creation notifies owner + sara, never bob.
  const created = await collab<{ note: CollabNote }>(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/notes`, {
    body: "Heads up",
  });
  expect(created.status).toBe(200);
  expect(ownerSock.received).toEqual([NOTICE, NOTICE]);
  expect(saraSock.received).toEqual([NOTICE, NOTICE]);
  expect(bobSock.received).toEqual([]);

  // Note deletion notifies owner + sara, never bob.
  expect((await collab(OWNER_TOKEN, "DELETE", `/api/threads/${ownerThread.id}/notes/${created.body.note.id}`)).status).toBe(200);
  expect(ownerSock.received).toEqual([NOTICE, NOTICE, NOTICE]);
  expect(saraSock.received).toEqual([NOTICE, NOTICE, NOTICE]);
  expect(bobSock.received).toEqual([]);

  // With ctx.waitUntil, notifications are scheduled asynchronously instead of blocking the response.
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  const notified: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slowEnv = {
    ...env,
    WATCHERS: {
      getByName: (name: string) => ({
        notify: async () => {
          notified.push(name);
          await gate;
        },
      }),
    },
  } as unknown as Env;

  const res = await collab(OWNER_TOKEN, "POST", `/api/threads/${ownerThread.id}/assign`, { user: "owner" }, { ctx, customEnv: slowEnv });
  expect(res.status).toBe(200);
  expect(pending).toHaveLength(2);
  expect(notified.sort()).toEqual(["owner", sara.id].sort());
  release();
  await Promise.all(pending);
});

test("sharedAssignmentsForThreads batch-loads assignees without N+1 queries and respects ownership/exact precedence", async () => {
  const sara = await invite("sara", SARA);
  await share(SUPPORT, "sara");
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/*@wild.example", { name: "Wild", screen: false })).status).toBe(200);
  await share("*@wild.example", "sara");
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/solo@wild.example", { name: "Solo", screen: false })).status).toBe(200);

  // Deliver 10 shared threads + 1 shared catch-all thread + 1 personal exact thread on same domain.
  for (let i = 1; i <= 10; i++) {
    await deliver(SUPPORT, { From: `u${i}@example.net`, To: SUPPORT, Subject: `Ticket ${i}`, "Message-ID": `<t-${i}@example.net>` });
  }
  await deliver("alias@wild.example", { From: "w@example.net", To: "alias@wild.example", Subject: "Wild Ticket", "Message-ID": "<w-1@example.net>" });
  await deliver("solo@wild.example", { From: "p@example.net", To: "solo@wild.example", Subject: "Solo Ticket", "Message-ID": "<p-1@example.net>" });

  const ownerThreads = await threads(OWNER_TOKEN);
  const saraThreads = await threads(sara.token);
  const t1 = ownerThreads.find((t) => t.subject === "Ticket 1")!;
  const t2 = ownerThreads.find((t) => t.subject === "Ticket 2")!;
  const wildT = ownerThreads.find((t) => t.subject === "Wild Ticket")!;
  const soloT = ownerThreads.find((t) => t.subject === "Solo Ticket")!;
  const saraT1 = saraThreads.find((t) => t.subject === "Ticket 1")!;
  const saraWildT = saraThreads.find((t) => t.subject === "Wild Ticket")!;

  await collab(OWNER_TOKEN, "POST", `/api/threads/${t1.id}/assign`, { user: "sara" });
  await collab(OWNER_TOKEN, "POST", `/api/threads/${t2.id}/assign`, { user: "owner" });
  await collab(OWNER_TOKEN, "POST", `/api/threads/${wildT.id}/assign`, { user: "sara" });

  // Count D1 prepare calls across 12 threads -> constant 3 queries, never N+1.
  let prepares = 0;
  const countingEnv = {
    ...env,
    DB: {
      prepare: (sql: string) => {
        prepares++;
        return env.DB.prepare(sql);
      },
      batch: env.DB.batch,
    },
  } as unknown as Env;

  const ownerMap = await sharedAssignmentsForThreads(
    countingEnv,
    "owner",
    [...ownerThreads.map((t) => t.id), saraT1.id], // includes another user's thread ID to verify strict scoping
  );
  expect(prepares).toBe(3);
  expect(ownerMap).toEqual(
    new Map([
      [t1.id, "sara"],
      [t2.id, "owner"],
      [wildT.id, "sara"],
    ]),
  );
  expect(ownerMap.has(soloT.id)).toBe(false);
  expect(ownerMap.has(saraT1.id)).toBe(false);

  // Sara sees the same assignments mapped to her own thread IDs.
  const saraMap = await sharedAssignmentsForThreads(env, sara.id, saraThreads.map((t) => t.id));
  expect(saraMap.get(saraT1.id)).toBe("sara");
  expect(saraMap.get(saraWildT.id)).toBe("sara");

  // Unassigned thread disappears; empty input does 0 queries.
  await collab(OWNER_TOKEN, "POST", `/api/threads/${t2.id}/assign`, { user: null });
  expect((await sharedAssignmentsForThreads(env, "owner", [t1.id, t2.id])).has(t2.id)).toBe(false);
  expect(await sharedAssignmentsForThreads(env, "owner", [])).toEqual(new Map());
});

test("handleCollabApi returns null for unrelated routes and 405 for unsupported HTTP methods", async () => {
  const u = await callerFor(OWNER_TOKEN);
  const checkNull = async (method: string, path: string) => {
    const url = new URL(`https://cloudmail.test.workers.dev${path}`);
    expect(await handleCollabApi(new Request(url, { method }), env, u, url)).toBeNull();
  };
  await checkNull("GET", "/api/threads/t_1");
  await checkNull("POST", "/api/threads/t_1/star");
  await checkNull("GET", "/api/drafts");

  expect((await collab(OWNER_TOKEN, "POST", "/api/threads/t_1/collab")).status).toBe(405);
  expect((await collab(OWNER_TOKEN, "GET", "/api/threads/t_1/assign")).status).toBe(405);
  expect((await collab(OWNER_TOKEN, "GET", "/api/threads/t_1/notes")).status).toBe(405);
  expect((await collab(OWNER_TOKEN, "POST", "/api/threads/t_1/notes/n_1")).status).toBe(405);
});
