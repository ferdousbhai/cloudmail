/**
 * Self-contained RFC 5545 `.ics` calendar invite parser, RFC 5546 `METHOD:REPLY` RSVP generator,
 * and user-scoped `/api/messages/:id/invite` + `/api/messages/:id/rsvp` endpoints.
 * Zero third-party dependencies and zero new D1 tables.
 */
import { deliver, senderIdentity } from "./api";
import { catchAllOf, defaultIdentity, isConcreteEmail, mailboxes, memberIds } from "./mailboxes";
import type { Caller } from "./users";
import { type Address, byteLength, error, json, normalizeEmail } from "./util";

export type RsvpStatus = "accepted" | "tentative" | "declined";

export interface CalendarPerson {
  email: string;
  name: string;
}

export interface CalendarAttendee extends CalendarPerson {
  partstat: string;
  role: string;
}

export interface CalendarInvite {
  uid: string;
  method: string;
  summary: string;
  start: string | null;
  end: string | null;
  start_raw: string | null;
  end_raw: string | null;
  tzid: string | null;
  end_tzid: string | null;
  all_day: boolean;
  location: string;
  description: string;
  status: string;
  sequence: number;
  organizer: CalendarPerson | null;
  attendees: CalendarAttendee[];
}

const MAX_ICS_BYTES = 256 * 1024;
const MAX_DESCRIPTION_CHARS = 8192;
const MAX_SHORT_TEXT_CHARS = 1024;
const MAX_ATTENDEES = 500;
const MAX_COMPONENT_DEPTH = 32;
const ENC = new TextEncoder();

