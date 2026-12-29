import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { handleEmail } from "../src/ingest";
import { setSenderStatus } from "../src/store";
import { createUser, OWNER, type Caller } from "../src/users";
import {
  b64urlDecode,
  b64urlEncode,
  encryptPushPayload,
  getVapidKeys,
  handlePushApi,
  notifyPush,
  validatePushEndpoint,
  vapidAuthHeader,
} from "../src/webpush";
import { addMailbox, d1, migrate, r2, watchers } from "./support";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

const ME = "me@example.org";
const SARA_EMAIL = "sara@example.org";
const OWNER_CALLER: Caller = { id: OWNER, name: OWNER, admin: true, machine: null };

let db: Database;
let env: Env;
let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  db = new Database(":memory:");
  migrate(db);
  addMailbox(db, ME, { name: "Me" });
  env = {
    DB: d1(db),
    BUCKET: r2(),
    WATCHERS: watchers(),
    API_TOKEN: "owner-token",
    WEB_HOST: "mail.example.org",
    EMAIL: { send: async () => ({ messageId: `sent-${crypto.randomUUID()}@example.org` }) },
  } as unknown as Env;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------- Independent RFC 8291 / RFC 8188 decryptor (raw HMAC-SHA-256, zero shared crypto code) ----------

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(len));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

async function hmacSha256(key: Uint8Array, msg: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", concat(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, concat(msg)));
}

/** Single-block RFC 5869 HKDF-SHA-256 (L <= 32) using raw HMAC primitives to independently cross-check Web Crypto HKDF. */
async function independentHkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const prk = await hmacSha256(salt, ikm);
  const t1 = await hmacSha256(prk, concat(info, new Uint8Array([0x01])));
  return concat(t1.subarray(0, length));
}

