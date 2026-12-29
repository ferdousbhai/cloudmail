-- Shared-mailbox collaboration: claim/assign state and internal teammate notes.
-- Keyed by canonical (mailbox_email, thread_key) so every active member's copy of a shared
-- conversation shares the same team state while personal mailboxes remain untouched.
CREATE TABLE shared_thread_state (
  mailbox_email TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  assignee_user_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (mailbox_email, thread_key)
);

CREATE TABLE shared_thread_notes (
  id TEXT PRIMARY KEY,
  mailbox_email TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX shared_thread_notes_thread ON shared_thread_notes (mailbox_email, thread_key, created_at);