interface ParsedDateTime {
  iso: string;
  raw: string;
  tzid: string | null;
  allDay: boolean;
  utc: boolean;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface ParsedDuration {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

interface ContentLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface InviteMessageRow {
  id: string;
  thread_id: string;
  message_id: string | null;
  envelope_to: string | null;
  to_json: string;
  cc_json: string;
  subject: string;
  thread_to_address: string | null;
}

interface InviteAttachmentRow {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
  r2_key: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function stripControls(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]/g, "");
}

function unescapeIcsText(s: string): string {
  return s.replace(/\\([\\,;nN])/g, (_, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
}

function escapeIcsText(s: string): string {
  return s
    .replace(/\r\n|\r/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\\,;\n]/g, (ch) => {
      if (ch === "\n") return "\\n";
      return `\\${ch}`;
    });
}

function formatParamValue(raw: string): string {
  const clean = stripControls(raw).replace(/"/g, "").trim();
  return /[,;:]/.test(clean) ? `"${clean}"` : clean;
}

/** RFC 5545 Section 3.1: folds lines to at most 75 UTF-8 octets without splitting multi-byte code points. */
function foldIcsLine(line: string): string {
  if (ENC.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of line) {
    const chBytes = ENC.encode(ch).length;
    if (curBytes + chBytes > 75 && cur.length > 0) {
      out.push(cur);
      cur = ` ${ch}`;
      curBytes = 1 + chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out.join("\r\n");
}

/** Parses one unfolded RFC 5545 content line, respecting double-quoted parameter values that may hold `:` or `;`. */
function parseContentLine(line: string): ContentLine | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  const parts: string[] = [];
  let start = 0;
  inQuotes = false;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ";" && !inQuotes) {
      parts.push(head.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(head.slice(start));

  const name = parts[0].trim().toUpperCase();
  if (!name) return null;

  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq <= 0) continue;
    const key = parts[i].slice(0, eq).trim().toUpperCase();
    let val = parts[i].slice(eq + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    if (key) params[key] = val;
  }
  return { name, params, value };
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function parseIcsDateTime(rawValue: string, params: Record<string, string>): ParsedDateTime | null {
  const v = rawValue.trim().toUpperCase();
  const valueType = (params.VALUE ?? "").trim().toUpperCase();
  const tzParam = params.TZID ? stripControls(params.TZID).trim() : null;

  const dateMatch = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateMatch || valueType === "DATE") {
    const m = dateMatch ?? v.match(/^(\d{4})(\d{2})(\d{2})T/);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (!validCalendarDate(year, month, day)) return null;
    const raw = `${pad4(year)}${pad2(month)}${pad2(day)}`;
    return {
      iso: `${pad4(year)}-${pad2(month)}-${pad2(day)}`,
      raw,
      tzid: null,
      allDay: true,
      utc: false,
      year,
      month,
      day,
      hour: 0,
      minute: 0,
      second: 0,
    };
  }

  const dtMatch = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!dtMatch) return null;
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = Number(dtMatch[6]);
  const utc = !!dtMatch[7];
  if (!validCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 60) return null;
  const suffix = utc ? "Z" : "";
  return {
    iso: `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${suffix}`,
    raw: `${pad4(year)}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}${suffix}`,
    // RFC 5545: TZID must not be applied to UTC values.
    tzid: utc ? null : tzParam || null,
    allDay: false,
    utc,
    year,
    month,
    day,
    hour,
    minute,
    second,
  };
}

function parseIcsDuration(raw: string): ParsedDuration | null {
  const v = raw.trim().toUpperCase();
  const m = v.match(/^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/);
  if (!m || m[1] === "-") return null;
  if (!m[2] && !m[3] && !m[4] && !m[5] && !m[6]) return null;
  const weeks = m[2] ? Number(m[2]) : 0;
  const days = weeks * 7 + (m[3] ? Number(m[3]) : 0);
  const hours = m[4] ? Number(m[4]) : 0;
  const minutes = m[5] ? Number(m[5]) : 0;
  const seconds = m[6] ? Number(m[6]) : 0;
  if (days > 36600 || hours > 878400 || minutes > 52_704_000 || seconds > 3_162_240_000) return null;
  return { days, hours, minutes, seconds };
}

function addDuration(start: ParsedDateTime, dur: ParsedDuration): ParsedDateTime {
  const d = new Date(
    Date.UTC(
      start.year,
      start.month - 1,
      start.day + dur.days,
      start.hour + dur.hours,
      start.minute + dur.minutes,
      start.second + dur.seconds,
    ),
  );
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();

  if (start.allDay && dur.hours === 0 && dur.minutes === 0 && dur.seconds === 0) {
    return {
      iso: `${pad4(year)}-${pad2(month)}-${pad2(day)}`,
      raw: `${pad4(year)}${pad2(month)}${pad2(day)}`,
      tzid: null,
      allDay: true,
      utc: false,
      year,
      month,
      day,
      hour: 0,
      minute: 0,
      second: 0,
    };
  }
  const suffix = start.utc ? "Z" : "";
  return {
    iso: `${pad4(year)}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${suffix}`,
    raw: `${pad4(year)}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}${suffix}`,
    tzid: start.utc ? null : start.tzid,
    allDay: false,
    utc: start.utc,
    year,
    month,
    day,
    hour,
    minute,
    second,
  };
}

function parseMailto(raw: string): string | null {
  const email = normalizeEmail(stripControls(raw).trim().replace(/^mailto:/i, ""));
  return isConcreteEmail(email) ? email : null;
}

/**
 * Parses an RFC 5545 `.ics` payload and returns the VCALENDAR `METHOD` plus the first `VEVENT`.
 * Caps input at 256 KiB and returns `null` (never throws) on malformed or non-calendar input.
 */
export function parseCalendarInvite(ics: string): CalendarInvite | null {
  if (typeof ics !== "string" || !ics || byteLength(ics) > MAX_ICS_BYTES) return null;

  const text = ics.startsWith("\uFEFF") ? ics.slice(1) : ics;
  // RFC 5545 line unfolding: remove CRLF (or bare CR/LF) followed by a single space or tab.
  const unfolded = text.replace(/\r\n[ \t]|\r[ \t]|\n[ \t]/g, "");
  const lines = unfolded.split(/\r\n|\r|\n/);

  const stack: string[] = [];
  let sawCalendar = false;
  let startedFirstEvent = false;
  let closedFirstEvent = false;
  let inFirstEvent = false;

  let method = "";
  let uid = "";
  let summary = "";
  let startDt: ParsedDateTime | null = null;
  let endDt: ParsedDateTime | null = null;
  let duration: ParsedDuration | null = null;
  let location = "";
  let description = "";
  let status = "";
  let sequence = 0;
  let organizer: CalendarPerson | null = null;
  const attendees: CalendarAttendee[] = [];
  const attendeeIndex = new Map<string, number>();

  for (const rawLine of lines) {
    if (!rawLine) continue;
    const parsed = parseContentLine(rawLine);
    if (!parsed) continue;
    const { name, params, value } = parsed;

    if (name === "BEGIN") {
      const comp = value.trim().toUpperCase();
      if (!comp || stack.length >= MAX_COMPONENT_DEPTH) return null;
      stack.push(comp);
      if (stack.length === 1 && comp === "VCALENDAR") sawCalendar = true;
      if (!startedFirstEvent && stack.length === 2 && stack[0] === "VCALENDAR" && comp === "VEVENT") {
        startedFirstEvent = true;
        inFirstEvent = true;
      }
      continue;
    }

    if (name === "END") {
      const comp = value.trim().toUpperCase();
      if (stack.length === 0 || stack[stack.length - 1] !== comp) return null;
      if (inFirstEvent && stack.length === 2 && comp === "VEVENT") {
        inFirstEvent = false;
        closedFirstEvent = true;
      }
      stack.pop();
      continue;
    }

    if (stack.length === 1 && stack[0] === "VCALENDAR") {
      if (name === "METHOD" && !method) {
        method = stripControls(value).trim().toUpperCase();
      }
      continue;
    }

    // Only capture direct properties of the first VEVENT (ignoring VTIMEZONE, VALARM, and later VEVENTs).
    if (!inFirstEvent || stack.length !== 2) continue;

    switch (name) {
      case "UID":
        uid = stripControls(value).trim().slice(0, MAX_SHORT_TEXT_CHARS);
        break;
      case "SUMMARY":
        summary = unescapeIcsText(value).trim().slice(0, MAX_SHORT_TEXT_CHARS);
        break;
      case "DTSTART":
        startDt = parseIcsDateTime(value, params);
        break;
      case "DTEND":
        endDt = parseIcsDateTime(value, params);
        break;
      case "DURATION":
        duration = parseIcsDuration(value);
        break;
      case "LOCATION":
        location = unescapeIcsText(value).trim().slice(0, MAX_SHORT_TEXT_CHARS);
        break;
      case "DESCRIPTION":
        description = unescapeIcsText(value).slice(0, MAX_DESCRIPTION_CHARS);
        break;
      case "STATUS":
        status = stripControls(value).trim().toUpperCase();
        break;
      case "SEQUENCE": {
        const s = value.trim();
        if (/^\d+$/.test(s)) {
          const n = Number(s);
          if (Number.isSafeInteger(n) && n >= 0) sequence = n;
        }
        break;
      }
      case "ORGANIZER": {
        const email = parseMailto(value) ?? (params.EMAIL ? parseMailto(params.EMAIL) : null);
        if (email) {
          organizer = {
            email,
            name: params.CN ? stripControls(unescapeIcsText(params.CN)).trim().slice(0, 200) : "",
          };
        }
        break;
      }
      case "ATTENDEE": {
        const email = parseMailto(value) ?? (params.EMAIL ? parseMailto(params.EMAIL) : null);
        if (!email) break;
        const entry: CalendarAttendee = {
          email,
          name: params.CN ? stripControls(unescapeIcsText(params.CN)).trim().slice(0, 200) : "",
          partstat: stripControls(params.PARTSTAT || "NEEDS-ACTION").trim().toUpperCase(),
          role: stripControls(params.ROLE || "REQ-PARTICIPANT").trim().toUpperCase(),
        };
        const existingIdx = attendeeIndex.get(email);
        if (existingIdx !== undefined) {
          attendees[existingIdx] = entry;
        } else if (attendees.length < MAX_ATTENDEES) {
          attendeeIndex.set(email, attendees.length);
          attendees.push(entry);
        }
        break;
      }
    }
  }

  if (!sawCalendar || !closedFirstEvent || stack.length !== 0) return null;
  if (!uid && !summary && !startDt) return null;

  if (!endDt && startDt && duration) {
    endDt = addDuration(startDt, duration);
  }

  return {
    uid,
    method,
    summary,
    start: startDt?.iso ?? null,
    end: endDt?.iso ?? null,
    start_raw: startDt?.raw ?? null,
    end_raw: endDt?.raw ?? null,
    tzid: startDt?.tzid ?? endDt?.tzid ?? null,
    end_tzid: endDt?.tzid ?? null,
    all_day: startDt?.allDay ?? false,
    location,
    description,
    status,
    sequence,
    organizer,
    attendees,
  };
}

function formatUtcStamp(d: Date): string {
  return (
    `${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function isoToIcsRaw(iso: string | null | undefined, allDay: boolean): string | null {
  if (!iso) return null;
  const s = iso.trim();
  if (allDay) {
    const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
    return m ? `${m[1]}${m[2]}${m[3]}` : null;
  }
  const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})(Z)?$/i);
  return m ? `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6]}${m[7] ? "Z" : ""}` : null;
}

function formatDateProp(prop: "DTSTART" | "DTEND", raw: string | null, iso: string | null, allDay: boolean, tzid: string | null): string | null {
  const val = raw ? stripControls(raw).trim() : isoToIcsRaw(iso, allDay);
  if (!val) return null;
  if (allDay || /^\d{8}$/.test(val)) return `${prop};VALUE=DATE:${val.slice(0, 8)}`;
  const formattedTz = tzid ? formatParamValue(tzid) : "";
  if (formattedTz && !val.endsWith("Z")) return `${prop};TZID=${formattedTz}:${val}`;
  return `${prop}:${val}`;
}

/**
 * Builds a CRLF-terminated RFC 5546 `METHOD:REPLY` VCALENDAR payload for an RSVP,
 * with RFC 5545 text escaping and 75-octet line folding.
 */
export function buildRsvpIcs(
  invite: CalendarInvite,
  attendee: { email: string; name: string },
  status: RsvpStatus,
): string {
  const partstat = status.toUpperCase();
  const seq = Number.isInteger(invite.sequence) && invite.sequence >= 0 ? invite.sequence : 0;
  const uid = stripControls(invite.uid).trim();

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Cloudmail//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `SEQUENCE:${seq}`,
    `DTSTAMP:${formatUtcStamp(new Date())}`,
  ];

  const dtStart = formatDateProp("DTSTART", invite.start_raw, invite.start, invite.all_day, invite.tzid);
  if (dtStart) lines.push(dtStart);

  const dtEnd = formatDateProp("DTEND", invite.end_raw, invite.end, invite.all_day, invite.end_tzid ?? invite.tzid);
  if (dtEnd) lines.push(dtEnd);

  if (invite.summary) {
    lines.push(`SUMMARY:${escapeIcsText(invite.summary)}`);
  }

  if (invite.organizer?.email) {
    const orgEmail = normalizeEmail(stripControls(invite.organizer.email));
    const orgCn = formatParamValue(invite.organizer.name ?? "");
    lines.push(orgCn ? `ORGANIZER;CN=${orgCn}:mailto:${orgEmail}` : `ORGANIZER:mailto:${orgEmail}`);
  }

  const attEmail = normalizeEmail(stripControls(attendee.email));
  const attCn = formatParamValue(attendee.name ?? "");
  lines.push(
    attCn
      ? `ATTENDEE;CN=${attCn};PARTSTAT=${partstat}:mailto:${attEmail}`
      : `ATTENDEE;PARTSTAT=${partstat}:mailto:${attEmail}`,
  );

  lines.push("END:VEVENT", "END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

function isCalendarAttachment(att: { mime_type: string; filename: string }): boolean {
  const mime = att.mime_type.trim().toLowerCase();
  if (mime === "text/calendar" || mime.startsWith("text/calendar;") || mime === "application/ics" || mime.startsWith("application/ics;")) {
    return true;
  }
  return att.filename.trim().toLowerCase().endsWith(".ics");
}

function parseAddressEmails(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .map((x) => (x && typeof x === "object" && typeof (x as { email?: unknown }).email === "string" ? (x as { email: string }).email : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function loadMessageInvite(
  env: Env,
  userId: string,
  messageId: string,
): Promise<{ msg: InviteMessageRow; att: InviteAttachmentRow | null; invite: CalendarInvite | null } | null> {
  const [msgRes, attRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT m.id, m.thread_id, m.message_id, m.envelope_to, m.to_json, m.cc_json, m.subject,
         t.to_address AS thread_to_address
       FROM messages m
       LEFT JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
       WHERE m.id = ? AND m.user_id = ?`,
    ).bind(messageId, userId),
    env.DB.prepare(
      `SELECT a.id, a.filename, a.mime_type, a.size, a.r2_key
       FROM attachments a
       JOIN messages m ON m.id = a.message_id
       WHERE a.message_id = ? AND m.user_id = ?
       ORDER BY a.rowid ASC`,
    ).bind(messageId, userId),
  ]);

  const msg = (msgRes.results as InviteMessageRow[])[0];
  if (!msg) return null;

  const att = (attRes.results as InviteAttachmentRow[]).find(isCalendarAttachment) ?? null;
  if (!att || att.size > MAX_ICS_BYTES) return { msg, att: null, invite: null };

  const obj = await env.BUCKET.get(att.r2_key);
  if (!obj) return { msg, att: null, invite: null };
  if ("size" in obj && typeof obj.size === "number" && obj.size > MAX_ICS_BYTES) {
    return { msg, att: null, invite: null };
  }

  const text = await obj.text();
  const invite = parseCalendarInvite(text);
  if (!invite) return { msg, att: null, invite: null };

  return { msg, att, invite };
}

