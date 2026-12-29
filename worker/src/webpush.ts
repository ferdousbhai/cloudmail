/**
 * Self-contained, zero-dependency Web Push for approved Inbox mail:
 * - RFC 8292 VAPID (ES256 JWT over P-256, lazily generated once in D1 with zero manual secrets)
 * - RFC 8291 + RFC 8188 `aes128gcm` payload encryption (ephemeral ECDH P-256 + HKDF-SHA-256 + AES-128-GCM)
 * - Strictly user-scoped subscription CRUD with SSRF endpoint validation and a 20-subscription cap per user
 * - Privacy-preserving notifications carrying only `{ thread_id, sender, subject }` (never message body)
 */
import type { Caller } from "./users";
import { error, json, newId, webSettings } from "./util";

const ENC = new TextEncoder();

const KEY_INFO_PREFIX = ENC.encode("WebPush: info\0");
const CEK_INFO = ENC.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = ENC.encode("Content-Encoding: nonce\0");

const DEFAULT_RECORD_SIZE = 4096;
const GCM_TAG_BYTES = 16;
const HEADER_BYTES = 16 + 4 + 1 + 65; // salt (16) + rs (4) + idlen (1) + keyid (65)

const MAX_ENDPOINT_LEN = 2048;
const MAX_LABEL_LEN = 120;
const MAX_API_BODY_BYTES = 16 * 1024;
const MAX_SUBSCRIPTIONS_PER_USER = 20;
const DEFAULT_VAPID_TTL_S = 12 * 3600;
const MAX_VAPID_TTL_S = 24 * 3600 - 60;
const PUSH_TTL_HEADER = "86400";
const PUSH_TIMEOUT_MS = 10_000;

const MAX_THREAD_ID_LEN = 128;
const MAX_SENDER_LEN = 120;
const MAX_SUBJECT_LEN = 200;

const RESERVED_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa", ".arpa"];
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export interface VapidKeyPair {
  /** Uncompressed 65-byte P-256 public key, base64url-encoded (for PushManager `applicationServerKey`). */
  publicKey: string;
  /** Imported ECDSA P-256 private key for signing ES256 VAPID JWTs. */
  privateKey: CryptoKey;
}

export interface PushPayload {
  thread_id: string;
  sender: string;
  subject: string;
}

export interface EncryptPushOptions {
  /** Optional 16-byte salt (defaults to 16 cryptographically random bytes). */
  salt?: Uint8Array;
  /** Optional ephemeral ECDH P-256 keypair (defaults to a freshly generated keypair). */
  localKeyPair?: CryptoKeyPair;
  /** Optional RFC 8188 record size (defaults to 4096). */
  recordSize?: number;
}

// ---------- byte & encoding helpers ----------

function toBuf(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(input: string): Uint8Array<ArrayBuffer> | null {
  if (typeof input !== "string" || !input || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(input)) return null;
  const unpadded = input.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  const normalized = unpadded.replace(/\+/g, "-").replace(/\//g, "_");
  const std = normalized.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((normalized.length + 3) % 4);
  let binary: string;
  try {
    binary = atob(std);
  } catch {
    return null;
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  // Reject non-canonical trailing padding bits.
  if (b64urlEncode(out) !== normalized) return null;
  return out;
}

function cleanLine(input: string, maxLen: number): string {
  return input.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

type JsonReadResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 413; error: string };

async function readJson<T>(req: Request): Promise<JsonReadResult<T>> {
  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_API_BODY_BYTES) {
    return { ok: false, status: 413, error: "request body too large" };
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }
  if (ENC.encode(text).byteLength > MAX_API_BODY_BYTES) {
    return { ok: false, status: 413, error: "request body too large" };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true, value: parsed as T }
      : { ok: false, status: 400, error: "invalid JSON" };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }
}

// ---------- validation ----------

/**
 * Validates a Web Push subscription endpoint URL. Returns an error message when invalid or unsafe (SSRF),
 * or null when valid.
 */
export function validatePushEndpoint(endpoint: unknown): string | null {
  if (typeof endpoint !== "string" || !endpoint) return "endpoint must be a non-empty string";
  if (endpoint.length > MAX_ENDPOINT_LEN) return `endpoint must be at most ${MAX_ENDPOINT_LEN} characters`;
  if (/[\u0000-\u0020\u007f]/.test(endpoint)) return "endpoint must not contain whitespace or control characters";
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "endpoint must be a valid URL";
  }
  if (parsed.protocol !== "https:") return "endpoint must use https";
  if (parsed.username || parsed.password) return "endpoint must not contain credentials";
  const host = parsed.hostname.toLowerCase();
  if (!host) return "endpoint must have a host";
  // Reject all IPv6 literals ([::1], [fe80::1], etc.) and any host containing ':'.
  if (host.startsWith("[") || host.includes(":")) return "endpoint must not use an IP literal";
  const bare = host.replace(/\.+$/, "");
  if (!bare || bare.length > 253) return "endpoint host is invalid";
  // Reject IPv4 literals (WHATWG URL normalizes decimal/hex/shorthand IPv4 to dotted quad).
  if (IPV4_LITERAL_RE.test(bare)) return "endpoint must not use an IP literal";
  if (bare === "localhost" || RESERVED_SUFFIXES.some((s) => bare.endsWith(s))) {
    return "endpoint host is not allowed";
  }
  const labels = bare.split(".");
  if (labels.length < 2) return "endpoint host must be a public domain name";
  if (labels.some((l) => !DNS_LABEL_RE.test(l))) return "endpoint host is invalid";
  // Valid public DNS TLDs are never purely numeric (also blocks non-standard numeric IP forms).
  if (/^\d+$/.test(labels[labels.length - 1])) return "endpoint must not use an IP literal";
  return null;
}

