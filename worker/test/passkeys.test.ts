import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import {
  decodeCborItem,
  derToP1363,
  handlePasskeyApi,
  handlePasskeyAuth,
  hasPasskeysForHost,
} from "../src/passkeys";
import { b64url, createSession, handleAuth, sessionFor, sha256, signInConfig, signInPage, unb64url } from "../src/signin";
import { findUser, issueInvite, OWNER, revokeUser } from "../src/users";
import { addMailbox, d1, migrate, r2, request, watchers } from "./support";

const HOST = "mail.example.org";
const OTHER_HOST = "mail.example.net";
const OWNER_TOKEN = "owner-token";
const ME = "me@example.org";
const SARA = "sara@example.net";
const BOB = "bob@example.net";
const ENC = new TextEncoder();

let db: Database;
let env: Env;

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me" });
  env = {
    DB: d1(db),
    BUCKET: r2(),
    API_TOKEN: OWNER_TOKEN,
    WATCHERS: watchers(),
    WEB_HOST: `${HOST}, ${OTHER_HOST}`,
    EMAIL: { send: async () => ({ messageId: "x@example.org" }) },
  } as unknown as Env;
});

// ---------- minimal CBOR & ASN.1 DER encoders for real WebAuthn test fixtures ----------

function cborHead(major: number, n: number): Uint8Array {
  const m = major << 5;
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 0x100) return Uint8Array.of(m | 24, n);
  if (n < 0x10000) return Uint8Array.of(m | 25, n >> 8, n & 0xff);
  const out = new Uint8Array(5);
  out[0] = m | 26;
  new DataView(out.buffer).setUint32(1, n, false);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeCbor(v: unknown): Uint8Array {
  if (typeof v === "number") {
    return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  }
  if (v instanceof Uint8Array) return concat(cborHead(2, v.length), v);
  if (typeof v === "string") {
    const b = ENC.encode(v);
    return concat(cborHead(3, b.length), b);
  }
  if (Array.isArray(v)) return concat(cborHead(4, v.length), ...v.map(encodeCbor));
  if (v instanceof Map) {
    const entries: Uint8Array[] = [];
    for (const [k, val] of v) entries.push(encodeCbor(k), encodeCbor(val));
    return concat(cborHead(5, v.size), ...entries);
  }
  if (v && typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>);
    const entries: Uint8Array[] = [];
    for (const k of keys) entries.push(encodeCbor(k), encodeCbor((v as Record<string, unknown>)[k]));
    return concat(cborHead(5, keys.length), ...entries);
  }
  if (v === false) return Uint8Array.of(0xf4);
  if (v === true) return Uint8Array.of(0xf5);
  if (v === null) return Uint8Array.of(0xf6);
  throw new Error(`unsupported test cbor value: ${String(v)}`);
}

/** Encodes raw 64-byte IEEE P1363 ECDSA (r || s) into canonical ASN.1 DER. */
function p1363ToDer(sig: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let trimmed = bytes.subarray(i);
    if (trimmed[0] & 0x80) trimmed = concat(Uint8Array.of(0x00), trimmed);
    return concat(Uint8Array.of(0x02, trimmed.length), trimmed);
  };
  const r = encodeInt(sig.subarray(0, 32));
  const s = encodeInt(sig.subarray(32, 64));
  return concat(Uint8Array.of(0x30, r.length + s.length), r, s);
}

interface TestAuthenticator {
  alg: -7 | -257;
  credentialId: Uint8Array;
  credentialIdB64: string;
  keyPair: CryptoKeyPair;
  coseKey: Map<number, unknown>;
}

async function makeAuthenticator(alg: -7 | -257): Promise<TestAuthenticator> {
  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  if (alg === -7) {
    const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
    const coseKey = new Map<number, unknown>([
      [1, 2], // EC2
      [3, -7], // ES256
      [-1, 1], // P-256
      [-2, unb64url(jwk.x!)],
      [-3, unb64url(jwk.y!)],
    ]);
    return { alg, credentialId, credentialIdB64: b64url(credentialId), keyPair, coseKey };
  }
  const keyPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const coseKey = new Map<number, unknown>([
    [1, 3], // RSA
    [3, -257], // RS256
    [-1, unb64url(jwk.n!)],
    [-2, unb64url(jwk.e!)],
  ]);
  return { alg, credentialId, credentialIdB64: b64url(credentialId), keyPair, coseKey };
}

async function buildRegistrationResponse(
  auth: TestAuthenticator,
  {
    challenge,
    origin = `https://${HOST}`,
    rpId = HOST,
    flags = 0x45, // UP | UV | AT
    signCount = 0,
    type = "webauthn.create",
    crossOrigin,
    coseKey,
    extensions,
  }: {
    challenge: string;
    origin?: string;
    rpId?: string;
    flags?: number;
    signCount?: number;
    type?: string;
    crossOrigin?: boolean;
    coseKey?: Map<number, unknown>;
    extensions?: Map<string, unknown>;
  },
) {
  const clientDataObj: Record<string, unknown> = { type, challenge, origin };
  if (crossOrigin !== undefined) clientDataObj.crossOrigin = crossOrigin;
  const clientDataBytes = ENC.encode(JSON.stringify(clientDataObj));
  const rpIdHash = await sha256(rpId);
  const countBuf = new Uint8Array(4);
  new DataView(countBuf.buffer).setUint32(0, signCount, false);
  const aaguid = new Uint8Array(16);
  const idLen = Uint8Array.of((auth.credentialId.length >> 8) & 0xff, auth.credentialId.length & 0xff);
  const keyBytes = encodeCbor(coseKey ?? auth.coseKey);
  const extBytes = extensions ? encodeCbor(extensions) : new Uint8Array(0);
  const effectiveFlags = extensions ? flags | 0x80 : flags;
  const authData = concat(rpIdHash, Uint8Array.of(effectiveFlags), countBuf, aaguid, idLen, auth.credentialId, keyBytes, extBytes);
  const attestationObject = encodeCbor({ fmt: "none", attStmt: {}, authData });
  return {
    id: auth.credentialIdB64,
    rawId: auth.credentialIdB64,
    type: "public-key",
    response: {
      clientDataJSON: b64url(clientDataBytes),
      attestationObject: b64url(attestationObject),
    },
  };
}

