/**
 * Self-contained, zero-dependency RFC 822 / Google Takeout mail import (`POST /api/import`).
 * Stores raw messages and attachments in R2, indexes via `storeMessage` (threads, messages,
 * attachments, FTS5), preserves historical `Date:` timestamps and `X-Gmail-Labels`, deduplicates
 * idempotently by Message-ID (or deterministic SHA-256 fallback), and triggers zero forwarding,
 * Web Push, shared-mailbox fan-out, or watcher notifications.
 */
import type { Email } from "postal-mime";
import { findLabel, LABEL_COLORS } from "./labels";
import { defaultIdentity, isCatchAll, isConcreteEmail, type Mailbox, mailboxes, matchMailbox } from "./mailboxes";
import { type Folder, type NewAttachment, type NewMessage, storeMessage } from "./store";
import { type Caller, findUser } from "./users";
import {
  type Address,
  error,
  flattenAddresses,
  json,
  messageIdList,
  newId,
  normalizeEmail,
  normalizeMessageId,
  toArrayBuffer,
  toHex,
} from "./util";

/** Maximum accepted raw RFC 822 `.eml` payload size (25 MiB). */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_LABEL_NAME_LEN = 120;
const REVERSE_LOOKUP_WINDOW_MS = 24 * 3_600_000;
const REVERSE_LOOKUP_THREAD_LIMIT = 200;
const APPROVE_BATCH_SIZE = 50;

const ENC = new TextEncoder();

/** Gmail system labels excluded when creating custom Cloudmail labels (all lowercase). */
const GMAIL_SYSTEM_LABELS = new Set([
  "inbox",
  "sent",
  "starred",
  "unread",
  "important",
  "opened",
  "archived",
  "draft",
  "spam",
  "trash",
  "chat",
  "snoozed",
]);

interface ExistingThread {
  id: string;
  folder: Folder;
  unread: number;
  last_at: number;
  last_sent_at: number | null;
  snippet: string | null;
  from_name: string | null;
  from_email: string | null;
}

// ---------- RFC 2047 & X-Gmail-Labels parsing ----------

const RFC2047_RE = /=\?([^?\s]+)\?([QqBb])\?([^?\r\n]*)\?=/g;

function normalizeCharset(raw: string): string {
  // Strip optional RFC 2231 language tag (e.g. `UTF-8*en` -> `utf-8`).
  return raw.split("*")[0].trim().toLowerCase() || "utf-8";
}

function decodeTextBytes(chunks: Uint8Array[], charset: string): string {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return new TextDecoder(charset).decode(merged);
  } catch {
    return new TextDecoder("utf-8").decode(merged);
  }
}

function decodeQWord(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "_") {
      bytes.push(0x20);
    } else if (ch === "=" && i + 2 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        // Handle non-ASCII characters (including surrogate pairs) cleanly if mixed into Q-encoding.
        const cp = text.codePointAt(i)!;
        if (cp > 0xffff) i++;
        for (const b of ENC.encode(String.fromCodePoint(cp))) bytes.push(b);
      }
    }
  }
  return new Uint8Array(bytes);
}

function decodeBWord(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  const padded = clean + "===".slice((clean.length + 3) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * Decodes RFC 2047 encoded-words (`=?charset?Q|B?...?=`) in a header value, merging adjacent
 * encoded-words separated by linear whitespace so multi-byte UTF-8 sequences split across folds
 * decode without corruption. Also tolerates Gmail Takeout's literal spaces inside Q-encoded words.
 */
export function decodeRfc2047(input: string): string {
  if (!input.includes("=?")) return input;
  let out = "";
  let lastIndex = 0;
  let pending: { charset: string; chunks: Uint8Array[] } | null = null;

  const flush = () => {
    if (!pending) return;
    out += decodeTextBytes(pending.chunks, pending.charset);
    pending = null;
  };

  RFC2047_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RFC2047_RE.exec(input)) !== null) {
    const between = input.slice(lastIndex, m.index);
    const charset = normalizeCharset(m[1]);
    const enc = m[2].toUpperCase();
    const payload = m[3];
    const decoded = enc === "Q" ? decodeQWord(payload) : decodeBWord(payload);

    if (decoded === null) {
      flush();
      out += between + m[0];
      lastIndex = m.index + m[0].length;
      continue;
    }

    if (pending && /^[ \t]+$/.test(between)) {
      // RFC 2047 §6.2: linear whitespace between adjacent encoded-words is ignored.
      if (pending.charset === charset) {
        pending.chunks.push(decoded);
      } else {
        flush();
        pending = { charset, chunks: [decoded] };
      }
    } else {
      flush();
      out += between;
      pending = { charset, chunks: [decoded] };
    }
    lastIndex = m.index + m[0].length;
  }

  flush();
  out += input.slice(lastIndex);
  return out;
}

