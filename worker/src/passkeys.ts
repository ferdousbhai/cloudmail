/**
 * Passkeys (WebAuthn Level 2) for web sign-in: invited users and the admin can register a passkey from an invite link
 * or while signed in, then sign in without Cloudflare or Google OAuth. Zero third-party dependencies: built on Web
 * Crypto (`ES256` P-256 and `RS256`), a minimal bounded CBOR decoder, and strict ASN.1 DER -> IEEE P1363 conversion.
 */
import {
  b64url,
  cookie,
  createSession,
  endSession,
  esc,
  hasPasskeysForHost,
  HEADERS,
  json64,
  random,
  safeNext,
  sessionFor,
  setCookie,
  sha256,
  sign,
  signInPolicy,
  STYLE,
  unb64url,
  unsign,
} from "./signin";
import type { Caller } from "./users";
import { error, json, newId, timingSafeEqual, toHex } from "./util";

export { hasPasskeysForHost };

const WEBAUTHN_COOKIE = "__Host-cloudmail-webauthn";
const CHALLENGE_TTL_S = 5 * 60;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_CBOR_DEPTH = 16;
const MAX_CRED_ID_BYTES = 1023;
const ALG_ES256 = -7;
const ALG_RS256 = -257;

const ENC = new TextEncoder();
const DEC = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const AUTH_HEADERS = {
  ...HEADERS,
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const PASSKEY_STYLE = `${STYLE}
label{display:block;font-size:.875rem;color:var(--muted);margin:1rem 0 .35rem}
input[type=text]{display:block;width:100%;padding:.65rem .8rem;border-radius:6px;border:1px solid var(--line);background:var(--raised);color:var(--fg);font:inherit}
input[type=text]:focus{outline:2px solid var(--accent);outline-offset:1px}
button.button{display:block;width:100%;margin:1rem 0 .75rem;padding:.7rem 1rem;border:0;border-radius:6px;background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600;cursor:pointer}
button.button:disabled{opacity:.6;cursor:default}
a.back{color:var(--muted);font-size:.9rem;text-decoration:none}
a.back:hover{text-decoration:underline}
[hidden]{display:none!important}`;

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function cleanPasskeyName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
}

function decodeBase64Url(raw: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof raw !== "string" || !raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    return new Uint8Array(unb64url(raw));
  } catch {
    return null;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function trimUnsignedBigEndian(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  return bytes.subarray(i);
}

// ---------- minimal bounded CBOR decoder (RFC 8949) ----------

/** Decodes one CBOR data item starting at `start`, returning its value and the next byte offset. */
export function decodeCborItem(buf: Uint8Array, start = 0, depth = 0): { value: unknown; offset: number } {
  if (depth > MAX_CBOR_DEPTH) throw new Error("cbor nesting too deep");
  if (start >= buf.length) throw new Error("unexpected end of cbor");
  const initial = buf[start];
  const major = initial >> 5;
  const ai = initial & 0x1f;
  let pos = start + 1;

  const readArg = (): number => {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (pos + 1 > buf.length) throw new Error("truncated cbor");
      return buf[pos++];
    }
    if (ai === 25) {
      if (pos + 2 > buf.length) throw new Error("truncated cbor");
      const v = (buf[pos] << 8) | buf[pos + 1];
      pos += 2;
      return v;
    }
    if (ai === 26) {
      if (pos + 4 > buf.length) throw new Error("truncated cbor");
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, false);
      pos += 4;
      return v;
    }
    if (ai === 27) {
      if (pos + 8 > buf.length) throw new Error("truncated cbor");
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 8).getBigUint64(0, false);
      pos += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cbor integer overflow");
      return Number(v);
    }
    throw new Error("unsupported cbor additional info");
  };

  switch (major) {
    case 0:
      return { value: readArg(), offset: pos };
    case 1:
      return { value: -1 - readArg(), offset: pos };
    case 2: {
      const len = readArg();
      if (len > buf.length - pos) throw new Error("truncated cbor bytes");
      return { value: buf.subarray(pos, pos + len), offset: pos + len };
    }
    case 3: {
      const len = readArg();
      if (len > buf.length - pos) throw new Error("truncated cbor text");
      return { value: DEC.decode(buf.subarray(pos, pos + len)), offset: pos + len };
    }
    case 4: {
      const len = readArg();
      if (len > buf.length - pos) throw new Error("truncated cbor array");
      const arr: unknown[] = [];
      for (let i = 0; i < len; i++) {
        const item = decodeCborItem(buf, pos, depth + 1);
        arr.push(item.value);
        pos = item.offset;
      }
      return { value: arr, offset: pos };
    }
    case 5: {
      const len = readArg();
      if (len > Math.floor((buf.length - pos) / 2)) throw new Error("truncated cbor map");
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < len; i++) {
        const k = decodeCborItem(buf, pos, depth + 1);
        const v = decodeCborItem(buf, k.offset, depth + 1);
        if (map.has(k.value)) throw new Error("duplicate cbor map key");
        map.set(k.value, v.value);
        pos = v.offset;
      }
      return { value: map, offset: pos };
    }
    case 6: {
      readArg();
      return decodeCborItem(buf, pos, depth + 1);
    }
    case 7: {
      if (ai === 20) return { value: false, offset: pos };
      if (ai === 21) return { value: true, offset: pos };
      if (ai === 22) return { value: null, offset: pos };
      if (ai === 23) return { value: undefined, offset: pos };
      if (ai === 24) {
        if (pos + 1 > buf.length) throw new Error("truncated cbor simple");
        return { value: buf[pos], offset: pos + 1 };
      }
      if (ai === 25) {
        if (pos + 2 > buf.length) throw new Error("truncated cbor float16");
        return { value: 0, offset: pos + 2 };
      }
      if (ai === 26) {
        if (pos + 4 > buf.length) throw new Error("truncated cbor float32");
        return { value: new DataView(buf.buffer, buf.byteOffset + pos, 4).getFloat32(0, false), offset: pos + 4 };
      }
      if (ai === 27) {
        if (pos + 8 > buf.length) throw new Error("truncated cbor float64");
        return { value: new DataView(buf.buffer, buf.byteOffset + pos, 8).getFloat64(0, false), offset: pos + 8 };
      }
      if (ai < 20) return { value: ai, offset: pos };
      throw new Error("unsupported cbor simple value");
    }
    default:
      throw new Error("invalid cbor major type");
  }
}

