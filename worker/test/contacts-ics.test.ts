import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { buildRsvpIcs, type CalendarInvite, handleCalendarApi, parseCalendarInvite } from "../src/calendar";
import { handleContactsApi, listContacts } from "../src/contacts";
import { handleEmail } from "../src/ingest";
import { setSenderStatus, storeMessage } from "../src/store";
import { type Caller, createUser, OWNER } from "../src/users";
import { NOTICE } from "../src/watchers";
import type { FakeSocket } from "./runtime";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

let db: Database;
let bucket: ReturnType<typeof r2>;
let watchNs: ReturnType<typeof watchers>;
let sent: Record<string, unknown>[];
let env: Env;
let ownerCaller: Caller;
let saraCaller: Caller;

const ME = "me@example.org";
const WORK = "work@example.org";
const SARA = "sara@other.example";
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function makeUrl(path: string): URL {
  return new URL(`https://cloudmail.test.workers.dev${path}`);
}

function callContacts(caller: Caller, method: string, path: string) {
  const url = makeUrl(path);
  return handleContactsApi(new Request(url, { method }), env, caller, url);
}

function callCalendar(caller: Caller, method: string, path: string, body?: unknown) {
  const url = makeUrl(path);
  return handleCalendarApi(
    new Request(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    caller,
    url,
  );
}

async function storeInviteMessage({
  userId = OWNER,
  fromEmail = "organizer@acme.example",
  fromName = "Alice Organizer",
  toEmail = ME,
  toName = "Me",
  envelopeTo = ME,
  subject = "Quarterly Review",
  messageId = "<invite-1@acme.example>",
  ics,
  filename = "invite.ics",
  mimeType = "text/calendar; method=REQUEST",
  date = Date.now(),
}: {
  userId?: string;
  fromEmail?: string;
  fromName?: string;
  toEmail?: string;
  toName?: string;
  envelopeTo?: string;
  subject?: string;
  messageId?: string;
  ics?: string | Uint8Array | null;
  filename?: string;
  mimeType?: string;
  date?: number;
}) {
  return storeMessage(env, {
    userId,
    outgoing: false,
    messageId,
    inReplyTo: null,
    refs: [],
    from: { name: fromName, email: fromEmail },
    to: [{ name: toName, email: toEmail }],
    cc: [],
    replyTo: [],
    envelopeTo,
    subject,
    text: "Please respond to this invite.",
    html: null,
    date,
    raw: null,
    attachments:
      ics == null
        ? []
        : [
            {
              filename,
              mimeType,
              content: typeof ics === "string" ? ENC.encode(ics) : ics,
              contentId: null,
              inline: false,
            },
          ],
    newThreadFolder: "inbox",
  });
}

const SAMPLE_UTC_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Acme Corp//Calendar//EN",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:evt-utc-001@acme.example",
  "SEQUENCE:2",
  "DTSTAMP:20260501T120000Z",
  "DTSTART:20260515T140000Z",
  "DTEND:20260515T150000Z",
  "SUMMARY:Quarterly Review",
  "LOCATION:Conference Room B",
  "DESCRIPTION:Agenda:\\n1. Metrics\\, revenue\\; forecast\\N2. Roadmap\\\\Q3",
  "STATUS:CONFIRMED",
  'ORGANIZER;CN="Smith, Alice (VP: Eng)":mailto:Alice@Acme.Example',
  'ATTENDEE;CN="Me Person";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:me@example.org',
  "ATTENDEE;CN=Bob;ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED:MAILTO:bob@acme.example",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

beforeEach(async () => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me", position: 0, user: OWNER });
  addMailbox(db, WORK, { name: "Work Me", position: 1, user: OWNER });

  bucket = r2();
  watchNs = watchers();
  sent = [];
  env = {
    DB: d1(db),
    BUCKET: bucket,
    WATCHERS: watchNs,
    API_TOKEN: "owner-token",
    EMAIL: {
      send: async (m: Record<string, unknown>) => {
        sent.push(m);
        return { messageId: `rsvp-${sent.length}@example.org` };
      },
    },
  } as unknown as Env;

  const saraId = await createUser(env, "sara");
  addMailbox(db, SARA, { name: "Sara", position: 0, user: saraId });

  ownerCaller = { id: OWNER, name: OWNER, admin: true, machine: null };
  saraCaller = { id: saraId, name: "sara", admin: false, machine: null };
});

