# Changelog

What changed since the last release, for its notes: the notes themselves are the message of each release's tag
(`git tag -n99 v0.9.0`, or the release on GitHub). CONTRIBUTING.md, "Releasing", says how this file is used.

## Unreleased

- **CLI (breaking):** consolidated thread listing into `cloudmail thread list [--folder inbox|archive|sent|blocked|screener|all]` (removing `inbox`, `archive`, `sent`, `blocked`, and `threads list`), moved `senders` to `cloudmail screener senders` (removing duplicate `screener list`), and removed `starred` and `label threads` in favour of `cloudmail search --starred` and `cloudmail search --label <label>`.
- **CLI (breaking):** removed hidden command/flag aliases (`thread show`, `draft read`, `mailbox add --take-over-route`, `setup --take-over-routes`/`--enable-routing`/`--mailbox`); all removed forms now return usage errors with runnable `Try:` hints.