async function buildAssertionResponse(
  auth: TestAuthenticator,
  {
    challenge,
    origin = `https://${HOST}`,
    rpId = HOST,
    flags = 0x05, // UP | UV
    signCount = 0,
    type = "webauthn.get",
    crossOrigin,
    userHandle,
    signingKey,
    rawSignature = false,
    extensions,
  }: {
    challenge: string;
    origin?: string;
    rpId?: string;
    flags?: number;
    signCount?: number;
    type?: string;
    crossOrigin?: boolean;
    userHandle?: string | null;
    signingKey?: CryptoKey;
    rawSignature?: boolean;
    extensions?: Map<string, unknown>;
  },
) {
  const clientDataObj: Record<string, unknown> = { type, challenge, origin };
  if (crossOrigin !== undefined) clientDataObj.crossOrigin = crossOrigin;
  const clientDataBytes = ENC.encode(JSON.stringify(clientDataObj));
  const rpIdHash = await sha256(rpId);
  const countBuf = new Uint8Array(4);
  new DataView(countBuf.buffer).setUint32(0, signCount, false);
  const extBytes = extensions ? encodeCbor(extensions) : new Uint8Array(0);
  const effectiveFlags = extensions ? flags | 0x80 : flags;
  const authData = concat(rpIdHash, Uint8Array.of(effectiveFlags), countBuf, extBytes);
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = concat(authData, clientDataHash);

  let sigBytes: Uint8Array;
  const key = signingKey ?? auth.keyPair.privateKey;
  if (auth.alg === -7) {
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(signedData)));
    sigBytes = rawSignature ? raw : p1363ToDer(raw);
  } else {
    sigBytes = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new Uint8Array(signedData)));
  }

  return {
    id: auth.credentialIdB64,
    rawId: auth.credentialIdB64,
    type: "public-key",
    response: {
      clientDataJSON: b64url(clientDataBytes),
      authenticatorData: b64url(authData),
      signature: b64url(sigBytes),
      userHandle: userHandle === undefined ? null : userHandle === null ? null : b64url(ENC.encode(userHandle)),
    },
  };
}

// ---------- request helpers ----------

function cookiesOf(res: Response): string[] {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]);
}

function cookieNamed(res: Response, name: string): string | null {
  const prefix = `${name}=`;
  return cookiesOf(res).find((c) => c.startsWith(prefix) && c.length > prefix.length) ?? null;
}

