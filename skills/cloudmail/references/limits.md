# Cloudmail Limits

- Custom Cloudflare domains only; not HEY (`hey`), Gmail (`gwscli`), or iCloud Mail (`icloud mail`).
- Sending requires Workers Paid; receiving does not.
- Send rate limit: 50/hr, 300/day per user (configurable via `user limit`). `rate_limited` (`unavailable`) sends nothing and reports retry time; do not retry before then.
- Max ~3.5 MiB attachments per message; outgoing bodies are plain text.
- `reply_notes` (at most 1 MiB per mailbox) are never auto-appended; include requested signatures/answers in the body yourself.
- `thread delete` and `draft delete` are permanent (no Trash).
- Folders are `screener`, `inbox`, `archive`, `blocked` (`sent`/`all` are views); labels/stars do not move threads.
- `watch` uses WebSocket push; pre-push workers poll every `--interval`s (default 30s, noted on stderr) until `cloudmail setup` updates them.
- `raw` works on received messages only.
- Shared mailbox membership is forward-only; shared mailboxes cannot be reassigned with `mailbox add --user`.
- Web client signs in admin (Cloudflare OAuth or Passkey) and invited users (Passkey via invite link, or optional `web allow` Google accounts; OAuth clients are created manually). Non-admin user web hosts omit Cloudflare sign-in. Web piles (Reply Later, Set Aside, snooze) have no CLI commands yet (threads appear in `inbox`).
- Other Linux install: clone `github.com/ferdousbhai/cloudmail` and run `./install.sh` (needs Rust; Node.js only for `setup`). Non-TTY installs skip interactive `cloudmail init`; run `cloudmail init --json` after.