// ---------- ASN.1 DER ECDSA signature -> IEEE P1363 (r || s) ----------

/** Converts a strict ASN.1 DER-encoded ECDSA signature into raw `2 * size`-byte IEEE P1363 `r || s`. */
export function derToP1363(der: Uint8Array, size = 32): Uint8Array<ArrayBuffer> | null {
  if (der.length < 8 || der[0] !== 0x30) return null;
  let pos = 1;
  let seqLen = der[pos++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes !== 1 || pos >= der.length) return null;
    seqLen = der[pos++];
    if (seqLen < 0x80) return null;
  }
  if (pos + seqLen !== der.length) return null;

  const out = new Uint8Array(size * 2);
  for (let part = 0; part < 2; part++) {
    if (pos + 2 > der.length || der[pos++] !== 0x02) return null;
    const intLen = der[pos++];
    if (intLen === 0 || (intLen & 0x80) !== 0 || pos + intLen > der.length) return null;
    let slice = der.subarray(pos, pos + intLen);
    pos += intLen;
    if (slice[0] & 0x80) return null;
    if (slice[0] === 0x00) {
      if (slice.length === 1 || (slice[1] & 0x80) === 0) return null;
      slice = slice.subarray(1);
    }
    if (slice.length > size || slice.every((b) => b === 0)) return null;
    out.set(slice, part * size + (size - slice.length));
  }
  return pos === der.length ? out : null;
}

// ---------- COSE public keys & WebAuthn authData ----------

async function coseToJwk(cose: unknown): Promise<{ alg: number; jwk: JsonWebKey } | null> {
  if (!(cose instanceof Map)) return null;
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === ALG_ES256) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) return null;
    const jwk: JsonWebKey = { kty: "EC", crv: "P-256", x: b64url(x), y: b64url(y), ext: true };
    try {
      await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch {
      return null;
    }
    return { alg: ALG_ES256, jwk };
  }
  if (kty === 3 && alg === ALG_RS256) {
    const nRaw = cose.get(-1);
    const eRaw = cose.get(-2);
    if (!(nRaw instanceof Uint8Array) || !(eRaw instanceof Uint8Array) || !nRaw.length || !eRaw.length) return null;
    const n = trimUnsignedBigEndian(nRaw);
    const e = trimUnsignedBigEndian(eRaw);
    if (n.length < 256 || n.length > 1024) return null;
    if (e.length < 1 || e.length > 8 || (e[e.length - 1] & 1) === 0 || (e.length === 1 && e[0] < 3)) return null;
    const jwk: JsonWebKey = { kty: "RSA", n: b64url(n), e: b64url(e), alg: "RS256", ext: true };
    try {
      await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    } catch {
      return null;
    }
    return { alg: ALG_RS256, jwk };
  }
  return null;
}