async function authReq(
  method: string,
  path: string,
  {
    host = HOST,
    cookies = [],
    body,
    headers = {},
  }: { host?: string; cookies?: string[]; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const url = new URL(`https://${host}${path}`);
  const req = new Request(url.toString(), {
    method,
    headers: {
      ...(cookies.length ? { cookie: cookies.join("; ") } : {}),
      ...(method === "POST" ? { "x-cloudmail": "web", "sec-fetch-site": "same-origin", "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await handlePasskeyAuth(req, env, url);
  if (!res) throw new Error(`handlePasskeyAuth returned null for ${method} ${path}`);
  return res;
}

async function apiReq(method: string, path: string, sessionCookie: string, host = HOST): Promise<Response> {
  const url = new URL(`https://${host}${path}`);
  const req = new Request(url.toString(), {
    method,
    headers: {
      cookie: sessionCookie,
      ...(method !== "GET" ? { "x-cloudmail": "web", "sec-fetch-site": "same-origin" } : {}),
    },
  });
  const session = await sessionFor(req, env);
  if (!session) return new Response(JSON.stringify({ error: "sign in first" }), { status: 401 });
  const res = await handlePasskeyApi(req, env, session.caller, url);
  if (!res) throw new Error(`handlePasskeyApi returned null for ${method} ${path}`);
  return res;
}

async function createUserWithInvite(name: string, mailbox: string): Promise<{ userId: string; code: string }> {
  const created = await request(env, OWNER_TOKEN, "POST", "/api/users", { name, mailboxes: [mailbox] });
  expect(created.status).toBe(200);
  const data = (await created.json()) as { invite: { code: string } };
  const user = (await findUser(env, name))!;
  return { userId: user.id, code: data.invite.code };
}

async function registerViaInvite(code: string, auth: TestAuthenticator, name = "MacBook", host = HOST) {
  const optRes = await authReq("POST", "/auth/passkey/register/options", { host, body: { invite: code, name } });
  expect(optRes.status).toBe(200);
  const opts = (await optRes.json()) as { challenge: string; rp: { id: string }; user: { id: string; name: string; displayName: string } };
  const chCookie = cookieNamed(optRes, "__Host-cloudmail-webauthn")!;
  expect(chCookie).toBeTruthy();

  const att = await buildRegistrationResponse(auth, { challenge: opts.challenge, origin: `https://${host}`, rpId: host });
  const verRes = await authReq("POST", "/auth/passkey/register/verify", {
    host,
    cookies: [chCookie],
    body: { ...att, name },
  });
  return { optRes, opts, chCookie, verRes, session: cookieNamed(verRes, "__Host-cloudmail-session") };
}

async function loginWithPasskey(
  auth: TestAuthenticator,
  {
    host = HOST,
    signCount = 0,
    userHandle,
    next,
    existingSession,
  }: { host?: string; signCount?: number; userHandle?: string | null; next?: string; existingSession?: string } = {},
) {
  const optRes = await authReq("POST", "/auth/passkey/login/options", { host, body: {} });
  expect(optRes.status).toBe(200);
  const opts = (await optRes.json()) as { challenge: string; rpId: string };
  const chCookie = cookieNamed(optRes, "__Host-cloudmail-webauthn")!;
  expect(chCookie).toBeTruthy();

  const assertion = await buildAssertionResponse(auth, {
    challenge: opts.challenge,
    origin: `https://${host}`,
    rpId: host,
    signCount,
    userHandle,
  });
  const cookies = existingSession ? [existingSession, chCookie] : [chCookie];
  const verRes = await authReq("POST", "/auth/passkey/login/verify", {
    host,
    cookies,
    body: { ...assertion, ...(next !== undefined ? { next } : {}) },
  });
  return { optRes, opts, chCookie, verRes, session: cookieNamed(verRes, "__Host-cloudmail-session") };
}

// ---------- 1. migration 0019 ----------

test("0019_passkeys.sql widens web_sessions CHECK preserving rows/index and creates web_passkeys", () => {
  const old = new Database(":memory:");
  migrate(old, { until: "0019" });
  old.run("INSERT INTO web_sessions (id, user_id, provider, identity, created_at, expires_at) VALUES ('s1', 'owner', 'cloudflare', 'cf-1', 100, 999999)");
  old.run("INSERT INTO web_sessions (id, user_id, provider, identity, created_at, expires_at) VALUES ('s2', 'u_1', 'google', 'a@b.example', 101, 999999)");

  migrate(old, { from: "0019" });

  // Existing sessions survive verbatim.
  expect(old.query("SELECT id, user_id, provider, identity FROM web_sessions ORDER BY id").all()).toEqual([
    { id: "s1", user_id: "owner", provider: "cloudflare", identity: "cf-1" },
    { id: "s2", user_id: "u_1", provider: "google", identity: "a@b.example" },
  ]);
  // 'passkey' provider is now accepted; unknown providers remain rejected.
  old.run("INSERT INTO web_sessions (id, user_id, provider, identity, created_at, expires_at) VALUES ('s3', 'u_1', 'passkey', 'pk_1', 102, 999999)");
  expect(() =>
    old.run("INSERT INTO web_sessions (id, user_id, provider, identity, created_at, expires_at) VALUES ('s4', 'u_1', 'bogus', 'x', 103, 999999)"),
  ).toThrow();

  // Required indexes exist.
  const indexes = new Set(
    old
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name),
  );
  expect(indexes.has("web_sessions_user")).toBe(true);
  expect(indexes.has("web_passkeys_user")).toBe(true);
  expect(indexes.has("web_passkeys_rp_cred")).toBe(true);
});

// ---------- 2. CBOR decoder & DER->P1363 unit tests ----------

test("CBOR decoder handles WebAuthn maps/negative ints and rejects malformed/hostile inputs", () => {
  const encoded = encodeCbor(
    new Map<unknown, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Uint8Array.of(1, 2, 3)],
      [-257, "rs256"],
      ["arr", [true, false, null]],
    ]),
  );
  const { value, offset } = decodeCborItem(encoded);
  expect(offset).toBe(encoded.length);
  const m = value as Map<unknown, unknown>;
  expect(m.get(1)).toBe(2);
  expect(m.get(3)).toBe(-7);
  expect(m.get(-1)).toBe(1);
  expect(Array.from(m.get(-2) as Uint8Array)).toEqual([1, 2, 3]);
  expect(m.get(-257)).toBe("rs256");
  expect(m.get("arr")).toEqual([true, false, null]);

  // Duplicate keys rejected.
  const dup = concat(Uint8Array.of(0xa2), encodeCbor(1), encodeCbor(2), encodeCbor(1), encodeCbor(3));
  expect(() => decodeCborItem(dup)).toThrow("duplicate cbor map key");
  // Truncated / gigantic claimed lengths rejected safely without OOM.
  expect(() => decodeCborItem(Uint8Array.of(0x5a, 0xff, 0xff, 0xff, 0xff))).toThrow();
  expect(() => decodeCborItem(Uint8Array.of(0xba, 0xff, 0xff, 0xff, 0xff))).toThrow();
  // Deep nesting rejected.
  const nested = new Uint8Array(25).fill(0x81);
  nested[24] = 0x00;
  expect(() => decodeCborItem(nested)).toThrow("cbor nesting too deep");
});

test("derToP1363 converts high-bit and short DER integers accurately and rejects malformed DER", () => {
  // High bit set on r (requires 0x00 sign pad -> 33 bytes in DER) and leading zero on s (31 bytes in DER).
  const raw = new Uint8Array(64);
  raw[0] = 0xab;
  raw.fill(0x11, 1, 32);
  raw[32] = 0x00;
  raw[33] = 0x05;
  raw.fill(0x22, 34, 64);
  const der = p1363ToDer(raw);
  expect(der[3]).toBe(33); // r encoded as 33 bytes (0x00 + 32B)
  const back = derToP1363(der, 32);
  expect(back).not.toBeNull();
  expect(Array.from(back!)).toEqual(Array.from(raw));

  // Reject trailing byte, negative integer, unnecessary 0x00 pad, all-zero integer, wrong tag.
  expect(derToP1363(concat(der, Uint8Array.of(0x00)))).toBeNull();
  expect(derToP1363(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01))).toBeNull(); // negative r
  expect(derToP1363(Uint8Array.of(0x30, 0x07, 0x02, 0x02, 0x00, 0x7f, 0x02, 0x01, 0x01))).toBeNull(); // redundant 0x00
  expect(derToP1363(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01))).toBeNull(); // r == 0
  expect(derToP1363(raw)).toBeNull(); // raw P1363 is not DER
});

// ---------- 3. ES256 invite onboarding, single-use replay, pages & login round-trip ----------

