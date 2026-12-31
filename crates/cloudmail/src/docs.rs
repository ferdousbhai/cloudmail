//! Help formatting, examples attached to every command, and the embedded `SKILL.md`.

use clap::Command;
use serde_json::json;

use crate::output::{CliError, CliResult, Response, crumb};

/// The agent skill, printed by `cloudmail skill` and installed by `cloudmail skill install`.
pub const SKILL: &str = include_str!("../../../skills/cloudmail/SKILL.md");

/// Examples per command path. A test checks that every command has one and every key is real.
pub const EXAMPLES: &[(&str, &[&str])] = &[
    (
        "init",
        &[
            "cloudmail init",
            "cloudmail init --json",
            "cloudmail init --connect https://cloudmail.example.workers.dev/invite/inv_…",
            "cloudmail init hi@example.com support@example.com:direct --yes --json",
        ],
    ),
    ("status", &["cloudmail status", "cloudmail status --json"]),
    (
        "search",
        &[
            "cloudmail search invoice",
            "cloudmail search \"coffee next week\" --json",
            "cloudmail search --from jane@example.com --date last_30_days",
            "cloudmail search --subject invoice --attachment pdfs --in archive",
            "cloudmail search trip --exact \"boarding pass\" --none newsletter --date 2025",
            "cloudmail search --starred",
            "cloudmail search --label Travel --json",
        ],
    ),
    (
        "thread",
        &[
            "cloudmail thread archive t_1 t_2",
            "cloudmail thread star t_ad7e6e0b172e481aaa3c",
        ],
    ),
    (
        "thread list",
        &[
            "cloudmail thread list",
            "cloudmail thread list --unread --limit 10",
            "cloudmail thread list --folder archive --limit 50",
            "cloudmail thread list --folder all --since 1790000000000",
        ],
    ),
    (
        "thread read",
        &[
            "cloudmail thread read t_ad7e6e0b172e481aaa3c",
            "cloudmail thread read t_ad7e6e0b172e481aaa3c --mark-read --json",
        ],
    ),
    ("thread archive", &["cloudmail thread archive t_1 t_2"]),
    (
        "thread unarchive",
        &["cloudmail thread unarchive t_ad7e6e0b172e481aaa3c"],
    ),
    ("thread unread", &["cloudmail thread unread t_ad7e6e0b172e481aaa3c"]),
    ("thread markread", &["cloudmail thread markread t_1 t_2"]),
    ("thread star", &["cloudmail thread star t_ad7e6e0b172e481aaa3c"]),
    ("thread unstar", &["cloudmail thread unstar t_1 t_2"]),
    (
        "label",
        &[
            "cloudmail label create Travel --color \"#1d76db\"",
            "cloudmail label apply Travel t_ad7e6e0b172e481aaa3c",
        ],
    ),
    ("label list", &["cloudmail label list", "cloudmail label list --json"]),
    (
        "label create",
        &[
            "cloudmail label create Travel",
            "cloudmail label create \"Tax 2026\" --color \"#0e8a16\"",
        ],
    ),
    ("label rename", &["cloudmail label rename Travel Trips"]),
    ("label color", &["cloudmail label color Trips \"#b60205\""]),
    ("label delete", &["cloudmail label delete Trips --yes"]),
    ("label apply", &["cloudmail label apply Travel t_1 t_2"]),
    (
        "label remove",
        &["cloudmail label remove Travel t_ad7e6e0b172e481aaa3c"],
    ),
    (
        "forward",
        &[
            "cloudmail forward t_ad7e6e0b172e481aaa3c --to ann@example.com -m \"FYI, see below.\"",
            "cloudmail forward t_ad7e6e0b172e481aaa3c --all --to ann@example.com",
            "cloudmail forward m_5f0c2a9e41d84b7f9a2e --to ann@example.com --draft --json",
        ],
    ),
    (
        "thread delete",
        &["cloudmail thread delete t_ad7e6e0b172e481aaa3c --yes"],
    ),
    ("screener", &["cloudmail screener", "cloudmail screener --json"]),
    (
        "screener approve",
        &[
            "cloudmail screener approve alice@example.com",
            "cloudmail screener approve a@x.com b@y.com",
        ],
    ),
    ("screener block", &["cloudmail screener block spam@bad.biz"]),
    (
        "screener senders",
        &[
            "cloudmail screener senders",
            "cloudmail screener senders --status blocked --search example.com",
            "cloudmail screener senders --json",
        ],
    ),
    (
        "compose",
        &[
            "cloudmail compose --to alice@example.com --subject \"Lunch?\" -m \"Tuesday at noon?\"",
            "echo \"Report attached below\" | cloudmail compose --to bob@x.com --subject Report --from support@example.com",
            "cloudmail compose --to a@x.com --subject Test -m hi --dry-run",
            "cloudmail compose --to bob@x.com --subject Invoice -m \"Attached.\" --attach invoice.pdf --attach notes.txt",
        ],
    ),
    (
        "reply",
        &[
            "cloudmail reply t_ad7e6e0b172e481aaa3c -m \"Sounds good!\"",
            "cloudmail reply t_ad7e6e0b172e481aaa3c --all --message-file reply.txt",
            "cloudmail reply t_ad7e6e0b172e481aaa3c -m \"Thanks\" --dry-run --json",
            "cloudmail reply t_ad7e6e0b172e481aaa3c -m \"Here it is\" --attach report.pdf",
        ],
    ),
    (
        "send",
        &[
            "cloudmail send ~/Mail/Cloudmail/Drafts/reply.md --dry-run",
            "cloudmail send ~/Mail/Cloudmail/Drafts/reply.md --yes",
            "cloudmail send draft.md --yes --keep",
        ],
    ),
    (
        "draft",
        &[
            "cloudmail draft create --to alice@example.com --subject \"Lunch?\" -m \"Tuesday at noon?\"",
            "cloudmail draft list",
            "cloudmail draft send d_5c1f0e9a7b3d4c2e8f60",
        ],
    ),
    (
        "draft create",
        &[
            "cloudmail draft create --to alice@example.com --subject \"Lunch?\" -m \"Tuesday at noon?\"",
            "cloudmail draft create --reply-to t_ad7e6e0b172e481aaa3c -m \"Thursday works.\"",
            "cloudmail draft create --from support@example.com --to bob@x.com --subject Invoice --message-file body.txt --attach invoice.pdf",
            "cloudmail draft create --subject \"Board update\" -m \"Numbers to follow.\" --json",
        ],
    ),
    (
        "draft list",
        &[
            "cloudmail draft list",
            "cloudmail draft list --json",
            "cloudmail draft list --ids-only",
            "cloudmail draft list --limit 20",
        ],
    ),
    (
        "draft show",
        &[
            "cloudmail draft show d_5c1f0e9a7b3d4c2e8f60",
            "cloudmail draft show d_5c1f0e9a7b3d4c2e8f60 --json",
        ],
    ),
    (
        "draft edit",
        &[
            "cloudmail draft edit d_5c1f0e9a7b3d4c2e8f60 --subject \"Lunch on Thursday?\"",
            "cloudmail draft edit d_5c1f0e9a7b3d4c2e8f60 --to alice@example.com bob@x.com -m \"Thursday at noon?\"",
            "cloudmail draft edit d_5c1f0e9a7b3d4c2e8f60 --attach menu.pdf --detach old-menu.pdf",
            "cloudmail draft edit d_5c1f0e9a7b3d4c2e8f60 --cc \"\"",
        ],
    ),
    ("draft send", &["cloudmail draft send d_5c1f0e9a7b3d4c2e8f60"]),
    (
        "draft delete",
        &[
            "cloudmail draft delete d_5c1f0e9a7b3d4c2e8f60 --yes",
            "cloudmail draft list --ids-only | xargs cloudmail draft delete --yes",
        ],
    ),
    ("attachment", &["cloudmail attachment list t_ad7e6e0b172e481aaa3c"]),
    (
        "attachment list",
        &[
            "cloudmail attachment list t_ad7e6e0b172e481aaa3c",
            "cloudmail attachment list t_ad7e6e0b172e481aaa3c --ids-only",
        ],
    ),
    (
        "attachment save",
        &[
            "cloudmail attachment save a_31d5cc4ab87b497b8b79",
            "cloudmail attachment save a_31d5cc4ab87b497b8b79 -o ~/Downloads/",
            "cloudmail attachment save a_31d5cc4ab87b497b8b79 -o - > menu.pdf",
        ],
    ),
    (
        "raw",
        &[
            "cloudmail raw m_21ea6d84119b4163b19e > message.eml",
            "cloudmail raw m_21ea6d84119b4163b19e -o message.eml",
        ],
    ),
    (
        "import",
        &[
            "cloudmail import ~/Downloads/All-mail.mbox --dry-run",
            "cloudmail import ~/Downloads/All-mail.mbox",
            "cloudmail import ./mail-export/ --folder archive --concurrency 6",
            "cloudmail import message.eml --folder inbox --include-spam --no-labels",
        ],
    ),
    (
        "sync",
        &[
            "cloudmail sync",
            "cloudmail sync --dir ~/Mail/Cloudmail --folder inbox --limit 50",
            "cloudmail sync --follow",
        ],
    ),
    (
        "watch",
        &[
            "cloudmail watch",
            "cloudmail watch --folder screener",
            "cloudmail watch --folder all --thread t_ad7e6e0b172e481aaa3c --exit-on-first --timeout 2h",
            "cloudmail watch --json | while read -r line; do echo \"$line\" | jq .thread.subject; done",
        ],
    ),
    (
        "bar",
        &[
            "cloudmail bar",
            "cloudmail bar --json",
            "cloudmail bar --limit 100 --json",
        ],
    ),
    ("mailbox", &["cloudmail mailbox list"]),
    (
        "mailbox list",
        &["cloudmail mailbox list", "cloudmail mailbox list --all --json"],
    ),
    (
        "mailbox add",
        &[
            "cloudmail mailbox add hi@example.com --name \"Jane Doe\"",
            "cloudmail mailbox add '*@example.com' --route",
            "cloudmail mailbox add support@example.com --name \"Example Support\" --direct --route",
            "cloudmail mailbox add sam@example.net --user sam --route",
        ],
    ),
    (
        "mailbox set",
        &[
            "cloudmail mailbox set support@example.com --screen false",
            "cloudmail mailbox set hi@example.com --position 0",
            "cloudmail mailbox set support@example.com --reply-notes \"Warm and brief. Sign off: The Support Team\"",
            "cat reply-notes.txt | cloudmail mailbox set support@example.com --reply-notes -",
        ],
    ),
    ("mailbox remove", &["cloudmail mailbox remove old@example.com --yes"]),
    ("mailbox share", &["cloudmail mailbox share support@example.com sam"]),
    (
        "mailbox unshare",
        &["cloudmail mailbox unshare support@example.com sam"],
    ),
    ("settings", &["cloudmail settings get"]),
    (
        "settings get",
        &["cloudmail settings get --json", "cloudmail settings get --user sam"],
    ),
    (
        "settings set",
        &[
            "cloudmail settings set forward-to me@elsewhere.com",
            "cloudmail settings set forward-to \"\"",
            "cloudmail settings set forward-to sam@elsewhere.com --user sam",
        ],
    ),
    ("user", &["cloudmail user list"]),
    ("user list", &["cloudmail user list", "cloudmail user list --json"]),
    (
        "user invite",
        &[
            "cloudmail user invite sam --mailbox sam@example.net",
            "cloudmail user invite sam",
        ],
    ),
    (
        "user limit",
        &[
            "cloudmail user limit sam",
            "cloudmail user limit sam --per-hour 20 --per-day 100",
            "cloudmail user limit owner --per-day 1000",
            "cloudmail user limit sam --reset",
        ],
    ),
    (
        "user revoke",
        &[
            "cloudmail user revoke sam --yes",
            "cloudmail user revoke sam --purge --yes",
        ],
    ),
    (
        "connect",
        &["cloudmail connect https://cloudmail.example.workers.dev/invite/inv_…"],
    ),
    (
        "open",
        &[
            "cloudmail open",
            "cloudmail open t_4f0c2a9be1d34c7a8b10",
            "cloudmail open d_5c1f0e9a7b3d4c2e8f60",
            "cloudmail open 'mailto:sam@example.com?subject=Lake%20photos'",
            "cloudmail open cloudmail:screener",
            "cloudmail open cloudmail:drafts",
        ],
    ),
    ("machine", &["cloudmail machine add"]),
    (
        "machine add",
        &["cloudmail machine add", "cloudmail machine add --json"],
    ),
    (
        "machine list",
        &["cloudmail machine list", "cloudmail machine list --json"],
    ),
    ("machine remove", &["cloudmail machine remove k_1a2b3c --yes"]),
    ("mcp", &["cloudmail mcp list"]),
    ("mcp list", &["cloudmail mcp list", "cloudmail mcp list --json"]),
    ("mcp revoke", &["cloudmail mcp revoke mc_1a2b3c4d5e6f7a8b9c0d --yes"]),
    (
        "web",
        &["cloudmail web enable mail.example.com", "cloudmail web status"],
    ),
    (
        "web enable",
        &[
            "cloudmail web enable mail.example.com",
            "cloudmail web enable mail.example.com mails.example.com",
            "cloudmail web enable mail.example.com --dry-run --json",
        ],
    ),
    ("web status", &["cloudmail web status", "cloudmail web status --json"]),
    (
        "web cloudflare",
        &[
            "cloudmail web cloudflare --client-id 0123456789abcdef0123456789abcdef",
            "cloudmail web cloudflare --client-id 0123456789abcdef0123456789abcdef --user-id 9f8e7d6c5b4a39281706f5e4d3c2b1a0",
        ],
    ),
    (
        "web google",
        &[
            "cloudmail web google --client-id 1234-abc.apps.googleusercontent.com",
            "cat google-secret.txt | cloudmail web google --client-id 1234-abc.apps.googleusercontent.com --json",
            "cloudmail web google --remove",
        ],
    ),
    ("web allow", &["cloudmail web allow sara@gmail.com sara"]),
    ("web remove", &["cloudmail web remove sara@gmail.com"]),
    ("config", &["cloudmail config show"]),
    (
        "config show",
        &["cloudmail config show", "cloudmail config show --show-token --json"],
    ),
    (
        "config set",
        &[
            "cloudmail config set api-url https://cloudmail.you.workers.dev",
            "cloudmail config set poll-seconds 30",
            "cloudmail config set local-cache false",
        ],
    ),
    ("config path", &["cloudmail config path"]),
    (
        "setup",
        &[
            "cloudmail setup hi@example.com",
            "cloudmail setup hi@example.com '*@example.com' support@example.com:direct --forward-to me@example.net",
            "cloudmail setup hi@example.com --dry-run",
            "cloudmail setup hi@example.com --yes --account 0123456789abcdef0123456789abcdef --json",
        ],
    ),
    ("skill", &["cloudmail skill", "cloudmail skill > SKILL.md"]),
    ("skill install", &["cloudmail skill install"]),
    ("skill remove", &["cloudmail skill remove"]),
];

