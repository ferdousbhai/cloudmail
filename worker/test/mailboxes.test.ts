import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { handleEmail } from "../src/ingest";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

const OWNER_TOKEN = "owner-token";
const ME = "me@example.org";
const SUPPORT = "support@example.org";

let db: Database;
let env: Env;

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me" });
  addMailbox(db, SUPPORT, { name: "Support", screen: false, position: 1 });
  env = {
    DB: d1(db),
    BUCKET: r2(),
    WATCHERS: watchers(),
    API_TOKEN: OWNER_TOKEN,
    EMAIL: { send: async () => ({ messageId: `sent-${crypto.randomUUID()}@example.org` }) },
  } as unknown as Env;
});

async function api<T = Record<string, unknown>>(token: string, method: string, path: string, body?: unknown) {
  const res = await request(env, token, method, path, body);
  return { status: res.status, body: (await res.json()) as T };
}

async function deliver(to: string, from: string, subject: string) {
  const raw = `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhello\r\n`;
  await handleEmail({ from, to, raw: new Response(raw).body, forward: async () => {} } as unknown as ForwardableEmailMessage, env);
  return (db.query("SELECT id FROM threads WHERE subject = ?").get(subject) as { id: string }).id;
}

type Mailboxes = { mailboxes: { email: string; reply_notes: string }[] };
type Thread = { thread: { id: string }; reply_notes: string };

test("a mailbox's reply notes are set by its user and come with each thread it received", async () => {
  // None at first.
  expect((await api<Mailboxes>(OWNER_TOKEN, "GET", "/api/mailboxes")).body.mailboxes.map((m) => m.reply_notes)).toEqual(["", ""]);

  const notes = "Warm and brief.\r\nSign off: The Support Team\r\nRefunds: within 14 days, no questions.  ";
  const set = await api<{ mailbox: { reply_notes: string; screen: boolean } }>(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: notes });
  expect(set.status).toBe(200);
  const kept = "Warm and brief.\nSign off: The Support Team\nRefunds: within 14 days, no questions.";
  // Only the notes change.
  expect(set.body.mailbox).toMatchObject({ reply_notes: kept, screen: false });
  expect((await api<Mailboxes>(OWNER_TOKEN, "GET", "/api/mailboxes")).body.mailboxes.map((m) => m.reply_notes)).toEqual(["", kept]);
  await api(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { name: "Help desk" });
  expect((await api<Mailboxes>(OWNER_TOKEN, "GET", "/api/mailboxes")).body.mailboxes[1].reply_notes).toBe(kept);

  // A thread to that mailbox carries them; one to another mailbox carries its own (none).
  const asked = await deliver(SUPPORT, "ann@example.net", "Where is my order?");
  const personal = await deliver(ME, "bo@example.net", "Lunch?");
  expect((await api<Thread>(OWNER_TOKEN, "GET", `/api/threads/${asked}`)).body.reply_notes).toBe(kept);
  expect((await api<Thread>(OWNER_TOKEN, "GET", `/api/threads/${personal}`)).body.reply_notes).toBe("");

  // Detailed playbooks past 10,000 characters are accepted; past 1 MiB (D1 row bound) or not text is refused; "" clears them.
  const playbook = "x".repeat(20_000);
  const okLong = await api<{ mailbox: { reply_notes: string } }>(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: playbook });
  expect(okLong.status).toBe(200);
  expect(okLong.body.mailbox.reply_notes).toBe(playbook);
  const long = await api<{ error: string }>(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: "x".repeat(1024 * 1024 + 1) });
  expect([long.status, long.body.error]).toEqual([400, "reply_notes is too long (at most 1 MiB)"]);
  expect((await api(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: ["x"] })).status).toBe(400);
  await api(OWNER_TOKEN, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: "" });
  expect((await api<Thread>(OWNER_TOKEN, "GET", `/api/threads/${asked}`)).body.reply_notes).toBe("");
});