interface ParsedRegistrationAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  credentialId: Uint8Array;
  alg: number;
  jwk: JsonWebKey;
}

async function parseRegistrationAuthData(authData: Uint8Array): Promise<ParsedRegistrationAuthData | null> {
  if (authData.length < 55) return null;
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32];
  const up = (flags & 0x01) !== 0;
  const at = (flags & 0x40) !== 0;
  const ed = (flags & 0x80) !== 0;
  if (!up || !at) return null;
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  const credIdLen = (authData[53] << 8) | authData[54];
  if (credIdLen < 1 || credIdLen > MAX_CRED_ID_BYTES || 55 + credIdLen >= authData.length) return null;
  const credentialId = authData.subarray(55, 55 + credIdLen);
  let keyItem: { value: unknown; offset: number };
  try {
    keyItem = decodeCborItem(authData, 55 + credIdLen);
    if (ed) {
      if (keyItem.offset >= authData.length) return null;
      const ext = decodeCborItem(authData, keyItem.offset);
      if (!(ext.value instanceof Map) || ext.offset !== authData.length) return null;
    } else if (keyItem.offset !== authData.length) {
      return null;
    }
  } catch {
    return null;
  }
  const key = await coseToJwk(keyItem.value);
  if (!key) return null;
  return { rpIdHash, flags, signCount, credentialId, alg: key.alg, jwk: key.jwk };
}

interface ParsedAssertionAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
}

function parseAssertionAuthData(authData: Uint8Array): ParsedAssertionAuthData | null {
  if (authData.length < 37) return null;
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32];
  const up = (flags & 0x01) !== 0;
  const at = (flags & 0x40) !== 0;
  const ed = (flags & 0x80) !== 0;
  if (!up || at) return null;
  if (ed) {
    if (authData.length === 37) return null;
    try {
      const ext = decodeCborItem(authData, 37);
      if (!(ext.value instanceof Map) || ext.offset !== authData.length) return null;
    } catch {
      return null;
    }
  } else if (authData.length !== 37) {
    return null;
  }
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  return { rpIdHash, flags, signCount };
}

