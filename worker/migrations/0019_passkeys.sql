-- Passkeys (WebAuthn Level 2) for web sign-in: invited users and the admin can sign in without Google or Cloudflare
-- OAuth. SQLite can't alter a CHECK constraint in place, so web_sessions is rebuilt keeping existing rows and its index.
CREATE TABLE web_sessions_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  -- 'cloudflare', 'google', or 'passkey', and whom it named: Cloudflare user id, Google address, or web_passkeys.id.
  provider TEXT NOT NULL CHECK (provider IN ('cloudflare', 'google', 'passkey')),
  identity TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO web_sessions_new (id, user_id, provider, identity, created_at, expires_at)
  SELECT id, user_id, provider, identity, created_at, expires_at FROM web_sessions;
DROP TABLE web_sessions;
ALTER TABLE web_sessions_new RENAME TO web_sessions;
CREATE INDEX web_sessions_user ON web_sessions (user_id);

-- Registered WebAuthn credentials, scoped to a user and web host (rp_id).
CREATE TABLE web_passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key_jwk TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  rp_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX web_passkeys_user ON web_passkeys (user_id);
CREATE INDEX web_passkeys_rp_cred ON web_passkeys (rp_id, credential_id);