/** Resolves the caller's RSVP sending identity: explicit `from`, else matching message/invite recipient, else default mailbox. */
async function resolveRsvpSender(
  env: Env,
  userId: string,
  asked: string | undefined,
  candidates: string[],
): Promise<{ from: Address; askedFrom?: string } | null> {
  if (asked?.trim()) {
    const resolved = await senderIdentity(env, userId, asked);
    return resolved ? { from: resolved.from, askedFrom: asked } : null;
  }

  const boxes = await mailboxes(env, userId);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const email = normalizeEmail(raw);
    if (!email || seen.has(email) || !isConcreteEmail(email)) continue;
    seen.add(email);
    unique.push(email);
  }

  for (const email of unique) {
    const exact = boxes.find((b) => b.email === email);
    if (exact) return { from: { email: exact.email, name: exact.name }, askedFrom: exact.email };
    const wild = catchAllOf(email);
    const catchAll = wild ? boxes.find((b) => b.email === wild) : undefined;
    if (catchAll && (await memberIds(env, email)).length === 0) {
      return { from: { email, name: catchAll.name }, askedFrom: email };
    }
  }

  const def = defaultIdentity(boxes);
  return def ? { from: { email: def.email, name: def.name }, askedFrom: def.email } : null;
}

const RSVP_LABELS: Record<RsvpStatus, string> = {
  accepted: "Accepted",
  tentative: "Tentative",
  declined: "Declined",
};