function cleanLabelToken(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Splits a decoded `X-Gmail-Labels` header into tokens, honoring quoted tokens containing commas. */
function splitLabelTokens(decoded: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = decoded.length;

  while (i < n) {
    while (i < n && (decoded[i] === " " || decoded[i] === "\t" || decoded[i] === ",")) i++;
    if (i >= n) break;

    let token = "";
    if (decoded[i] === '"') {
      i++; // skip opening quote
      while (i < n) {
        const ch = decoded[i];
        if (ch === "\\" && i + 1 < n) {
          token += decoded[i + 1];
          i += 2;
        } else if (ch === '"') {
          if (i + 1 < n && decoded[i + 1] === '"') {
            token += '"';
            i += 2;
          } else {
            i++; // skip closing quote
            break;
          }
        } else {
          token += ch;
          i++;
        }
      }
      // Advance to the next comma (ignoring trailing whitespace after closing quote).
      while (i < n && decoded[i] !== ",") i++;
      if (i < n && decoded[i] === ",") i++;
    } else {
      const start = i;
      while (i < n && decoded[i] !== ",") i++;
      token = decoded.slice(start, i);
      if (i < n && decoded[i] === ",") i++;
    }

    const cleaned = cleanLabelToken(token);
    if (cleaned) out.push(cleaned);
  }

  return out;
}

/** Extracts and decodes all `X-Gmail-Labels` values from parsed RFC 822 headers. */
export function parseGmailLabels(headers: { key: string; value: string }[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const h of headers) {
    if (h.key !== "x-gmail-labels") continue;
    const decoded = decodeRfc2047(h.value);
    for (const token of splitLabelTokens(decoded)) {
      const low = token.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      labels.push(token);
    }
  }
  return labels;
}

function isGmailSystemLabel(label: string): boolean {
  const low = label.toLowerCase();
  return GMAIL_SYSTEM_LABELS.has(low) || low.startsWith("category ");
}

function extractCustomLabels(gmailLabels: string[]): string[] {
  const out: string[] = [];
  for (const label of gmailLabels) {
    if (isGmailSystemLabel(label)) continue;
    if (label.length === 0 || label.length > MAX_LABEL_NAME_LEN) continue;
    out.push(label);
  }
  return out;
}

// ---------- Request parsing & validation ----------

function parseFlag(params: URLSearchParams, name: string, defaultValue: boolean): boolean | string {
  const raw = params.get(name);
  if (raw === null || raw === "") return defaultValue;
  if (raw === "1") return true;
  if (raw === "0") return false;
  return `${name} must be 0 or 1`;
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<ArrayBuffer | Response> {
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      return error(`message is too large (at most ${Math.round(maxBytes / (1024 * 1024))} MiB)`, 413);
    }
  }

  if (!req.body) return error("empty message body", 400);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return error(`message is too large (at most ${Math.round(maxBytes / (1024 * 1024))} MiB)`, 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return error("empty message body", 400);
  if (
    chunks.length === 1 &&
    chunks[0].buffer instanceof ArrayBuffer &&
    chunks[0].byteOffset === 0 &&
    chunks[0].byteLength === chunks[0].buffer.byteLength
  ) {
    return chunks[0].buffer;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

async function syntheticMessageId(raw: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  return `<import-${toHex(digest).slice(0, 32)}@import.invalid>`;
}

function pickEnvelopeTo(parsed: Email, to: Address[], cc: Address[], boxes: Mailbox[]): string | null {
  const matched = [...to, ...cc].find((a) => !!matchMailbox(boxes, a.email));
  if (matched) return matched.email;
  for (const key of ["delivered-to", "x-original-to"]) {
    const rawVal = parsed.headers.find((h) => h.key === key)?.value;
    if (!rawVal) continue;
    const m = rawVal.match(/[^\s<>@,;:"()]+@[^\s<>@,;:"()]+/);
    if (m) return normalizeEmail(m[0]);
  }
  return to[0]?.email ?? defaultIdentity(boxes)?.email ?? null;
}

// ---------- Thread lookup, labels, and sender approval ----------

/**
 * Finds an existing non-blocked thread for an imported message:
 * 1. Forward lookup by `In-Reply-To` / `References` using `messages_message_id` (indexed).
 * 2. Bounded reverse lookup for already-imported replies referencing `messageId` (handles
 *    out-of-order / reverse-chronological / concurrent imports without a full table scan,
 *    using `threads_user_last` + `messages_thread`).
 */
async function findExistingThread(
  env: Env,
  userId: string,
  messageId: string,
  hasRealMessageId: boolean,
  inReplyTo: string | null,
  refs: string[],
  date: number,
): Promise<ExistingThread | null> {
  const parentIds = [...new Set([...refs, ...(inReplyTo ? [inReplyTo] : [])])].slice(-50);
  if (parentIds.length > 0) {
    const placeholders = parentIds.map(() => "?").join(",");
    const row = await env.DB.prepare(
      `SELECT t.id, t.folder, t.unread, t.last_at, t.last_sent_at, t.snippet, t.from_name, t.from_email,
              MAX(m.date) AS latest
       FROM messages m
       JOIN threads t ON t.id = m.thread_id
       WHERE m.user_id = ? AND t.user_id = ? AND t.folder != 'blocked' AND m.message_id IN (${placeholders})
       GROUP BY t.id
       ORDER BY latest DESC
       LIMIT 1`,
    )
      .bind(userId, userId, ...parentIds)
      .first<ExistingThread>();
    if (row) return row;
  }

  if (!hasRealMessageId) return null;

  // Bounded reverse lookup: check up to 200 non-blocked threads whose latest message is around or
  // after this message's date. `+m.user_id` enforces tenant isolation while keeping the join driven
  // by `threads_user_last` -> `messages_thread`.
  const childRows = await env.DB.prepare(
    `SELECT m.thread_id, m.in_reply_to, m.refs
     FROM (
       SELECT id FROM threads
       WHERE user_id = ?1 AND last_at >= ?2 AND folder != 'blocked'
       ORDER BY last_at ASC
       LIMIT ?4
     ) cand
     CROSS JOIN messages m ON m.thread_id = cand.id
     WHERE +m.user_id = ?1 AND (m.in_reply_to = ?3 OR instr(coalesce(m.refs, ''), ?3) > 0)
     LIMIT 10`,
  )
    .bind(userId, date - REVERSE_LOOKUP_WINDOW_MS, messageId, REVERSE_LOOKUP_THREAD_LIMIT)
    .all<{ thread_id: string; in_reply_to: string | null; refs: string | null }>();

  const matched = childRows.results.find(
    (r) => r.in_reply_to === messageId || messageIdList(r.refs).includes(messageId),
  );
  if (!matched) return null;

  return env.DB.prepare(
    `SELECT id, folder, unread, last_at, last_sent_at, snippet, from_name, from_email
     FROM threads WHERE id = ? AND user_id = ? AND folder != 'blocked' LIMIT 1`,
  )
    .bind(matched.thread_id, userId)
    .first<ExistingThread>();
}

/** Ensures each custom label exists for `userId` (race-safe, no watcher calls) and links it to `threadId`. */
async function applyCustomLabels(env: Env, userId: string, threadId: string, names: string[]): Promise<void> {
  if (names.length === 0) return;

  const labelIds: string[] = [];
  let createdCount: number | null = null;

  for (const name of names) {
    let label = await findLabel(env, userId, name);
    // `findLabel` matches ID or name; if an imported name collides with a label ID, query by name directly.
    if (label && label.name.toLowerCase() !== name.toLowerCase()) {
      label = await env.DB.prepare(
        "SELECT id, name, color FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE LIMIT 1",
      )
        .bind(userId, name)
        .first<{ id: string; name: string; color: string }>();
    }
    if (!label) {
      if (createdCount === null) {
        const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM labels WHERE user_id = ?")
          .bind(userId)
          .first<{ n: number }>();
        createdCount = countRow?.n ?? 0;
      }
      const color = LABEL_COLORS[createdCount % LABEL_COLORS.length];
      createdCount++;
      await env.DB.prepare(
        "INSERT OR IGNORE INTO labels (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(newId("l"), userId, name, color, Date.now())
        .run();
      label = await env.DB.prepare(
        "SELECT id, name, color FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE LIMIT 1",
      )
        .bind(userId, name)
        .first<{ id: string; name: string; color: string }>();
    }
    if (label) labelIds.push(label.id);
  }

  if (labelIds.length === 0) return;
  await env.DB.batch(
    labelIds.map((labelId) =>
      env.DB.prepare("INSERT OR IGNORE INTO thread_labels (thread_id, label_id) VALUES (?, ?)").bind(threadId, labelId),
    ),
  );
}

/** Approves outgoing recipients in `senders` without overwriting existing (e.g. `blocked`) decisions. */
async function approveOutgoingRecipients(
  env: Env,
  userId: string,
  recipients: Address[],
  boxes: Mailbox[],
): Promise<void> {
  const unique = new Map<string, Address>();
  for (const r of recipients) {
    const email = normalizeEmail(r.email);
    if (!email || !isConcreteEmail(email)) continue;
    if (matchMailbox(boxes, email)) continue;
    if (!unique.has(email)) unique.set(email, { email, name: r.name });
  }
  if (unique.size === 0) return;

  const now = Date.now();
  const entries = [...unique.values()];
  for (let i = 0; i < entries.length; i += APPROVE_BATCH_SIZE) {
    const slice = entries.slice(i, i + APPROVE_BATCH_SIZE);
    await env.DB.batch(
      slice.map((r) =>
        env.DB.prepare(
          `INSERT INTO senders (user_id, email, name, status, decided_at, created_at)
           VALUES (?, ?, ?, 'approved', ?, ?)
           ON CONFLICT (user_id, email) DO NOTHING`,
        ).bind(userId, r.email, r.name || null, now, now),
      ),
    );
  }
}

// ---------- HTTP API (POST /api/import) ----------

/**
 * Handles `POST /api/import` for raw RFC 822 `.eml` import, or returns `null` for other paths.
 * Scopes every read and write strictly to the target user (`u.id`, or `?user=<name>` for admin).
 */
export async function handleImportApi(req: Request, env: Env, u: Caller, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/import") return null;
  if (req.method !== "POST") return error("method not allowed", 405);

  // Validate Content-Type: empty, message/rfc822, or application/octet-stream.
  const rawCt = (req.headers.get("content-type") ?? "").trim().toLowerCase();
  const mediaType = rawCt.split(";")[0].trim();
  if (mediaType && mediaType !== "message/rfc822" && mediaType !== "application/octet-stream") {
    return error("content-type must be message/rfc822 or application/octet-stream", 415);
  }

  // Validate query parameters before reading potentially large bodies.
  const folderParam = url.searchParams.get("folder") ?? "auto";
  if (folderParam !== "auto" && folderParam !== "archive" && folderParam !== "inbox") {
    return error("folder must be auto, archive or inbox");
  }

  const includeSpam = parseFlag(url.searchParams, "include_spam", false);
  if (typeof includeSpam === "string") return error(includeSpam);
  const includeTrash = parseFlag(url.searchParams, "include_trash", false);
  if (typeof includeTrash === "string") return error(includeTrash);
  const preserveLabels = parseFlag(url.searchParams, "preserve_labels", true);
  if (typeof preserveLabels === "string") return error(preserveLabels);
  const approveSent = parseFlag(url.searchParams, "approve_sent", true);
  if (typeof approveSent === "string") return error(approveSent);

  const who = url.searchParams.get("user")?.trim() ?? "";
  let targetUserId = u.id;
  if (who) {
    if (!u.admin) return error("only the admin imports mail for another user", 403);
    const target = await findUser(env, who);
    if (!target || target.revoked_at !== null) return error(`no user named ${who}`, 404);
    targetUserId = target.id;
  }

  const rawOrErr = await readBoundedBody(req, MAX_IMPORT_BYTES);
  if (rawOrErr instanceof Response) return rawOrErr;
  const raw = rawOrErr;

  const { default: PostalMime } = await import("postal-mime");
  let parsed: Email;
  try {
    parsed = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
  } catch {
    return error("could not parse RFC 822 message", 400);
  }

  const gmailLabels = parseGmailLabels(parsed.headers);
  const gmailLower = new Set(gmailLabels.map((l) => l.toLowerCase()));

  if (!includeSpam && gmailLower.has("spam")) return json({ ok: true, status: "skipped", reason: "spam" });
  if (!includeTrash && gmailLower.has("trash")) return json({ ok: true, status: "skipped", reason: "trash" });
  if (gmailLower.has("draft")) return json({ ok: true, status: "skipped", reason: "draft" });

  const realMessageId = normalizeMessageId(parsed.messageId);
  const messageId = realMessageId ?? (await syntheticMessageId(raw));

  // Idempotent pre-write dedupe: return before writing anything to R2 or D1.
  const duplicate = await env.DB.prepare(
    "SELECT id, thread_id FROM messages WHERE user_id = ? AND message_id = ? LIMIT 1",
  )
    .bind(targetUserId, messageId)
    .first<{ id: string; thread_id: string }>();
  if (duplicate) {
    return json({ ok: true, status: "duplicate", thread_id: duplicate.thread_id, message_id: duplicate.id });
  }

  const boxes = await mailboxes(env, targetUserId);
  const concreteMailboxes = new Set(boxes.filter((b) => !isCatchAll(b.email)).map((b) => normalizeEmail(b.email)));

  const from = flattenAddresses(parsed.from)[0] ?? { name: "", email: "" };
  const to = flattenAddresses(parsed.to);
  const cc = flattenAddresses(parsed.cc);
  const bcc = flattenAddresses(parsed.bcc);
  const replyTo = flattenAddresses(parsed.replyTo);

  const hasSent = gmailLower.has("sent");
  const hasInbox = gmailLower.has("inbox");
  const fromOwnConcrete = !!from.email && concreteMailboxes.has(from.email);
  const outgoing = hasSent || (fromOwnConcrete && !hasInbox);

  let targetFolder: Folder;
  if (outgoing) {
    targetFolder = folderParam === "auto" && hasInbox ? "inbox" : "archive";
  } else if (folderParam === "archive" || folderParam === "inbox") {
    targetFolder = folderParam;
  } else {
    targetFolder = hasInbox ? "inbox" : "archive";
  }

  const isUnread = gmailLower.has("unread");
  const isStarred = gmailLower.has("starred");
  const markRead = !isUnread;

  const parsedDate = parsed.date ? Date.parse(parsed.date) : NaN;
  const date = Number.isFinite(parsedDate) ? parsedDate : Date.now();

  const inReplyTo = normalizeMessageId(parsed.inReplyTo);
  const refs = messageIdList(parsed.references);

  const attachments: NewAttachment[] = parsed.attachments.map((a, i) => {
    const contentId = a.contentId ? a.contentId.replace(/^<|>$/g, "") : null;
    return {
      filename: a.filename || `attachment-${i + 1}`,
      mimeType: a.mimeType || "application/octet-stream",
      content: toArrayBuffer(a.content),
      contentId,
      inline: a.disposition === "inline" && !!contentId && !!parsed.html?.includes(`cid:${contentId}`),
    };
  });

  const existingThread = await findExistingThread(
    env,
    targetUserId,
    messageId,
    realMessageId !== null,
    inReplyTo,
    refs,
    date,
  );

  const message: NewMessage = {
    userId: targetUserId,
    outgoing,
    messageId,
    inReplyTo,
    refs,
    from,
    to,
    cc,
    replyTo,
    envelopeTo: outgoing ? null : pickEnvelopeTo(parsed, to, cc, boxes),
    subject: parsed.subject?.trim() || "(no subject)",
    text: parsed.text ?? null,
    html: parsed.html ?? null,
    date,
    raw,
    attachments,
    threadId: existingThread?.id,
    newThreadFolder: targetFolder,
    existingThreadFolder: (current: Folder) => (targetFolder === "inbox" && current === "archive" ? "inbox" : current),
    joinThread: (t) => t.folder !== "blocked",
    joinBySubject: false,
    markRead,
  };

  let stored: { id: string; threadId: string };
  try {
    stored = await storeMessage(env, message);
  } catch (err) {
    // Handle concurrent duplicate imports hitting `messages_incoming_message_id` cleanly.
    if (/UNIQUE/i.test(String(err))) {
      const winner = await env.DB.prepare(
        "SELECT id, thread_id FROM messages WHERE user_id = ? AND message_id = ? LIMIT 1",
      )
        .bind(targetUserId, messageId)
        .first<{ id: string; thread_id: string }>();
      if (winner) {
        return json({ ok: true, status: "duplicate", thread_id: winner.thread_id, message_id: winner.id });
      }
    }
    throw err;
  }

  // Reconcile historical thread timestamps, unread state, star flag, and out-of-order display fields.
  // `storeMessage` stamps `last_at`/`last_sent_at` with `Date.now()` and defaults new incoming threads
  // to `unread = 1`, so we reconcile directly from stored historical message dates and Gmail flags.
  const keepNewerDisplay = !!existingThread && date < existingThread.last_at;
  const keepNewerSender = keepNewerDisplay && !outgoing;
  const finalUnread = existingThread ? (existingThread.unread || isUnread ? 1 : 0) : isUnread ? 1 : 0;

  await env.DB.prepare(
    `UPDATE threads
     SET last_at = COALESCE((SELECT MAX(date) FROM messages WHERE thread_id = threads.id AND user_id = threads.user_id), ?1),
         last_sent_at = (SELECT MAX(date) FROM messages WHERE thread_id = threads.id AND user_id = threads.user_id AND outgoing = 1),
         unread = ?2,
         starred = CASE WHEN ?3 THEN 1 ELSE starred END,
         snippet = CASE WHEN ?4 THEN ?5 ELSE snippet END,
         from_name = CASE WHEN ?6 THEN ?7 ELSE from_name END,
         from_email = CASE WHEN ?6 THEN ?8 ELSE from_email END
     WHERE id = ?9 AND user_id = ?10`,
  )
    .bind(
      date,
      finalUnread,
      isStarred ? 1 : 0,
      keepNewerDisplay ? 1 : 0,
      existingThread?.snippet ?? null,
      keepNewerSender ? 1 : 0,
      existingThread?.from_name ?? null,
      existingThread?.from_email ?? null,
      stored.threadId,
      targetUserId,
    )
    .run();

  if (preserveLabels) {
    const customLabels = extractCustomLabels(gmailLabels);
    if (customLabels.length > 0) {
      await applyCustomLabels(env, targetUserId, stored.threadId, customLabels);
    }
  }

  if (approveSent && outgoing) {
    await approveOutgoingRecipients(env, targetUserId, [...to, ...cc, ...bcc], boxes);
  }

  return json({ ok: true, status: "imported", thread_id: stored.threadId, message_id: stored.id, folder: targetFolder });
}