function parseClientData(
  bytes: Uint8Array,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  expectedOrigin: string,
): boolean {
  let obj: unknown;
  try {
    obj = JSON.parse(DEC.decode(bytes));
  } catch {
    return false;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const cd = obj as Record<string, unknown>;
  if (cd.type !== expectedType) return false;
  if (typeof cd.challenge !== "string" || !timingSafeEqual(cd.challenge, expectedChallenge)) return false;
  if (cd.origin !== expectedOrigin) return false;
  if (cd.crossOrigin === true) return false;
  return true;
}

// ---------- challenge cookies & HTTP helpers ----------

interface RegisterChallenge {
  purpose: "register";
  challenge: string;
  userId: string;
  rpId: string;
  name: string;
  inviteHash?: string;
  exp: number;
}

interface LoginChallenge {
  purpose: "login";
  challenge: string;
  rpId: string;
  exp: number;
}

type ChallengeCookie = RegisterChallenge | LoginChallenge;

async function readChallenge(req: Request, env: Env): Promise<ChallengeCookie | null> {
  const raw = cookie(req, WEBAUTHN_COOKIE);
  const value = raw ? await unsign(env, "webauthn", raw) : null;
  const c = value ? (json64(value) as Partial<ChallengeCookie> | null) : null;
  if (!c || typeof c.challenge !== "string" || typeof c.rpId !== "string" || typeof c.exp !== "number") return null;
  if (c.exp <= Date.now() / 1000) return null;
  if (c.purpose === "register") {
    if (typeof c.userId !== "string" || !c.userId || typeof c.name !== "string") return null;
    if (c.inviteHash !== undefined && typeof c.inviteHash !== "string") return null;
    return c as RegisterChallenge;
  }
  if (c.purpose === "login") return c as LoginChallenge;
  return null;
}

async function writeChallengeCookie(env: Env, payload: ChallengeCookie): Promise<string> {
  const signed = await sign(env, "webauthn", b64url(ENC.encode(JSON.stringify(payload))));
  return setCookie(WEBAUTHN_COOKIE, signed, CHALLENGE_TTL_S);
}

function clearChallengeCookie(): string {
  return setCookie(WEBAUTHN_COOKIE, "", 0);
}

function authJson(data: unknown, status = 200, cookies: string[] = []): Response {
  const res = new Response(JSON.stringify(data), {
    status,
    headers: { ...AUTH_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}

function authError(message: string, status = 400, cookies: string[] = []): Response {
  return authJson({ error: message }, status, cookies);
}

function sameOriginCheck(req: Request, url: URL): Response | null {
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  if (req.headers.get("x-cloudmail") !== "web" || (site && site !== "same-origin") || (origin && origin !== url.origin)) {
    return authError("cross-site request refused", 403);
  }
  return null;
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | "too_large" | null> {
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return null;
  }
  if (ENC.encode(raw).length > MAX_BODY_BYTES) return "too_large";
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---------- HTML pages (strict per-request nonce CSP, zero external assets) ----------

function interactivePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function staticErrorPage(title: string, message: string, status: number): Response {
  const nonce = random(16);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Cloudmail</title><style nonce="${nonce}">${PASSKEY_STYLE}</style></head><body><main><h1>Cloudmail</h1><p class="note">${esc(message)}</p><p><a class="back" href="/">Sign in</a></p></main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...AUTH_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": signInPolicy(nonce),
      "x-frame-options": "DENY",
    },
  });
}

const B64_HELPER = `const toBytes = (s) => {
  const p = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(p + "===".slice((p.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const toB64 = (buf) => {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
};`;

const INVITE_SCRIPT = `(() => {
const main = document.querySelector("main");
const invite = main ? main.dataset.invite || "" : "";
const nameEl = document.getElementById("name");
const btn = document.getElementById("create");
const status = document.getElementById("status");
const show = (msg) => { status.textContent = msg; status.hidden = !msg; };
${B64_HELPER}
if (!window.PublicKeyCredential || !navigator.credentials || !navigator.credentials.create) {
  btn.disabled = true;
  show("This browser does not support passkeys.");
  return;
}
btn.addEventListener("click", async () => {
  btn.disabled = true;
  show("");
  const name = nameEl.value.trim();
  try {
    const optRes = await fetch("/auth/passkey/register/options", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-cloudmail": "web", "content-type": "application/json" },
      body: JSON.stringify({ invite, name }),
    });
    const opts = await optRes.json().catch(() => ({}));
    if (!optRes.ok) throw new Error(opts.error || "Could not start passkey setup.");
    opts.challenge = toBytes(opts.challenge);
    opts.user.id = toBytes(opts.user.id);
    if (Array.isArray(opts.excludeCredentials)) {
      opts.excludeCredentials = opts.excludeCredentials.map((c) => ({ ...c, id: toBytes(c.id) }));
    }
    const cred = await navigator.credentials.create({ publicKey: opts });
    if (!cred || !cred.response) throw new Error("Passkey setup was cancelled.");
    const verRes = await fetch("/auth/passkey/register/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-cloudmail": "web", "content-type": "application/json" },
      body: JSON.stringify({
        id: cred.id,
        rawId: toB64(cred.rawId),
        type: cred.type,
        name,
        response: {
          clientDataJSON: toB64(cred.response.clientDataJSON),
          attestationObject: toB64(cred.response.attestationObject),
        },
      }),
    });
    const ver = await verRes.json().catch(() => ({}));
    if (!verRes.ok) throw new Error(ver.error || "Passkey verification failed.");
    location.replace(ver.redirect || "/");
  } catch (err) {
    const msg = err && err.name === "NotAllowedError" ? "Passkey setup was cancelled." : (err && err.message) || "Passkey setup failed.";
    show(msg);
    btn.disabled = false;
  }
});
})();`;

const LOGIN_SCRIPT = `(() => {
const main = document.querySelector("main");
const next = main ? main.dataset.next || "" : "";
const btn = document.getElementById("signin");
const status = document.getElementById("status");
const show = (msg) => { status.textContent = msg; status.hidden = !msg; };
${B64_HELPER}
if (!window.PublicKeyCredential || !navigator.credentials || !navigator.credentials.get) {
  btn.disabled = true;
  show("This browser does not support passkeys.");
  return;
}
async function start(auto) {
  btn.disabled = true;
  show("");
  try {
    const optRes = await fetch("/auth/passkey/login/options", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-cloudmail": "web", "content-type": "application/json" },
      body: "{}",
    });
    const opts = await optRes.json().catch(() => ({}));
    if (!optRes.ok) throw new Error(opts.error || "Could not start passkey sign-in.");
    opts.challenge = toBytes(opts.challenge);
    if (Array.isArray(opts.allowCredentials)) {
      opts.allowCredentials = opts.allowCredentials.map((c) => ({ ...c, id: toBytes(c.id) }));
    }
    const cred = await navigator.credentials.get({ publicKey: opts });
    if (!cred || !cred.response) throw new Error("Passkey sign-in was cancelled.");
    const verRes = await fetch("/auth/passkey/login/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "x-cloudmail": "web", "content-type": "application/json" },
      body: JSON.stringify({
        id: cred.id,
        rawId: toB64(cred.rawId),
        type: cred.type,
        next: next || undefined,
        response: {
          clientDataJSON: toB64(cred.response.clientDataJSON),
          authenticatorData: toB64(cred.response.authenticatorData),
          signature: toB64(cred.response.signature),
          userHandle: cred.response.userHandle && cred.response.userHandle.byteLength ? toB64(cred.response.userHandle) : null,
        },
      }),
    });
    const ver = await verRes.json().catch(() => ({}));
    if (!verRes.ok) throw new Error(ver.error || "Passkey sign-in failed.");
    location.replace(ver.redirect || "/");
  } catch (err) {
    if (!(auto && err && err.name === "NotAllowedError")) {
      const msg = err && err.name === "NotAllowedError" ? "Passkey sign-in was cancelled." : (err && err.message) || "Passkey sign-in failed.";
      show(msg);
    }
    btn.disabled = false;
  }
}
btn.addEventListener("click", () => start(false));
start(true);
})();`;

async function invitePage(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: AUTH_HEADERS });
  const m = url.pathname.match(/^\/invite\/([^/]+)$/);
  const code = m?.[1] ?? "";
  if (!code || !/^inv_[a-f0-9]{16,128}$/i.test(code)) {
    return staticErrorPage("Invalid invite", "This invite is invalid, used, or expired. Ask your admin for a new one.", 403);
  }
  const row = await env.DB.prepare(
    "SELECT id, name FROM users WHERE invite_hash = ?1 AND revoked_at IS NULL AND invite_expires_at > ?2",
  )
    .bind(toHex(await sha256(code)), Date.now())
    .first<{ id: string; name: string }>();
  if (!row) {
    return staticErrorPage("Invalid invite", "This invite is invalid, used, or expired. Ask your admin for a new one.", 403);
  }
  const nonce = random(16);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Set up passkey · Cloudmail</title><style nonce="${nonce}">${PASSKEY_STYLE}</style></head><body><main data-invite="${esc(code)}"><h1>Cloudmail</h1><p>Welcome, <strong>${esc(row.name)}</strong>.</p><label for="name">Passkey name</label><input id="name" type="text" maxlength="64" autocomplete="off" placeholder="e.g. MacBook, iPhone"><button id="create" class="button" type="button">Create Passkey</button><p id="status" class="note" hidden></p></main><script nonce="${nonce}">${INVITE_SCRIPT}</script></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      ...AUTH_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": interactivePolicy(nonce),
      "x-frame-options": "DENY",
    },
  });
}

