/**
 * Shared-mailbox collaboration: claim/assign ownership, internal teammate notes (never emailed
 * externally), and a live drafting collision guard showing which other active members of the same
 * shared mailbox currently hold an unsent reply draft on the conversation.
 *
 * Personal/unshared mailboxes (<= 1 active member) and unshared former members receive
 * `{ shared: false }` on GET and 404 on mutations so personal mail carries zero team clutter.
 */
import { catchAllOf, isCatchAll } from "./mailboxes";
import { normalizeSubject } from "./store";
import type { Caller } from "./users";
import { byteLength, error, json, newId, normalizeEmail } from "./util";
import { scheduleNotifyWatchers } from "./watchers";

const MAX_NOTE_BYTES = 10_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_MATCH_MESSAGE_IDS = 200;

export interface SharedMember {
  id: string;
  name: string;
}

export type ResolvedSharedThread =
  | { shared: false }
  | {
      shared: true;
      mailbox: string;
      threadKey: string;
      members: SharedMember[];
    };

export interface CollabNote {
  id: string;
  author: string;
  body: string;
  created_at: number;
  mine: boolean;
}

export interface DraftingMember {
  user: string;
  updated_at: number;
}

export type CollabState =
  | { shared: false }
  | {
      shared: true;
      mailbox: string;
      members: string[];
      assignee: string | null;
      notes: CollabNote[];
      drafting: DraftingMember[];
    };

interface ThreadLookupRow {
  subject: string;
  sender_email: string | null;
  to_address: string | null;
}

interface MailboxMemberRow {
  email: string;
  id: string | null;
  name: string | null;
  revoked_at: number | null;
}

type InternalResolved =
  | { shared: false }
  | {
      shared: true;
      mailbox: string;
      threadKey: string;
      members: SharedMember[];
      subject: string;
      senderEmail: string;
      messageIds: string[];
    };