pub fn examples_for(path: &str) -> Option<&'static [&'static str]> {
    EXAMPLES.iter().find(|(p, _)| *p == path).map(|(_, e)| *e)
}

/// "thread read" from "thread" and "read"; a top-level command from "" and its name.
fn sub_path(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_string()
    } else {
        format!("{prefix} {name}")
    }
}

/// The root help's headings, with each visible command under one and what it is in a few words (a test holds every
/// visible command to exactly one heading).
pub const GROUPS: &[(&str, &[(&str, &str)])] = &[
    (
        "CORE COMMANDS",
        &[
            ("open", "Open the desktop app, or a thread or draft in it"),
            ("sync", "Mirror threads to ~/Mail/Cloudmail as Markdown files"),
            ("send", "Send a local Markdown draft file with YAML frontmatter"),
            ("reply", "Reply to a thread"),
            ("forward", "Forward a message or a thread, with its files"),
            (
                "thread",
                "Archive, unarchive, mark read/unread, star and delete threads",
            ),
            ("screener", "Screen waiting senders in or out, and list decided senders"),
        ],
    ),
    (
        "MAIL",
        &[
            ("attachment", "List and save files from a thread"),
            ("raw", "Download a message's original .eml"),
            ("import", "Import mail from .mbox files, .eml files, or directories"),
            ("watch", "Stream new and updated threads as they arrive"),
        ],
    ),
    (
        "ORGANIZE",
        &[
            ("label", "Your labels: make them and put them on threads"),
            ("mailbox", "Manage the addresses you receive and send at"),
            ("settings", "View and change worker settings (forwarding)"),
        ],
    ),
    (
        "ACCOUNT & SYSTEM",
        &[
            ("init", "Get started: an invite, or your own domains"),
            ("status", "Show configuration, worker health and mailbox counts"),
            ("connect", "Connect to a worker with an invite link"),
            ("machine", "Use your mail on another machine of yours"),
            ("mcp", "Apps using your mail through MCP: list, disconnect"),
            ("user", "Invite, list, limit and revoke users (admin)"),
            (
                "web",
                "Your mail in a browser, signing in with Cloudflare or Google (admin)",
            ),
            ("setup", "Deploy or update your own worker on Cloudflare"),
            ("config", "View and change the local config file"),
            ("skill", "Print or install the agent skill"),
        ],
    ),
];