function passkeyLoginPage(req: Request, url: URL): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed\n", { status: 405, headers: AUTH_HEADERS });
  const next = safeNext(url.searchParams.get("next"));
  const backHref = next ? `/auth/login?next=${encodeURIComponent(next)}` : "/";
  const nonce = random(16);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Sign in with Passkey · Cloudmail</title><style nonce="${nonce}">${PASSKEY_STYLE}</style></head><body><main data-next="${esc(next ?? "")}"><h1>Cloudmail</h1><button id="signin" class="button" type="button">Sign in with Passkey</button><p id="status" class="note" hidden></p><p><a class="back" href="${esc(backHref)}">Other sign-in options</a></p></main><script nonce="${nonce}">${LOGIN_SCRIPT}</script></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      ...AUTH_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": interactivePolicy(nonce),
      "x-frame-options": "DENY",
    },
  });
}

// ---------- registration & login endpoints ----------

async function registerOptions(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return authError("method not allowed", 405);
  const csrf = sameOriginCheck(req, url);
  if (csrf) return csrf;
  const body = await readJsonBody(req);
  if (body === "too_large") return authError("request body too large", 413);
  if (!body) return authError("invalid JSON body", 400);

  const invite = typeof body.invite === "string" ? body.invite.trim() : "";
  const passkeyName = cleanPasskeyName(body.name);
  let user: { id: string; name: string };
  let inviteHash: string | undefined;

  if (invite) {
    inviteHash = toHex(await sha256(invite));
    const row = await env.DB.prepare(
      "SELECT id, name FROM users WHERE invite_hash = ?1 AND revoked_at IS NULL AND invite_expires_at > ?2",
    )
      .bind(inviteHash, Date.now())
      .first<{ id: string; name: string }>();
    if (!row) return authError("this invite is invalid, used or expired; ask for a new one", 403);
    user = row;
  } else {
    const session = await sessionFor(req, env);
    if (!session) return authError("sign in first", 401);
    user = { id: session.caller.id, name: session.caller.name };
  }

  const rpId = normalizeHost(url.hostname);
  const [existing, mailbox] = await Promise.all([
    env.DB.prepare("SELECT credential_id FROM web_passkeys WHERE user_id = ?1 AND rp_id = ?2")
      .bind(user.id, rpId)
      .all<{ credential_id: string }>(),
    env.DB.prepare("SELECT email FROM mailbox_members WHERE user_id = ?1 ORDER BY position, created_at, rowid LIMIT 1")
      .bind(user.id)
      .first<{ email: string }>(),
  ]);

  const challenge = random(32);
  const pending: RegisterChallenge = {
    purpose: "register",
    challenge,
    userId: user.id,
    rpId,
    name: passkeyName,
    ...(inviteHash ? { inviteHash } : {}),
    exp: Math.floor(Date.now() / 1000) + CHALLENGE_TTL_S,
  };
  const options = {
    challenge,
    rp: { name: "Cloudmail", id: rpId },
    user: {
      id: b64url(ENC.encode(user.id)),
      name: mailbox?.email || user.name,
      displayName: user.name,
    },
    pubKeyCredParams: [
      { type: "public-key", alg: ALG_ES256 },
      { type: "public-key", alg: ALG_RS256 },
    ],
    timeout: CHALLENGE_TTL_S * 1000,
    attestation: "none",
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "preferred",
    },
    excludeCredentials: existing.results.map((r) => ({ type: "public-key", id: r.credential_id })),
  };
  return authJson(options, 200, [await writeChallengeCookie(env, pending)]);
}