function formatSummaryText(status: RsvpStatus, title: string, invite: CalendarInvite): string {
  const lines = [`${RSVP_LABELS[status]}: ${title}`];
  if (invite.start) {
    const when = invite.end ? `${invite.start} to ${invite.end}` : invite.start;
    lines.push(`When: ${invite.tzid ? `${when} (${invite.tzid})` : when}`);
  }
  if (invite.location) {
    lines.push(`Where: ${invite.location}`);
  }
  return lines.join("\n");
}

function isRsvpStatus(v: unknown): v is RsvpStatus {
  return v === "accepted" || v === "tentative" || v === "declined";
}

/** Handles `GET /api/messages/:id/invite` and `POST /api/messages/:id/rsvp`, or returns `null` for other paths. */
export async function handleCalendarApi(
  req: Request,
  env: Env,
  u: Caller,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const path = url.pathname;
  let m: RegExpMatchArray | null;

  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/invite$/))) {
    if (req.method !== "GET") return error("method not allowed", 405);
    const loaded = await loadMessageInvite(env, u.id, m[1]);
    if (!loaded) return error("not found", 404);
    if (!loaded.invite || !loaded.att) return json({ invite: null });
    return json({
      invite: loaded.invite,
      attachment_id: loaded.att.id,
      filename: loaded.att.filename,
    });
  }

  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/rsvp$/))) {
    if (req.method !== "POST") return error("method not allowed", 405);
    if (Number(req.headers.get("content-length")) > 16 * 1024) return error("request too large", 413);
    const rawBody = await req.text();
    if (byteLength(rawBody) > 16 * 1024) return error("request too large", 413);
    let body: { status?: unknown; from?: unknown } | null = null;
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed === "object") body = parsed as { status?: unknown; from?: unknown };
    } catch {
      body = null;
    }
    if (!body) return error("invalid JSON");
    if (!isRsvpStatus(body.status)) return error("status must be accepted, tentative or declined");
    if (body.from !== undefined && body.from !== null && typeof body.from !== "string") {
      return error("from must be a string");
    }

    const loaded = await loadMessageInvite(env, u.id, m[1]);
    if (!loaded) return error("not found", 404);
    if (!loaded.invite) return error("no calendar invite on this message", 404);
    const { msg, invite } = loaded;
    if (!invite.uid) return error("invite is missing a UID", 400);
    if (!invite.organizer?.email || !isConcreteEmail(invite.organizer.email)) {
      return error("invite has no valid organizer email", 400);
    }

    const candidates = [
      msg.envelope_to ?? "",
      msg.thread_to_address ?? "",
      ...invite.attendees.map((a) => a.email),
      ...parseAddressEmails(msg.to_json),
      ...parseAddressEmails(msg.cc_json),
    ];
    const resolved = await resolveRsvpSender(env, u.id, body.from ?? undefined, candidates);
    if (!resolved) return error("from must be one of your mailboxes", 400);

    const matchedAttendee = invite.attendees.find((a) => a.email === resolved.from.email);
    const attendee = {
      email: resolved.from.email,
      name: resolved.from.name || matchedAttendee?.name || "",
    };
    const ics = buildRsvpIcs(invite, attendee, body.status);
    const title = invite.summary || msg.subject || "Calendar Event";
    const subject = `${RSVP_LABELS[body.status]}: ${title}`;
    const text = formatSummaryText(body.status, title, invite);

    const res = await deliver(
      env,
      u,
      {
        from: resolved.askedFrom,
        to: [{ email: invite.organizer.email, name: invite.organizer.name }],
        cc: [],
        bcc: [],
        subject,
        text,
        replyToMessageId: msg.id,
        attachments: [
          {
            filename: "invite.ics",
            mimeType: "text/calendar; method=REPLY",
            bytes: ENC.encode(ics),
          },
        ],
      },
      ctx,
    );
    if (res.status !== 200) return res;
    const sent = (await res.json()) as Record<string, unknown>;
    return json({ ...sent, status: body.status });
  }

  return null;
}