async function validateP256dh(raw: unknown): Promise<string | { error: string }> {
  if (typeof raw !== "string") return { error: "keys.p256dh must be a base64url string" };
  const bytes = b64urlDecode(raw);
  if (!bytes || bytes.byteLength !== 65 || bytes[0] !== 0x04) {
    return { error: "keys.p256dh must be a 65-byte uncompressed P-256 public key" };
  }
  try {
    await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    return { error: "keys.p256dh is not a valid P-256 curve point" };
  }
  return b64urlEncode(bytes);
}

function validateAuthSecret(raw: unknown): string | { error: string } {
  if (typeof raw !== "string") return { error: "keys.auth must be a base64url string" };
  const bytes = b64urlDecode(raw);
  if (!bytes || bytes.byteLength !== 16) {
    return { error: "keys.auth must be a 16-byte authentication secret" };
  }
  return b64urlEncode(bytes);
}

// ---------- RFC 8292 VAPID keys & signing ----------

const importedPrivateKeys = new Map<string, CryptoKey>();

async function importVapidPrivateKey(jwkJson: string): Promise<CryptoKey> {
  let key = importedPrivateKeys.get(jwkJson);
  if (!key) {
    const jwk = JSON.parse(jwkJson) as JsonWebKey;
    key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    if (importedPrivateKeys.size >= 16) importedPrivateKeys.clear();
    importedPrivateKeys.set(jwkJson, key);
  }
  return key;
}

/**
 * Loads the Worker's singleton VAPID P-256 keypair from D1, lazily generating and atomically persisting
 * it on first use (race-safe under concurrent requests).
 */
export async function getVapidKeys(env: Env): Promise<VapidKeyPair> {
  let row = await env.DB.prepare(
    "SELECT vapid_public_key, vapid_private_jwk FROM web_push_config WHERE id = 1",
  ).first<{ vapid_public_key: string; vapid_private_jwk: string }>();

  if (!row?.vapid_public_key || !row.vapid_private_jwk) {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pubRaw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    if (pubRaw.byteLength !== 65 || pubRaw[0] !== 0x04) {
      throw new Error("generated VAPID public key must be 65 uncompressed bytes");
    }
    const pubB64 = b64urlEncode(pubRaw);
    const privJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));

    // Ensure singleton row exists and conditionally write only if still empty; two racing isolates
    // leave the winner's keypair in place and both read back the same committed row.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO web_push_config (id, vapid_public_key, vapid_private_jwk, created_at) VALUES (1, '', '', 0)",
      ),
      env.DB.prepare(
        "UPDATE web_push_config SET vapid_public_key = ?, vapid_private_jwk = ?, created_at = ? WHERE id = 1 AND vapid_public_key = ''",
      ).bind(pubB64, privJwk, Date.now()),
    ]);
    row = await env.DB.prepare(
      "SELECT vapid_public_key, vapid_private_jwk FROM web_push_config WHERE id = 1",
    ).first<{ vapid_public_key: string; vapid_private_jwk: string }>();
    if (!row?.vapid_public_key || !row.vapid_private_jwk) {
      throw new Error("web_push_config row could not be initialized");
    }
  }

  return {
    publicKey: row.vapid_public_key,
    privateKey: await importVapidPrivateKey(row.vapid_private_jwk),
  };
}