test("invited user registers an ES256 passkey without OAuth, invite is single-use, and DER login round-trips", async () => {
  expect(await hasPasskeysForHost(env, HOST)).toBe(false);
  const { userId, code } = await createUserWithInvite("sara", SARA);

  // GET /invite/<inv_...> renders nonce-CSP setup page without consuming the invite.
  const page1 = await authReq("GET", `/invite/${code}`);
  expect(page1.status).toBe(200);
  expect(page1.headers.get("cache-control")).toBe("no-store");
  expect(page1.headers.get("x-frame-options")).toBe("DENY");
  expect(page1.headers.get("x-content-type-options")).toBe("nosniff");
  expect(page1.headers.get("referrer-policy")).toBe("no-referrer");
  const html1 = await page1.text();
  const csp1 = page1.headers.get("content-security-policy")!;
  const nonce1 = csp1.match(/script-src 'nonce-([^']+)'/)![1];
  expect(csp1).toBe(
    `default-src 'none'; script-src 'nonce-${nonce1}'; style-src 'nonce-${nonce1}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
  );
  expect(html1).toContain("Create Passkey");
  expect(html1).toContain("sara");
  expect(html1).not.toMatch(/\sstyle=/i);
  expect(html1).not.toMatch(/\sonclick=/i);
  const script1 = html1.match(new RegExp(`<script nonce="${nonce1}">([\\s\\S]*?)</script>`))![1];
  expect(() => new Function(script1)).not.toThrow();
  // Reloading invite page before creation still succeeds (not consumed yet).
  expect((await authReq("GET", `/invite/${code}`)).status).toBe(200);

  // Race two challenge cookies for the same invite before redemption: only the first verify succeeds!
  const optA = await authReq("POST", "/auth/passkey/register/options", { body: { invite: code, name: "Sara MacBook" } });
  const optB = await authReq("POST", "/auth/passkey/register/options", { body: { invite: code, name: "Replay" } });
  expect(optA.status).toBe(200);
  expect(optB.status).toBe(200);
  expect(optA.headers.getSetCookie()[0]).toContain("__Host-cloudmail-webauthn=");
  expect(optA.headers.getSetCookie()[0]).toContain("Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax");
  const dataA = (await optA.json()) as { challenge: string; rp: { id: string }; user: { id: string; name: string; displayName: string }; pubKeyCredParams: { alg: number }[] };
  const dataB = (await optB.json()) as { challenge: string };
  expect(dataA.rp.id).toBe(HOST);
  expect(dataA.user.name).toBe(SARA);
  expect(dataA.user.displayName).toBe("sara");
  expect(dataA.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257]);

  const authA = await makeAuthenticator(-7);
  const authB = await makeAuthenticator(-7);
  // Include WebAuthn ED extensions on registration to verify CBOR trailing extension handling.
  const attA = await buildRegistrationResponse(authA, {
    challenge: dataA.challenge,
    extensions: new Map<string, unknown>([["credProps", { rk: true }]]),
  });
  const attB = await buildRegistrationResponse(authB, { challenge: dataB.challenge });

  const verA = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [cookieNamed(optA, "__Host-cloudmail-webauthn")!],
    body: { ...attA, name: "Sara MacBook" },
  });
  expect(verA.status).toBe(200);
  expect(verA.headers.getSetCookie().some((c) => c.startsWith("__Host-cloudmail-webauthn=;") && c.includes("Max-Age=0"))).toBe(true);
  const regSession = cookieNamed(verA, "__Host-cloudmail-session")!;
  expect(regSession).toBeTruthy();
  const verAData = (await verA.json()) as { ok: boolean; passkey: { id: string; name: string; rp_id: string }; redirect: string };
  expect(verAData).toMatchObject({ ok: true, passkey: { name: "Sara MacBook", rp_id: HOST }, redirect: "/" });

  // Second concurrent verify using the already-consumed invite MUST fail with 403 and store no key.
  const verB = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [cookieNamed(optB, "__Host-cloudmail-webauthn")!],
    body: attB,
  });
  expect(verB.status).toBe(403);
  expect(cookieNamed(verB, "__Host-cloudmail-session")).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM web_passkeys").get()).toEqual({ n: 1 });

  // Invite page and register/options now reject the consumed invite.
  const afterInvite = await authReq("GET", `/invite/${code}`);
  expect(afterInvite.status).toBe(403);
  expect(await afterInvite.text()).not.toContain("<script");
  expect((await authReq("POST", "/auth/passkey/register/options", { body: { invite: code } })).status).toBe(403);

  // Registration session works immediately on HOST, and is rejected on OTHER_HOST!
  const sessOnHost = await sessionFor(new Request(`https://${HOST}/api/web/session`, { headers: { cookie: regSession } }), env);
  expect(sessOnHost).toEqual({
    caller: { id: userId, name: "sara", admin: false, machine: null },
    provider: "passkey",
    identity: verAData.passkey.id,
  });
  expect(await sessionFor(new Request(`https://${OTHER_HOST}/api/web/session`, { headers: { cookie: regSession } }), env)).toBeNull();

  // Host detection is scoped by rp_id.
  expect(await hasPasskeysForHost(env, HOST)).toBe(true);
  expect(await hasPasskeysForHost(env, OTHER_HOST)).toBe(false);

  // GET /auth/passkey renders strict nonce-CSP login page with valid JS & safe next handling.
  const loginPage = await authReq("GET", `/auth/passkey?next=${encodeURIComponent("/oauth/authorize?client_id=c1")}`);
  expect(loginPage.status).toBe(200);
  expect(loginPage.headers.get("cache-control")).toBe("no-store");
  const loginHtml = await loginPage.text();
  const loginCsp = loginPage.headers.get("content-security-policy")!;
  const loginNonce = loginCsp.match(/script-src 'nonce-([^']+)'/)![1];
  expect(loginHtml).toContain('data-next="/oauth/authorize?client_id=c1"');
  const loginScript = loginHtml.match(new RegExp(`<script nonce="${loginNonce}">([\\s\\S]*?)</script>`))![1];
  expect(() => new Function(loginScript)).not.toThrow();
  // Unsafe next is stripped.
  const badNextPage = await authReq("GET", `/auth/passkey?next=${encodeURIComponent("https://evil.example/phish")}`);
  expect(await badNextPage.text()).toContain('data-next=""');

  // Full ES256 login round-trip with DER-encoded signature (synced passkey signCount 0 -> 0).
  const login1 = await loginWithPasskey(authA, {
    signCount: 0,
    userHandle: userId,
    next: "/oauth/authorize?client_id=c1",
    existingSession: regSession,
  });
  expect(login1.verRes.status).toBe(200);
  expect(await login1.verRes.json()).toEqual({ ok: true, user: { name: "sara" }, redirect: "/oauth/authorize?client_id=c1" });
  expect(login1.session).toBeTruthy();
  // Old session was ended on login; new session works.
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: regSession } }), env)).toBeNull();
  expect((await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: login1.session! } }), env))?.caller.id).toBe(userId);

  // Hardware-key style counter increment (0 -> 1 -> 2) with trailing CBOR extension succeeds and updates last_used_at.
  const optExt = await authReq("POST", "/auth/passkey/login/options", { body: {} });
  const { challenge: chExt } = (await optExt.json()) as { challenge: string };
  const extAssertion = await buildAssertionResponse(authA, {
    challenge: chExt,
    signCount: 1,
    extensions: new Map<string, unknown>([["appid", false]]),
  });
  const verExt = await authReq("POST", "/auth/passkey/login/verify", {
    cookies: [cookieNamed(optExt, "__Host-cloudmail-webauthn")!],
    body: { ...extAssertion, next: "https://evil.example" },
  });
  expect(verExt.status).toBe(200);
  expect(await verExt.json()).toEqual({ ok: true, user: { name: "sara" }, redirect: "/" });

  const login2 = await loginWithPasskey(authA, { signCount: 2 });
  expect(login2.verRes.status).toBe(200);
  const row = db.query("SELECT sign_count, last_used_at FROM web_passkeys WHERE id = ?").get(verAData.passkey.id) as {
    sign_count: number;
    last_used_at: number | null;
  };
  expect(row.sign_count).toBe(2);
  expect(row.last_used_at).toBeGreaterThan(0);
});