function computeThreadKey(firstMessageId: string | null | undefined, subject: string, senderEmail: string | null): string {
  const normalized = firstMessageId?.trim().toLowerCase();
  if (normalized) return normalized;
  return `subj:${normalizeSubject(subject).toLowerCase()}|${normalizeEmail(senderEmail ?? "")}`;
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function resolveSharedThreadInternal(env: Env, userId: string, threadId: string): Promise<InternalResolved | null> {
  const [threadRes, msgRes] = await env.DB.batch([
    env.DB.prepare("SELECT subject, sender_email, to_address FROM threads WHERE id = ? AND user_id = ?").bind(threadId, userId),
    env.DB.prepare(
      `SELECT message_id FROM messages
       WHERE thread_id = ? AND user_id = ? AND message_id IS NOT NULL AND trim(message_id) != ''
       ORDER BY date ASC, rowid ASC`,
    ).bind(threadId, userId),
  ]);
  const thread = (threadRes.results as ThreadLookupRow[])[0];
  if (!thread) return null;

  const exact = normalizeEmail(thread.to_address ?? "");
  if (!exact) return { shared: false };
  const wild = catchAllOf(exact);

  const memberRows = (
    await env.DB.prepare(
      `SELECT mm.email, u.id, u.name, u.revoked_at
       FROM mailbox_members mm
       LEFT JOIN users u ON u.id = mm.user_id
       WHERE mm.email = ?1 OR (?2 IS NOT NULL AND mm.email = ?2)
       ORDER BY mm.created_at, mm.rowid`,
    )
      .bind(exact, wild)
      .all<MailboxMemberRow>()
  ).results;

  // Exact mailbox ownership always takes precedence over a domain `*@domain` catch-all.
  const exactRows = memberRows.filter((r) => r.email === exact);
  const matchedEmail = exactRows.length > 0 ? exact : wild;
  const matchedRows = exactRows.length > 0 ? exactRows : wild ? memberRows.filter((r) => r.email === wild) : [];
  if (!matchedEmail || matchedRows.length === 0) return { shared: false };

  const activeMembers: SharedMember[] = [];
  for (const r of matchedRows) {
    if (r.id !== null && r.name !== null && r.revoked_at === null) {
      activeMembers.push({ id: r.id, name: r.name });
    }
  }
  if (activeMembers.length <= 1 || !activeMembers.some((m) => m.id === userId)) {
    return { shared: false };
  }

  const normalizedIds = (msgRes.results as { message_id: string }[])
    .map((r) => r.message_id.trim().toLowerCase())
    .filter(Boolean);
  const uniqueIds = [...new Set(normalizedIds)];
  const messageIds =
    uniqueIds.length <= MAX_MATCH_MESSAGE_IDS
      ? uniqueIds
      : [uniqueIds[0], ...uniqueIds.slice(-(MAX_MATCH_MESSAGE_IDS - 1))];

  return {
    shared: true,
    mailbox: matchedEmail,
    threadKey: computeThreadKey(uniqueIds[0], thread.subject, thread.sender_email),
    members: activeMembers,
    subject: thread.subject,
    senderEmail: normalizeEmail(thread.sender_email ?? ""),
    messageIds,
  };
}

/**
 * Resolves a user's thread to its canonical shared-mailbox identity `(mailbox, threadKey)` and active
 * (unrevoked) member list.
 *
 * Returns `null` if the thread does not exist or is not owned by `userId`.
 * Returns `{ shared: false }` if the thread's mailbox is personal/unshared (`<= 1` active member) or
 * `userId` is no longer an active member of that mailbox.
 */
export async function resolveSharedThread(env: Env, userId: string, threadId: string): Promise<ResolvedSharedThread | null> {
  const resolved = await resolveSharedThreadInternal(env, userId, threadId);
  if (!resolved) return null;
  if (!resolved.shared) return { shared: false };
  return {
    shared: true,
    mailbox: resolved.mailbox,
    threadKey: resolved.threadKey,
    members: resolved.members,
  };
}

async function notifyMembers(env: Env, members: SharedMember[], ctx?: ExecutionContext): Promise<void> {
  if (!env.WATCHERS) return;
  await Promise.all(members.map((m) => scheduleNotifyWatchers(env, m.id, ctx)));
}

function draftingStmt(env: Env, resolved: Extract<InternalResolved, { shared: true }>, otherMemberIds: string[]): D1PreparedStatement {
  const othersJson = JSON.stringify(otherMemberIds);
  if (resolved.messageIds.length > 0) {
    return env.DB.prepare(
      `SELECT d.user_id, MAX(d.updated_at) AS updated_at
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
    ).bind(othersJson, JSON.stringify(resolved.messageIds));
  }

  // Fallback when no message in the thread has an RFC Message-ID: match teammates' reply drafts on
  // threads belonging to the same shared mailbox with the same sender and normalized subject.
  const wild = isCatchAll(resolved.mailbox);
  const mailboxMatch = wild
    ? `instr(lower(trim(coalesce(dt.to_address, ''))), '@') > 1
       AND '*@' || substr(lower(trim(dt.to_address)), instr(lower(trim(dt.to_address)), '@') + 1) = ?3
       AND NOT EXISTS (SELECT 1 FROM mailbox_members em WHERE em.email = lower(trim(dt.to_address)))`
    : "lower(trim(coalesce(dt.to_address, ''))) = ?3";

  return env.DB.prepare(
    `SELECT d.user_id, dt.subject, d.updated_at
     FROM drafts d
     JOIN messages dm ON dm.id = d.reply_to_message_id AND dm.user_id = d.user_id
     JOIN threads dt ON dt.id = dm.thread_id AND dt.user_id = d.user_id
     WHERE d.user_id IN (SELECT value FROM json_each(?1))
       AND d.reply_to_message_id IS NOT NULL
       AND (d.send_at IS NOT -1 OR d.send_error IS NULL)
       AND lower(coalesce(dt.sender_email, '')) = ?2
       AND ${mailboxMatch}`,
  ).bind(othersJson, resolved.senderEmail, resolved.mailbox);
}

/**
 * Handles shared-mailbox collaboration endpoints, or returns `null` if the path does not match:
 * - `GET /api/threads/:id/collab`
 * - `POST /api/threads/:id/assign`
 * - `POST /api/threads/:id/notes`
 * - `DELETE /api/threads/:id/notes/:noteId`
 */
export async function handleCollabApi(
  req: Request,
  env: Env,
  u: Caller,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const path = url.pathname;
  const method = req.method;
  let m: RegExpMatchArray | null;

  if ((m = path.match(/^\/api\/threads\/([\w-]+)\/collab$/))) {
    if (method !== "GET") return error("method not allowed", 405);
    const resolved = await resolveSharedThreadInternal(env, u.id, m[1]);
    if (!resolved) return error("not found", 404);
    if (!resolved.shared) return json({ shared: false } satisfies CollabState);

    const otherMemberIds = resolved.members.filter((member) => member.id !== u.id).map((member) => member.id);
    const nameById = new Map(resolved.members.map((member) => [member.id, member.name]));

    const [stateRes, notesRes, draftRes] = await env.DB.batch([
      env.DB.prepare("SELECT assignee_user_id FROM shared_thread_state WHERE mailbox_email = ? AND thread_key = ?").bind(
        resolved.mailbox,
        resolved.threadKey,
      ),
      env.DB.prepare(
        `SELECT n.id, n.author_user_id, u.name AS author_name, n.body, n.created_at
         FROM shared_thread_notes n
         LEFT JOIN users u ON u.id = n.author_user_id
         WHERE n.mailbox_email = ? AND n.thread_key = ?
         ORDER BY n.created_at ASC, n.rowid ASC`,
      ).bind(resolved.mailbox, resolved.threadKey),
      draftingStmt(env, resolved, otherMemberIds),
    ]);

    const stateRow = (stateRes.results as { assignee_user_id: string | null }[])[0];
    const assignee = stateRow?.assignee_user_id ? (nameById.get(stateRow.assignee_user_id) ?? null) : null;

    const notes: CollabNote[] = (
      notesRes.results as { id: string; author_user_id: string; author_name: string | null; body: string; created_at: number }[]
    ).map((n) => ({
      id: n.id,
      author: n.author_name ?? "former member",
      body: n.body,
      created_at: n.created_at,
      mine: n.author_user_id === u.id,
    }));

    const draftingByUser = new Map<string, number>();
    if (resolved.messageIds.length > 0) {
      for (const row of draftRes.results as { user_id: string; updated_at: number }[]) {
        if (nameById.has(row.user_id)) draftingByUser.set(row.user_id, row.updated_at);
      }
    } else {
      const targetSubj = normalizeSubject(resolved.subject).toLowerCase();
      for (const row of draftRes.results as { user_id: string; subject: string; updated_at: number }[]) {
        if (!nameById.has(row.user_id)) continue;
        if (normalizeSubject(row.subject).toLowerCase() !== targetSubj) continue;
        const prev = draftingByUser.get(row.user_id);
        if (prev === undefined || row.updated_at > prev) draftingByUser.set(row.user_id, row.updated_at);
      }
    }

    const drafting: DraftingMember[] = [...draftingByUser.entries()]
      .map(([uid, updated_at]) => ({ user: nameById.get(uid)!, updated_at }))
      .sort((a, b) => b.updated_at - a.updated_at || a.user.localeCompare(b.user));

    const payload: CollabState = {
      shared: true,
      mailbox: resolved.mailbox,
      members: resolved.members.map((member) => member.name),
      assignee,
      notes,
      drafting,
    };
    return json(payload);
  }

  if ((m = path.match(/^\/api\/threads\/([\w-]+)\/assign$/))) {
    if (method !== "POST") return error("method not allowed", 405);
    if (Number(req.headers.get("content-length")) > MAX_REQUEST_BYTES) return error("request too large", 413);
    const body = await readJsonObject(req);
    if (!body) return error("invalid JSON");
    const rawUser = body.user;
    if (rawUser !== null && typeof rawUser !== "string") return error("user must be a member name or null");

    const resolved = await resolveSharedThreadInternal(env, u.id, m[1]);
    if (!resolved) return error("not found", 404);
    if (!resolved.shared) return error("thread is not in a shared mailbox", 404);

    let assigneeUserId: string | null = null;
    let assigneeName: string | null = null;
    if (rawUser !== null) {
      const targetName = rawUser.trim().toLowerCase();
      if (!targetName) return error("user must be a member name or null");
      const member = resolved.members.find((item) => item.name === targetName);
      if (!member) return error("user is not a member of this shared mailbox");
      assigneeUserId = member.id;
      assigneeName = member.name;
    }

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO shared_thread_state (mailbox_email, thread_key, assignee_user_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (mailbox_email, thread_key) DO UPDATE SET
         assignee_user_id = excluded.assignee_user_id,
         updated_at = excluded.updated_at`,
    )
      .bind(resolved.mailbox, resolved.threadKey, assigneeUserId, now)
      .run();

    await notifyMembers(env, resolved.members, ctx);
    return json({ ok: true, assignee: assigneeName, updated_at: now });
  }

  if ((m = path.match(/^\/api\/threads\/([\w-]+)\/notes$/))) {
    if (method !== "POST") return error("method not allowed", 405);
    if (Number(req.headers.get("content-length")) > MAX_REQUEST_BYTES) return error("request too large", 413);
    const body = await readJsonObject(req);
    if (!body) return error("invalid JSON");
    if (typeof body.body !== "string") return error("body must be a string");
    const text = body.body.replace(/\r\n?/g, "\n").trim();
    if (!text) return error("body must not be empty");
    if (byteLength(text) > MAX_NOTE_BYTES) return error(`body is too long (at most ${MAX_NOTE_BYTES} bytes)`);

    const resolved = await resolveSharedThreadInternal(env, u.id, m[1]);
    if (!resolved) return error("not found", 404);
    if (!resolved.shared) return error("thread is not in a shared mailbox", 404);

    const id = newId("n");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO shared_thread_notes (id, mailbox_email, thread_key, author_user_id, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, resolved.mailbox, resolved.threadKey, u.id, text, now)
      .run();

    await notifyMembers(env, resolved.members, ctx);
    const note: CollabNote = { id, author: u.name, body: text, created_at: now, mine: true };
    return json({ ok: true, note });
  }

  if ((m = path.match(/^\/api\/threads\/([\w-]+)\/notes\/([\w-]+)$/))) {
    if (method !== "DELETE") return error("method not allowed", 405);
    const threadId = m[1];
    const noteId = m[2];
    const resolved = await resolveSharedThreadInternal(env, u.id, threadId);
    if (!resolved) return error("not found", 404);
    if (!resolved.shared) return error("thread is not in a shared mailbox", 404);

    const existing = await env.DB.prepare(
      "SELECT id, author_user_id FROM shared_thread_notes WHERE id = ? AND mailbox_email = ? AND thread_key = ?",
    )
      .bind(noteId, resolved.mailbox, resolved.threadKey)
      .first<{ id: string; author_user_id: string }>();
    if (!existing) return error("note not found", 404);
    if (existing.author_user_id !== u.id && !u.admin) {
      return error("only the note's author or the admin may delete it", 403);
    }

    const res = u.admin
      ? await env.DB.prepare("DELETE FROM shared_thread_notes WHERE id = ? AND mailbox_email = ? AND thread_key = ?")
          .bind(noteId, resolved.mailbox, resolved.threadKey)
          .run()
      : await env.DB.prepare(
          "DELETE FROM shared_thread_notes WHERE id = ? AND mailbox_email = ? AND thread_key = ? AND author_user_id = ?",
        )
          .bind(noteId, resolved.mailbox, resolved.threadKey, u.id)
          .run();
    if (!res.meta.changes) return error("note not found", 404);

    await notifyMembers(env, resolved.members, ctx);
    return json({ ok: true });
  }

  return null;
}

/**
 * Lightweight batch helper returning `threadId -> assigneeName` for any of `threadIds` owned by
 * `userId` that belong to an active shared mailbox and are currently assigned to an active member.
 * Uses at most 3 constant-count D1 queries (1 query for users with no shared mailboxes; zero N+1).
 */
export async function sharedAssignmentsForThreads(
  env: Env,
  userId: string,
  threadIds: string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const uniqueThreadIds = [...new Set(threadIds)];
  if (uniqueThreadIds.length === 0) return result;

  // 1. Load active members of every mailbox the caller belongs to; exit early if none are shared.
  const memberRows = (
    await env.DB.prepare(
      `SELECT mm.email, u.id, u.name, u.revoked_at
       FROM mailbox_members mm
       LEFT JOIN users u ON u.id = mm.user_id
       WHERE mm.email IN (SELECT email FROM mailbox_members WHERE user_id = ?)
       ORDER BY mm.created_at, mm.rowid`,
    )
      .bind(userId)
      .all<MailboxMemberRow>()
  ).results;

  const membersByMailbox = new Map<string, Map<string, string>>();
  for (const r of memberRows) {
    if (r.id === null || r.name === null || r.revoked_at !== null) continue;
    let map = membersByMailbox.get(r.email);
    if (!map) {
      map = new Map();
      membersByMailbox.set(r.email, map);
    }
    map.set(r.id, r.name);
  }

  const sharedMailboxes = new Map<string, Map<string, string>>();
  for (const [email, members] of membersByMailbox) {
    if (members.size > 1 && members.has(userId)) sharedMailboxes.set(email, members);
  }
  if (sharedMailboxes.size === 0) return result;

  // 2. Load the caller's threads with their earliest non-null Message-ID and exact-mailbox presence.
  const threadRows = (
    await env.DB.prepare(
      `SELECT t.id, t.subject, t.sender_email, t.to_address,
         (SELECT m.message_id FROM messages m
          WHERE m.thread_id = t.id AND +m.user_id = t.user_id
            AND m.message_id IS NOT NULL AND trim(m.message_id) != ''
          ORDER BY m.date ASC, m.rowid ASC LIMIT 1) AS first_message_id,
         EXISTS (SELECT 1 FROM mailbox_members em WHERE em.email = lower(trim(coalesce(t.to_address, '')))) AS has_exact
       FROM threads t
       WHERE +t.user_id = ? AND t.id IN (SELECT value FROM json_each(?))`,
    )
      .bind(userId, JSON.stringify(uniqueThreadIds))
      .all<{
        id: string;
        subject: string;
        sender_email: string | null;
        to_address: string | null;
        first_message_id: string | null;
        has_exact: number;
      }>()
  ).results;

  const candidates: { threadId: string; mailbox: string; threadKey: string }[] = [];
  const mailboxesSet = new Set<string>();
  const keysSet = new Set<string>();

  for (const t of threadRows) {
    const exact = normalizeEmail(t.to_address ?? "");
    if (!exact) continue;
    let matched: string | null = null;
    if (t.has_exact) {
      if (sharedMailboxes.has(exact)) matched = exact;
    } else {
      const wild = catchAllOf(exact);
      if (wild && sharedMailboxes.has(wild)) matched = wild;
    }
    if (!matched) continue;
    const threadKey = computeThreadKey(t.first_message_id, t.subject, t.sender_email);
    candidates.push({ threadId: t.id, mailbox: matched, threadKey });
    mailboxesSet.add(matched);
    keysSet.add(threadKey);
  }
  if (candidates.length === 0) return result;

  // 3. Batch-fetch assignments for all candidate (mailbox, thread_key) pairs.
  const stateRows = (
    await env.DB.prepare(
      `SELECT mailbox_email, thread_key, assignee_user_id
       FROM shared_thread_state
       WHERE assignee_user_id IS NOT NULL
         AND mailbox_email IN (SELECT value FROM json_each(?1))
         AND thread_key IN (SELECT value FROM json_each(?2))`,
    )
      .bind(JSON.stringify([...mailboxesSet]), JSON.stringify([...keysSet]))
      .all<{ mailbox_email: string; thread_key: string; assignee_user_id: string }>()
  ).results;

  const assigneeByPair = new Map<string, string>();
  for (const s of stateRows) {
    const memberName = sharedMailboxes.get(s.mailbox_email)?.get(s.assignee_user_id);
    if (memberName) assigneeByPair.set(`${s.mailbox_email}\0${s.thread_key}`, memberName);
  }

  for (const c of candidates) {
    const name = assigneeByPair.get(`${c.mailbox}\0${c.threadKey}`);
    if (name) result.set(c.threadId, name);
  }
  return result;
}