const ROOT_EXAMPLES: &[&str] = &[
    "cloudmail sync",
    "cloudmail send ~/Mail/Cloudmail/Drafts/reply.md --dry-run",
    "cloudmail reply t_ad7e6e0b172e481aaa3c -m \"Sounds good.\"",
    "cloudmail thread archive t_ad7e6e0b172e481aaa3c",
    "cloudmail screener approve alice@example.com",
];

fn section(out: &mut String, heading: &str, rows: &[(String, String)]) {
    let width = rows.iter().map(|(name, _)| name.chars().count()).max().unwrap_or(0);
    out.push_str(&format!("\n{heading}\n"));
    for (name, what) in rows {
        out.push_str(format!("  {name:<width$}  {what}").trim_end());
        out.push('\n');
    }
}

fn pairs(rows: &[(&str, &str)]) -> Vec<(String, String)> {
    rows.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

/// The root help: visible commands under headings, the flags every command takes, and where to learn more.
pub fn root_help(root: &Command) -> String {
    let mut out = String::from(
        "Sync, screen and send mail on your own domains.\n\nUSAGE\n  cloudmail <command> [flags]\n  cloudmail open          Open the desktop app\n",
    );
    for (heading, commands) in GROUPS {
        section(&mut out, heading, &pairs(commands));
    }
    let mut flags: Vec<(String, String)> = root
        .get_arguments()
        .filter(|a| a.is_global_set())
        .filter_map(|a| Some((format!("--{}", a.get_long()?), a.get_help()?.to_string())))
        .collect();
    flags.push(("-h, --help".into(), "Show help".into()));
    flags.push(("-V, --version".into(), "Show version".into()));
    section(&mut out, "FLAGS", &flags);
    out.push_str("\nEXAMPLES\n");
    for e in ROOT_EXAMPLES {
        out.push_str(&format!("  $ {e}\n"));
    }
    section(
        &mut out,
        "LEARN MORE",
        &pairs(&[
            ("cloudmail <command> --help", "Help for any command"),
            ("cloudmail skill", "Print or install SKILL.md for coding agents"),
        ]),
    );
    out
}

/// Every command's help in one shape: what it is, USAGE, COMMANDS, ARGUMENTS, FLAGS, EXAMPLES and LEARN MORE.
pub fn with_examples(cmd: Command) -> Command {
    fn walk(mut cmd: Command, prefix: &str) -> Command {
        let names: Vec<String> = cmd.get_subcommands().map(|c| c.get_name().to_string()).collect();
        for name in names {
            let path = sub_path(prefix, &name);
            cmd = cmd.mut_subcommand(&name, |sub| {
                let has_visible_subs = sub.get_subcommands().any(|s| !s.is_hide_set());
                let mut template = String::from("{about}\n\nUSAGE\n  {usage}\n");
                if has_visible_subs {
                    template.push_str("\nCOMMANDS\n{subcommands}\n");
                }
                if sub.get_positionals().next().is_some() {
                    template.push_str("\nARGUMENTS\n{positionals}\n");
                }
                template.push_str("\nFLAGS\n{options}{after-help}");
                let mut after = String::new();
                if let Some(ex) = examples_for(&path) {
                    after.push_str("EXAMPLES\n");
                    for e in ex {
                        after.push_str(&format!("  $ {e}\n"));
                    }
                }
                let more = if has_visible_subs {
                    format!("cloudmail {path} <command> --help")
                } else {
                    "cloudmail --help".to_string()
                };
                if !after.is_empty() {
                    after.push('\n');
                }
                after.push_str(&format!("LEARN MORE\n  {more}"));
                walk(sub.help_template(template).after_help(after), &path)
            });
        }
        cmd
    }
    // The flags every command takes come after its own.
    let globals: Vec<clap::Id> = cmd
        .get_arguments()
        .filter(|a| a.is_global_set())
        .map(|a| a.get_id().clone())
        .collect();
    let mut cmd = cmd;
    for (i, id) in globals.into_iter().enumerate() {
        cmd = cmd.mut_arg(id, |a| a.display_order(1000 + i));
    }
    let cmd = walk(cmd, "");
    let help = root_help(&cmd);
    cmd.override_help(help)
}

/// This CLI's embedded skill, installed with the shared `agent_skill` convention.
pub const AGENT_SKILL: crate::agent_skill::Skill = crate::agent_skill::Skill {
    name: "cloudmail",
    body: SKILL,
    references: &[
        (
            "setup-admin.md",
            include_str!("../../../skills/cloudmail/references/setup-admin.md"),
        ),
        (
            "limits.md",
            include_str!("../../../skills/cloudmail/references/limits.md"),
        ),
    ],
    cli: "cloudmail",
    version: env!("CARGO_PKG_VERSION"),
    adopts_legacy: false,
};

/// Distinct from `agent_skill`'s `.managed-by-cloudmail` marker, which pre-0.13.4
/// releases installed automatically in `install.sh`. Automatic upgrade refreshes
/// require this explicit opt-in marker so copies whose original consent cannot be
/// established are never silently rewritten.
const SKILL_OPT_IN_MARKER: &str = ".opted-in-by-cloudmail";

fn skill_dir(home: &std::path::Path) -> std::path::PathBuf {
    home.join(".agents/skills").join(AGENT_SKILL.name)
}

pub fn skill_opted_in(home: &std::path::Path) -> bool {
    let dir = skill_dir(home);
    std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
        && std::fs::symlink_metadata(dir.join(SKILL_OPT_IN_MARKER)).is_ok_and(|m| m.is_file())
}

fn record_skill_opt_in(home: &std::path::Path) -> std::io::Result<()> {
    let marker = skill_dir(home).join(SKILL_OPT_IN_MARKER);
    if let Ok(m) = std::fs::symlink_metadata(&marker)
        && !m.is_file()
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            format!("{} exists and is not a regular file", marker.display()),
        ));
    }
    std::fs::write(
        &marker,
        "Explicit opt-in recorded by `cloudmail skill install`. Upgrades may refresh SKILL.md.\n",
    )
}