// ---------- 4. RS256 + adding 2nd passkey while logged in ----------

test("logged-in user (admin or member) registers RS256 and 2nd passkeys, and RS256 login round-trips", async () => {
  // Unauthenticated register/options without invite fails with 401.
  expect((await authReq("POST", "/auth/passkey/register/options", { body: { name: "No Auth" } })).status).toBe(401);

  // Admin registers an RS256 passkey via an invite link (e.g. `cloudmail machine add`), then adds a 2nd ES256 passkey while signed in.
  const invite = await issueInvite(env, OWNER, `https://${HOST}`);
  const rsaAuth = await makeAuthenticator(-257);
  const reg1 = await registerViaInvite(invite.code, rsaAuth, "YubiKey RSA");
  expect(reg1.verRes.status).toBe(200);
  expect(reg1.session).toBeTruthy();

  // While logged in with reg1.session, request register/options without invite -> excludeCredentials contains rsaAuth!
  const opt2 = await authReq("POST", "/auth/passkey/register/options", {
    cookies: [reg1.session!],
    body: { name: "Touch ID" },
  });
  expect(opt2.status).toBe(200);
  const data2 = (await opt2.json()) as { challenge: string; excludeCredentials: { id: string }[] };
  expect(data2.excludeCredentials.map((c) => c.id)).toEqual([rsaAuth.credentialIdB64]);

  const ecAuth = await makeAuthenticator(-7);
  const att2 = await buildRegistrationResponse(ecAuth, { challenge: data2.challenge });
  const ver2 = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [reg1.session!, cookieNamed(opt2, "__Host-cloudmail-webauthn")!],
    body: att2,
  });
  expect(ver2.status).toBe(200);
  const ver2Data = (await ver2.json()) as { passkey: { id: string; name: string } };
  expect(ver2Data.passkey.name).toBe("Touch ID");

  // Adding a 2nd passkey preserved the existing session.
  const listRes = await apiReq("GET", "/api/web/passkeys", reg1.session!);
  expect(listRes.status).toBe(200);
  const listBody = (await listRes.json()) as { passkeys: Record<string, unknown>[] };
  expect(listBody.passkeys).toHaveLength(2);
  expect(listBody.passkeys.map((p) => p.name)).toEqual(["YubiKey RSA", "Touch ID"]);
  // Never exposes raw public keys or credential_ids.
  for (const p of listBody.passkeys) {
    expect(Object.keys(p).sort()).toEqual(["created_at", "id", "last_used_at", "name", "rp_id"]);
  }

  // RS256 login round-trip succeeds!
  const rsaLogin = await loginWithPasskey(rsaAuth, { signCount: 10 });
  expect(rsaLogin.verRes.status).toBe(200);
  expect(await rsaLogin.verRes.json()).toEqual({ ok: true, user: { name: "owner" }, redirect: "/" });
  const sess = await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: rsaLogin.session! } }), env);
  expect(sess?.caller.id).toBe(OWNER);
  expect(sess?.provider).toBe("passkey");
});

// ---------- 5. Adversarial & WebAuthn security verification tests ----------

