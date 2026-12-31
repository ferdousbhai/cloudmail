-- User-scoped index for thread message and attachment lookups (avoids scanning all messages of a user).
CREATE INDEX IF NOT EXISTS messages_user_thread ON messages (user_id, thread_id, date);