fn clear_skill_opt_in(home: &std::path::Path) -> std::io::Result<()> {
    let dir = skill_dir(home);
    if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
        || !std::fs::symlink_metadata(dir.join(".managed-by-cloudmail")).is_ok_and(|m| m.is_file())
    {
        return Ok(());
    }
    let marker = dir.join(SKILL_OPT_IN_MARKER);
    if std::fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file()) {
        std::fs::remove_file(&marker)?;
    }
    Ok(())
}

fn skill_response(out: crate::agent_skill::Outcome, done: &str, summary: &str) -> Response {
    let mut lines: Vec<String> = out.paths.iter().map(|p| format!("{done} {}", p.display())).collect();
    lines.extend(out.notices.iter().cloned());
    if lines.is_empty() {
        lines.push("Nothing to do.".into());
    }
    Response::new(json!({ "paths": out.paths, "notices": out.notices }), summary).human(lines.join("\n"))
}

pub fn install_skill() -> CliResult {
    let home =
        crate::agent_skill::home().ok_or_else(|| CliError::generic("no home directory to install the skill into"))?;
    let out = crate::agent_skill::install(&home, &AGENT_SKILL)?;
    record_skill_opt_in(&home)?;
    Ok(
        skill_response(out, "Installed", "Installed the cloudmail skill").crumbs(vec![crumb(
            "show",
            "cloudmail skill",
            "Print the skill",
        )]),
    )
}

