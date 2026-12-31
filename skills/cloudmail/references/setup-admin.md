# Cloudmail Setup, Admin & Markdown Mirror

## Connect and multi-machine

- **Invited user**: open `https://<web host>/invite/inv_…` in any browser to create a Passkey and sign into the Web PWA (no CLI, Cloudflare, or Google account needed), or connect the CLI/desktop app with `cloudmail connect '<invite link>' --json`, then `cloudmail status --json`. Links are single-use and valid 7 days (`unauthorized` = used/expired; ask admin for a new one). `--force` replaces an existing connection (confirm first).
- **Another machine (any user)**: run `cloudmail machine add --json` on a signed-in machine to get `data.invite.url`, then `cloudmail connect '<url>'` on the new machine (each machine gets its own token). Manage with `cloudmail machine list` / `cloudmail machine remove <id> --yes`. Admin without a signed-in machine can run `cloudmail setup` on the new machine (never `--force`, which rotates `API_TOKEN` and signs out the first machine).

## Set up (admin only)

Uses `npx cf` (discover other Cloudflare commands with `npx cf cli search "<task>"`, no domains/IDs in query):

1. Auth & plan: `npx cf auth whoami` (if logged out, user runs `npx cf auth login` in terminal, or set `CLOUDFLARE_API_TOKEN` per README "For agents and scripts"). Multiple accounts: `npx cf accounts list` + `--account <id>`. Sending requires `workers_paid` in `npx cf accounts subscriptions get | jq -r '.[].rate_plan.id'`.
2. Domains: `npx cf zones list --status active --per-page 100 | jq -r '.[].name'`. Ask which addresses to create and which skip the Screener (`:direct` for `support@`, `billing@`). Domains not yet on Cloudflare are added with existing DNS copied; their route returns `pending` with nameservers and registrar. Re-run setup after nameservers propagate.
3. Preview: `cloudmail setup you@a.com support@a.com:direct --dry-run --json` (optional `--forward-to old@inbox.com`). Silent while running; may take minutes for many domains.
4. Confirm every `blocked` route before `--yes`:
   - Existing MX elsewhere: `--yes` replaces MX and moves all domain mail here.
   - Existing routing rule on address: `--yes` takes it over from the old worker/forward.
   - MX lookup failed: retry preview before asking.
   Also confirm no other service sends as the domain without SPF/DKIM, since enabling sending adds a `p=reject` DMARC record.
5. Apply without `--dry-run` (plus `--yes` once confirmed). Verify `data.routes[].status` and `cloudmail status --json`. Re-running `setup` safely updates the Worker.

## Ongoing admin

- **Addresses & forwarding**: `cloudmail mailbox add sales@a.com --route`; catch-all unlimited addresses on a domain via `cloudmail mailbox add '*@a.com' --route` (exact mailboxes beat `*@domain` on both inbound and outbound; `--reply-notes` on `*@domain` applies as a fallback); `cloudmail settings set forward-to <addr>` (`""` disables; Cloudflare emails verification link); `cloudmail mailbox set <addr> --reply-notes "…"` (`-` reads stdin, `""` clears).
- **Invite user**: 1) `cloudmail user invite sam --mailbox sam@b.com` (create user/mailbox before routing so mail never hits admin; 7-day single-use credential); 2) `cloudmail mailbox add sam@b.com --user sam --route` (same `blocked` checks); 3) optional `cloudmail settings set forward-to sam@old.com --user sam`; 4) they open `https://<web host>/invite/inv_…` to create a Passkey in any browser, or run `cloudmail connect`. Re-invite with `cloudmail user invite sam` (keeps existing machines). Revoke with `cloudmail user revoke sam --yes [--purge]`. Send limits: `cloudmail user limit sam --per-hour N --per-day N` (`--reset` restores 50/hr, 300/day).
- **Shared mailbox**: `cloudmail mailbox share support@a.com sam` / `mailbox unshare` / `mailbox list --all --json`. Shared threads gain assignee claim, internal notes, and live drafting collision warnings in the Web PWA.
- **Mail import**: `cloudmail import <path>... [--dry-run] [--folder auto|archive|inbox] [--user <name>] [--include-spam] [--include-trash] [--no-labels] [--no-approve-sent]` streams `.mbox`/`.eml` files or directories with idempotent deduplication (preserving dates, threading, and `X-Gmail-Labels`). Web PWA users can also drag-and-drop Gmail Takeout `.zip`/`.tgz`/folder or `.mbox`/`.eml` files in the **Import** dialog.
- **Labels, stars & raw**: `rg -l '^starred: true' ~/Mail/Cloudmail/`, `rg -l '^labels:.*"<name>"' ~/Mail/Cloudmail/`, `cloudmail label list|create|rename|color|delete|apply|remove`, `cloudmail screener senders --json`, `cloudmail raw <mid>`.
- **Web client & MCP**: preview `cloudmail web enable mail.<domain> --dry-run --json`, then apply. Give the user `data.next` to create the Cloudflare OAuth client, then run `cloudmail web cloudflare --client-id <ID> --json`. Passkeys work out of the box with no extra OAuth setup; non-admin user web hosts omit Cloudflare admin sign-in automatically. Optional Google sign-in: user pipes secret on stdin to `cloudmail web google --client-id <ID>` (never pass secrets on the command line), then `cloudmail web allow <gmail> <user>`. Inspect with `cloudmail web status --json`. Once web is enabled, MCP URL is `https://<web host>/mcp` (`cloudmail mcp list --json` -> `data.url`; disconnect via `cloudmail mcp revoke <id> --yes`).

## File-first mirror & Markdown drafts

- `cloudmail sync [--dir ~/Mail/Cloudmail] [--folder all] [--limit 100] [--follow]` builds a 1-way read-only Markdown mirror under `~/Mail/Cloudmail/<folder>/<YYYY-MM-DD>-<slug>-<tid>.md` (mode `0700` dirs, `0600` files), writes `_status.json`, creates `~/Mail/Cloudmail/Drafts/`, and prunes stale thread files (never touching `Drafts/`). Once `~/Mail/Cloudmail/_status.json` exists, `cloudmail watch` also refreshes the mirror automatically as events arrive.
- Write local Markdown drafts in `~/Mail/Cloudmail/Drafts/*.md` with YAML frontmatter (`to:` required unless `reply_to:` is set; optional `cc:`, `bcc:`, `from:`, `subject:`, `reply_to:` thread ID, `reply_all:`, `no_quote:`, `attach:` with `~/` expansion) followed by the plain-text body after `---`.
- Preview with `cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run --json`; send only after explicit confirmation with `cloudmail send <draft.md> --yes` (removes `<draft.md>` only after confirmed Worker send unless `--keep` is set).