test("rejects wrong origin, wrong rpId, bad signature, missing UP/AT, counter rollback, CSRF, and bad cookies", async () => {
  const { userId, code } = await createUserWithInvite("sara", SARA);
  const auth = await makeAuthenticator(-7);
  const otherKey = await makeAuthenticator(-7);

  // CSRF: missing x-cloudmail, cross-site sec-fetch-site, or mismatched origin -> 403.
  for (const path of ["/auth/passkey/register/options", "/auth/passkey/register/verify", "/auth/passkey/login/options", "/auth/passkey/login/verify"]) {
    expect((await authReq("POST", path, { body: {}, headers: { "x-cloudmail": "" } })).status).toBe(403);
    expect((await authReq("POST", path, { body: {}, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await authReq("POST", path, { body: {}, headers: { origin: "https://evil.example" } })).status).toBe(403);
  }

  // Registration verification failures (none consume the invite!).
  const tryBadReg = async (opts: Partial<Parameters<typeof buildRegistrationResponse>[1]>) => {
    const o = await authReq("POST", "/auth/passkey/register/options", { body: { invite: code } });
    expect(o.status).toBe(200);
    const { challenge } = (await o.json()) as { challenge: string };
    const att = await buildRegistrationResponse(auth, { challenge, ...opts });
    return authReq("POST", "/auth/passkey/register/verify", {
      cookies: [cookieNamed(o, "__Host-cloudmail-webauthn")!],
      body: att,
    });
  };
  expect((await tryBadReg({ origin: "https://evil.example" })).status).toBe(400);
  expect((await tryBadReg({ origin: `http://${HOST}` })).status).toBe(400);
  expect((await tryBadReg({ rpId: "evil.example" })).status).toBe(400);
  expect((await tryBadReg({ challenge: "wrong-challenge" })).status).toBe(400);
  expect((await tryBadReg({ type: "webauthn.get" })).status).toBe(400);
  expect((await tryBadReg({ crossOrigin: true })).status).toBe(400);
  expect((await tryBadReg({ flags: 0x40 })).status).toBe(400); // UP missing
  expect((await tryBadReg({ flags: 0x05 })).status).toBe(400); // AT missing
  // Unsupported COSE alg (-8 EdDSA) rejected.
  expect((await tryBadReg({ coseKey: new Map<number, unknown>([[1, 1], [3, -8], [-1, 6], [-2, new Uint8Array(32)]]) })).status).toBe(400);

  // Legitimately register Sara's passkey with initial signCount = 5.
  const oGood = await authReq("POST", "/auth/passkey/register/options", { body: { invite: code, name: "Key" } });
  const { challenge: chGood } = (await oGood.json()) as { challenge: string };
  const attGood = await buildRegistrationResponse(auth, { challenge: chGood, signCount: 5 });
  const vGood = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [cookieNamed(oGood, "__Host-cloudmail-webauthn")!],
    body: attGood,
  });
  expect(vGood.status).toBe(200);
  const saraSession = cookieNamed(vGood, "__Host-cloudmail-session")!;

  // Duplicate credential_id cannot be registered again (409).
  const oDup = await authReq("POST", "/auth/passkey/register/options", { cookies: [saraSession], body: { name: "Dup" } });
  const { challenge: chDup } = (await oDup.json()) as { challenge: string };
  const vDup = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [saraSession, cookieNamed(oDup, "__Host-cloudmail-webauthn")!],
    body: await buildRegistrationResponse(auth, { challenge: chDup }),
  });
  expect(vDup.status).toBe(409);

  // Login verification failures.
  const tryBadLogin = async (opts: Partial<Parameters<typeof buildAssertionResponse>[1]>, cookieOverride?: string[]) => {
    const o = await authReq("POST", "/auth/passkey/login/options", { body: {} });
    const { challenge } = (await o.json()) as { challenge: string };
    const assertion = await buildAssertionResponse(auth, { challenge, signCount: 6, ...opts });
    return authReq("POST", "/auth/passkey/login/verify", {
      cookies: cookieOverride ?? [cookieNamed(o, "__Host-cloudmail-webauthn")!],
      body: assertion,
    });
  };
  expect((await tryBadLogin({ origin: "https://evil.example" })).status).toBe(400);
  expect((await tryBadLogin({ rpId: "evil.example" })).status).toBe(400);
  expect((await tryBadLogin({ challenge: "wrong-challenge" })).status).toBe(400);
  expect((await tryBadLogin({ type: "webauthn.create" })).status).toBe(400);
  expect((await tryBadLogin({ crossOrigin: true })).status).toBe(400);
  expect((await tryBadLogin({ flags: 0x00 })).status).toBe(400); // UP missing
  expect((await tryBadLogin({ flags: 0x45 })).status).toBe(400); // unexpected AT on assertion
  expect((await tryBadLogin({}, [])).status).toBe(400); // missing challenge cookie
  expect((await tryBadLogin({}, [`__Host-cloudmail-webauthn=${saraSession.split("=")[1]}`])).status).toBe(400); // session cookie rejected
  expect((await tryBadLogin({ signingKey: otherKey.keyPair.privateKey })).status).toBe(401); // wrong key signature
  expect((await tryBadLogin({ rawSignature: true })).status).toBe(401); // non-DER raw P1363 rejected
  expect((await tryBadLogin({ userHandle: "wrong-user-id" })).status).toBe(401); // mismatched userHandle

  // signCount rollback / replay checks (stored = 5): 5, 4, and 0 MUST all be rejected with 403!
  expect((await tryBadLogin({ signCount: 5 })).status).toBe(403);
  expect((await tryBadLogin({ signCount: 4 })).status).toBe(403);
  expect((await tryBadLogin({ signCount: 0 })).status).toBe(403);

  // Monotonic increment 5 -> 6 succeeds!
  const ok6 = await loginWithPasskey(auth, { signCount: 6, userHandle: userId });
  expect(ok6.verRes.status).toBe(200);
  // Now 6 is rejected as replay, 7 succeeds.
  expect((await loginWithPasskey(auth, { signCount: 6 })).verRes.status).toBe(403);
  expect((await loginWithPasskey(auth, { signCount: 7 })).verRes.status).toBe(200);

  // Spoofed X-Forwarded-Host / Proto never affect rpId or origin verification.
  const spoofOpt = await authReq("POST", "/auth/passkey/login/options", {
    body: {},
    headers: { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" },
  });
  expect(((await spoofOpt.json()) as { rpId: string }).rpId).toBe(HOST);

  // Wrong-purpose cookie (login challenge cookie used on register/verify) and tampered cookie rejected.
  const loginOpt = await authReq("POST", "/auth/passkey/login/options", { body: {} });
  const { challenge: loginCh } = (await loginOpt.json()) as { challenge: string };
  const loginCookie = cookieNamed(loginOpt, "__Host-cloudmail-webauthn")!;
  expect(
    (
      await authReq("POST", "/auth/passkey/register/verify", {
        cookies: [saraSession, loginCookie],
        body: await buildRegistrationResponse(otherKey, { challenge: loginCh }),
      })
    ).status,
  ).toBe(400);
  const macStart = loginCookie.lastIndexOf(".") + 1;
  const tamperedCookie = `${loginCookie.slice(0, macStart)}${loginCookie[macStart] === "A" ? "B" : "A"}${loginCookie.slice(macStart + 1)}`;
  expect(
    (
      await authReq("POST", "/auth/passkey/login/verify", {
        cookies: [tamperedCookie],
        body: await buildAssertionResponse(auth, { challenge: loginCh, signCount: 8 }),
      })
    ).status,
  ).toBe(400);

  // Logged-in registration verify requires active session matching challenge cookie.
  const optSess = await authReq("POST", "/auth/passkey/register/options", { cookies: [saraSession], body: { name: "Extra" } });
  const { challenge: chSess } = (await optSess.json()) as { challenge: string };
  expect(
    (
      await authReq("POST", "/auth/passkey/register/verify", {
        cookies: [cookieNamed(optSess, "__Host-cloudmail-webauthn")!], // no session cookie!
        body: await buildRegistrationResponse(otherKey, { challenge: chSess }),
      })
    ).status,
  ).toBe(401);

  // Expired invite is refused at GET /invite, register/options, and register/verify.
  const expInvite = await issueInvite(env, userId, `https://${HOST}`);
  const expOpt = await authReq("POST", "/auth/passkey/register/options", { body: { invite: expInvite.code } });
  expect(expOpt.status).toBe(200);
  const { challenge: expCh } = (await expOpt.json()) as { challenge: string };
  db.run("UPDATE users SET invite_expires_at = 1 WHERE id = ?", [userId]);
  expect((await authReq("GET", `/invite/${expInvite.code}`)).status).toBe(403);
  expect((await authReq("POST", "/auth/passkey/register/options", { body: { invite: expInvite.code } })).status).toBe(403);
  expect(
    (
      await authReq("POST", "/auth/passkey/register/verify", {
        cookies: [cookieNamed(expOpt, "__Host-cloudmail-webauthn")!],
        body: await buildRegistrationResponse(otherKey, { challenge: expCh }),
      })
    ).status,
  ).toBe(403);
});