function vapidSubject(env: Env): string {
  const host = webSettings(env)?.host ?? "";
  return DNS_HOST_RE.test(host) ? `mailto:noreply@${host}` : "mailto:noreply@cloudmail.invalid";
}

/**
 * Builds an RFC 8292 `Authorization` header (`vapid t=<es256-jwt>, k=<base64url-pubkey>`)
 * scoped to `new URL(endpoint).origin`.
 */
export async function vapidAuthHeader(
  endpoint: string,
  subject: string,
  keys: VapidKeyPair,
  opts?: { now?: number; ttlSeconds?: number },
): Promise<string> {
  const origin = new URL(endpoint).origin;
  const now = Math.floor(opts?.now ?? Date.now() / 1000);
  const ttl = Math.max(60, Math.min(Math.floor(opts?.ttlSeconds ?? DEFAULT_VAPID_TTL_S), MAX_VAPID_TTL_S));

  const headerB64 = b64urlEncode(ENC.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimsB64 = b64urlEncode(ENC.encode(JSON.stringify({ aud: origin, exp: now + ttl, sub: subject })));
  const signingInput = `${headerB64}.${claimsB64}`;

  // W3C Web Crypto ECDSA P-256 produces raw 64-byte IEEE P1363 (r || s), matching JWS ES256 (RFC 7518 §3.4).
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, toBuf(ENC.encode(signingInput))),
  );
  if (sig.byteLength !== 64) {
    throw new Error(`unexpected ES256 signature length: ${sig.byteLength}`);
  }
  return `vapid t=${signingInput}.${b64urlEncode(sig)}, k=${keys.publicKey}`;
}

// ---------- RFC 8291 + RFC 8188 aes128gcm payload encryption ----------

/**
 * Encrypts `plaintext` into a single-record RFC 8291 / RFC 8188 `aes128gcm` binary payload
 * for the subscriber's uncompressed 65-byte P-256 public key `p256dh` and 16-byte `authSecret`.
 */
export async function encryptPushPayload(
  plaintext: Uint8Array,
  p256dh: Uint8Array,
  authSecret: Uint8Array,
  opts?: EncryptPushOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  if (p256dh.byteLength !== 65 || p256dh[0] !== 0x04) {
    throw new RangeError("p256dh must be a 65-byte uncompressed P-256 public key");
  }
  if (authSecret.byteLength !== 16) {
    throw new RangeError("authSecret must be 16 bytes");
  }
  const rs = opts?.recordSize ?? DEFAULT_RECORD_SIZE;
  if (!Number.isInteger(rs) || rs < 18 || rs > 0xffffffff) {
    throw new RangeError("recordSize must be an integer between 18 and 4294967295");
  }
  const maxPlaintext = rs - 1 - GCM_TAG_BYTES;
  if (plaintext.byteLength > maxPlaintext) {
    throw new RangeError(`plaintext exceeds single-record limit (${maxPlaintext} bytes)`);
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    toBuf(p256dh),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const local =
    opts?.localKeyPair ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer);
  if (asPublic.byteLength !== 65 || asPublic[0] !== 0x04) {
    throw new Error("ephemeral P-256 public key must be 65 uncompressed bytes");
  }

  // @cloudflare/workers-types misnames W3C EcdhKeyDeriveParams.public as $public; runtime reads `public`.
  const ecdhParams: SubtleCryptoDeriveKeyAlgorithm & { public: CryptoKey } = { name: "ECDH", public: uaPublicKey };
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams, local.privateKey, 256));
  const salt = opts?.salt ? toBuf(opts.salt) : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  if (salt.byteLength !== 16) {
    throw new RangeError("salt must be 16 bytes");
  }

  // RFC 8291 §3.3:
  //   PRK_key  = HMAC-SHA-256(auth_secret, ecdh_secret)
  //   key_info = "WebPush: info" || 0x00 || ua_public || as_public
  //   IKM      = HKDF-Expand(PRK_key, key_info, 32)
  const keyInfo = concatBytes(KEY_INFO_PREFIX, p256dh, asPublic);
  const ecdhHkdfKey = await crypto.subtle.importKey("raw", toBuf(ecdhSecret), "HKDF", false, ["deriveBits"]);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: toBuf(authSecret), info: keyInfo },
      ecdhHkdfKey,
      256,
    ),
  );

  // RFC 8291 §3.4 & RFC 8188 §2.2–2.3:
  //   PRK   = HMAC-SHA-256(salt, IKM)
  //   CEK   = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
  //   NONCE = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
  const ikmHkdfKey = await crypto.subtle.importKey("raw", toBuf(ikm), "HKDF", false, ["deriveBits"]);
  const [cekBits, nonceBits] = await Promise.all([
    crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: toBuf(CEK_INFO) }, ikmHkdfKey, 128),
    crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: toBuf(NONCE_INFO) }, ikmHkdfKey, 96),
  ]);
  const cekKey = await crypto.subtle.importKey("raw", cekBits, { name: "AES-GCM" }, false, ["encrypt"]);

  // RFC 8188 §2: final record is plaintext || 0x02 delimiter (no trailing zero padding).
  const record = new Uint8Array(new ArrayBuffer(plaintext.byteLength + 1));
  record.set(plaintext, 0);
  record[plaintext.byteLength] = 0x02;

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(nonceBits), tagLength: 128 }, cekKey, record),
  );

  // RFC 8188 §2.1 content coding header: salt (16) || rs (4 BE) || idlen (1 = 65) || as_public (65)
  const header = new Uint8Array(new ArrayBuffer(HEADER_BYTES));
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs, false);
  header[20] = asPublic.byteLength;
  header.set(asPublic, 21);

  return concatBytes(header, ciphertext);
}