describe("contacts", () => {
  test("strictly isolates contacts per user and excludes blocked senders everywhere", async () => {
    const now = Date.now();
    await setSenderStatus(env, OWNER, "alice@acme.example", "Alice", "approved");
    await setSenderStatus(env, OWNER, "spam@blocked.example", "Spammer", "blocked");
    await setSenderStatus(env, saraCaller.id, "sara-friend@club.example", "Sara Friend", "approved");
    await setSenderStatus(env, saraCaller.id, "spam@blocked.example", "Not Blocked For Sara", "approved");

    // Owner receives a message in inbox CC'ing a blocked sender, plus a blocked spam thread with another CC.
    await storeMessage(env, {
      userId: OWNER,
      outgoing: false,
      messageId: "<m1@acme.example>",
      inReplyTo: null,
      refs: [],
      from: { name: "Alice", email: "alice@acme.example" },
      to: [{ name: "Me", email: ME }],
      cc: [
        { name: "Spammer", email: "spam@blocked.example" },
        { name: "Carol CC", email: "carol@acme.example" },
      ],
      replyTo: [],
      envelopeTo: ME,
      subject: "Hello",
      text: "Hi",
      html: null,
      date: now - 1000,
      raw: null,
      attachments: [],
      newThreadFolder: "inbox",
    });

    await storeMessage(env, {
      userId: OWNER,
      outgoing: false,
      messageId: "<m2@blocked.example>",
      inReplyTo: null,
      refs: [],
      from: { name: "Spammer", email: "spam@blocked.example" },
      to: [{ name: "Me", email: ME }],
      cc: [{ name: "Co-Spammer", email: "accomplice@blocked.example" }],
      replyTo: [],
      envelopeTo: ME,
      subject: "Buy now",
      text: "Spam",
      html: null,
      date: now,
      raw: null,
      attachments: [],
      newThreadFolder: "blocked",
    });

    // Sara receives her own message.
    await storeMessage(env, {
      userId: saraCaller.id,
      outgoing: false,
      messageId: "<s1@club.example>",
      inReplyTo: null,
      refs: [],
      from: { name: "Sara Friend", email: "sara-friend@club.example" },
      to: [{ name: "Sara", email: SARA }],
      cc: [],
      replyTo: [],
      envelopeTo: SARA,
      subject: "Hey Sara",
      text: "Hi",
      html: null,
      date: now,
      raw: null,
      attachments: [],
      newThreadFolder: "inbox",
    });

    const ownerContacts = await listContacts(env, OWNER, "");
    const ownerEmails = ownerContacts.map((c) => c.email);
    expect(ownerEmails).toContain("alice@acme.example");
    expect(ownerEmails).toContain("carol@acme.example");
    expect(ownerEmails).not.toContain("spam@blocked.example");
    expect(ownerEmails).not.toContain("accomplice@blocked.example");
    expect(ownerEmails).not.toContain("sara-friend@club.example");
    // Caller's own concrete mailboxes are excluded.
    expect(ownerEmails).not.toContain(ME);
    expect(ownerEmails).not.toContain(WORK);

    const saraContacts = await listContacts(env, saraCaller.id, "");
    const saraEmails = saraContacts.map((c) => c.email);
    expect(saraEmails).toContain("sara-friend@club.example");
    expect(saraEmails).toContain("spam@blocked.example");
    expect(saraEmails).not.toContain("alice@acme.example");
    expect(saraEmails).not.toContain("carol@acme.example");
    expect(saraEmails).not.toContain(SARA);
  });

  test("deduplicates case-insensitively and preserves the best non-empty display name", async () => {
    const now = Date.now();
    await setSenderStatus(env, OWNER, "alex@acme.example", "Alex Old", "approved");

    // Newer message has a better full name.
    await storeMessage(env, {
      userId: OWNER,
      outgoing: false,
      messageId: "<d1@acme.example>",
      inReplyTo: null,
      refs: [],
      from: { name: '"Alex Rivera"', email: "Alex@Acme.Example" },
      to: [{ name: "Me", email: ME }],
      cc: [],
      replyTo: [],
      envelopeTo: ME,
      subject: "One",
      text: "1",
      html: null,
      date: now + 5000,
      raw: null,
      attachments: [],
      newThreadFolder: "inbox",
    });

    // Even newer message has empty name and another has email-as-name; neither should erase "Alex Rivera".
    await storeMessage(env, {
      userId: OWNER,
      outgoing: true,
      messageId: "<d2@example.org>",
      inReplyTo: null,
      refs: [],
      from: { name: "Me", email: ME },
      to: [{ name: "", email: "ALEX@ACME.EXAMPLE" }],
      cc: [{ name: "alex@acme.example", email: "alex@acme.example" }],
      replyTo: [],
      envelopeTo: null,
      subject: "Two",
      text: "2",
      html: null,
      date: now + 10_000,
      raw: null,
      attachments: [],
      newThreadFolder: "archive",
    });

    const contacts = await listContacts(env, OWNER, "alex");
    expect(contacts).toHaveLength(1);
    expect(contacts[0].email).toBe("alex@acme.example");
    expect(contacts[0].name).toBe("Alex Rivera");
    expect(contacts[0].last_at).toBe(now + 10_000);
  });

  test("ranks by frequency and recency, filters case-insensitively, and enforces limit bounds", async () => {
    const now = Date.now();
    const day = 24 * 3_600_000;

    // Frequent recent correspondent (5 outgoing messages over last 2 days).
    for (let i = 0; i < 5; i++) {
      await storeMessage(env, {
        userId: OWNER,
        outgoing: true,
        messageId: `<freq-${i}@example.org>`,
        inReplyTo: null,
        refs: [],
        from: { name: "Me", email: ME },
        to: [{ name: "Frequent Fran", email: "fran@team.example" }],
        cc: [],
        replyTo: [],
        envelopeTo: null,
        subject: `Sync ${i}`,
        text: "hi",
        html: null,
        date: now - (i + 1) * 3_600_000,
        raw: null,
        attachments: [],
        newThreadFolder: "archive",
      });
    }

    // One-off recent correspondent (1 message, 1 hour ago).
    await storeMessage(env, {
      userId: OWNER,
      outgoing: false,
      messageId: "<recent-1@team.example>",
      inReplyTo: null,
      refs: [],
      from: { name: "Recent Ray", email: "ray@team.example" },
      to: [{ name: "Me", email: ME }],
      cc: [],
      replyTo: [],
      envelopeTo: ME,
      subject: "Quick note",
      text: "hi",
      html: null,
      date: now - 3_600_000,
      raw: null,
      attachments: [],
      newThreadFolder: "inbox",
    });

    // Ancient one-off correspondent (1 message, 180 days ago).
    await storeMessage(env, {
      userId: OWNER,
      outgoing: false,
      messageId: "<old-1@team.example>",
      inReplyTo: null,
      refs: [],
      from: { name: "Old Oliver", email: "oliver@team.example" },
      to: [{ name: "Me", email: ME }],
      cc: [],
      replyTo: [],
      envelopeTo: ME,
      subject: "Long ago",
      text: "hi",
      html: null,
      date: now - 180 * day,
      raw: null,
      attachments: [],
      newThreadFolder: "archive",
    });

    const ranked = await listContacts(env, OWNER, "team.example");
    expect(ranked.map((c) => c.email)).toEqual([
      "fran@team.example",
      "ray@team.example",
      "oliver@team.example",
    ]);

    // Case-insensitive filtering by display name and email.
    expect((await listContacts(env, OWNER, "FRAN")).map((c) => c.email)).toEqual(["fran@team.example"]);
    expect((await listContacts(env, OWNER, "OLIVER")).map((c) => c.email)).toEqual(["oliver@team.example"]);
    expect(await listContacts(env, OWNER, "nonexistent-xyz")).toEqual([]);

    // Prefix match outranks substring match in domain.
    await setSenderStatus(env, OWNER, "sam@other.example", "Sam Prefix", "approved");
    await setSenderStatus(env, OWNER, "bob@sample.example", "Bob Sub", "approved");
    const prefixCheck = await listContacts(env, OWNER, "sam");
    expect(prefixCheck[0].email).toBe("sam@other.example");

    // Default limit (15) and max limit (50).
    for (let i = 0; i < 65; i++) {
      await setSenderStatus(env, OWNER, `bulk${i}@bulk.example`, `Bulk ${i}`, "approved");
    }
    expect((await listContacts(env, OWNER, "bulk.example")).length).toBe(15);
    expect((await listContacts(env, OWNER, "bulk.example", 999)).length).toBe(50);
    expect((await listContacts(env, OWNER, "bulk.example", 5)).length).toBe(5);
  });

  test("handleContactsApi serves GET /api/contacts with query/limit and security headers", async () => {
    await setSenderStatus(env, OWNER, "dana@acme.example", "Dana Scully", "approved");
    await setSenderStatus(env, OWNER, "fox@acme.example", "Fox Mulder", "approved");

    const res = await callContacts(ownerCaller, "GET", "/api/contacts?q=scully&limit=10");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.headers.get("cache-control")).toBe("private, no-store");
    expect(res!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res!.json()).toEqual({
      contacts: [{ email: "dana@acme.example", name: "Dana Scully" }],
    });

    const wrongMethod = await callContacts(ownerCaller, "POST", "/api/contacts");
    expect(wrongMethod!.status).toBe(405);

    const unrelated = await callContacts(ownerCaller, "GET", "/api/threads");
    expect(unrelated).toBeNull();
  });
});

