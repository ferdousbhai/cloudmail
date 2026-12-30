# Cloudmail

Self-hosted HEY-style email on Cloudflare: zero Resend, zero mail server, $0/mo to receive / ~$5/mo to send.

Unlimited custom-domain email (`*@domain.com`) with a DMARC-verified **Screener**, Web PWA, remote MCP server, CLI, and native desktop apps (GTK4 + WebKitGTK on Linux, SwiftUI + AppKit beta on Apple Silicon macOS), running in your own Cloudflare account.

**[Try the live Web PWA demo](https://cloudmail-demo.ferdousbhai.com)** (no sign-in: Screener, Inbox, Reply Later, Set Aside, Search, Compose)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ferdousbhai/cloudmail/tree/main/worker) Deploy to your Cloudflare account from a browser: sets up domains, Web PWA, and remote MCP with no terminal ([guide](docs/deploy.md)).

<sub>Not affiliated with [maillab/cloud-mail](https://github.com/maillab/cloud-mail) or [CloudMailin](https://www.cloudmailin.com). Want a hosted 1-click control plane with managed updates? Upvote [issue #15](https://github.com/ferdousbhai/cloudmail/issues/15).</sub>

<p align="center">
  <img src="docs/images/cloudmail-web-desktop.webp" alt="Cloudmail Web PWA on desktop: Screener, Inbox, Reply Later, Set Aside, labels, and an open thread with attachments" width="74%">
  <img src="docs/images/cloudmail-web-mobile.webp" alt="Cloudmail Web PWA on mobile: responsive Inbox with New for you, Previously seen, and Draft badge" width="21%">
</p>

<p align="center">
  <img src="docs/images/cloudmail-inbox.webp" alt="Cloudmail desktop app in Tokyo Night: sidebar, inbox threads, and an open receipt" width="49%">
  <img src="docs/images/cloudmail-screener.webp" alt="Cloudmail Screener: two new senders with Yes and No" width="49%">
</p>

## How it compares

| | **Cloudmail** | [maillab/cloud-mail](https://github.com/maillab/cloud-mail) | [cloudflare/agentic-inbox](https://github.com/cloudflare/agentic-inbox) | HEY / Google Workspace |
|---|---|---|---|---|
| **Cost** | $0/mo receive, ~$5/mo send (3,000/mo incl.) | $0/mo (free tier + Resend) or Workers Paid | Workers Paid + Workers AI | $99/yr (HEY) or $7+/user/mo (Workspace) |
| **Mail backend** | Native Cloudflare Email Routing + Email Sending (no Resend, no SMTP server) | Cloudflare Email Routing + Resend or Cloudflare Email | Native Cloudflare Email Routing + Email Sending | Hosted proprietary servers |
| **Screener + DMARC** | HEY-style Screener + DMARC/DKIM/SPF anti-spoofing | No | No | Screener (HEY only); spam filter (Workspace) |
| **Clients** | Web PWA, CLI (`cmail`), native Linux (GTK4) & macOS (SwiftUI), Omarchy widget | Webmail only | Webmail only | Web, mobile, Electron / IMAP |
| **AI & MCP** | Remote OAuth 2.1 MCP server + JSON CLI | REST API + Workers AI OTP extraction | Built-in Workers AI agent + Access-gated MCP | Workspace API / CLI (no HEY MCP) |
| **Multi-user & setup** | 1-click deploy or automated DNS CLI; per-user isolation + shared mailboxes | Manual dashboard setup; multi-admin RBAC | Deploy + manual Access/Routing setup; shared Access boundary | Hosted admin console; per-seat billing |

- **Screener with sender auth**: first-time senders wait for Yes/No; people you email are auto-approved; `:direct` addresses (`support@`) skip screening. Unverified mail (failing DMARC, or aligned DKIM/SPF when no DMARC policy exists) cannot ride on an approval or join existing threads ([docs/screening.md](docs/screening.md)).
- **Threads, piles, stars, labels**: folders are `screener`, `inbox`, `archive`, and `blocked` (`sent` is a view), with Gmail-style stars, colored labels, and Reply Later / Set Aside / snooze in the Web PWA. Replies without threading headers join by subject if under 7 days old and the sender is already in the thread (never for lists or automated mail).
- **Multi-domain, catch-all & multi-user**: one inbox across domains; add `*@domain.com` for unlimited addresses (replies send from the exact receiving address; exact mailboxes override catch-all). Admin can invite others (separate mail, Screener, and settings; no Cloudflare account needed) and share role mailboxes like `support@`.
- **Privacy**: remote images and tracking pixels stay blocked until requested; untrusted HTML renders in JS-disabled sandboxed views with strict CSP.

## Install

Requirements:
- **Admin**: a domain (DNS can be moved during setup) and a Cloudflare account (free plan receives; Workers Paid ~$5/mo sends, 3,000 emails/mo included). Desktop/CLI setup also needs Node.js/npm and an OS keyring (Secret Service on Linux, macOS Keychain on Apple Silicon macOS).
- **Invited user**: browser only (Web PWA / MCP), or the CLI/app + OS keyring to [connect](#share-it-with-someone).

### Browser only (any OS: Web PWA + Remote MCP)

Click [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ferdousbhai/cloudmail/tree/main/worker) to deploy the Worker into your Cloudflare account and finish domain/catch-all setup in a browser ([guide](docs/deploy.md)). No local binary required.

### macOS (Apple Silicon, macOS 15+, beta)

Installs `Cloudmail.app` (native SwiftUI/AppKit client), bundled `cloudmail` CLI (`cmail` alias), macOS Keychain support, and Worker source:

```sh
brew install --cask ferdousbhai/tap/cloudmail
```

<details>
<summary>Manual macOS tarball install (verified against SHA256SUMS, no Homebrew or sudo)</summary>

```sh
release=https://github.com/ferdousbhai/cloudmail/releases/latest/download
curl -fsSLO "$release/cloudmail-macos-arm64.tar.gz"
curl -fsSLO "$release/SHA256SUMS"
grep 'cloudmail-macos-arm64.tar.gz' SHA256SUMS | shasum -a 256 -c
mkdir -p ~/Applications ~/.local/bin
tar -xzf cloudmail-macos-arm64.tar.gz -C ~/Applications
ln -sfn ~/Applications/Cloudmail.app/Contents/Helpers/cloudmail ~/.local/bin/cloudmail
ln -sfn ~/Applications/Cloudmail.app/Contents/Helpers/cloudmail ~/.local/bin/cmail
```

</details>

### Omarchy / Arch Linux (x86_64 & aarch64)

```sh
sudo bash -c 'f=$(mktemp) && trap "rm -f $f" EXIT &&
  curl -fsSLo "$f" https://github.com/ferdousbhai/cloudmail/releases/download/v0.14.1/install.sh &&
  echo "6bb2c769370ad247faa1323bf65d55bb79cfe0cb2a07a06de8e26d6a15635837  $f" | sha256sum -c && bash "$f"'
```

Pins signing key `52130299581DAD685226900CA89CA1A6A1E74251`, adds the signed `[cloudmail]` / `[cloudmail-aarch64]` pacman repo, installs `cloudmail` + `npm`, and starts `cloudmail init` (`CLOUDMAIL_NO_INIT=1` skips it; `--pin-release` stays on this release; pass `--with-skill` or run `cloudmail skill install` for the [agent skill](skills/cloudmail/SKILL.md)). Updates arrive via `omarchy update` / `pacman -Syu`.

<details>
<summary>Manual pacman setup (Arch / Omarchy)</summary>

```sh
repo=cloudmail; [ "$(uname -m)" = aarch64 ] && repo=cloudmail-aarch64
release=https://github.com/ferdousbhai/cloudmail/releases/latest/download
curl -fsSLO "$release/$repo-signing-key.asc"
gpg --show-keys "$repo-signing-key.asc"       # must show 52130299581DAD685226900CA89CA1A6A1E74251
sudo pacman-key --add "$repo-signing-key.asc"
sudo pacman-key --lsign-key 52130299581DAD685226900CA89CA1A6A1E74251
printf '[%s]\nSigLevel = Required DatabaseRequired\nServer = %s\n' "$repo" "$release" \
  | sudo tee "/etc/pacman.d/$repo.conf"
echo "Include = /etc/pacman.d/$repo.conf" | sudo tee -a /etc/pacman.conf
sudo pacman -Syu cloudmail npm                # Omarchy: omarchy pkg add cloudmail npm
```

</details>

<details>
<summary>Other Linux (standalone CLI archive or Cargo)</summary>

Download a standalone Linux CLI release archive (`x86_64` / `aarch64`, linking only glibc and `libcurl.so.4`, with `SHA256SUMS`) from [Releases](https://github.com/ferdousbhai/cloudmail/releases/latest); keep the unpacked `worker/` directory for `cloudmail setup` (or pass `--worker-dir`). Or build via Cargo from a clone:

```sh
cargo install --locked --git https://github.com/ferdousbhai/cloudmail cloudmail
```

</details>

<details>
<summary>Build from source (Linux & macOS)</summary>

- **Linux**: Rust **1.89+** (CLI) / **1.95+** (desktop app), `libcurl`, Node.js, GTK 4.16+, and WebKitGTK 6.0 (Debian 13: `apt install libcurl4-openssl-dev libgtk-4-dev libwebkitgtk-6.0-dev`).
- **macOS (Apple Silicon, macOS 15+)**: Rust **1.89+**, Xcode Command Line Tools (`swift` 6.0+), and Node.js (for `cloudmail setup`). No `sudo` required.

```sh
git clone https://github.com/ferdousbhai/cloudmail && cd cloudmail
./install.sh                       # Linux: ~/.local/bin + GTK app; macOS: ~/Applications/Cloudmail.app + ~/.local/bin
# CLOUDMAIL_NO_GTK=1 ./install.sh  # CLI only (macOS: CLOUDMAIL_NO_APP=1)
```

</details>

## Get started

```sh
cloudmail init                     # interactive: paste an invite link, or enter your domains
cloudmail init --json              # piped: read-only status + next-step breadcrumbs
cloudmail init --connect '<url>'   # invited user
cloudmail init you@a.com --yes     # admin setup
```

### Setup (admin only)

Invited users skip setup and run `cloudmail connect <url>` ([Share it with someone](#share-it-with-someone)); `setup` refuses non-admins.

```sh
cloudmail setup you@a.com support@a.com:direct hello@b.com
```

`setup` authenticates via Cloudflare browser login, deploys Worker + D1 + R2, configures Email Routing and Email Sending, and stores the API token in your OS keyring (Secret Service on Linux, macOS Keychain via `Security.framework` on macOS).

- `:direct` skips the Screener (`support@`, `billing@`).
- Domains not yet on Cloudflare are added with existing DNS records copied; `setup` prints the two nameservers and resumes cleanly when re-run.
- Existing MX records (Google Workspace, Fastmail, etc.) trigger a confirmation before replacement; `--forward-to old@example.com` keeps copies going to your old inbox during migration (disable with `cloudmail settings set forward-to ""`).
- Sending adds SPF/DKIM and a `p=reject` DMARC record: configure SPF/DKIM for any other sender on that domain first.
- `--dry-run` previews every step; re-running `setup` safely upgrades the Worker.
- Add addresses later: `cloudmail mailbox add sales@a.com --route`, or enable unlimited catch-all addresses on a domain with `cloudmail mailbox add '*@a.com' --route` (also works in `setup`, supports `:direct` and `--reply-notes`; exact mailboxes always take precedence over `*@domain`).
- **Reply notes**: `cloudmail mailbox set support@a.com --reply-notes "Brief, warm. Sign off: Support."` (or `--reply-notes - < notes.txt`) attaches per-mailbox tone/signature/FAQ guidance returned by `thread read` for agents (never auto-appended).

**For agents and scripts** (non-interactive when piped):

```sh
CLOUDFLARE_API_TOKEN=… cloudmail setup you@yourdomain.com --yes [--account <id>]
```

Required `CLOUDFLARE_API_TOKEN` permissions (*My Profile › API Tokens*):
- **Account**: Workers Scripts, D1, Workers R2 Storage, Email Routing Addresses, Email Sending (Edit); Account Settings (Read).
- **Zone** (mail domains): Email Routing Rules, Zone Settings, DNS (Edit); Zone (Read). Add **Zone: Zone (Edit)** on all zones to onboard domains not yet on Cloudflare.

## Use it

```sh
cloudmail open [t_…|d_…]                      # desktop app, or jump to a thread/draft
cloudmail screener                            # list waiting senders; approve/block <email>; senders
cloudmail thread list --unread                # --folder inbox|archive|sent|blocked|screener|all
cloudmail thread read <id>                    # --mark-read, --markdown, --html
cloudmail reply <id> -m "Sounds good."        # --all, --attach, --dry-run
cloudmail forward <id> --to a@x.com -m "FYI"  # latest msg + files; --all for whole thread; --draft
cloudmail thread star <id>                    # also: unstar, archive, unarchive, markread, unread, delete
cloudmail label create Travel && cloudmail label apply Travel <id>
cloudmail compose --to a@x.com --subject Invoice -m "Attached." --attach invoice.pdf
cloudmail draft create --to a@x.com --subject Invoice -m "Attached."   # also: --reply-to <tid>
cloudmail draft list                          # show | edit | send | delete <did>
cloudmail search invoice --from jane@x.com --date last_30_days --attachment pdfs
cloudmail import ~/Takeout/Mail/*.mbox --dry-run    # preview & stream-import Gmail Takeout .mbox / .eml
cloudmail watch --folder all                  # real-time push over WebSocket (--thread, --exit-on-first, --timeout)
```

- **Search refinements**: `--from`, `--to`, `--subject`, `--exact`, `--any`, `--none`, `--date` (`last_7_days`, `last_30_days`, `last_90_days`, `<year>`, or `--since`/`--before` ms), `--in inbox|archive|sent`, `--attachment` (`any`, `images`, `pdfs`, `calendar_invites`, `documents`, `spreadsheets`, `presentations`, `media`, `zip_files`), `--starred`, `--label <name>`.
- **Push (`watch`)**: uses a per-user Hibernating Durable Object WebSocket (free tier, zero idle cost) with automatic reconnect and catch-up. Scope to one conversation and bound runtime with `--thread <tid> --since <ms> --exit-on-first --timeout 2h`. Older workers fall back to `--interval` polling (default 30s).
- **Mail import**: import Gmail Takeout archives (`.zip`, `.tgz`, unzipped `Takeout` folder) or `.mbox`/`.eml` files in the Web PWA **Import** dialog (2-step Gmail export link and drag-and-drop), or stream-import from the terminal with `cloudmail import <paths...> [--dry-run] [--folder auto|archive|inbox] [--user <name>]`. Preserves historical dates, threading, `X-Gmail-Labels` (Inbox/Sent/Starred/Unread + custom labels), and attachments with idempotent deduplication.
- **Drafts**: live on the Worker (`5` in the app; threads with pending reply drafts show *Draft* / `has_draft`). Open compose windows also keep a local crash-recovery copy (without attachments) until sent, saved, or discarded.
- **Desktop links & locale**: register `mailto:` via `xdg-mime default cloudmail.desktop x-scheme-handler/mailto`. `cloudmail open <id>` accepts `t_…` (marks read), `d_…`, `mailto:`, `cloudmail:screener`, and `cloudmail:drafts` (refuses anything else). Follows Omarchy's language and RTL settings live.

<details>
<summary>Desktop keyboard shortcuts (<code>?</code> or <code>F1</code> in the app; single keys are ignored while typing in search)</summary>

| Key | Does |
|---|---|
| `j / k` | Next / previous |
| `Enter / o` | Focus the message (scroll with arrows/space) |
| `e` | Archive |
| `i` | Move to Inbox |
| `#` | Delete |
| `u` | Toggle unread |
| `r` | Reply |
| `a` | Reply all |
| `f` | Forward |
| `F` | Forward the whole thread |
| `s` | Star or unstar |
| `l` | Labels: check, uncheck or make one |
| `c` | Compose |
| `y / n` | Screener: let in / block |
| `L` | Load remote images |
| `R` | Refresh |
| `1 2 3 4 5 6` | Screener · Inbox · Archive · Sent · Drafts · Starred |
| `/` | Search (is:starred and label:name narrow it) |
| `Esc` | Clear search |
| `Enter` | Drafts: open the draft, to change, send or discard it |
| `Ctrl+Enter` | Send (in compose) |
| `Esc` | Close the draft (in compose; asks first when there is something to lose) |
| `Ctrl+W` | Close this window (a draft asks first) |
| `Ctrl+Q` | Quit (every draft asks first) |
| `? / F1` | These shortcuts (while typing: F1, and Ctrl+? in compose) |

Archive, Inbox move, and Delete offer a brief Undo toast. Forwarding opens a draft with quoted text and attachments (auto-deleted if closed untouched).

</details>

## Web client

Browser/mobile PWA served directly from your Worker on your own hostname, with built-in passkeys (WebAuthn Level 2) and OIDC sign-in (Cloudflare for you, optional Google for invited users). [Try the live demo](https://cloudmail-demo.ferdousbhai.com).

```sh
cloudmail web enable mail.yourdomain.com [--dry-run]     # supports multiple hosts; first is primary
cloudmail web cloudflare --client-id <ID>                # admin sign-in via Cloudflare OAuth
cloudmail web google --client-id <ID> < secret.txt       # optional: invited users via Google (--remove disables)
cloudmail web allow sam@gmail.com sam                    # map Google email -> Cloudmail user
cloudmail web status
```

- **Cloudflare OAuth client** (create once under *Manage Account › OAuth clients*): response types *Code* + *ID Token*, grant *Authorization Code*, token auth *None (PKCE)*, redirect URL `https://mail.yourdomain.com/auth/callback` (one per admin host; extra hosts on an invited user's domain omit Cloudflare admin sign-in and show Passkey/Google sign-in only), scope *User Details Read*. `web cloudflare` pins sign-in to your Cloudflare `/user` ID.
- **Google OAuth client**: *Web application* with redirect URI `https://mail.yourdomain.com/auth/callback`; `web google` stores the secret as Worker secret `GOOGLE_CLIENT_SECRET` via stdin.
- **Headless token permissions**: also add **Zone: Workers Routes (Edit)**, **User: User Details (Read)**, and (to remove legacy Cloudflare Access apps) **Account: Access: Apps and Policies (Edit)**.
- **Features**: Screener, Inbox (*New for you* / *Previously seen*), **Reply Later**, **Set Aside**, **snooze**, Gmail-style search (`from:`, `has:attachment`, `older_than:7d`, `is:starred`, `label:`), stars (`*`), colored labels (`t`), forward (`f`/`F`), 10-second server-side **Undo Send**, **passkey** onboarding & sign-in, opt-in **Web Push** notifications for Inbox mail (sender & subject only), **contacts autocomplete**, **`.ics` calendar invite** cards with Accept/Maybe/Decline RSVP, **shared-mailbox collaboration** (assignee claim, internal notes, live drafting collision warning; hidden on personal inboxes), client-side streaming **Gmail Takeout `.zip`/`.tgz`/folder & `.mbox`/`.eml` mail import**, sanitized sandboxed HTML frames with strict CSP, WebSocket push, and installable PWA with instant in-tab + bounded per-account IndexedDB stale-while-revalidate caching (wiped on sign-out via `Clear-Site-Data`, session expiry, or account switch; `/api/*` stays `private, no-store`). Note: `s`/`l` map to Set Aside / Reply Later in web, and star / labels in desktop.

## Bar widget

[Omarchy](https://omarchy.org) bar widget: shows unread count, highlights when unread mail or a Screener sender awaits, and drops a card listing up to 6 newest unread senders/subjects (plain text only, no message bodies, no mutations) plus *Open Screener* when needed.

<p align="center">
  <img src="preview.png" alt="Cloudmail in the bar, a letter and the number 3, and the card under it: 3 unread, 1 sender waiting, then three threads as sender and subject, and the button Open Screener" width="400">
</p>

```sh
omarchy plugin add https://github.com/ferdousbhai/cloudmail.git --enable
omarchy plugin update ferdousbhai.cloudmail
omarchy plugin remove ferdousbhai.cloudmail
```

If an updated widget keeps showing the old code ([omacom/omarchy#21053](https://github.com/omacom/omarchy/issues/21053)), run `omarchy restart shell` once.

Requires the `cloudmail` package ([Install](#install)); without it, the card shows an *Install Cloudmail…* button pointing to `#install`. The widget makes no network calls itself: it runs `cloudmail bar --json` at startup, every fifteen minutes, and when you open the card.

## Share it with someone

Invite others whose domains live in your Cloudflare account (or share a mailbox like `support@`) without giving them Cloudflare access:

```sh
cloudmail user invite sam --mailbox sam@theirdomain.com          # 1) create user + 7-day single-use invite link
cloudmail mailbox add sam@theirdomain.com --user sam --route     # 2) route address (invite first so mail never hits yours)
cloudmail settings set forward-to sam@oldinbox.com --user sam    # optional migration copy
```

For browser-only access (no CLI, Cloudflare, or Google account needed), have them open `https://<your web host>/invite/inv_…` to create a **Passkey** and sign straight into the Web PWA (where **Import** can also bring over their Gmail Takeout mail). For the CLI or desktop app, they [install Cloudmail](#install) and run:

```sh
cloudmail connect 'https://cloudmail.<you>.workers.dev/invite/inv_…'
```

- **Multi-machine**: `cloudmail machine add` (from any signed-in machine) generates a one-time link for another device with its own token; `machine list` / `machine remove <id>` manage devices. Admin can also run `cloudmail setup` on a new machine without `--force`.
- **Admin controls**: `user list`, `user invite <name>` (re-issue link without signing out existing devices), `user revoke <name> [--purge]`, and **People** in the desktop sidebar (routing still uses CLI). Note: the Cloudflare account admin can read all users' data in D1/R2.
- **Send limits**: default 50/hour and 300/day per user (including `owner`). Adjust with `cloudmail user limit <name> --per-hour N --per-day N` (`0` blocks sending; `--reset` restores defaults).
- **Shared mailboxes**: `cloudmail mailbox share support@a.com sam` gives each member their own copy/Screener/labels/read state from that point forward and syncs replies sent from it across members (`mailbox unshare`, `mailbox list --all`).

## For AI agents

When piped, every command emits one JSON envelope `{ok, data, summary, breadcrumbs, meta}` on stdout, never prompts, and exits `0` or `1` with `{ok:false, error:{code, kind, message, hint}}` on stderr (`kind`: `usage`, `auth`, `not_found`, `unavailable`, `other`).

```sh
cloudmail skill install       # installs SKILL.md for Claude Code, Codex, and ~/.agents/skills
cloudmail agent-guide         # concepts, output format, errors, workflows
cloudmail help output         # topics: output, exit-codes, environment
cloudmail commands --json     # machine-readable schema of all commands, flags, examples
```

Skill copies installed with `cloudmail skill install` (or `install.sh --with-skill`) auto-refresh on CLI upgrades; custom copies and pre-opt-in copies are left untouched until you opt in with `cloudmail skill install`.

### From claude.ai and other apps (MCP)

Set up the [web client](#web-client), then add a custom connector in claude.ai (*Settings › Connectors › Add custom connector*) with URL `https://<your web host>/mcp` (leave advanced settings empty; dynamic client registration + OAuth 2.1 handle auth). Connectors sync to Claude mobile apps and work for any `web allow` user.

MCP tools support listing, searching, reading (with `reply_notes`), organizing (read/archive/star/label/piles/screen), drafting, and sending (under send limits). They never delete mail (only discarded drafts), do not read/upload attachments, and expose no admin endpoints. Manage connections with `cloudmail mcp list` and `cloudmail mcp revoke <id>`. Non-OAuth clients can pass a machine token via `Authorization: Bearer …`.

## Architecture

```text
sender ─SMTP─▶ Email Routing ─▶ Worker email() ─▶ D1 (threads, FTS) + R2 (raw .eml, attachments)
CLI / desktop app / browser ─HTTPS─▶ Worker /api/*  ─▶ Email Service (outbound)
```

| Path | Role |
|---|---|
| `worker/` | Cloudflare Worker (TypeScript): inbound mail, Screener, JSON API, web PWA, OAuth 2.1 + MCP |
| `crates/cloudmail` | `cloudmail` CLI (alias `cmail`) |
| `crates/cloudmail-gtk` | Linux GTK4 + WebKitGTK desktop app (`cloudmail open`), follows Omarchy theme and language |
| `packages/mac` | Native Apple Silicon macOS SwiftUI + AppKit app (`Cloudmail.app`), zero third-party Swift deps |
| `crates/cloudmail-api` | Shared Rust API client, Linux Secret Service / macOS Keychain FFI, WebSocket push |
| `docs/API.md` | HTTP API, Web client, and MCP wire reference |

## Limitations

- **Custom domains only**: not for HEY ([`hey`](https://github.com/basecamp/hey-cli)), Gmail ([`gwscli`](https://developers.google.com/workspace/guides/workspace-cli)), or iCloud Mail ([`icloud`](https://github.com/ferdousbhai/icloud-for-omarchy)).
- **Linux & Apple Silicon macOS**: desktop apps and CLI target Omarchy/Linux (`x86_64` & `aarch64`, Secret Service keyring) and Apple Silicon macOS 15+ (`arm64`, macOS Keychain); no Windows build yet.
- **No native mobile app**: use the installable [web client](#web-client), Claude's [MCP connector](#from-claudeai-and-other-apps-mcp), or `--forward-to`.
- **Cloudflare plan & beta caps**: sending requires Workers Paid (~$5/mo, 3,000 emails/mo included, then $0.35/1,000); Email Sending caps encoded messages at 5 MiB (~3.5 MiB attachments) and 50 recipients. Receiving and `watch` push fit the free plan.
- **Small-group model**: one admin + invited users + shared mailboxes (forward-only on join); no org roles or groups.

## Security notes

- **Credentials**: bearer tokens live only in the OS keyring (Secret Service on Linux; macOS Keychain via `Security.framework` C FFI on macOS, never passed in process argv and never falling back to plaintext files). All machine tokens, invites, web sessions, and MCP OAuth codes/tokens are stored on the Worker as SHA-256 hashes (only the first admin machine uses the `API_TOKEN` secret).
- **Untrusted HTML**: desktop WebKit views (WebKitGTK on Linux, JS-disabled non-persistent `WKWebView` on macOS) disable JavaScript and remote loads and open links externally; web sanitizes HTML on the Worker and renders inside a sandboxed iframe with strict CSP and remote images off by default.
- **Web auth, passkeys, push & CSRF**: Worker verifies OIDC ID tokens directly (JWKS RS256, `iss`, `aud`, `exp`, `nonce`, PKCE, `state`) and WebAuthn Level 2 passkeys (`ES256`/`RS256`, signed challenge cookies, sign-count verification), issues 24h HMAC-signed `HttpOnly; Secure; SameSite=Lax` `__Host-` cookies backed by revocable D1 sessions, sends `Clear-Site-Data: "cache", "storage"` on sign-out, keeps `/api/*` `Cache-Control: private, no-store`, and requires `x-cloudmail: web` + `Sec-Fetch-Site: same-origin` on writes. Opt-in Web Push uses RFC 8291 (`aes128gcm`) and RFC 8292 (VAPID) for Inbox mail only (sender and subject only, no bodies, HTTPS public endpoints with `redirect: "manual"`).
- **Local desktop cache**: the desktop app keeps a private `0600` SQLite cache (`$XDG_CACHE_HOME/cloudmail/cache.db`) of mailbox metadata and up to 200 recent threads (50 MiB cap) for instant startup, reading, and full-mailbox Recall search. Disable and wipe it anytime in **Settings** or `cloudmail config set local-cache false`; it also wipes automatically on `401` sign-out, account switch, or `machine remove`.
- **MCP OAuth 2.1**: exact registered redirect URIs, zero-script consent page, PKCE S256, 2-minute single-use codes, 1h access tokens, 30d rotating refresh tokens (replay revokes the entire grant), non-admin scope, no mail deletion.
- **Anti-spoofing & durability**: Screener trusts `From` only on DMARC pass or aligned DKIM/SPF when no DMARC policy exists. Unparseable/unstorable inbound mail is never bounced; raw bytes go to R2 under `failed/`.

## Optional Recall search

Prefix a desktop search with `~ QUERY` to semantically rerank the full cached mailbox via an optional local Recall service (or currently loaded threads if the `0600` local cache is turned off in **Settings** / `cloudmail config set local-cache false`; bounded timeout; falls back to server text search if unavailable; Cloudmail never installs Recall or downloads models).

## Contributing

Development, tests, and release process: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT

## More Linux & Omarchy apps

All native Linux and Omarchy apps live at [ferdousbhai.com](https://ferdousbhai.com):

- [iCloud for Omarchy](https://github.com/ferdousbhai/icloud-for-omarchy): native Linux apps and CLIs for iCloud Mail, Calendar, Contacts, Notes, Reminders, Photos, Find My, and iCloud Drive.
- [Omacloud](https://omacloud.computer/) ([GitHub](https://github.com/ferdousbhai/omacloud)): encrypted iCloud alternative, backup, sync, and machine migration for Omarchy files, dotfiles, settings, and keys.
- [Messages](https://github.com/ferdousbhai/messages-for-omarchy): WhatsApp, Telegram, and Signal in one GTK4 app with a Screener, local plaintext folders, and CLIs.
- [Recall](https://github.com/ferdousbhai/recall-for-omarchy): offline Spotlight and semantic search for photos, screenshots, PDFs, audio, video, and code.
- [Ghost](https://ferdousbhai.com/ghost) ([GitHub](https://github.com/ferdousbhai/ghost)): local-first personal AI assistant for Omarchy, Linux, and Apple Silicon macOS over your mail, chats, calendar, notes, photos, and files, running on local models or your existing AI subscriptions.
- [For you](https://ferdousbhai.com/for-you) ([GitHub](https://github.com/ferdousbhai/for-you)): local AI chief of staff for Omarchy, Linux, and Apple Silicon macOS across mail, chats, calendar, and GitHub; mutes the noise, queues 1-click actions with undo, and wakes your coding agents when real events hit.
