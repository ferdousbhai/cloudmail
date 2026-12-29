-- Web Push (RFC 8292 VAPID + RFC 8291 aes128gcm) configuration and per-user subscriptions.

-- One row: the Worker's lazily generated VAPID P-256 keypair (raw uncompressed 65-byte base64url public key and JWK private key).
CREATE TABLE web_push_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  vapid_public_key TEXT NOT NULL DEFAULT '',
  vapid_private_jwk TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO web_push_config (id) VALUES (1);

-- Per-user Web Push subscriptions (strictly scoped by user_id, capped per user in worker/src/webpush.ts).
CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, endpoint)
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);