async function independentDecryptAes128Gcm(
  body: Uint8Array,
  uaKeyPair: CryptoKeyPair,
  authSecret: Uint8Array,
): Promise<{ plaintext: Uint8Array; salt: Uint8Array; rs: number; asPublic: Uint8Array }> {
  // Parse RFC 8188 §2.1 header: salt (16) || rs (4 BE) || idlen (1) || keyid (idlen)
  const salt = body.subarray(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(16, false);
  const idlen = body[20];
  expect(idlen).toBe(65);
  const asPublic = body.subarray(21, 21 + idlen);
  expect(asPublic[0]).toBe(0x04);
  const ciphertext = body.subarray(21 + idlen);

  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", uaKeyPair.publicKey));
  const asPubKey = await crypto.subtle.importKey("raw", concat(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asPubKey }, uaKeyPair.privateKey, 256));

  // RFC 8291 §3.3
  const keyInfo = concat(ENC.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await independentHkdf(authSecret, ecdhSecret, keyInfo, 32);

  // RFC 8291 §3.4 & RFC 8188 §2.2–2.3
  const cek = await independentHkdf(salt, ikm, ENC.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await independentHkdf(salt, ikm, ENC.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, concat(ciphertext)));

  // RFC 8188 §2: strip trailing 0x00 padding, then verify final record delimiter is 0x02.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  expect(padded[end]).toBe(0x02);
  return { plaintext: padded.subarray(0, end), salt, rs, asPublic };
}

async function generateReceiver() {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const p256dhRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const authRaw = crypto.getRandomValues(new Uint8Array(16));
  return {
    keyPair,
    p256dhRaw,
    authRaw,
    p256dh: b64urlEncode(p256dhRaw),
    auth: b64urlEncode(authRaw),
  };
}

async function verifyVapidHeader(authHeader: string, expectedOrigin: string, expectedSub: string, expectedPubKey: string) {
  const m = authHeader.match(/^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/);
  expect(m).not.toBeNull();
  const [, hdrB64, claimsB64, sigB64, pubB64] = m!;
  expect(pubB64).toBe(expectedPubKey);

  const header = JSON.parse(DEC.decode(b64urlDecode(hdrB64)!)) as { typ: string; alg: string };
  expect(header).toEqual({ typ: "JWT", alg: "ES256" });

  const claims = JSON.parse(DEC.decode(b64urlDecode(claimsB64)!)) as { aud: string; exp: number; sub: string };
  expect(claims.aud).toBe(expectedOrigin);
  expect(claims.sub).toBe(expectedSub);
  const nowSec = Math.floor(Date.now() / 1000);
  expect(claims.exp).toBeGreaterThan(nowSec);
  expect(claims.exp).toBeLessThanOrEqual(nowSec + 24 * 3600);

  const pubRaw = b64urlDecode(pubB64)!;
  expect(pubRaw.byteLength).toBe(65);
  expect(pubRaw[0]).toBe(0x04);
  const sigRaw = b64urlDecode(sigB64)!;
  expect(sigRaw.byteLength).toBe(64);

  const verifyKey = await crypto.subtle.importKey("raw", pubRaw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, sigRaw, ENC.encode(`${hdrB64}.${claimsB64}`));
  expect(valid).toBe(true);
  return { header, claims, verifyKey, signingInput: `${hdrB64}.${claimsB64}`, sigRaw };
}

async function pushApi(caller: Caller, method: string, path: string, body?: unknown, customEnv: Env = env) {
  const url = new URL(`https://cloudmail.test.workers.dev${path}`);
  const req = new Request(url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handlePushApi(req, customEnv, caller, url);
  if (!res) return null;
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
}

async function deliverEmail(
  to: string,
  fromHeader: string,
  subject: string,
  bodyText: string,
  opts: { env?: Env; ctx?: ExecutionContext; extraHeaders?: string; envelopeFrom?: string; messageId?: string; inReplyTo?: string } = {},
) {
  const envFrom = opts.envelopeFrom ?? (fromHeader.match(/<([^>]+)>/)?.[1] ?? fromHeader);
  const mid = opts.messageId ?? `<${crypto.randomUUID()}@sender.example>`;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: ${mid}`,
    opts.inReplyTo ? `In-Reply-To: ${opts.inReplyTo}` : "",
    opts.extraHeaders ?? "",
  ]
    .filter(Boolean)
    .join("\r\n");
  const raw = `${headers}\r\nContent-Type: multipart/alternative; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${bodyText}\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>${bodyText}</p>\r\n--b1--\r\n`;
  await handleEmail(
    { from: envFrom, to, raw: new Response(raw).body, forward: async () => {} } as unknown as ForwardableEmailMessage,
    opts.env ?? env,
    opts.ctx,
  );
  return mid;
}

// ---------- 1. RFC 8291 aes128gcm encryption & independent decryption ----------

test("RFC 8291 aes128gcm encrypts and independently decrypts round-trip with tamper detection", async () => {
  const receiver = await generateReceiver();
  const payloadObj = { thread_id: "t_abc12345", sender: "Alice Chen", subject: "Lunch tomorrow? 🍜" };
  const plaintext = ENC.encode(JSON.stringify(payloadObj));

  const encrypted1 = await encryptPushPayload(plaintext, receiver.p256dhRaw, receiver.authRaw);
  const encrypted2 = await encryptPushPayload(plaintext, receiver.p256dhRaw, receiver.authRaw);

  // Exact RFC 8188 single-record length: 86-byte header + plaintext + 1-byte 0x02 delimiter + 16-byte GCM tag.
  expect(encrypted1.byteLength).toBe(86 + plaintext.byteLength + 1 + 16);

  // Fresh random salt and ephemeral key on every encryption.
  expect(b64urlEncode(encrypted1.subarray(0, 16))).not.toBe(b64urlEncode(encrypted2.subarray(0, 16)));
  expect(b64urlEncode(encrypted1.subarray(21, 86))).not.toBe(b64urlEncode(encrypted2.subarray(21, 86)));

  const dec1 = await independentDecryptAes128Gcm(encrypted1, receiver.keyPair, receiver.authRaw);
  expect(dec1.rs).toBe(4096);
  expect(JSON.parse(DEC.decode(dec1.plaintext))).toEqual(payloadObj);

  const dec2 = await independentDecryptAes128Gcm(encrypted2, receiver.keyPair, receiver.authRaw);
  expect(JSON.parse(DEC.decode(dec2.plaintext))).toEqual(payloadObj);

  // Tampering with ciphertext, salt, ephemeral key, or auth secret must fail AES-GCM authentication.
  const flippedCipher = new Uint8Array(encrypted1);
  flippedCipher[flippedCipher.length - 1] ^= 0x01;
  await expect(independentDecryptAes128Gcm(flippedCipher, receiver.keyPair, receiver.authRaw)).rejects.toThrow();

  const flippedSalt = new Uint8Array(encrypted1);
  flippedSalt[0] ^= 0xff;
  await expect(independentDecryptAes128Gcm(flippedSalt, receiver.keyPair, receiver.authRaw)).rejects.toThrow();

  const wrongAuth = new Uint8Array(receiver.authRaw);
  wrongAuth[0] ^= 0x01;
  await expect(independentDecryptAes128Gcm(encrypted1, receiver.keyPair, wrongAuth)).rejects.toThrow();

  // Empty plaintext round-trips cleanly; oversized plaintext or invalid keys throw RangeError.
  const emptyEnc = await encryptPushPayload(new Uint8Array(0), receiver.p256dhRaw, receiver.authRaw);
  const emptyDec = await independentDecryptAes128Gcm(emptyEnc, receiver.keyPair, receiver.authRaw);
  expect(emptyDec.plaintext.byteLength).toBe(0);
  await expect(encryptPushPayload(new Uint8Array(4080), receiver.p256dhRaw, receiver.authRaw)).rejects.toThrow(RangeError);
  await expect(encryptPushPayload(plaintext, new Uint8Array(64), receiver.authRaw)).rejects.toThrow(RangeError);
  await expect(encryptPushPayload(plaintext, receiver.p256dhRaw, new Uint8Array(15))).rejects.toThrow(RangeError);
  await expect(encryptPushPayload(plaintext, receiver.p256dhRaw, receiver.authRaw, { recordSize: 17 })).rejects.toThrow(RangeError);
});

test("RFC 8291 Section 5 published test vector matches byte-for-byte", async () => {
  // Exact inputs and expected aes128gcm body from RFC 8291 §5 ("Example").
  const uaPublic = b64urlDecode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")!;
  const authSecret = b64urlDecode("BTBZMqHH6r4Tts7J_aSIgg")!;
  const asPublic = b64urlDecode("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")!;
  const asPrivate = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
  const salt = b64urlDecode("DGv6ra1nlYgDCS1FRnbzlw")!;
  const plaintext = ENC.encode("When I grow up, I want to be a watermelon");

  // Import the RFC 8291 §5 sender keypair from its uncompressed public coordinates + private scalar d.
  const asX = b64urlEncode(asPublic.subarray(1, 33));
  const asY = b64urlEncode(asPublic.subarray(33, 65));
  const localPrivateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: asX, y: asY, d: asPrivate, ext: true },
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const localPublicKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, true, []);

  const encrypted = await encryptPushPayload(plaintext, uaPublic, authSecret, {
    salt,
    localKeyPair: { privateKey: localPrivateKey, publicKey: localPublicKey },
    recordSize: 4096,
  });

  // Exact RFC 8291 §5 ciphertext (144 octets: 86-byte header + 58-byte encrypted record).
  const expectedB64 =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
  expect(encrypted.byteLength).toBe(144);
  expect(b64urlEncode(encrypted)).toBe(expectedB64);

  // Also independently decrypt the RFC 8291 §5 vector using the RFC's receiver private key.
  const uaPrivate = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
  const uaX = b64urlEncode(uaPublic.subarray(1, 33));
  const uaY = b64urlEncode(uaPublic.subarray(33, 65));
  const uaKeyPair: CryptoKeyPair = {
    privateKey: await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: uaX, y: uaY, d: uaPrivate, ext: true },
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    ),
    publicKey: await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, true, []),
  };
  const dec = await independentDecryptAes128Gcm(encrypted, uaKeyPair, authSecret);
  expect(DEC.decode(dec.plaintext)).toBe("When I grow up, I want to be a watermelon");
});

// ---------- 2. RFC 8292 VAPID lazy generation & ES256 JWT verification ----------

test("VAPID keypair is lazily generated once in D1 and signs verifiable RFC 8292 ES256 JWTs", async () => {
  // Before first call, web_push_config row exists with empty key strings.
  const before = db.query<{ vapid_public_key: string; vapid_private_jwk: string }, []>("SELECT vapid_public_key, vapid_private_jwk FROM web_push_config WHERE id = 1").get();
  expect(before).toEqual({ vapid_public_key: "", vapid_private_jwk: "" });

  // Concurrent GET /api/push/key requests settle on the exact same keypair.
  const [r1, r2, r3] = await Promise.all([
    pushApi(OWNER_CALLER, "GET", "/api/push/key"),
    pushApi(OWNER_CALLER, "GET", "/api/push/key"),
    pushApi(OWNER_CALLER, "GET", "/api/push/key"),
  ]);
  expect(r1?.status).toBe(200);
  expect(r1?.headers.get("cache-control")).toBe("private, no-store");
  expect(r1?.headers.get("x-content-type-options")).toBe("nosniff");
  const pubKey = r1?.body.public_key as string;
  expect(typeof pubKey).toBe("string");
  expect(r2?.body.public_key).toBe(pubKey);
  expect(r3?.body.public_key).toBe(pubKey);

  const pubRaw = b64urlDecode(pubKey)!;
  expect(pubRaw.byteLength).toBe(65);
  expect(pubRaw[0]).toBe(0x04);

  // Sign and cryptographically verify VAPID header with origin-only `aud`, valid `exp`, and `sub`.
  const keys = await getVapidKeys(env);
  const auth = await vapidAuthHeader("https://fcm.googleapis.com/fcm/send/secret-token?a=1", "mailto:noreply@mail.example.org", keys);
  const verified = await verifyVapidHeader(auth, "https://fcm.googleapis.com", "mailto:noreply@mail.example.org", pubKey);

  // Tampering with JWT claims must fail ECDSA verification.
  const tamperedClaims = b64urlEncode(ENC.encode(JSON.stringify({ ...verified.claims, aud: "https://evil.example" })));
  const [hdrPart] = verified.signingInput.split(".");
  const tamperedValid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    verified.verifyKey,
    verified.sigRaw,
    ENC.encode(`${hdrPart}.${tamperedClaims}`),
  );
  expect(tamperedValid).toBe(false);
});

// ---------- 3. Subscription CRUD, upsert, 20-sub cap & user_id isolation ----------

test("subscription CRUD is strictly user_id-scoped, upserts cleanly, and caps at 20 per user", async () => {
  const saraId = await createUser(env, "sara");
  const saraCaller: Caller = { id: saraId, name: "sara", admin: false, machine: null };

  const ownerRec1 = await generateReceiver();
  const ownerRec2 = await generateReceiver();
  const saraRec = await generateReceiver();

  const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared-device";

  // Owner subscribes.
  const sub1 = await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
    endpoint: sharedEndpoint,
    keys: { p256dh: ownerRec1.p256dh, auth: ownerRec1.auth },
    label: "  Desktop\tFirefox\n",
  });
  expect(sub1?.status).toBe(200);
  expect(sub1?.body.ok).toBe(true);
  const ownerSubId = sub1?.body.id as string;
  expect(ownerSubId.startsWith("ps_")).toBe(true);

  // Upserting the same (owner, endpoint) updates keys & label and preserves the subscription id.
  const sub1Upsert = await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
    endpoint: sharedEndpoint,
    keys: { p256dh: ownerRec2.p256dh, auth: ownerRec2.auth },
    label: "Updated Firefox",
  });
  expect(sub1Upsert?.status).toBe(200);
  expect(sub1Upsert?.body.id).toBe(ownerSubId);

  // Sara subscribes (even with the same endpoint URL — isolated per user_id).
  const saraSub = await pushApi(saraCaller, "POST", "/api/push/subscriptions", {
    endpoint: sharedEndpoint,
    keys: { p256dh: saraRec.p256dh, auth: saraRec.auth },
    label: "Sara Phone",
  });
  expect(saraSub?.status).toBe(200);
  const saraSubId = saraSub?.body.id as string;
  expect(saraSubId).not.toBe(ownerSubId);

  // GET lists only caller's subscriptions without leaking p256dh/auth secrets.
  const ownerList = await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions");
  expect(ownerList?.status).toBe(200);
  const ownerSubs = ownerList?.body.subscriptions as Record<string, unknown>[];
  expect(ownerSubs).toHaveLength(1);
  expect(Object.keys(ownerSubs[0]).sort()).toEqual(["created_at", "endpoint", "id", "label"]);
  expect(ownerSubs[0].id).toBe(ownerSubId);
  expect(ownerSubs[0].label).toBe("Updated Firefox");

  const saraList = await pushApi(saraCaller, "GET", "/api/push/subscriptions");
  expect(saraList?.body.subscriptions).toHaveLength(1);
  expect((saraList?.body.subscriptions as { id: string }[])[0].id).toBe(saraSubId);

  // Strict user_id isolation: Sara cannot delete Owner's subscription by ID.
  const crossDelete = await pushApi(saraCaller, "DELETE", `/api/push/subscriptions/${ownerSubId}`);
  expect(crossDelete?.status).toBe(404);

  // Sara deleting by endpoint removes ONLY Sara's row, never Owner's.
  const saraUnSub = await pushApi(saraCaller, "DELETE", "/api/push/subscriptions", { endpoint: sharedEndpoint });
  expect(saraUnSub?.status).toBe(200);
  expect(saraUnSub?.body).toEqual({ ok: true, deleted: true });
  expect((await pushApi(saraCaller, "GET", "/api/push/subscriptions"))?.body.subscriptions).toEqual([]);
  expect((await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions"))?.body.subscriptions).toHaveLength(1);

  // Deleting an already-absent endpoint by JSON body is idempotent and reports deleted: false.
  const saraUnSubAgain = await pushApi(saraCaller, "DELETE", "/api/push/subscriptions", { endpoint: sharedEndpoint });
  expect(saraUnSubAgain?.status).toBe(200);
  expect(saraUnSubAgain?.body).toEqual({ ok: true, deleted: false });

  // Deleting Owner's subscription by ID succeeds once, then 404.
  expect((await pushApi(OWNER_CALLER, "DELETE", `/api/push/subscriptions/${ownerSubId}`))?.status).toBe(200);
  expect((await pushApi(OWNER_CALLER, "DELETE", `/api/push/subscriptions/${ownerSubId}`))?.status).toBe(404);

  // Cap at 20 subscriptions per user: adding 24 keeps the newest 20 and evicts the oldest 4.
  await pushApi(saraCaller, "POST", "/api/push/subscriptions", {
    endpoint: "https://updates.push.services.mozilla.com/wpush/v2/sara-keep",
    keys: { p256dh: saraRec.p256dh, auth: saraRec.auth },
  });
  for (let i = 1; i <= 24; i++) {
    const res = await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
      endpoint: `https://updates.push.services.mozilla.com/wpush/v2/device-${i}`,
      keys: { p256dh: ownerRec1.p256dh, auth: ownerRec1.auth },
      label: `Device ${i}`,
    });
    expect(res?.status).toBe(200);
  }
  const capped = (await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions"))?.body.subscriptions as { endpoint: string }[];
  expect(capped).toHaveLength(20);
  expect(capped[0].endpoint).toBe("https://updates.push.services.mozilla.com/wpush/v2/device-24");
  expect(capped[19].endpoint).toBe("https://updates.push.services.mozilla.com/wpush/v2/device-5");
  // Sara's subscription was completely untouched by Owner's cap eviction.
  expect((await pushApi(saraCaller, "GET", "/api/push/subscriptions"))?.body.subscriptions).toHaveLength(1);

  // Non-push routes return null; disallowed methods return 405; malformed JSON bodies return 400.
  expect(await pushApi(OWNER_CALLER, "GET", "/api/threads")).toBeNull();
  expect((await pushApi(OWNER_CALLER, "POST", "/api/push/key"))?.status).toBe(405);
  expect((await pushApi(OWNER_CALLER, "PUT", "/api/push/subscriptions"))?.status).toBe(405);
  expect((await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions/ps_123"))?.status).toBe(405);

  const badJsonUrl = new URL("https://cloudmail.test.workers.dev/api/push/subscriptions");
  const badPost = await handlePushApi(new Request(badJsonUrl, { method: "POST", body: "{not-json" }), env, OWNER_CALLER, badJsonUrl);
  expect(badPost?.status).toBe(400);
  const badDel = await handlePushApi(new Request(badJsonUrl, { method: "DELETE", body: "{not-json" }), env, OWNER_CALLER, badJsonUrl);
  expect(badDel?.status).toBe(400);

  // Oversized POST/DELETE subscription bodies are rejected with 413 (via content-length header or actual body size).
  const bigBody = JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/x", label: "a".repeat(20_000) });
  const bigPost = await handlePushApi(new Request(badJsonUrl, { method: "POST", body: bigBody }), env, OWNER_CALLER, badJsonUrl);
  expect(bigPost?.status).toBe(413);
  const bigDel = await handlePushApi(new Request(badJsonUrl, { method: "DELETE", body: bigBody }), env, OWNER_CALLER, badJsonUrl);
  expect(bigDel?.status).toBe(413);
  const bigHeaderPost = await handlePushApi(
    new Request(badJsonUrl, { method: "POST", headers: { "content-length": "20000" }, body: "{}" }),
    env,
    OWNER_CALLER,
    badJsonUrl,
  );
  expect(bigHeaderPost?.status).toBe(413);
});

// ---------- 4. SSRF endpoint validation & malformed key rejection ----------

test("SSRF endpoints and malformed p256dh/auth keys are rejected with 400", async () => {
  const valid = await generateReceiver();

  const unsafeEndpoints = [
    "",
    "not-a-url",
    "http://fcm.googleapis.com/fcm/send/1",
    "ftp://fcm.googleapis.com/send/1",
    "javascript:alert(1)",
    "https://user:pass@fcm.googleapis.com/send/1",
    "https://fcm.googleapis.com/send/1\r\nX-Injected: 1",
    " https://fcm.googleapis.com/send/1",
    `https://fcm.googleapis.com/${"a".repeat(2040)}`,
    "https://localhost/push",
    "https://localhost:8443/push",
    "https://sub.localhost/push",
    "https://localhost./push",
    "https://127.0.0.1/push",
    "https://127.0.0.99/push",
    "https://127.1/push",
    "https://0x7f000001/push",
    "https://2130706433/push",
    "https://0.0.0.0/push",
    "https://10.0.0.1/push",
    "https://172.16.0.1/push",
    "https://172.31.255.255/push",
    "https://192.168.1.1/push",
    "https://169.254.169.254/latest/meta-data/",
    "https://8.8.8.8/push",
    "https://[::1]/push",
    "https://[::ffff:127.0.0.1]/push",
    "https://[fe80::1]/push",
    "https://[fc00::1]/push",
    "https://[2606:4700::1]/push",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/push",
    "https://printer.local./push",
    "https://router.home.arpa/push",
    "https://box.localdomain/push",
    "https://intranet/push",
  ];

  for (const endpoint of unsafeEndpoints) {
    expect(validatePushEndpoint(endpoint)).not.toBeNull();
    const res = await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
      endpoint,
      keys: { p256dh: valid.p256dh, auth: valid.auth },
    });
    expect(res?.status).toBe(400);
  }

  // Valid public HTTPS endpoints pass validation.
  for (const okEndpoint of [
    "https://fcm.googleapis.com/fcm/send/eXAmPlE_token-123",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/Q1234567890",
    "https://push.example.com:8443/sub/1",
  ]) {
    expect(validatePushEndpoint(okEndpoint)).toBeNull();
  }

  // Malformed keys payloads.
  const endpoint = "https://fcm.googleapis.com/fcm/send/valid-endpoint";
  const wrongPrefix65 = new Uint8Array(valid.p256dhRaw);
  wrongPrefix65[0] = 0x02;
  const offCurve65 = new Uint8Array(65);
  offCurve65[0] = 0x04; // (0, 0) is not on P-256

  const badBodies: unknown[] = [
    { endpoint },
    { endpoint, keys: "nope" },
    { endpoint, keys: { p256dh: "not!base64", auth: valid.auth } },
    { endpoint, keys: { p256dh: b64urlEncode(new Uint8Array(33).fill(0x02)), auth: valid.auth } },
    { endpoint, keys: { p256dh: b64urlEncode(new Uint8Array(64)), auth: valid.auth } },
    { endpoint, keys: { p256dh: b64urlEncode(wrongPrefix65), auth: valid.auth } },
    { endpoint, keys: { p256dh: b64urlEncode(offCurve65), auth: valid.auth } },
    { endpoint, keys: { p256dh: valid.p256dh, auth: b64urlEncode(new Uint8Array(15)) } },
    { endpoint, keys: { p256dh: valid.p256dh, auth: b64urlEncode(new Uint8Array(17)) } },
    { endpoint, keys: { p256dh: valid.p256dh, auth: "bad!!!" } },
    { endpoint, keys: { p256dh: valid.p256dh, auth: valid.auth }, label: 42 },
  ];

  for (const bad of badBodies) {
    const res = await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", bad);
    expect(res?.status).toBe(400);
  }
});