pub fn remove_skill() -> CliResult {
    let home = crate::agent_skill::home().ok_or_else(|| CliError::generic("no home directory"))?;
    clear_skill_opt_in(&home)?;
    let out = crate::agent_skill::remove(&home, &AGENT_SKILL)?;
    Ok(skill_response(out, "Removed", "Removed the cloudmail skill"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    fn paths(cmd: &Command, prefix: &str, out: &mut Vec<String>) {
        for sub in cmd.get_subcommands() {
            let p = sub_path(prefix, sub.get_name());
            out.push(p.clone());
            paths(sub, &p, out);
        }
    }

    #[test]
    fn every_command_has_examples_and_no_stale_examples() {
        let mut all = Vec::new();
        paths(&crate::cli::Cli::command(), "", &mut all);
        for p in &all {
            assert!(examples_for(p).is_some(), "missing examples for `{p}`");
        }
        for (p, ex) in EXAMPLES {
            assert!(all.iter().any(|a| a == p), "examples for unknown command `{p}`");
            assert!(!ex.is_empty());
            for e in *ex {
                assert!(
                    e.starts_with("cloudmail ")
                        || e.contains("| cloudmail")
                        || e.contains("| xargs cloudmail")
                        || e.starts_with("echo "),
                    "{e}"
                );
            }
        }
    }

    #[test]
    fn examples_parse() {
        // Every example that is a plain `cloudmail …` invocation must parse with the real CLI.
        for (_, ex) in EXAMPLES {
            for e in *ex {
                if !e.starts_with("cloudmail ") || e.contains('|') || e.contains('>') {
                    continue;
                }
                let args = shell_split(e);
                let res = crate::cli::Cli::command().try_get_matches_from(&args);
                assert!(res.is_ok(), "example does not parse: {e}\n{}", res.unwrap_err());
            }
        }
    }

    fn shell_split(s: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut cur = String::new();
        let mut quoted = false;
        let mut has = false;
        for ch in s.chars() {
            match ch {
                '"' => {
                    quoted = !quoted;
                    has = true;
                }
                ' ' if !quoted => {
                    if has || !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                    }
                    has = false;
                }
                _ => cur.push(ch),
            }
        }
        if has || !cur.is_empty() {
            out.push(cur);
        }
        out
    }

    #[test]
    fn skill_commands_are_real() {
        // Every `cloudmail …` command in SKILL.md (both plain lines and inline backticks) names a real command.
        let all = {
            let mut v = Vec::new();
            paths(&crate::cli::Cli::command(), "", &mut v);
            v
        };
        assert!(SKILL.starts_with("---\nname: cloudmail\n"));
        assert!(
            !SKILL.contains("GHOST_SOURCES"),
            "SKILL.md must never mention GHOST_SOURCES"
        );

        let check_invocation = |snippet: &str| {
            let mut parts = snippet.split_whitespace().skip(1);
            let Some(first) = parts.next() else { return };
            if first.starts_with('<') || first.starts_with('-') {
                return;
            }
            let second = parts.next().filter(|w| {
                !w.starts_with('<')
                    && !w.starts_with('[')
                    && !w.starts_with('-')
                    && w.chars()
                        .all(|c| c.is_ascii_lowercase() || c == '-' || c == '|' || c == '\\')
            });
            for w1 in first.replace("\\|", "|").split('|') {
                if let Some(w2_raw) = second {
                    let alts: Vec<String> = w2_raw.replace("\\|", "|").split('|').map(str::to_string).collect();
                    let all_two_word = alts.iter().all(|w2| all.contains(&format!("{w1} {w2}")));
                    if all_two_word {
                        continue;
                    }
                }
                assert!(
                    all.iter().any(|p| p == w1),
                    "skill names an unknown command `{w1}` in: {snippet}"
                );
            }
        };

        for line in SKILL.lines().filter(|l| l.starts_with("cloudmail ")) {
            check_invocation(line);
        }
        let mut checked = 0usize;
        let mut rest = SKILL;
        while let Some(start) = rest.find('`') {
            rest = &rest[start + 1..];
            let Some(end) = rest.find('`') else { break };
            let span = &rest[..end];
            rest = &rest[end + 1..];
            if span.starts_with("cloudmail ") {
                check_invocation(span);
                checked += 1;
            }
        }
        assert!(
            checked >= 15,
            "expected Quick Reference commands in SKILL.md, checked {checked}"
        );
    }

    #[test]
    fn root_help_puts_every_visible_command_under_one_heading() {
        let root = with_examples(crate::cli::Cli::command());
        let grouped: Vec<&str> = GROUPS
            .iter()
            .flat_map(|(_, c)| c.iter().map(|(name, _)| *name))
            .collect();
        let visible: Vec<&str> = root
            .get_subcommands()
            .filter(|sub| !sub.is_hide_set())
            .map(Command::get_name)
            .collect();
        for &name in &visible {
            let n = grouped.iter().filter(|g| **g == name).count();
            assert_eq!(n, 1, "`{name}` is under {n} headings");
        }
        for sub in root.get_subcommands().filter(|sub| sub.is_hide_set()) {
            assert!(
                !grouped.contains(&sub.get_name()),
                "hidden command `{}` must not appear in root help headings",
                sub.get_name()
            );
        }
        assert_eq!(
            grouped.len(),
            visible.len(),
            "a heading lists a command that isn't a visible root command"
        );
        let help = root_help(&root);
        assert!(help.contains("\nLEARN MORE\n  cloudmail <command> --help"));
    }
}