// ---------- HTTP API (/api/push/*) ----------

interface SubscriptionListRow {
  id: string;
  endpoint: string;
  label: string;
  created_at: number;
}

interface SubscribeBody {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | unknown;
  label?: unknown;
}

/**
 * Authenticated Web Push API routes, or null when `url.pathname` is not a `/api/push/*` route.
 * Every subscription operation is strictly scoped to `u.id`.
 */
export async function handlePushApi(req: Request, env: Env, u: Caller, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const method = req.method;

  if (path === "/api/push/key") {
    if (method !== "GET") return error("method not allowed", 405);
    const { publicKey } = await getVapidKeys(env);
    return json({ public_key: publicKey });
  }

  if (path === "/api/push/subscriptions") {
    if (method === "GET") {
      const rows = await env.DB.prepare(
        "SELECT id, endpoint, label, created_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC",
      )
        .bind(u.id)
        .all<SubscriptionListRow>();
      return json({ subscriptions: rows.results });
    }

    if (method === "POST") {
      const parsed = await readJson<SubscribeBody>(req);
      if (!parsed.ok) return error(parsed.error, parsed.status);
      const body = parsed.value;

      const endpointErr = validatePushEndpoint(body.endpoint);
      if (endpointErr) return error(endpointErr);
      const endpoint = body.endpoint as string;

      if (!body.keys || typeof body.keys !== "object" || Array.isArray(body.keys)) {
        return error("keys must be an object with p256dh and auth");
      }
      const keysObj = body.keys as { p256dh?: unknown; auth?: unknown };
      const p256dh = await validateP256dh(keysObj.p256dh);
      if (typeof p256dh !== "string") return error(p256dh.error);
      const auth = validateAuthSecret(keysObj.auth);
      if (typeof auth !== "string") return error(auth.error);

      if (body.label !== undefined && typeof body.label !== "string") {
        return error("label must be a string");
      }
      const label = typeof body.label === "string" ? cleanLine(body.label, MAX_LABEL_LEN) : "";

      const id = newId("ps");
      const now = Date.now();
      const [, , savedRes] = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, label, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, endpoint) DO UPDATE SET
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             label = excluded.label,
             created_at = excluded.created_at`,
        ).bind(id, u.id, endpoint, p256dh, auth, label, now),
        // Cap each user to their newest 20 subscriptions, evicting the oldest atomically.
        env.DB.prepare(
          `DELETE FROM push_subscriptions
           WHERE user_id = ? AND id NOT IN (
             SELECT id FROM push_subscriptions
             WHERE user_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`,
        ).bind(u.id, u.id, MAX_SUBSCRIPTIONS_PER_USER),
        env.DB.prepare("SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").bind(u.id, endpoint),
      ]);
      const savedId = (savedRes.results[0] as { id: string } | undefined)?.id ?? id;
      return json({ ok: true, id: savedId });
    }

    if (method === "DELETE") {
      const parsed = await readJson<{ endpoint?: unknown }>(req);
      if (!parsed.ok) return error(parsed.error, parsed.status);
      const body = parsed.value;
      if (typeof body.endpoint !== "string" || !body.endpoint) {
        return error("endpoint must be a non-empty string");
      }
      const res = await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
        .bind(u.id, body.endpoint)
        .run();
      return json({ ok: true, deleted: (res.meta.changes ?? 0) > 0 });
    }

    return error("method not allowed", 405);
  }

  const subMatch = path.match(/^\/api\/push\/subscriptions\/([^/]+)$/);
  if (subMatch) {
    if (method !== "DELETE") return error("method not allowed", 405);
    let subId: string;
    try {
      subId = decodeURIComponent(subMatch[1]);
    } catch {
      return error("not found", 404);
    }
    const res = await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?")
      .bind(subId, u.id)
      .run();
    if (!res.meta.changes) return error("not found", 404);
    return json({ ok: true });
  }

  return null;
}

// ---------- Push delivery ----------

interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

async function sendToSubscription(
  env: Env,
  userId: string,
  sub: StoredSubscription,
  plaintext: Uint8Array,
  subject: string,
  keys: VapidKeyPair,
  fetcher: typeof fetch,
): Promise<void> {
  // Defense-in-depth SSRF validation before making an outbound request.
  if (validatePushEndpoint(sub.endpoint)) {
    console.error("skipping invalid push subscription endpoint", sub.id);
    return;
  }
  const p256dh = b64urlDecode(sub.p256dh);
  const authSecret = b64urlDecode(sub.auth);
  if (!p256dh || p256dh.byteLength !== 65 || p256dh[0] !== 0x04 || !authSecret || authSecret.byteLength !== 16) {
    console.error("skipping malformed push subscription keys", sub.id);
    return;
  }

  const [body, authorization] = await Promise.all([
    encryptPushPayload(plaintext, p256dh, authSecret),
    vapidAuthHeader(sub.endpoint, subject, keys),
  ]);

  const origin = new URL(sub.endpoint).origin;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
  try {
    const res = await fetcher(sub.endpoint, {
      method: "POST",
      headers: {
        authorization,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: PUSH_TTL_HEADER,
      },
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 404 || res.status === 410) {
      await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?")
        .bind(sub.id, userId)
        .run();
    } else if (!res.ok) {
      console.error("web push delivery rejected", res.status, origin);
    }
  } catch (err) {
    console.error("web push delivery failed", origin, err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function deliverPush(
  env: Env,
  userId: string,
  payload: PushPayload,
  fetcher: typeof fetch,
): Promise<void> {
  const subs = (
    await env.DB.prepare(
      `SELECT s.id, s.endpoint, s.p256dh, s.auth
       FROM push_subscriptions s
       JOIN users u ON u.id = s.user_id
       WHERE s.user_id = ? AND u.revoked_at IS NULL`,
    )
      .bind(userId)
      .all<StoredSubscription>()
  ).results;
  if (!subs.length) return;

  // Privacy boundary: ONLY `{ thread_id, sender, subject }` is serialized — never body HTML/text.
  const wirePayload = JSON.stringify({
    thread_id: cleanLine(String(payload.thread_id ?? ""), MAX_THREAD_ID_LEN),
    sender: cleanLine(String(payload.sender ?? ""), MAX_SENDER_LEN),
    subject: cleanLine(String(payload.subject ?? ""), MAX_SUBJECT_LEN),
  });
  const plaintext = ENC.encode(wirePayload);
  const keys = await getVapidKeys(env);
  const subject = vapidSubject(env);

  const settled = await Promise.allSettled(
    subs.map((sub) => sendToSubscription(env, userId, sub, plaintext, subject, keys, fetcher)),
  );
  for (const r of settled) {
    if (r.status === "rejected") {
      console.error("web push delivery failed", r.reason);
    }
  }
}

/**
 * Encrypts and delivers a privacy-bounded Web Push notification (`{ thread_id, sender, subject }`) to all
 * active subscriptions of `userId`. Auto-deletes 404/410 subscriptions, catches and logs all errors, and
 * offloads work via `ctx.waitUntil` when `ctx` is provided so mail ingest is never blocked.
 */
export async function notifyPush(
  env: Env,
  userId: string,
  payload: PushPayload,
  ctx?: ExecutionContext,
  fetcher?: typeof fetch,
): Promise<void> {
  const work = deliverPush(env, userId, payload, fetcher ?? globalThis.fetch).catch((err) => {
    console.error("web push failed", err);
  });
  if (ctx) {
    ctx.waitUntil(work);
    return;
  }
  await work;
}