async function registerVerify(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return authError("method not allowed", 405);
  const csrf = sameOriginCheck(req, url);
  if (csrf) return csrf;
  const clear = clearChallengeCookie();
  const fail = (message: string, status: number) => authError(message, status, [clear]);

  const pending = await readChallenge(req, env);
  const rpId = normalizeHost(url.hostname);
  if (!pending || pending.purpose !== "register" || pending.rpId !== rpId) {
    return fail("registration challenge expired; try again", 400);
  }
  if (!pending.inviteHash) {
    const session = await sessionFor(req, env);
    if (!session || session.caller.id !== pending.userId) return fail("sign in first", 401);
  }

  const body = await readJsonBody(req);
  if (body === "too_large") return fail("request body too large", 413);
  if (!body) return fail("invalid JSON body", 400);
  const response = body.response && typeof body.response === "object" && !Array.isArray(body.response)
    ? (body.response as Record<string, unknown>)
    : null;
  if (!response) return fail("missing passkey response", 400);

  const clientDataBytes = decodeBase64Url(response.clientDataJSON);
  const attestationBytes = decodeBase64Url(response.attestationObject);
  if (!clientDataBytes || !attestationBytes) return fail("malformed passkey response", 400);
  if (!parseClientData(clientDataBytes, "webauthn.create", pending.challenge, url.origin)) {
    return fail("passkey client data check failed", 400);
  }

  let attObj: unknown;
  try {
    const decoded = decodeCborItem(attestationBytes, 0);
    if (decoded.offset !== attestationBytes.length) return fail("malformed attestation object", 400);
    attObj = decoded.value;
  } catch {
    return fail("malformed attestation object", 400);
  }
  if (!(attObj instanceof Map)) return fail("malformed attestation object", 400);
  const authDataBytes = attObj.get("authData");
  if (!(authDataBytes instanceof Uint8Array)) return fail("missing authenticator data", 400);

  const parsed = await parseRegistrationAuthData(authDataBytes);
  if (!parsed) return fail("unsupported or invalid passkey", 400);
  if (!bytesEqual(parsed.rpIdHash, await sha256(rpId))) return fail("passkey host mismatch", 400);

  const credentialId = b64url(parsed.credentialId);
  if (typeof body.id === "string" && body.id && body.id !== credentialId) return fail("credential id mismatch", 400);
  if (typeof body.rawId === "string" && body.rawId && body.rawId !== credentialId) return fail("credential id mismatch", 400);

  const dup = await env.DB.prepare("SELECT 1 AS hit FROM web_passkeys WHERE credential_id = ?").bind(credentialId).first<{ hit: number }>();
  if (dup) return fail("this passkey is already registered", 409);

  const now = Date.now();
  if (pending.inviteHash) {
    // Atomic single-use redemption: concurrent replays fail here with 0 changed rows.
    const consumed = await env.DB.prepare(
      "UPDATE users SET invite_hash = NULL, invite_expires_at = NULL WHERE id = ?1 AND invite_hash = ?2 AND revoked_at IS NULL AND invite_expires_at > ?3",
    )
      .bind(pending.userId, pending.inviteHash, now)
      .run();
    if (!consumed.meta.changes) return fail("this invite is invalid, used or expired; ask for a new one", 403);
  } else {
    const active = await env.DB.prepare("SELECT 1 AS hit FROM users WHERE id = ?1 AND revoked_at IS NULL")
      .bind(pending.userId)
      .first<{ hit: number }>();
    if (!active) return fail("user revoked", 401);
  }

  const id = newId("pk");
  const name = cleanPasskeyName(body.name) || pending.name || "Passkey";
  try {
    await env.DB.prepare(
      `INSERT INTO web_passkeys (id, user_id, credential_id, public_key_jwk, alg, sign_count, name, rp_id, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
      .bind(id, pending.userId, credentialId, JSON.stringify(parsed.jwk), parsed.alg, parsed.signCount, name, rpId, now)
      .run();
  } catch {
    return fail("this passkey is already registered", 409);
  }

  const cookies = [clear];
  if (pending.inviteHash) {
    await endSession(req, env);
    cookies.push(await createSession(env, pending.userId, "passkey", id));
  }
  return authJson(
    {
      ok: true,
      passkey: { id, name, rp_id: rpId, created_at: now, last_used_at: null },
      ...(pending.inviteHash ? { redirect: "/" } : {}),
    },
    200,
    cookies,
  );
}

async function loginOptions(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return authError("method not allowed", 405);
  const csrf = sameOriginCheck(req, url);
  if (csrf) return csrf;
  const rpId = normalizeHost(url.hostname);
  const challenge = random(32);
  const pending: LoginChallenge = {
    purpose: "login",
    challenge,
    rpId,
    exp: Math.floor(Date.now() / 1000) + CHALLENGE_TTL_S,
  };
  const options = {
    challenge,
    rpId,
    timeout: CHALLENGE_TTL_S * 1000,
    userVerification: "preferred",
    allowCredentials: [],
  };
  return authJson(options, 200, [await writeChallengeCookie(env, pending)]);
}

async function loginVerify(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return authError("method not allowed", 405);
  const csrf = sameOriginCheck(req, url);
  if (csrf) return csrf;
  const clear = clearChallengeCookie();
  const fail = (message: string, status: number) => authError(message, status, [clear]);

  const pending = await readChallenge(req, env);
  const rpId = normalizeHost(url.hostname);
  if (!pending || pending.purpose !== "login" || pending.rpId !== rpId) {
    return fail("sign-in challenge expired; try again", 400);
  }

  const body = await readJsonBody(req);
  if (body === "too_large") return fail("request body too large", 413);
  if (!body) return fail("invalid JSON body", 400);
  const response = body.response && typeof body.response === "object" && !Array.isArray(body.response)
    ? (body.response as Record<string, unknown>)
    : null;
  if (!response) return fail("missing passkey response", 400);

  const idStr = typeof body.id === "string" && body.id ? body.id : null;
  const rawIdStr = typeof body.rawId === "string" && body.rawId ? body.rawId : null;
  const credentialId = rawIdStr ?? idStr;
  if (!credentialId || !decodeBase64Url(credentialId)) return fail("malformed credential id", 400);
  if (idStr && rawIdStr && idStr !== rawIdStr) return fail("credential id mismatch", 400);

  const clientDataBytes = decodeBase64Url(response.clientDataJSON);
  const authDataBytes = decodeBase64Url(response.authenticatorData);
  const signatureBytes = decodeBase64Url(response.signature);
  if (!clientDataBytes || !authDataBytes || !signatureBytes) return fail("malformed passkey response", 400);
  if (!parseClientData(clientDataBytes, "webauthn.get", pending.challenge, url.origin)) {
    return fail("passkey client data check failed", 400);
  }

  const parsed = parseAssertionAuthData(authDataBytes);
  if (!parsed) return fail("invalid authenticator data", 400);
  if (!bytesEqual(parsed.rpIdHash, await sha256(rpId))) return fail("passkey host mismatch", 400);

  const row = await env.DB.prepare(
    `SELECT p.id, p.user_id, p.public_key_jwk, p.alg, p.sign_count, u.name AS user_name
     FROM web_passkeys p
     JOIN users u ON u.id = p.user_id AND u.revoked_at IS NULL
     WHERE p.rp_id = ?1 AND p.credential_id = ?2`,
  )
    .bind(rpId, credentialId)
    .first<{ id: string; user_id: string; public_key_jwk: string; alg: number; sign_count: number; user_name: string }>();
  if (!row) return fail("passkey sign-in failed", 401);

  if (typeof response.userHandle === "string" && response.userHandle) {
    const handleBytes = decodeBase64Url(response.userHandle);
    if (!handleBytes) return fail("passkey sign-in failed", 401);
    let handleStr: string;
    try {
      handleStr = DEC.decode(handleBytes);
    } catch {
      return fail("passkey sign-in failed", 401);
    }
    if (!timingSafeEqual(handleStr, row.user_id)) return fail("passkey sign-in failed", 401);
  }

  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = concatBytes(authDataBytes, clientDataHash);

  let verified = false;
  try {
    const jwk = JSON.parse(row.public_key_jwk) as JsonWebKey;
    if (row.alg === ALG_ES256) {
      const p1363 = derToP1363(signatureBytes, 32);
      if (p1363) {
        const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, p1363, signedData);
      }
    } else if (row.alg === ALG_RS256) {
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signatureBytes, signedData);
    }
  } catch {
    verified = false;
  }
  if (!verified) return fail("passkey sign-in failed", 401);

  if ((row.sign_count > 0 || parsed.signCount > 0) && parsed.signCount <= row.sign_count) {
    return fail("passkey counter check failed", 403);
  }
  const now = Date.now();
  const updated = await env.DB.prepare(
    `UPDATE web_passkeys
     SET sign_count = ?1, last_used_at = ?2
     WHERE id = ?3 AND ((?1 = 0 AND sign_count = 0) OR ?1 > sign_count)`,
  )
    .bind(parsed.signCount, now, row.id)
    .run();
  if (!updated.meta.changes) return fail("passkey counter check failed", 403);

  await endSession(req, env);
  const sessionCookie = await createSession(env, row.user_id, "passkey", row.id);
  const redirect = safeNext(typeof body.next === "string" ? body.next : null) ?? "/";
  return authJson({ ok: true, user: { name: row.user_name }, redirect }, 200, [clear, sessionCookie]);
}

// ---------- public route handlers ----------

/**
 * Web-host passkey auth routes:
 * - `GET /invite/<inv_...>` (passkey onboarding page without consuming the invite)
 * - `GET /auth/passkey` (discoverable passkey sign-in page)
 * - `POST /auth/passkey/register/{options,verify}`
 * - `POST /auth/passkey/login/{options,verify}`
 * Returns `null` for any other path.
 */
export async function handlePasskeyAuth(req: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path.startsWith("/invite/")) return invitePage(req, env, url);
  if (path === "/auth/passkey") return passkeyLoginPage(req, url);
  if (path === "/auth/passkey/register/options") return registerOptions(req, env, url);
  if (path === "/auth/passkey/register/verify") return registerVerify(req, env, url);
  if (path === "/auth/passkey/login/options") return loginOptions(req, env, url);
  if (path === "/auth/passkey/login/verify") return loginVerify(req, env, url);
  return null;
}

/**
 * Authenticated passkey management API, strictly scoped to `u.id`:
 * - `GET /api/web/passkeys` -> caller's passkeys (`id, name, rp_id, created_at, last_used_at`)
 * - `DELETE /api/web/passkeys/:id` -> deletes caller's passkey and invalidates all its active sessions
 * Returns `null` for any other path.
 */
export async function handlePasskeyApi(req: Request, env: Env, u: Caller, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/web/passkeys") {
    if (req.method !== "GET") return error("method not allowed", 405);
    const rows = await env.DB.prepare(
      "SELECT id, name, rp_id, created_at, last_used_at FROM web_passkeys WHERE user_id = ?1 ORDER BY created_at ASC, rowid ASC",
    )
      .bind(u.id)
      .all<{ id: string; name: string; rp_id: string; created_at: number; last_used_at: number | null }>();
    return json({ passkeys: rows.results });
  }
  const m = path.match(/^\/api\/web\/passkeys\/([\w-]+)$/);
  if (m) {
    if (req.method !== "DELETE") return error("method not allowed", 405);
    const id = m[1];
    const [delKey] = await env.DB.batch([
      env.DB.prepare("DELETE FROM web_passkeys WHERE id = ?1 AND user_id = ?2").bind(id, u.id),
      env.DB.prepare("DELETE FROM web_sessions WHERE user_id = ?1 AND provider = 'passkey' AND identity = ?2").bind(u.id, id),
    ]);
    if (!delKey.meta.changes) return error("not found", 404);
    return json({ ok: true });
  }
  return null;
}