describe("calendar parser and RSVP builder", () => {
  test("parses UTC invite with escaped text, quoted params, and multiple attendees", () => {
    const invite = parseCalendarInvite(SAMPLE_UTC_ICS);
    expect(invite).not.toBeNull();
    expect(invite).toEqual({
      uid: "evt-utc-001@acme.example",
      method: "REQUEST",
      summary: "Quarterly Review",
      start: "2026-05-15T14:00:00Z",
      end: "2026-05-15T15:00:00Z",
      start_raw: "20260515T140000Z",
      end_raw: "20260515T150000Z",
      tzid: null,
      end_tzid: null,
      all_day: false,
      location: "Conference Room B",
      description: "Agenda:\n1. Metrics, revenue; forecast\n2. Roadmap\\Q3",
      status: "CONFIRMED",
      sequence: 2,
      organizer: { email: "alice@acme.example", name: "Smith, Alice (VP: Eng)" },
      attendees: [
        { email: "me@example.org", name: "Me Person", partstat: "NEEDS-ACTION", role: "REQ-PARTICIPANT" },
        { email: "bob@acme.example", name: "Bob", partstat: "ACCEPTED", role: "OPT-PARTICIPANT" },
      ],
    });
  });

  test("parses TZID=America/New_York and ignores VTIMEZONE, VALARM, and secondary VEVENTs", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REQUEST",
      "BEGIN:VTIMEZONE",
      "TZID:America/New_York",
      "BEGIN:DAYLIGHT",
      "DTSTART:19700308T020000",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:evt-ny-001@acme.example",
      "DTSTART;TZID=America/New_York:20260610T093000",
      "DTEND;TZID=America/New_York:20260610T103000",
      "SUMMARY:NY Standup",
      "DESCRIPTION:Real event description",
      "ORGANIZER;CN=Alice:mailto:alice@acme.example",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "SUMMARY:Alarm summary should be ignored",
      "DESCRIPTION:Alarm description should be ignored",
      "TRIGGER:-PT15M",
      "END:VALARM",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:evt-ny-002@acme.example",
      "SUMMARY:Second event should be ignored",
      "DTSTART:20260611T093000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const invite = parseCalendarInvite(ics);
    expect(invite).not.toBeNull();
    expect(invite!.uid).toBe("evt-ny-001@acme.example");
    expect(invite!.summary).toBe("NY Standup");
    expect(invite!.description).toBe("Real event description");
    expect(invite!.tzid).toBe("America/New_York");
    expect(invite!.start).toBe("2026-06-10T09:30:00");
    expect(invite!.end).toBe("2026-06-10T10:30:00");
    expect(invite!.all_day).toBe(false);
  });

  test("parses all-day VALUE=DATE events and DURATION fallback", () => {
    const allDayIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:PUBLISH",
      "BEGIN:VEVENT",
      "UID:allday-1@acme.example",
      "DTSTART;VALUE=DATE:20260704",
      "DTEND;VALUE=DATE:20260705",
      "SUMMARY:Company Holiday",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const allDay = parseCalendarInvite(allDayIcs)!;
    expect(allDay.all_day).toBe(true);
    expect(allDay.start).toBe("2026-07-04");
    expect(allDay.end).toBe("2026-07-05");
    expect(allDay.tzid).toBeNull();

    const durationUtc = parseCalendarInvite(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:dur-1@acme.example",
        "DTSTART:20260515T231500Z",
        "DURATION:PT1H30M",
        "SUMMARY:Late Night Deploy",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\n"),
    )!;
    expect(durationUtc.start).toBe("2026-05-15T23:15:00Z");
    expect(durationUtc.end).toBe("2026-05-16T00:45:00Z");
    expect(durationUtc.end_raw).toBe("20260516T004500Z");

    const durationAllDay = parseCalendarInvite(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:dur-allday@acme.example",
        "DTSTART;VALUE=DATE:20260227",
        "DURATION:P3D",
        "SUMMARY:Offsite",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\n"),
    )!;
    expect(durationAllDay.all_day).toBe(true);
    expect(durationAllDay.start).toBe("2026-02-27");
    expect(durationAllDay.end).toBe("2026-03-02");
  });

  test("unfolds CRLF/LF + space/tab continuation lines and unescapes \\\\n in a single pass", () => {
    const folded =
      "\uFEFFBEGIN:VCALENDAR\r\n" +
      "VERSION:2.0\r\n" +
      "METHOD:REQUEST\r\n" +
      "BEGIN:VEVENT\r\n" +
      "UID:fold-1@acme.example\r\n" +
      "DTSTART:20260520T100000Z\r\n" +
      "SUMMARY:Long Title Split\r\n" +
      " Across Multiple\n" +
      "\tFolded Lines\\, With\\; Punctuation\r\n" +
      "DESCRIPTION:Line one\\nLine two\\NLiteral slash-n: \\\\n and slash: \\\\\r\n" +
      "END:VEVENT\r\n" +
      "END:VCALENDAR";

    const invite = parseCalendarInvite(folded)!;
    expect(invite.summary).toBe("Long Title SplitAcross MultipleFolded Lines, With; Punctuation");
    expect(invite.description).toBe("Line one\nLine two\nLiteral slash-n: \\n and slash: \\");
  });

  test("parses METHOD:CANCEL events cleanly", () => {
    const cancelIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:CANCEL",
      "BEGIN:VEVENT",
      "UID:cancel-1@acme.example",
      "SEQUENCE:4",
      "STATUS:CANCELLED",
      "DTSTART:20260601T160000Z",
      "DTEND:20260601T170000Z",
      "SUMMARY:Cancelled Town Hall",
      "ORGANIZER:mailto:ceo@acme.example",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const invite = parseCalendarInvite(cancelIcs)!;
    expect(invite.method).toBe("CANCEL");
    expect(invite.status).toBe("CANCELLED");
    expect(invite.sequence).toBe(4);
    expect(invite.organizer).toEqual({ email: "ceo@acme.example", name: "" });
  });

  test("handles malformed, truncated, oversized, and deeply nested inputs without throwing", () => {
    expect(parseCalendarInvite("")).toBeNull();
    expect(parseCalendarInvite("not a calendar")).toBeNull();
    expect(parseCalendarInvite("BEGIN:VCALENDAR\r\nEND:VCALENDAR")).toBeNull();
    expect(parseCalendarInvite("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR")).toBeNull();
    // Unclosed VEVENT / VCALENDAR.
    expect(parseCalendarInvite("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Hi")).toBeNull();
    expect(parseCalendarInvite("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nEND:VEVENT")).toBeNull();
    // Mismatched END.
    expect(parseCalendarInvite("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nEND:VTODO\r\nEND:VCALENDAR")).toBeNull();
    // Oversized (> 256 KiB).
    const huge = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:big\r\nDESCRIPTION:${"a".repeat(260 * 1024)}\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    expect(parseCalendarInvite(huge)).toBeNull();
    // Deeply nested components.
    const deep = `${"BEGIN:X\r\n".repeat(40)}${"END:X\r\n".repeat(40)}`;
    expect(parseCalendarInvite(deep)).toBeNull();
    // Invalid date like Feb 30 yields null start without throwing.
    const badDate = parseCalendarInvite(
      "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bad-date\r\nDTSTART:20260230T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR",
    );
    expect(badDate).not.toBeNull();
    expect(badDate!.start).toBeNull();
    // Description capped cleanly at 8192 chars.
    const longDesc = parseCalendarInvite(
      `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cap\r\nDESCRIPTION:${"x".repeat(12000)}\r\nEND:VEVENT\r\nEND:VCALENDAR`,
    );
    expect(longDesc!.description.length).toBe(8192);
  });

  test("buildRsvpIcs produces valid RFC 5546 CRLF METHOD:REPLY with 75-octet folding and round-trips", () => {
    const nyInvite = parseCalendarInvite(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "METHOD:REQUEST",
        "BEGIN:VEVENT",
        "UID:ny-roundtrip@acme.example",
        "SEQUENCE:3",
        "DTSTART;TZID=America/New_York:20260801T090000",
        "DTEND;TZID=America/New_York:20260801T100000",
        "SUMMARY:Café Review\\, Budget\\; Roadmap — Extended Discussion With Many Extra Words & Emoji 🚀🎉",
        'ORGANIZER;CN="Smith, Alice":mailto:alice@acme.example',
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    )!;

    const reply = buildRsvpIcs(nyInvite, { email: "me@example.org", name: "Doe, Jane" }, "tentative");
    expect(reply.endsWith("\r\n")).toBe(true);
    // No bare LF without preceding CR.
    expect(reply.replace(/\r\n/g, "")).not.toContain("\n");
    // Every folded physical line is at most 75 UTF-8 octets.
    for (const line of reply.slice(0, -2).split("\r\n")) {
      expect(ENC.encode(line).length).toBeLessThanOrEqual(75);
    }
    expect(reply).toContain("PRODID:-//Cloudmail//EN\r\n");
    expect(reply).toContain("METHOD:REPLY\r\n");

    const parsed = parseCalendarInvite(reply)!;
    expect(parsed.method).toBe("REPLY");
    expect(parsed.uid).toBe("ny-roundtrip@acme.example");
    expect(parsed.sequence).toBe(3);
    expect(parsed.tzid).toBe("America/New_York");
    expect(parsed.start).toBe("2026-08-01T09:00:00");
    expect(parsed.end).toBe("2026-08-01T10:00:00");
    expect(parsed.summary).toBe("Café Review, Budget; Roadmap — Extended Discussion With Many Extra Words & Emoji 🚀🎉");
    expect(parsed.organizer).toEqual({ email: "alice@acme.example", name: "Smith, Alice" });
    expect(parsed.attendees).toEqual([
      { email: "me@example.org", name: "Doe, Jane", partstat: "TENTATIVE", role: "REQ-PARTICIPANT" },
    ]);

    // All-day invite preserves VALUE=DATE.
    const allDayInvite: CalendarInvite = {
      uid: "allday-rsvp@acme.example",
      method: "REQUEST",
      summary: "Summit",
      start: "2026-09-10",
      end: "2026-09-12",
      start_raw: "20260910",
      end_raw: "20260912",
      tzid: null,
      end_tzid: null,
      all_day: true,
      location: "",
      description: "",
      status: "CONFIRMED",
      sequence: 0,
      organizer: { email: "org@acme.example", name: "Org" },
      attendees: [],
    };
    const allDayReply = buildRsvpIcs(allDayInvite, { email: ME, name: "Me" }, "declined");
    expect(allDayReply).toContain("DTSTART;VALUE=DATE:20260910\r\n");
    expect(allDayReply).toContain("DTEND;VALUE=DATE:20260912\r\n");
    const parsedAllDay = parseCalendarInvite(allDayReply)!;
    expect(parsedAllDay.all_day).toBe(true);
    expect(parsedAllDay.start).toBe("2026-09-10");
    expect(parsedAllDay.end).toBe("2026-09-12");
    expect(parsedAllDay.attendees[0].partstat).toBe("DECLINED");

    // CRLF injection attempt in UID/CN is neutralized.
    const hostile: CalendarInvite = {
      ...allDayInvite,
      uid: "bad\r\nMETHOD:CANCEL",
      organizer: { email: "org@acme.example", name: 'Evil"\r\nX-INJECT:1' },
    };
    const safeReply = buildRsvpIcs(hostile, { email: ME, name: "User\r\nX-BAD:2" }, "accepted");
    expect(safeReply).not.toContain("\r\nMETHOD:CANCEL");
    expect(safeReply).not.toContain("\r\nX-INJECT");
    expect(safeReply).not.toContain("\r\nX-BAD");
  });
});