test("reply notes are their mailbox's user's alone", async () => {
  const created = await api<{ invite: { code: string } }>(OWNER_TOKEN, "POST", "/api/users", { name: "sam", mailboxes: ["sam@example.net"] });
  const sam = (await api<{ token: string }>("", "POST", "/api/connect", { code: created.body.invite.code })).body.token;

  // Sam writes his own; he can't write the admin's.
  expect((await api(sam, "PUT", "/api/mailboxes/sam@example.net", { reply_notes: "Short answers. — Sam" })).status).toBe(200);
  expect((await api(sam, "PUT", `/api/mailboxes/${SUPPORT}`, { reply_notes: "hijacked" })).status).toBe(403);
  expect((await api<Mailboxes>(OWNER_TOKEN, "GET", "/api/mailboxes")).body.mailboxes.map((m) => m.reply_notes)).toEqual(["", ""]);

  const his = await deliver("sam@example.net", "ann@example.net", "Hello Sam");
  expect((await api<Thread>(sam, "GET", `/api/threads/${his}`)).body.reply_notes).toBe("Short answers. — Sam");
  expect((await api(OWNER_TOKEN, "GET", `/api/threads/${his}`)).status).toBe(404);
});

test("mail whose mailbox can't be looked up is kept under failed/, never given to the admin", async () => {
  await api(OWNER_TOKEN, "POST", "/api/users", { name: "sam", mailboxes: ["sam@example.net"] });
  const working = env.DB;
  const store = r2();
  // `broken` fails the first query that names it, as a passing D1 error does; every later one works.
  const deliverOnce = async (broken: string, subject: string) => {
    let left = 1;
    const DB = {
      ...working,
      prepare: (sql: string) => {
        if (sql.includes(broken) && left-- > 0) throw new Error("D1_ERROR: internal error");
        return working.prepare(sql);
      },
    };
    const raw = `From: ann@example.net\r\nTo: sam@example.net\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhello\r\n`;
    const message = { from: "ann@example.net", to: "sam@example.net", raw: new Response(raw).body, forward: async () => {} };
    await handleEmail(message as unknown as ForwardableEmailMessage, { ...env, DB, BUCKET: store } as unknown as Env);
    return db.query("SELECT user_id FROM threads WHERE subject = ?").all(subject) as { user_id: string }[];
  };
  const kept = () => [...store.objects.keys()].filter((key) => key.startsWith("failed/")).length;

  expect(await deliverOnce("SELECT user_id FROM mailbox_members", "Whose is this?")).toEqual([]);
  expect(kept()).toBe(1);

  // Settings that can't be read may name a forwarding address: Sam gets his copy, and the original is kept as well.
  const stored = await deliverOnce("FROM settings", "Was this forwarded?");
  expect(stored.length).toBe(1);
  expect(stored[0].user_id).not.toBe("owner");
  expect(kept()).toBe(2);
});

