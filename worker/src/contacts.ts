/**
 * Lightweight per-user contact autocomplete backed by existing `senders`, `messages`, and `mailbox_members` tables
 * (zero new tables or dependencies). Every query is strictly scoped by `user_id` and never leaks blocked senders.
 */
import { isCatchAll, isConcreteEmail } from "./mailboxes";
import type { Caller } from "./users";
import { type Address, error, json, normalizeEmail } from "./util";

export interface Contact {
  email: string;
  name: string;
  last_at: number;
}

const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 50;
const MAX_SCAN_ROWS = 500;
const HALF_LIFE_MS = 30 * 24 * 3_600_000;

interface BlockedRow {
  email: string;
}

interface ApprovedSenderRow {
  email: string;
  name: string;
  at: number;
}

interface MessageContactRow {
  outgoing: number;
  from_email: string;
  from_name: string | null;
  to_json: string;
  cc_json: string;
  date: number;
}

interface MailboxRow {
  email: string;
}

interface ContactEntry {
  email: string;
  name: string;
  nameAt: number;
  last_at: number;
  weight: number;
}

function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.trunc(limit), MAX_LIMIT));
}

function cleanDisplayName(raw: string | null | undefined, email: string): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
  if (!cleaned || cleaned.toLowerCase() === email) return "";
  return cleaned.slice(0, 200);
}

function parseAddressJson(raw: string | null | undefined): Address[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Address[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object" && typeof (item as { email?: unknown }).email === "string") {
        out.push({
          email: (item as { email: string }).email,
          name: typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : "",
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function matchRank(email: string, name: string, needle: string, tokens: string[]): number {
  if (!needle) return 1;
  const nameLower = name.toLowerCase();
  const combined = nameLower ? `${nameLower} ${email}` : email;
  for (const tok of tokens) {
    if (!combined.includes(tok)) return 0;
  }
  if (email.startsWith(needle) || nameLower.startsWith(needle)) return 3;
  if (nameLower && nameLower.split(/[\s._-]+/).some((w) => w.startsWith(needle))) return 2;
  return 1;
}

/**
 * Lists deduplicated, frecency-ranked contacts for `userId` from approved `senders` and recent non-blocked
 * `messages`, strictly scoped by `user_id`, excluding blocked senders and the caller's own concrete mailboxes.
 */
export async function listContacts(env: Env, userId: string, q = "", limit?: number): Promise<Contact[]> {
  const maxResults = clampLimit(limit);
  const needle = q.trim().toLowerCase().slice(0, 200);
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];

  const [blockedRes, approvedRes, messagesRes, ownRes] = await env.DB.batch([
    env.DB.prepare("SELECT email FROM senders WHERE user_id = ? AND status = 'blocked'").bind(userId),
    env.DB.prepare(
      `SELECT email, COALESCE(name, '') AS name, COALESCE(decided_at, created_at, 0) AS at
       FROM senders
       WHERE user_id = ? AND status = 'approved'
       ORDER BY COALESCE(decided_at, created_at, 0) DESC
       LIMIT ?`,
    ).bind(userId, MAX_SCAN_ROWS),
    env.DB.prepare(
      `SELECT m.outgoing, m.from_email, m.from_name, m.to_json, m.cc_json, m.date
       FROM messages m
       LEFT JOIN threads t ON t.id = m.thread_id AND t.user_id = m.user_id
       WHERE m.user_id = ? AND COALESCE(t.folder, '') != 'blocked'
       ORDER BY m.date DESC
       LIMIT ?`,
    ).bind(userId, MAX_SCAN_ROWS),
    env.DB.prepare("SELECT email FROM mailbox_members WHERE user_id = ?").bind(userId),
  ]);

  const excluded = new Set<string>();
  for (const r of blockedRes.results as BlockedRow[]) {
    const email = normalizeEmail(r.email);
    if (email) excluded.add(email);
  }
  for (const r of ownRes.results as MailboxRow[]) {
    const email = normalizeEmail(r.email);
    if (email && !isCatchAll(email)) excluded.add(email);
  }

  const byEmail = new Map<string, ContactEntry>();
  let maxAt = Date.now();

  const observe = (rawEmail: string, rawName: string | null | undefined, at: number, weightDelta: number) => {
    const email = normalizeEmail(rawEmail);
    if (!email || !isConcreteEmail(email) || excluded.has(email)) return;
    const ts = Number.isFinite(at) ? at : 0;
    if (ts > maxAt) maxAt = ts;
    const name = cleanDisplayName(rawName, email);
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, { email, name, nameAt: name ? ts : -1, last_at: ts, weight: weightDelta });
      return;
    }
    if (ts > existing.last_at) existing.last_at = ts;
    existing.weight += weightDelta;
    if (name && (!existing.name || ts > existing.nameAt || (ts === existing.nameAt && name.length > existing.name.length))) {
      existing.name = name;
      existing.nameAt = ts;
    }
  };

  for (const s of approvedRes.results as ApprovedSenderRow[]) {
    observe(s.email, s.name, s.at, 1);
  }

  for (const m of messagesRes.results as MessageContactRow[]) {
    const seenInMessage = new Set<string>();
    const addOnce = (rawEmail: string, rawName: string | null | undefined, weightDelta: number) => {
      const email = normalizeEmail(rawEmail);
      if (!email || seenInMessage.has(email)) return;
      seenInMessage.add(email);
      observe(email, rawName, m.date, weightDelta);
    };
    const recipWeight = m.outgoing ? 1.5 : 1;
    addOnce(m.from_email, m.from_name, 1);
    for (const a of parseAddressJson(m.to_json)) addOnce(a.email, a.name, recipWeight);
    for (const a of parseAddressJson(m.cc_json)) addOnce(a.email, a.name, recipWeight);
  }

  const scored: { contact: Contact; tier: number; score: number }[] = [];
  for (const entry of byEmail.values()) {
    const tier = matchRank(entry.email, entry.name, needle, tokens);
    if (tier === 0) continue;
    const ageMs = Math.max(0, maxAt - entry.last_at);
    const recency = 1 / (1 + ageMs / HALF_LIFE_MS);
    const score = Math.log2(1 + entry.weight) * recency;
    scored.push({
      contact: { email: entry.email, name: entry.name, last_at: entry.last_at },
      tier,
      score,
    });
  }

  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.score !== a.score) return b.score - a.score;
    if (b.contact.last_at !== a.contact.last_at) return b.contact.last_at - a.contact.last_at;
    return a.contact.email.localeCompare(b.contact.email);
  });

  return scored.slice(0, maxResults).map((s) => s.contact);
}

/** Handles `GET /api/contacts?q=...&limit=...`, or returns `null` for any other path. */
export async function handleContactsApi(req: Request, env: Env, u: Caller, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/contacts") return null;
  if (req.method !== "GET") return error("method not allowed", 405);
  const q = url.searchParams.get("q") ?? "";
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit !== null && rawLimit.trim() !== "" ? Number(rawLimit) : undefined;
  const contacts = await listContacts(env, u.id, q, limit);
  return json({ contacts: contacts.map(({ email, name }) => ({ email, name })) });
}