// ---------- 6. Passkey deletion immediately invalidates active sessions & enforces user isolation ----------

test("deleting a passkey kills its sessions immediately and users cannot see or delete each other's passkeys", async () => {
  const sara = await createUserWithInvite("sara", SARA);
  const bob = await createUserWithInvite("bob", BOB);
  const saraKey1 = await makeAuthenticator(-7);
  const saraKey2 = await makeAuthenticator(-7);
  const bobKey = await makeAuthenticator(-7);

  const s1 = await registerViaInvite(sara.code, saraKey1, "Sara Phone");
  expect(s1.verRes.status).toBe(200);
  const s1Id = ((await s1.verRes.json()) as { passkey: { id: string } }).passkey.id;

  // Sara adds a 2nd passkey while logged in.
  const opt2 = await authReq("POST", "/auth/passkey/register/options", { cookies: [s1.session!], body: { name: "Sara Laptop" } });
  const { challenge: ch2 } = (await opt2.json()) as { challenge: string };
  const v2 = await authReq("POST", "/auth/passkey/register/verify", {
    cookies: [s1.session!, cookieNamed(opt2, "__Host-cloudmail-webauthn")!],
    body: await buildRegistrationResponse(saraKey2, { challenge: ch2 }),
  });
  expect(v2.status).toBe(200);
  const s2Id = ((await v2.json()) as { passkey: { id: string } }).passkey.id;
  const s2Login = await loginWithPasskey(saraKey2);
  expect(s2Login.verRes.status).toBe(200);

  const b1 = await registerViaInvite(bob.code, bobKey, "Bob Key");
  expect(b1.verRes.status).toBe(200);
  const b1Id = ((await b1.verRes.json()) as { passkey: { id: string } }).passkey.id;

  // Isolation: Sara only sees her 2 keys and cannot delete Bob's key (404).
  const saraList = (await (await apiReq("GET", "/api/web/passkeys", s1.session!)).json()) as { passkeys: { id: string }[] };
  expect(saraList.passkeys.map((p) => p.id)).toEqual([s1Id, s2Id]);
  expect((await apiReq("DELETE", `/api/web/passkeys/${b1Id}`, s1.session!)).status).toBe(404);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: b1.session! } }), env)).not.toBeNull();

  // Deleting Sara's 2nd passkey invalidates s2Login.session immediately, while s1.session stays active!
  expect((await apiReq("DELETE", `/api/web/passkeys/${s2Id}`, s1.session!)).status).toBe(200);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: s2Login.session! } }), env)).toBeNull();
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: s1.session! } }), env)).not.toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM web_sessions WHERE provider = 'passkey' AND identity = ?").get(s2Id)).toEqual({ n: 0 });
  // Logging in with the deleted passkey is now refused.
  expect((await loginWithPasskey(saraKey2)).verRes.status).toBe(401);

  // Deleting Sara's 1st passkey kills s1.session too.
  expect((await apiReq("DELETE", `/api/web/passkeys/${s1Id}`, s1.session!)).status).toBe(200);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: s1.session! } }), env)).toBeNull();
});