describe("calendar API", () => {
  test("GET /api/messages/:id/invite parses .ics attachments, returns null when absent, and enforces user isolation", async () => {
    const withIcs = await storeInviteMessage({ ics: SAMPLE_UTC_ICS, filename: "meeting.ics" });
    const withoutIcs = await storeInviteMessage({
      messageId: "<plain@acme.example>",
      ics: null,
      subject: "No invite",
    });
    // Also supports application/octet-stream when filename ends with .ICS (case-insensitive).
    const byExt = await storeInviteMessage({
      messageId: "<ext@acme.example>",
      ics: SAMPLE_UTC_ICS,
      filename: "INVITE.ICS",
      mimeType: "application/octet-stream",
    });

    const ok = await callCalendar(ownerCaller, "GET", `/api/messages/${withIcs.id}/invite`);
    expect(ok!.status).toBe(200);
    const body = (await ok!.json()) as { invite: CalendarInvite; attachment_id: string; filename: string };
    expect(body.invite.uid).toBe("evt-utc-001@acme.example");
    expect(body.invite.summary).toBe("Quarterly Review");
    expect(body.attachment_id).toBe(withIcs.attachments[0].id);
    expect(body.filename).toBe("meeting.ics");

    const okExt = await callCalendar(ownerCaller, "GET", `/api/messages/${byExt.id}/invite`);
    expect(okExt!.status).toBe(200);
    expect(((await okExt!.json()) as { invite: CalendarInvite }).invite.uid).toBe("evt-utc-001@acme.example");

    const none = await callCalendar(ownerCaller, "GET", `/api/messages/${withoutIcs.id}/invite`);
    expect(none!.status).toBe(200);
    expect(await none!.json()).toEqual({ invite: null });

    // Cross-user access returns 404.
    const crossUser = await callCalendar(saraCaller, "GET", `/api/messages/${withIcs.id}/invite`);
    expect(crossUser!.status).toBe(404);

    // Nonexistent message returns 404.
    const missing = await callCalendar(ownerCaller, "GET", "/api/messages/m_doesnotexist/invite");
    expect(missing!.status).toBe(404);

    // Oversized (> 256 KiB) and malformed .ics attachments return { invite: null }.
    const hugeAtt = await storeInviteMessage({
      messageId: "<huge@acme.example>",
      ics: new Uint8Array(260 * 1024),
      filename: "huge.ics",
    });
    const hugeRes = await callCalendar(ownerCaller, "GET", `/api/messages/${hugeAtt.id}/invite`);
    expect(hugeRes!.status).toBe(200);
    expect(await hugeRes!.json()).toEqual({ invite: null });

    const brokenAtt = await storeInviteMessage({
      messageId: "<broken@acme.example>",
      ics: "not valid ics at all",
      filename: "broken.ics",
    });
    const brokenRes = await callCalendar(ownerCaller, "GET", `/api/messages/${brokenAtt.id}/invite`);
    expect(brokenRes!.status).toBe(200);
    expect(await brokenRes!.json()).toEqual({ invite: null });

    // Method not allowed and unrelated path.
    expect((await callCalendar(ownerCaller, "POST", `/api/messages/${withIcs.id}/invite`))!.status).toBe(405);
    expect((await callCalendar(ownerCaller, "GET", `/api/messages/${withIcs.id}/rsvp`))!.status).toBe(405);
    expect(await callCalendar(ownerCaller, "GET", "/api/threads")).toBeNull();

    // Multipart/alternative text/calendar delivered through handleEmail also works seamlessly.
    const rawMime = [
      "From: Alice <alice@acme.example>",
      `To: Me <${ME}>`,
      "Subject: Multipart Invite",
      "Message-ID: <mp-invite@acme.example>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/alternative; boundary="calb"',
      "",
      "--calb",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "See calendar invite.",
      "--calb",
      "Content-Type: text/calendar; charset=utf-8; method=REQUEST",
      "",
      SAMPLE_UTC_ICS,
      "--calb--",
    ].join("\r\n");
    await handleEmail(
      {
        from: "alice@acme.example",
        to: ME,
        raw: new Response(rawMime).body,
        forward: async () => {},
      } as unknown as ForwardableEmailMessage,
      env,
    );
    const mpRow = db.query("SELECT id FROM messages WHERE message_id = '<mp-invite@acme.example>'").get() as { id: string };
    const mpRes = await callCalendar(ownerCaller, "GET", `/api/messages/${mpRow.id}/invite`);
    expect(mpRes!.status).toBe(200);
    expect(((await mpRes!.json()) as { invite: CalendarInvite }).invite.uid).toBe("evt-utc-001@acme.example");
  });

  test("POST /api/messages/:id/rsvp sends RFC 5546 REPLY, threads in DB, notifies watchers, and supports all statuses", async () => {
    // Open watcher sockets for owner and sara to verify only owner is notified.
    const ownerWatch = await request(env, "owner-token", "GET", "/api/watch", undefined, { upgrade: "websocket" });
    expect(ownerWatch.status).toBe(101);
    const ownerClientSock = (ownerWatch as Response & { webSocket: FakeSocket }).webSocket;
    const saraWatch = await env.WATCHERS.getByName(saraCaller.id).fetch(new Request("https://cloudmail.test.workers.dev/api/watch?machine=", { method: "GET" }));
    const saraClientSock = (saraWatch as Response & { webSocket: FakeSocket }).webSocket;

    // Invite sent to owner's secondary mailbox (work@example.org) to verify auto-matched identity.
    const stored = await storeInviteMessage({
      toEmail: WORK,
      toName: "Work Me",
      envelopeTo: WORK,
      ics: SAMPLE_UTC_ICS,
    });

    for (const [status, expectedPartstat, expectedPrefix] of [
      ["accepted", "ACCEPTED", "Accepted"],
      ["tentative", "TENTATIVE", "Tentative"],
      ["declined", "DECLINED", "Declined"],
    ] as const) {
      const beforeSent = sent.length;
      const res = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status });
      expect(res!.status).toBe(200);
      const out = (await res!.json()) as {
        ok: boolean;
        status: string;
        thread_id: string;
        message: { id: string; outgoing: boolean; subject: string; attachments: { id: string; filename: string; mime_type: string }[] };
      };
      expect(out.ok).toBe(true);
      expect(out.status).toBe(status);
      expect(out.thread_id).toBe(stored.threadId);
      expect(out.message.outgoing).toBe(true);
      expect(out.message.subject).toBe(`${expectedPrefix}: Quarterly Review`);

      expect(sent).toHaveLength(beforeSent + 1);
      const email = sent[beforeSent];
      // Automatically resolved to the invite's recipient mailbox (work@example.org), not position-0 me@example.org!
      expect(email.from).toEqual({ email: WORK, name: "Work Me" });
      expect(email.to).toEqual([{ email: "alice@acme.example", name: "Smith, Alice (VP: Eng)" }]);
      expect(email.subject).toBe(`${expectedPrefix}: Quarterly Review`);
      expect(email.text as string).toContain(`${expectedPrefix}: Quarterly Review`);
      expect((email.headers as Record<string, string>)["In-Reply-To"]).toBe("<invite-1@acme.example>");
      expect((email.headers as Record<string, string>).References).toBe("<invite-1@acme.example>");

      const atts = email.attachments as { disposition: string; filename: string; type: string; content: Uint8Array }[];
      expect(atts).toHaveLength(1);
      expect(atts[0].disposition).toBe("attachment");
      expect(atts[0].filename).toBe("invite.ics");
      expect(atts[0].type).toBe("text/calendar; method=REPLY");
      expect(atts[0].content).toBeInstanceOf(Uint8Array);

      const icsText = DEC.decode(atts[0].content);
      expect(icsText).toContain("METHOD:REPLY\r\n");
      expect(icsText).toContain(`PARTSTAT=${expectedPartstat}:mailto:${WORK}`);
      const roundTrip = parseCalendarInvite(icsText)!;
      expect(roundTrip.method).toBe("REPLY");
      expect(roundTrip.uid).toBe("evt-utc-001@acme.example");
      expect(roundTrip.sequence).toBe(2);
      expect(roundTrip.start).toBe("2026-05-15T14:00:00Z");
      expect(roundTrip.end).toBe("2026-05-15T15:00:00Z");
      expect(roundTrip.attendees[0]).toEqual({
        email: WORK,
        name: "Work Me",
        partstat: expectedPartstat,
        role: "REQ-PARTICIPANT",
      });
    }

    // All 3 RSVP replies were stored in the original invite's thread.
    const msgs = db.query("SELECT outgoing, subject FROM messages WHERE thread_id = ? ORDER BY rowid ASC").all(stored.threadId) as {
      outgoing: number;
      subject: string;
    }[];
    expect(msgs.map((m) => [m.outgoing, m.subject])).toEqual([
      [0, "Quarterly Review"],
      [1, "Accepted: Quarterly Review"],
      [1, "Tentative: Quarterly Review"],
      [1, "Declined: Quarterly Review"],
    ]);

    // Only owner's watcher was notified; sara's watcher received nothing.
    expect(ownerClientSock.received).toEqual([NOTICE, NOTICE, NOTICE]);
    expect(saraClientSock.received).toEqual([]);
  });

  test("POST /api/messages/:id/rsvp supports catch-all mailbox auto-resolution and never hijacks another user's exact mailbox", async () => {
    addMailbox(db, "*@wild.example", { name: "Wild Owner", position: 2, user: OWNER });
    addMailbox(db, "taken@wild.example", { name: "Sara Taken", position: 1, user: saraCaller.id });

    const wildInvite = await storeInviteMessage({
      messageId: "<wild-1@acme.example>",
      toEmail: "events@wild.example",
      envelopeTo: "events@wild.example",
      ics: SAMPLE_UTC_ICS,
    });
    const ok = await callCalendar(ownerCaller, "POST", `/api/messages/${wildInvite.id}/rsvp`, { status: "accepted" });
    expect(ok!.status).toBe(200);
    expect(sent[0].from).toEqual({ email: "events@wild.example", name: "Wild Owner" });

    // If message envelope_to is an address owned by Sara, owner's catch-all must NOT send as Sara's exact address;
    // it falls back to owner's default concrete mailbox instead.
    const noOwnerAttendeeIcs = SAMPLE_UTC_ICS.replace("me@example.org", "taken@wild.example");
    const takenInvite = await storeInviteMessage({
      messageId: "<wild-2@acme.example>",
      toEmail: "taken@wild.example",
      envelopeTo: "taken@wild.example",
      ics: noOwnerAttendeeIcs,
    });
    const fallback = await callCalendar(ownerCaller, "POST", `/api/messages/${takenInvite.id}/rsvp`, { status: "accepted" });
    expect(fallback!.status).toBe(200);
    expect(sent[1].from).toEqual({ email: ME, name: "Me" });
  });

  test("POST /api/messages/:id/rsvp enforces send limits, validates inputs, supports explicit from, and isolates users", async () => {
    const stored = await storeInviteMessage({ ics: SAMPLE_UTC_ICS });

    // Cross-user RSVP is 404 and sends nothing.
    const cross = await callCalendar(saraCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status: "accepted" });
    expect(cross!.status).toBe(404);
    expect(sent).toHaveLength(0);

    // Invalid status and oversized request body rejected.
    const badStatus = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status: "maybe" });
    expect(badStatus!.status).toBe(400);
    const hugeBody = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, {
      status: "accepted",
      from: "a".repeat(20 * 1024),
    });
    expect(hugeBody!.status).toBe(413);

    // Trying to send from another user's mailbox is rejected.
    const badFrom = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status: "accepted", from: SARA });
    expect(badFrom!.status).toBe(400);

    // Invite without organizer rejected with 400.
    const noOrg = await storeInviteMessage({
      messageId: "<no-org@acme.example>",
      ics: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:no-org\r\nDTSTART:20260501T100000Z\r\nSUMMARY:Solo\r\nEND:VEVENT\r\nEND:VCALENDAR",
    });
    const noOrgRes = await callCalendar(ownerCaller, "POST", `/api/messages/${noOrg.id}/rsvp`, { status: "accepted" });
    expect(noOrgRes!.status).toBe(400);

    // Message without .ics returns 404.
    const plain = await storeInviteMessage({ messageId: "<plain2@acme.example>", ics: null });
    const plainRes = await callCalendar(ownerCaller, "POST", `/api/messages/${plain.id}/rsvp`, { status: "accepted" });
    expect(plainRes!.status).toBe(404);

    // Enforce send_per_hour = 1 limit via existing limits.ts.
    const limitPatch = await request(env, "owner-token", "PATCH", "/api/settings", { send_per_hour: 1 });
    expect(limitPatch.status).toBe(200);

    // First RSVP with explicit `from: WORK` succeeds.
    const first = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status: "accepted", from: WORK });
    expect(first!.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toEqual({ email: WORK, name: "Work Me" });

    // Second RSVP hits 429 sending limit and does NOT send.
    const second = await callCalendar(ownerCaller, "POST", `/api/messages/${stored.id}/rsvp`, { status: "declined" });
    expect(second!.status).toBe(429);
    expect(second!.headers.get("retry-after")).toBeTruthy();
    expect(sent).toHaveLength(1);
  });
});