// ---------- 5. Ingest integration, privacy boundary, 404/410 auto-cleanup & ctx.waitUntil ----------

test("ingest pushes ONLY on Inbox mail (never Screener/Blocked/spoofed), omits body, and auto-deletes 404/410", async () => {
  const saraId = await createUser(env, "sara");
  addMailbox(db, SARA_EMAIL, { name: "Sara", user: saraId });
  const saraCaller: Caller = { id: saraId, name: "sara", admin: false, machine: null };

  const ownerRec = await generateReceiver();
  const saraRec = await generateReceiver();
  const ownerEndpoint = "https://fcm.googleapis.com/fcm/send/owner-sub-1";
  const saraEndpoint = "https://updates.push.services.mozilla.com/wpush/v2/sara-sub-1";

  const pubKey = (await pushApi(OWNER_CALLER, "GET", "/api/push/key"))?.body.public_key as string;
  await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
    endpoint: ownerEndpoint,
    keys: { p256dh: ownerRec.p256dh, auth: ownerRec.auth },
  });
  await pushApi(saraCaller, "POST", "/api/push/subscriptions", {
    endpoint: saraEndpoint,
    keys: { p256dh: saraRec.p256dh, auth: saraRec.auth },
  });

  const sent: { url: string; init: RequestInit; body: Uint8Array }[] = [];
  let nextStatus = 201;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array();
    sent.push({ url, init: init ?? {}, body: rawBody });
    return new Response(null, { status: nextStatus });
  }) as typeof fetch;

  // 1) First-time sender lands in Screener -> MUST NOT push.
  await deliverEmail(ME, "Stranger <stranger@example.net>", "Hello", "First-time body");
  expect(sent).toHaveLength(0);

  // 2) Blocked sender lands in Blocked -> MUST NOT push.
  await setSenderStatus(env, OWNER, "spammer@example.net", "Spammer", "blocked");
  await deliverEmail(ME, "Spammer <spammer@example.net>", "Buy now", "Spam body");
  expect(sent).toHaveLength(0);

  // 3) Forged/spoofable mail claiming an approved sender (DMARC fail -> Screener) -> MUST NOT push.
  await setSenderStatus(env, OWNER, "alice@example.net", "Alice Chen", "approved");
  await deliverEmail(ME, "Alice Chen <alice@example.net>", "Fake wire", "Spoofed body", {
    extraHeaders: "Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=example.net",
  });
  expect(sent).toHaveLength(0);

  // 4) Approved sender with verified mail lands in Inbox -> pushes ONLY to Owner with strict privacy boundary.
  const secretBody = "CONFIDENTIAL_BODY_TOKEN_DO_NOT_LEAK_88421";
  const mid1 = await deliverEmail(ME, "Alice Chen <alice@example.net>", "Quarterly plan", secretBody, {
    extraHeaders: "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.net",
  });
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe(ownerEndpoint);
  expect(sent[0].init.method).toBe("POST");
  expect(sent[0].init.redirect).toBe("manual");

  const headers = new Headers(sent[0].init.headers);
  expect(headers.get("content-encoding")).toBe("aes128gcm");
  expect(headers.get("ttl")).toBe("86400");
  await verifyVapidHeader(headers.get("authorization") ?? "", "https://fcm.googleapis.com", "mailto:noreply@mail.example.org", pubKey);

  // Decrypt actual wire body sent by ingest -> assert ONLY { thread_id, sender, subject } and NO body leak!
  const decrypted = await independentDecryptAes128Gcm(sent[0].body, ownerRec.keyPair, ownerRec.authRaw);
  const decodedText = DEC.decode(decrypted.plaintext);
  expect(decodedText).not.toContain(secretBody);
  const parsedPayload = JSON.parse(decodedText) as Record<string, unknown>;
  expect(Object.keys(parsedPayload).sort()).toEqual(["sender", "subject", "thread_id"]);
  expect(parsedPayload.sender).toBe("Alice Chen");
  expect(parsedPayload.subject).toBe("Quarterly plan");
  expect(typeof parsedPayload.thread_id).toBe("string");

  // 5) Reply to an archived thread brings it back to Inbox -> pushes!
  db.run("UPDATE threads SET folder = 'archive' WHERE id = ?", [parsedPayload.thread_id as string]);
  sent.length = 0;
  await deliverEmail(ME, "Alice Chen <alice@example.net>", "Re: Quarterly plan", "Following up", {
    inReplyTo: mid1,
    extraHeaders: "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.net",
  });
  expect(sent).toHaveLength(1);
  const replyDec = JSON.parse(DEC.decode((await independentDecryptAes128Gcm(sent[0].body, ownerRec.keyPair, ownerRec.authRaw)).plaintext));
  expect(replyDec.thread_id).toBe(parsedPayload.thread_id);

  // 6) Non-blocking ctx.waitUntil: handleEmail returns before a slow push service answers.
  sent.length = 0;
  let releasePush!: () => void;
  let pushStarted = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    pushStarted = true;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    sent.push({ url, init: init ?? {}, body: init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array() });
    await new Promise<void>((r) => {
      releasePush = r;
    });
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  await deliverEmail(ME, "Alice Chen <alice@example.net>", "Async test", "Body", { ctx });
  expect(pending).toHaveLength(1);
  // Let microtasks reach fetch inside the background promise.
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
  expect(pushStarted).toBe(true);
  releasePush();
  await Promise.all(pending);
  expect(sent).toHaveLength(1);

  // 7) HTTP 410 and 404 auto-delete expired subscriptions; 503 and network errors keep them and never throw.
  const ownerRec404 = await generateReceiver();
  const ownerRec503 = await generateReceiver();
  const ep404 = "https://fcm.googleapis.com/fcm/send/owner-sub-404";
  const ep503 = "https://fcm.googleapis.com/fcm/send/owner-sub-503";
  await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
    endpoint: ep404,
    keys: { p256dh: ownerRec404.p256dh, auth: ownerRec404.auth },
  });
  await pushApi(OWNER_CALLER, "POST", "/api/push/subscriptions", {
    endpoint: ep503,
    keys: { p256dh: ownerRec503.p256dh, auth: ownerRec503.auth },
  });

  // Fallback subject (`cloudmail.invalid`) when WEB_HOST / WEB_ACCESS are unset.
  const noWebHostEnv = { ...env, WEB_HOST: undefined, WEB_ACCESS: undefined } as unknown as Env;
  const subUrlsSeen: string[] = [];
  const mockFetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    subUrlsSeen.push(url);
    const h = new Headers(init?.headers);
    await verifyVapidHeader(h.get("authorization") ?? "", "https://fcm.googleapis.com", "mailto:noreply@cloudmail.invalid", pubKey);
    if (url === ownerEndpoint) return new Response(null, { status: 410 });
    if (url === ep404) return new Response(null, { status: 404 });
    return new Response("try later", { status: 503 });
  }) as typeof fetch;

  await notifyPush(
    noWebHostEnv,
    OWNER,
    {
      thread_id: "t_trunc",
      sender: "S".repeat(200),
      subject: "X".repeat(350),
      // Extra fields must never be serialized if cast onto payload.
      ...({ body: "SECRET", html: "<p>SECRET</p>" } as Record<string, unknown>),
    } as { thread_id: string; sender: string; subject: string },
    undefined,
    mockFetcher,
  );
  expect(subUrlsSeen.sort()).toEqual([ep404, ep503, ownerEndpoint].sort());

  // 410 and 404 subscriptions were auto-deleted; 503 subscription remains!
  const remaining = (await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions"))?.body.subscriptions as { endpoint: string }[];
  expect(remaining.map((s) => s.endpoint)).toEqual([ep503]);

  // Network throw never rejects notifyPush and keeps subscription intact, AND verifies truncation lengths.
  let capturedBody: Uint8Array | null = null;
  await notifyPush(
    env,
    OWNER,
    { thread_id: "t_trunc", sender: "S".repeat(200), subject: "X".repeat(350) },
    undefined,
    (async (_u: string | URL | Request, init?: RequestInit) => {
      capturedBody = new Uint8Array(init?.body as Uint8Array);
      throw new Error("simulated network down");
    }) as typeof fetch,
  );
  expect(capturedBody).not.toBeNull();
  const truncPayload = JSON.parse(DEC.decode((await independentDecryptAes128Gcm(capturedBody!, ownerRec503.keyPair, ownerRec503.authRaw)).plaintext));
  expect(truncPayload).toEqual({ thread_id: "t_trunc", sender: "S".repeat(120), subject: "X".repeat(200) });
  expect((await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions"))?.body.subscriptions).toHaveLength(1);

  // 3xx redirect from a push endpoint uses redirect: "manual" (never follows SSRF redirects and doesn't treat as ok/410).
  let redirectCalls = 0;
  let seenRedirectMode: RequestRedirect | undefined;
  await notifyPush(
    env,
    OWNER,
    { thread_id: "t_redir", sender: "Alice", subject: "Redirect guard" },
    undefined,
    (async (_u: string | URL | Request, init?: RequestInit) => {
      redirectCalls++;
      seenRedirectMode = init?.redirect;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    }) as typeof fetch,
  );
  expect(redirectCalls).toBe(1);
  expect(seenRedirectMode).toBe("manual");
  expect((await pushApi(OWNER_CALLER, "GET", "/api/push/subscriptions"))?.body.subscriptions).toHaveLength(1);

  // 8) Shared mailbox: sender approved by Owner but still Screened for Sara pushes ONLY to Owner.
  const sharedBox = "team@example.org";
  addMailbox(db, sharedBox, { name: "Team", user: OWNER });
  db.run("INSERT INTO mailbox_members (email, user_id, position, created_at) VALUES (?, ?, 1, 0)", [sharedBox, saraId]);
  await setSenderStatus(env, OWNER, "partner@example.net", "Partner", "approved");
  const sharedSent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    sharedSent.push(url);
    const h = new Headers(init?.headers);
    await verifyVapidHeader(h.get("authorization") ?? "", "https://fcm.googleapis.com", "mailto:noreply@access.example.org", pubKey);
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const webAccessEnv = { ...env, WEB_HOST: undefined, WEB_ACCESS: JSON.stringify({ host: "access.example.org" }) } as unknown as Env;
  await deliverEmail(sharedBox, "Partner <partner@example.net>", "Team update", "Shared body", { env: webAccessEnv });
  expect(sharedSent).toEqual([ep503]);

  // 9) Revoked user receives zero push notifications even if a subscription row exists.
  db.run("UPDATE users SET revoked_at = ? WHERE id = ?", [Date.now(), saraId]);
  let saraCalls = 0;
  await notifyPush(
    env,
    saraId,
    { thread_id: "t_revoked", sender: "Alice", subject: "Should not send" },
    undefined,
    (async () => {
      saraCalls++;
      return new Response(null, { status: 201 });
    }) as typeof fetch,
  );
  expect(saraCalls).toBe(0);
});