// ---------- 7. User revoke & purge kill passkeys and sessions ----------

test("revoking or purging a user kills their passkeys and sessions without affecting others", async () => {
  const sara = await createUserWithInvite("sara", SARA);
  const bob = await createUserWithInvite("bob", BOB);
  const saraAuth = await makeAuthenticator(-7);
  const bobAuth = await makeAuthenticator(-7);

  const sReg = await registerViaInvite(sara.code, saraAuth, "Sara Key");
  const bReg = await registerViaInvite(bob.code, bobAuth, "Bob Key");
  expect(sReg.verRes.status).toBe(200);
  expect(bReg.verRes.status).toBe(200);

  // Even if revoked_at is set directly in D1 without deleting rows, sessionFor, hasPasskeysForHost, and login refuse it.
  db.run("UPDATE users SET revoked_at = ? WHERE id = ?", [Date.now(), sara.userId]);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: sReg.session! } }), env)).toBeNull();
  expect((await loginWithPasskey(saraAuth)).verRes.status).toBe(401);
  db.run("UPDATE users SET revoked_at = NULL WHERE id = ?", [sara.userId]);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: sReg.session! } }), env)).not.toBeNull();

  // Revoking Sara (purge = false) wipes her sessions and passkeys; re-inviting Sara cannot resurrect her old key!
  await revokeUser(env, (await findUser(env, "sara"))!, false);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: sReg.session! } }), env)).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM web_passkeys WHERE user_id = ?").get(sara.userId)).toEqual({ n: 0 });
  await issueInvite(env, sara.userId, `https://${HOST}`);
  expect((await loginWithPasskey(saraAuth)).verRes.status).toBe(401);

  // Bob is completely unaffected.
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: bReg.session! } }), env)).not.toBeNull();
  expect(await hasPasskeysForHost(env, HOST)).toBe(true);

  // Purging Bob (purge = true) removes his passkeys, sessions, and user row; host now has no passkeys.
  await revokeUser(env, (await findUser(env, "bob"))!, true);
  expect(await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: bReg.session! } }), env)).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM web_passkeys WHERE user_id = ?").get(bob.userId)).toEqual({ n: 0 });
  expect(await hasPasskeysForHost(env, HOST)).toBe(false);
});

// ---------- 8. signInPage stays 100% <script>-free with Passkey link ----------

test("signInPage stays 100% <script>-free with strict CSP and links to /auth/passkey when passkeys exist", async () => {
  const config = await signInConfig(env);

  // No OAuth, hasPasskeys = true -> primary Passkey button, zero scripts, exact signInPolicy CSP.
  const onlyPk = signInPage(env, { config, cfAllowed: false, hasPasskeys: true });
  expect(onlyPk.status).toBe(401);
  const onlyHtml = await onlyPk.text();
  expect(onlyHtml).toContain('<a class="button" href="/auth/passkey">Sign in with Passkey</a>');
  expect(onlyHtml).not.toContain("<script");
  const csp = onlyPk.headers.get("content-security-policy")!;
  const nonce = csp.match(/'nonce-([^']+)'/)![1];
  expect(csp).toBe(`default-src 'none'; style-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);

  // Preserves safe next URL and ignores unsafe next URL.
  const withNext = signInPage(env, { config, cfAllowed: true, hasPasskeys: true, next: "/oauth/authorize?client_id=c1" });
  const nextHtml = await withNext.text();
  expect(nextHtml).toContain('href="/auth/passkey?next=%2Foauth%2Fauthorize%3Fclient_id%3Dc1"');
  expect(nextHtml).not.toContain("<script");

  const withBadNext = signInPage(env, { config, cfAllowed: true, hasPasskeys: true, next: "https://evil.example" });
  expect(await withBadNext.text()).toContain('href="/auth/passkey"');

  // With Cloudflare configured too, Passkey renders as secondary button, still zero scripts.
  const cfConfig = { ...config, cloudflare_client_id: "cf-1", admin_cloudflare_id: "admin-1" };
  const both = signInPage(env, { config: cfConfig, cfAllowed: true, hasPasskeys: true });
  const bothHtml = await both.text();
  expect(bothHtml).toContain('<a class="button" href="/auth/login?with=cloudflare">Sign in with Cloudflare</a>');
  expect(bothHtml).toContain('<a class="button other" href="/auth/passkey">Sign in with Passkey</a>');
  expect(bothHtml).not.toContain("<script");

  // /auth/login?next=... (used by MCP OAuth) automatically includes the Passkey button when host has a passkey!
  const sara = await createUserWithInvite("sara", SARA);
  const reg = await registerViaInvite(sara.code, await makeAuthenticator(-7));
  expect(reg.verRes.status).toBe(200);
  const authUrl = new URL(`https://${HOST}/auth/login?next=${encodeURIComponent("/oauth/authorize?client_id=mcp1")}`);
  const loginRes = (await handleAuth(new Request(authUrl.toString()), env, authUrl))!;
  const loginHtml = await loginRes.text();
  expect(loginHtml).toContain('href="/auth/passkey?next=%2Foauth%2Fauthorize%3Fclient_id%3Dmcp1"');
  expect(loginHtml).not.toContain("<script");

  // Creating a passkey session via createSession directly respects sessionFor host binding.
  const pkRow = db.query("SELECT id FROM web_passkeys LIMIT 1").get() as { id: string };
  const directCookie = (await createSession(env, sara.userId, "passkey", pkRow.id)).split(";")[0];
  expect((await sessionFor(new Request(`https://${HOST}/`, { headers: { cookie: directCookie } }), env))?.provider).toBe("passkey");
  expect(await sessionFor(new Request(`https://${OTHER_HOST}/`, { headers: { cookie: directCookie } }), env)).toBeNull();
});