test("catch-all *@domain receives and sends from any alias, respects exact-mailbox precedence, and prevents loops", async () => {
  const sent: { from: { email: string; name?: string } }[] = [];
  env = {
    ...env,
    EMAIL: {
      send: async (msg: { from: { email: string; name?: string } }) => {
        sent.push(msg);
        return { messageId: `sent-${crypto.randomUUID()}@example.org` };
      },
    },
  } as unknown as Env;

  // Reject partial wildcards; accept *@domain.
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/foo*@example.org", {})).status).toBe(400);
  expect((await api(OWNER_TOKEN, "PUT", "/api/mailboxes/*@*.org", {})).status).toBe(400);
  const created = await api<{ mailbox: { email: string; screen: boolean } }>(OWNER_TOKEN, "PUT", "/api/mailboxes/*@example.org", {
    name: "Alias",
    screen: true,
    reply_notes: "Domain default notes",
  });
  expect(created.status).toBe(200);
  expect(created.body.mailbox).toMatchObject({ email: "*@example.org", screen: true });

  // Give Sam an exact mailbox on the same domain.
  const samInvite = await api<{ invite: { code: string } }>(OWNER_TOKEN, "POST", "/api/users", { name: "sam", mailboxes: ["sam@example.org"] });
  const sam = (await api<{ token: string }>("", "POST", "/api/connect", { code: samInvite.body.invite.code })).body.token;

  // Inbound to arbitrary alias lands with owner (screened, inherits catch-all reply_notes).
  const aliasTid = await deliver("netflix@example.org", "billing@netflix.com", "Receipt");
  const ownerThread = await api<{ thread: { folder: string; to_address: string }; reply_notes: string }>(OWNER_TOKEN, "GET", `/api/threads/${aliasTid}`);
  expect(ownerThread.status).toBe(200);
  expect(ownerThread.body.thread).toMatchObject({ folder: "screener", to_address: "netflix@example.org" });
  expect(ownerThread.body.reply_notes).toBe("Domain default notes");
  expect((await api(sam, "GET", `/api/threads/${aliasTid}`)).status).toBe(404);

  // Inbound to Sam's exact mailbox goes ONLY to Sam (exact beats owner's *@example.org).
  const samTid = await deliver("sam@example.org", "friend@example.net", "Hey Sam");
  expect((await api(sam, "GET", `/api/threads/${samTid}`)).status).toBe(200);
  expect((await api(OWNER_TOKEN, "GET", `/api/threads/${samTid}`)).status).toBe(404);

  // Outbound: owner can send from any unused alias on example.org, inheriting catch-all display name.
  const okSend = await api(OWNER_TOKEN, "POST", "/api/send", {
    from: "netflix@example.org",
    to: "billing@netflix.com",
    subject: "Re: Receipt",
    text: "Thanks",
  });
  expect(okSend.status).toBe(200);
  expect(sent.at(-1)?.from).toEqual({ email: "netflix@example.org", name: "Alias" });

  // Owner CANNOT send literally from *@example.org, and CANNOT spoof Sam's exact mailbox sam@example.org.
  expect((await api(OWNER_TOKEN, "POST", "/api/send", { from: "*@example.org", to: "a@b.com", subject: "x", text: "y" })).status).toBe(400);
  expect((await api(OWNER_TOKEN, "POST", "/api/send", { from: "sam@example.org", to: "a@b.com", subject: "x", text: "y" })).status).toBe(400);

  // Default identity skips *@domain even if catch-all is first (position 0).
  const onlyWild = await api<{ invite: { code: string } }>(OWNER_TOKEN, "POST", "/api/users", { name: "wild", mailboxes: ["*@wild.test"] });
  const wildToken = (await api<{ token: string }>("", "POST", "/api/connect", { code: onlyWild.body.invite.code })).body.token;
  const ids = await api<{ identities: { email: string }[]; default: { email: string } | null }>(wildToken, "GET", "/api/identities");
  expect(ids.body.identities.map((i) => i.email)).toEqual(["*@wild.test"]);
  expect(ids.body.default).toBeNull();
  // Sending without explicit From is refused when only *@domain exists; explicit concrete alias works.
  expect((await api(wildToken, "POST", "/api/send", { to: "a@b.com", subject: "x", text: "y" })).status).toBe(400);
  expect((await api(wildToken, "POST", "/api/send", { from: "shop@wild.test", to: "a@b.com", subject: "x", text: "y" })).status).toBe(200);
  expect(sent.at(-1)?.from.email).toBe("shop@wild.test");

  // Loop protection: forward_to cannot point into a catch-all domain hosted here.
  expect((await api(OWNER_TOKEN, "PATCH", "/api/settings", { forward_to: "copy@wild.test" })).status).toBe(400);

  // Shared catch-all: sending from an alias syncs to the other member.
  expect((await api(OWNER_TOKEN, "POST", "/api/mailboxes/*@wild.test/members", { user: "sam" })).status).toBe(200);
  expect((await api(wildToken, "POST", "/api/send", { from: "deals@wild.test", to: "vendor@example.net", subject: "Shared deal", text: "Hi" })).status).toBe(200);
  const samThreads = await api<{ threads: { subject: string }[] }>(sam, "GET", "/api/threads?folder=archive");
  expect(samThreads.body.threads.some((t) => t.subject === "Shared deal")).toBe(true);
});
