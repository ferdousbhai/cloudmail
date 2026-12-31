//! Self-healing CLI usage errors: unknown verbs, missing subcommands, unknown flags, and invalid values
//! always return an exact runnable `Try: cloudmail ...` hint in both machine (JSON) and human modes.

use clap::Command;
use clap::error::{ContextKind, ContextValue, ErrorKind};

use crate::docs;
use crate::output::{CliError, shell_arg};

const GLOBAL_FLAGS: &[&str] = &["--json", "--quiet", "--ids-only", "--count", "--markdown", "--styled"];

/// Turns a clap parse error into a self-healing `CliError` with an exact `Try: cloudmail ...` hint.
pub fn clap_error(root: &Command, raw_args: &[String], err: &clap::Error) -> CliError {
    let (cmd_path, current, next_positional) = locate_command(root, raw_args);
    let path_str = cmd_path.join(" ");

    if matches!(
        err.kind(),
        ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand | ErrorKind::MissingSubcommand
    ) {
        let valid: Vec<&str> = current
            .get_subcommands()
            .filter(|s| !s.is_hide_set())
            .map(Command::get_name)
            .collect();
        let message = if path_str.is_empty() {
            "missing command".to_string()
        } else if valid.is_empty() {
            format!("missing required arguments for `cloudmail {path_str}`")
        } else {
            format!(
                "`cloudmail {path_str}` requires a subcommand (valid: {})",
                valid.join(", ")
            )
        };
        let hint = missing_subcommand_hint(&path_str, &valid);
        return CliError::usage(message).hint(hint);
    }

    let message = clean_clap_message(err);
    let hint = match err.kind() {
        ErrorKind::InvalidSubcommand => {
            let bad = context_str(err, ContextKind::InvalidSubcommand)
                .or(next_positional.as_deref())
                .unwrap_or("");
            unknown_subcommand_hint(&path_str, current, bad, raw_args)
        }
        ErrorKind::UnknownArgument => {
            let bad = context_str(err, ContextKind::InvalidArg).unwrap_or("");
            unknown_flag_hint(&path_str, current, bad)
        }
        ErrorKind::InvalidValue | ErrorKind::ValueValidation => invalid_value_hint(&path_str, err),
        ErrorKind::MissingRequiredArgument => missing_arg_hint(&path_str),
        _ => fallback_hint(&path_str),
    };

    CliError::usage(if message.is_empty() {
        "invalid arguments".to_string()
    } else {
        message
    })
    .hint(hint)
}

fn clean_clap_message(err: &clap::Error) -> String {
    let rendered = err.render().to_string();
    let msg = rendered
        .lines()
        .take_while(|l| !l.starts_with("Usage:") && !l.starts_with("For more information"))
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    msg.trim_start_matches("error: ").to_string()
}

fn context_str(err: &clap::Error, kind: ContextKind) -> Option<&str> {
    match err.get(kind) {
        Some(ContextValue::String(s)) => Some(s.as_str()),
        Some(ContextValue::Strings(v)) => v.first().map(String::as_str),
        _ => None,
    }
}

/// Walks the command tree along `raw_args` (skipping global flags), returning:
/// - the matched subcommand names (e.g. `["draft", "list"]`),
/// - the deepest matched `&Command`,
/// - the first unrecognized non-flag token (if any).
fn locate_command<'a>(root: &'a Command, raw_args: &[String]) -> (Vec<&'a str>, &'a Command, Option<String>) {
    let mut cur = root;
    let mut path = Vec::new();
    let mut first_unknown = None;
    for arg in raw_args {
        if arg == "--" {
            break;
        }
        if GLOBAL_FLAGS.contains(&arg.as_str()) {
            continue;
        }
        if arg.starts_with('-') {
            break;
        }
        if let Some(sub) = cur
            .get_subcommands()
            .find(|s| s.get_name() == arg || s.get_all_aliases().any(|a| a == arg))
        {
            path.push(sub.get_name());
            cur = sub;
        } else {
            first_unknown = Some(arg.clone());
            break;
        }
    }
    (path, cur, first_unknown)
}

fn missing_subcommand_hint(path: &str, valid: &[&str]) -> String {
    match path {
        "thread" => "Try: cloudmail thread archive <id> (or unarchive|markread|unread|star|unstar|delete)".to_string(),
        "draft" => "Try: write ~/Mail/Cloudmail/Drafts/<draft>.md and run `cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run`".to_string(),
        "label" => "Try: cloudmail label list".to_string(),
        "attachment" => "Try: cloudmail attachment list <thread-id>".to_string(),
        "mailbox" => "Try: cloudmail mailbox list".to_string(),
        "user" => "Try: cloudmail user list".to_string(),
        "machine" => "Try: cloudmail machine list".to_string(),
        "mcp" => "Try: cloudmail mcp list".to_string(),
        "settings" => "Try: cloudmail settings get".to_string(),
        "web" => "Try: cloudmail web status".to_string(),
        "config" => "Try: cloudmail config show".to_string(),
        "" => "Try: cloudmail sync (or `cloudmail --help`)".to_string(),
        _ => {
            if let Some(ex) = docs::examples_for(path).and_then(|e| e.first()) {
                format!("Try: {ex}")
            } else if let Some(first) = valid.first() {
                format!("Try: cloudmail {path} {first} --help")
            } else {
                format!("Try: cloudmail {path} --help")
            }
        }
    }
}

/// First non-flag token appearing after `bad` in `raw_args`, used to specialize `Try:` commands with a real ID.
fn arg_after(raw_args: &[String], bad: &str) -> Option<String> {
    let idx = raw_args.iter().position(|a| a == bad)?;
    raw_args
        .get(idx + 1..)
        .into_iter()
        .flatten()
        .find(|a| !a.starts_with('-'))
        .cloned()
}

fn unknown_subcommand_hint(path: &str, current: &Command, bad: &str, raw_args: &[String]) -> String {
    let lower = bad.to_ascii_lowercase();
    let next_id = arg_after(raw_args, bad);

    if let Some(hint) = curated_subcommand_hint(path, &lower, next_id.as_deref()) {
        return hint;
    }

    let valid: Vec<&str> = current
        .get_subcommands()
        .filter(|s| !s.is_hide_set())
        .map(Command::get_name)
        .collect();

    if let Some(best) = closest_match(&lower, &valid) {
        let full = if path.is_empty() {
            best.to_string()
        } else {
            format!("{path} {best}")
        };
        if let Some(ex) = docs::examples_for(&full).and_then(|e| e.first()) {
            return format!("Did you mean `cloudmail {full}`? Try: {ex}");
        }
        return format!("Did you mean `cloudmail {full}`? Try: cloudmail {full} --help");
    }

    if path.is_empty() {
        "Try: cloudmail sync, `cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run`, or `cloudmail --help`"
            .to_string()
    } else if !valid.is_empty() {
        format!(
            "Valid subcommands for `cloudmail {path}`: {}. Try: cloudmail {path} --help",
            valid.join(", ")
        )
    } else {
        format!("Try: cloudmail {path} --help")
    }
}

fn curated_subcommand_hint(path: &str, bad: &str, next_id: Option<&str>) -> Option<String> {
    let hint = match (path, bad) {
        // Root-level guesses & removed forms -> file-first ~/Mail/Cloudmail mirror & Drafts/*.md
        ("", "commands" | "agent-guide" | "guide") => "Try: cloudmail --help (or `cloudmail skill`)".to_string(),
        ("", "help") => match next_id {
            Some(cmd) => format!("Try: cloudmail {} --help", shell_arg(cmd)),
            None => "Try: cloudmail --help (or `cloudmail skill`)".to_string(),
        },
        ("", "inbox") => "Try: cloudmail sync (then read ~/Mail/Cloudmail/inbox/*.md)".to_string(),
        ("", "archive") => match next_id {
            Some(id) if id.starts_with("t_") => format!("Try: cloudmail thread archive {}", shell_arg(id)),
            _ => "Try: cloudmail sync --folder archive (or `cloudmail thread archive <id>`)".to_string(),
        },
        ("", "sent") => "Try: cloudmail sync --folder sent (then read ~/Mail/Cloudmail/sent/*.md)".to_string(),
        ("", "blocked") => "Try: cloudmail sync --folder blocked (then read ~/Mail/Cloudmail/blocked/*.md)".to_string(),
        ("", "threads") => "Try: cloudmail sync (then browse ~/Mail/Cloudmail/)".to_string(),
        ("", "starred") => "Try: rg '^starred: true' ~/Mail/Cloudmail/ (after `cloudmail sync`)".to_string(),
        ("", "senders") => "Try: cloudmail screener senders".to_string(),
        ("", "list" | "ls" | "messages" | "message" | "msg" | "mail" | "emails" | "email" | "folders" | "folder") => {
            "Try: cloudmail sync (then browse ~/Mail/Cloudmail/)".to_string()
        }
        ("", "read" | "show" | "get" | "view" | "cat" | "inspect") => match next_id {
            Some(id) if id.starts_with("t_") => {
                format!("Try: rg -l {} ~/Mail/Cloudmail/ (after `cloudmail sync`)", shell_arg(id))
            }
            _ => "Try: cloudmail sync (then read ~/Mail/Cloudmail/<folder>/*.md)".to_string(),
        },
        ("", "delete" | "rm" | "remove" | "trash") => match next_id {
            Some(id) if id.starts_with("t_") => format!("Try: cloudmail thread delete {} --yes", shell_arg(id)),
            _ => "Try: cloudmail thread delete <id> --yes".to_string(),
        },
        ("", "star") => "Try: cloudmail thread star <id>".to_string(),
        ("", "unstar") => "Try: cloudmail thread unstar <id>".to_string(),
        ("", "unread") => "Try: rg '^unread: true' ~/Mail/Cloudmail/ (or `cloudmail thread unread <id>`)".to_string(),
        ("", "markread" | "mark-read" | "seen") => "Try: cloudmail thread markread <id>".to_string(),
        ("", "unarchive") => "Try: cloudmail thread unarchive <id>".to_string(),
        ("", "find" | "query" | "grep" | "filter" | "serch") => {
            "Try: rg <pattern> ~/Mail/Cloudmail/ (after `cloudmail sync`)".to_string()
        }
        ("", "drafts") => "Try: ls ~/Mail/Cloudmail/Drafts/ (send with `cloudmail send <draft.md> --dry-run`)".to_string(),
        ("", "new" | "write" | "create") => {
            "Try: cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run".to_string()
        }
        ("", "labels" | "tag" | "tags") => "Try: cloudmail label list".to_string(),
        ("", "attachments" | "files") => "Try: cloudmail attachment list <thread-id>".to_string(),
        ("", "mailboxes" | "accounts" | "addresses" | "identities") => "Try: cloudmail mailbox list".to_string(),
        ("", "users") => "Try: cloudmail user list".to_string(),
        ("", "machines" | "devices") => "Try: cloudmail machine list".to_string(),
        ("", "approve") => "Try: cloudmail screener approve <email>".to_string(),
        ("", "block") => "Try: cloudmail screener block <email>".to_string(),
        ("", "doctor" | "health" | "check" | "whoami" | "auth") => "Try: cloudmail status --json".to_string(),
        ("", "login" | "signin") => "Try: cloudmail connect <invite-link> (or `cloudmail init --json`)".to_string(),
        ("", "fwd") => "Try: cloudmail forward <id> --to <email>".to_string(),

        // Nested guesses under `draft` (hidden internal RPC, redirect agents to Markdown drafts)
        ("draft", "add" | "new" | "write" | "compose") => {
            "Try: cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run".to_string()
        }
        ("draft", "ls" | "all") => "Try: ls ~/Mail/Cloudmail/Drafts/".to_string(),
        ("draft", "read" | "get" | "view" | "cat" | "inspect") => {
            "Try: read ~/Mail/Cloudmail/Drafts/<draft>.md".to_string()
        }
        ("draft", "update" | "modify" | "set" | "patch") => {
            "Try: edit ~/Mail/Cloudmail/Drafts/<draft>.md and run `cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run`".to_string()
        }
        ("draft", "rm" | "remove" | "discard" | "trash") => {
            "Try: rm ~/Mail/Cloudmail/Drafts/<draft>.md".to_string()
        }

        // Nested guesses under `thread`
        ("thread", "show" | "get" | "view" | "cat" | "inspect") => match next_id {
            Some(id) => format!("Try: rg -l {} ~/Mail/Cloudmail/ (after `cloudmail sync`)", shell_arg(id)),
            None => "Try: cloudmail sync (then read ~/Mail/Cloudmail/<folder>/*.md)".to_string(),
        },
        ("thread", "open") => "Try: cloudmail open <id>".to_string(),
        ("thread", "ls") => "Try: cloudmail sync (then browse ~/Mail/Cloudmail/)".to_string(),
        ("thread", "inbox" | "sent" | "blocked" | "screener" | "all") => {
            format!("Try: cloudmail sync --folder {bad}")
        }
        ("thread", "rm" | "remove" | "trash") => "Try: cloudmail thread delete <id> --yes".to_string(),
        ("thread", "mark-read" | "read-mark" | "seen") => "Try: cloudmail thread markread <id>".to_string(),
        ("thread", "reply") => "Try: cloudmail reply <id> -m \"<text>\"".to_string(),
        ("thread", "forward" | "fwd") => "Try: cloudmail forward <id> --to <email>".to_string(),
        ("thread", "label" | "tag") => "Try: cloudmail label apply <label> <id>".to_string(),

        // Nested guesses under `screener`
        ("screener", "list" | "ls" | "show" | "pending") => "Try: cloudmail screener".to_string(),
        ("screener", "allow" | "accept" | "in") => "Try: cloudmail screener approve <email>".to_string(),
        ("screener", "deny" | "reject" | "out" | "spam") => "Try: cloudmail screener block <email>".to_string(),

        // Nested guesses under `label`
        ("label", "add" | "new") => "Try: cloudmail label create <name>".to_string(),
        ("label", "ls" | "all") => "Try: cloudmail label list".to_string(),
        ("label", "rm" | "del") => "Try: cloudmail label delete <name> --yes".to_string(),
        ("label", "tag" | "attach" | "put") => "Try: cloudmail label apply <label> <thread-id>".to_string(),
        ("label", "untag" | "detach") => "Try: cloudmail label remove <label> <thread-id>".to_string(),
        ("label", "threads" | "show" | "messages") => match next_id {
            Some(label) => format!("Try: rg '^labels:.*{}' ~/Mail/Cloudmail/", shell_arg(label)),
            None => "Try: rg '^labels:' ~/Mail/Cloudmail/ (after `cloudmail sync`)".to_string(),
        },

        // Nested guesses under `attachment`
        ("attachment", "ls" | "show") => "Try: cloudmail attachment list <thread-id>".to_string(),
        ("attachment", "download" | "get" | "fetch") => {
            "Try: cloudmail attachment save <attachment-id> -o <path>".to_string()
        }

        // Nested guesses under `mailbox`, `user`, `machine`, `mcp`, `settings`, `config`
        ("mailbox", "ls") => "Try: cloudmail mailbox list".to_string(),
        ("mailbox", "create" | "new") => "Try: cloudmail mailbox add <email> --route".to_string(),
        ("mailbox", "delete" | "rm" | "del") => "Try: cloudmail mailbox remove <email> --yes".to_string(),
        ("mailbox", "edit" | "update") => "Try: cloudmail mailbox set <email> --name \"<name>\"".to_string(),
        ("user", "ls") => "Try: cloudmail user list".to_string(),
        ("user", "add" | "create") => "Try: cloudmail user invite <name> --mailbox <address>".to_string(),
        ("user", "delete" | "remove" | "rm") => "Try: cloudmail user revoke <name> --yes".to_string(),
        ("machine", "ls") => "Try: cloudmail machine list".to_string(),
        ("machine", "delete" | "rm" | "revoke") => "Try: cloudmail machine remove <id> --yes".to_string(),
        ("mcp", "ls") => "Try: cloudmail mcp list".to_string(),
        ("mcp", "delete" | "remove" | "rm" | "disconnect") => "Try: cloudmail mcp revoke <id> --yes".to_string(),
        ("settings", "show" | "list") => "Try: cloudmail settings get".to_string(),
        ("config", "get" | "list") => "Try: cloudmail config show".to_string(),
        _ => return None,
    };
    Some(hint)
}

fn unknown_flag_hint(path: &str, current: &Command, bad_raw: &str) -> String {
    let flag_token = bad_raw.split('=').next().unwrap_or(bad_raw);
    let stripped = flag_token.trim_start_matches('-').to_ascii_lowercase();

    let cmd_flags: Vec<String> = current
        .get_arguments()
        .filter(|a| !a.is_hide_set() && !a.is_global_set() && !matches!(a.get_id().as_str(), "help" | "version"))
        .filter_map(|a| a.get_long().map(|l| format!("--{l}")))
        .collect();
    let cmd_names: Vec<&str> = cmd_flags.iter().map(|s| s.trim_start_matches("--")).collect();
    let global_names: Vec<&str> = GLOBAL_FLAGS.iter().map(|s| s.trim_start_matches("--")).collect();

    let help_cmd = if path.is_empty() {
        "cloudmail --help".to_string()
    } else {
        format!("cloudmail {path} --help")
    };
    let supported = if cmd_flags.is_empty() {
        String::new()
    } else {
        format!(" Supported flags: {}.", cmd_flags.join(", "))
    };

    // Curated cross-tool flag translations first.
    if let Some(special) = curated_flag_hint(path, &stripped, &cmd_names) {
        return format!("{special}{supported} Try: {help_cmd}");
    }

    // Closest valid flag on this command (then global flags).
    let closest = closest_match(&stripped, &cmd_names).or_else(|| closest_match(&stripped, &global_names));
    if let Some(best) = closest {
        return format!("Did you mean `--{best}`?{supported} Try: {help_cmd}");
    }

    if path.is_empty() {
        format!("`{flag_token}` is not a valid flag. Try: {help_cmd}")
    } else {
        format!("`{flag_token}` is not supported on `cloudmail {path}`.{supported} Try: {help_cmd}")
    }
}

fn curated_flag_hint(path: &str, stripped: &str, cmd_names: &[&str]) -> Option<String> {
    let has = |name: &str| cmd_names.contains(&name);
    match (path, stripped) {
        ("search", "folder" | "mailbox" | "box") => {
            Some("Use `--in inbox|archive|sent` for folders (or `--to`/`--from` for addresses).".to_string())
        }
        ("search", "q" | "query") => Some("Pass search words positionally: `cloudmail search <words>`.".to_string()),
        ("search", "unread") => {
            Some("`search` has no `--unread`; use `cloudmail thread list --unread` or `cloudmail thread list --folder all --unread`.".to_string())
        }
        ("thread list", "mailbox" | "box") => {
            Some("Use `--folder <inbox|archive|sent|screener|blocked|all>` (or `cloudmail search --to <mailbox>`).".to_string())
        }
        ("mailbox add", "take-over-route") => {
            Some("Use `--yes` (`-y`) with `--route` (`cloudmail mailbox add <email> --route --yes`).".to_string())
        }
        ("setup", "take-over-routes" | "enable-routing") => {
            Some("Use `--yes` (`-y`) (`cloudmail setup <address> --yes`).".to_string())
        }
        ("setup", "mailbox") => {
            Some("Pass addresses positionally (`cloudmail setup <address[:direct]>`).".to_string())
        }
        ("draft create", "thread" | "thread-id" | "tid") => Some("Use `--reply-to <thread-id>`.".to_string()),
        ("watch", "tid" | "thread-id") => Some("Use `--thread <thread-id>`.".to_string()),
        (_, "body" | "text" | "content") if has("message") => {
            Some("Use `-m \"<text>\"` (`--message`) or `--message-file <path>`.".to_string())
        }
        (_, "max" | "top" | "per-page" | "page-size") if has("limit") => Some("Use `--limit <N>`.".to_string()),
        (_, "force" | "confirm") if has("yes") => Some("Use `--yes` after owner confirmation.".to_string()),
        _ => None,
    }
}

fn invalid_value_hint(path: &str, err: &clap::Error) -> String {
    let help_cmd = if path.is_empty() {
        "cloudmail --help".to_string()
    } else {
        format!("cloudmail {path} --help")
    };
    if let Some(ContextValue::Strings(vals)) = err.get(ContextKind::ValidValue)
        && !vals.is_empty()
    {
        return format!("Valid values: {}. Try: {help_cmd}", vals.join(", "));
    }
    format!("Try: {help_cmd}")
}

fn missing_arg_hint(path: &str) -> String {
    if let Some(ex) = docs::examples_for(path).and_then(|e| e.first()) {
        return format!("Try: {ex} (or `cloudmail {path} --help`)");
    }
    fallback_hint(path)
}

fn fallback_hint(path: &str) -> String {
    if path.is_empty() {
        "Try: cloudmail --help (or `cloudmail skill`)".to_string()
    } else {
        format!("Try: cloudmail {path} --help")
    }
}

/// Closest candidate within edit distance <= 2 (or strong prefix match), pure stdlib.
fn closest_match<'a>(needle: &str, candidates: &[&'a str]) -> Option<&'a str> {
    if needle.is_empty() {
        return None;
    }
    let mut best: Option<(&'a str, usize)> = None;
    for &cand in candidates {
        let d = edit_distance(needle, cand);
        let max_d = if needle.len() <= 3 { 1 } else { 2 };
        let prefix = needle.len() >= 3 && (cand.starts_with(needle) || needle.starts_with(cand));
        if (d <= max_d || prefix) && best.is_none_or(|(_, bd)| d < bd) {
            best = Some((cand, d));
        }
    }
    best.map(|(c, _)| c)
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0; b.len() + 1];
    for (i, &ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::Cli;
    use clap::CommandFactory;

    fn run(args: &[&str]) -> CliError {
        let cmd = Cli::command();
        let full: Vec<String> = std::iter::once("cloudmail")
            .chain(args.iter().copied())
            .map(str::to_string)
            .collect();
        let err = cmd.clone().try_get_matches_from(&full).unwrap_err();
        let raw: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        clap_error(&cmd, &raw, &err)
    }

    #[test]
    fn unknown_root_verbs_suggest_canonical_commands() {
        for (verb, expected) in [
            ("inbox", "Try: cloudmail sync"),
            ("archive", "Try: cloudmail sync --folder archive"),
            ("sent", "Try: cloudmail sync --folder sent"),
            ("blocked", "Try: cloudmail sync --folder blocked"),
            ("threads", "Try: cloudmail sync"),
            ("starred", "Try: rg '^starred: true' ~/Mail/Cloudmail/"),
            ("senders", "Try: cloudmail screener senders"),
            ("list", "Try: cloudmail sync"),
            ("messages", "Try: cloudmail sync"),
            ("mail", "Try: cloudmail sync"),
            ("read", "Try: cloudmail sync"),
            ("show", "Try: cloudmail sync"),
            ("delete", "Try: cloudmail thread delete <id> --yes"),
            ("commands", "Try: cloudmail --help"),
            ("agent-guide", "Try: cloudmail --help"),
            ("help", "Try: cloudmail --help"),
        ] {
            let e = run(&[verb]);
            let hint = e.hint.as_deref().unwrap_or("");
            assert!(hint.contains(expected), "{verb}: got {hint:?}");
        }
        let e = run(&["read", "t_123"]);
        assert_eq!(
            e.hint.as_deref(),
            Some("Try: rg -l t_123 ~/Mail/Cloudmail/ (after `cloudmail sync`)")
        );
        let e = run(&["help", "reply"]);
        assert_eq!(e.hint.as_deref(), Some("Try: cloudmail reply --help"));
        let e = run(&["delete", "t_123"]);
        assert_eq!(e.hint.as_deref(), Some("Try: cloudmail thread delete t_123 --yes"));
        let e = run(&["archive", "t_123"]);
        assert_eq!(e.hint.as_deref(), Some("Try: cloudmail thread archive t_123"));
        let e = run(&["thread", "show", "t_123"]);
        assert_eq!(
            e.hint.as_deref(),
            Some("Try: rg -l t_123 ~/Mail/Cloudmail/ (after `cloudmail sync`)")
        );
        let e = run(&["draft", "read", "d_99"]);
        assert_eq!(e.hint.as_deref(), Some("Try: read ~/Mail/Cloudmail/Drafts/<draft>.md"));
        let e = run(&["screener", "list"]);
        assert_eq!(e.hint.as_deref(), Some("Try: cloudmail screener"));
        let e = run(&["label", "threads", "Work"]);
        assert_eq!(e.hint.as_deref(), Some("Try: rg '^labels:.*Work' ~/Mail/Cloudmail/"));
    }

    #[test]
    fn missing_subcommand_and_nested_guesses_give_runnable_try_hints() {
        let e = run(&["thread"]);
        assert!(
            e.hint
                .as_deref()
                .unwrap_or("")
                .starts_with("Try: cloudmail thread archive"),
            "{e:?}"
        );
        let e = run(&["draft", "add", "--to", "a@b.com"]);
        assert!(
            e.hint
                .as_deref()
                .unwrap_or("")
                .contains("Try: cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run"),
            "{e:?}"
        );
        let e = run(&["serch"]);
        assert!(
            e.hint
                .as_deref()
                .unwrap_or("")
                .contains("rg <pattern> ~/Mail/Cloudmail/"),
            "{e:?}"
        );
    }

    #[test]
    fn unknown_flags_list_supported_flags_and_suggest_closest() {
        let e = run(&["search", "--revenue", "100"]);
        let hint = e.hint.as_deref().unwrap_or("");
        assert!(hint.contains("not supported on `cloudmail search`"), "{hint}");
        assert!(hint.contains("--from") && hint.contains("--attachment"), "{hint}");
        assert!(hint.contains("Try: cloudmail search --help"), "{hint}");

        let e = run(&["search", "--form", "alice@x.com"]);
        let hint = e.hint.as_deref().unwrap_or("");
        assert!(hint.contains("Did you mean `--from`?"), "{hint}");
        assert!(hint.contains("Try: cloudmail search --help"), "{hint}");

        let e = run(&["thread", "list", "--mailbox", "work"]);
        let hint = e.hint.as_deref().unwrap_or("");
        assert!(hint.contains("--folder"), "{hint}");
        assert!(hint.contains("Try: cloudmail thread list --help"), "{hint}");

        for (args, expected) in [
            (
                &["mailbox", "add", "a@b.com", "--route", "--take-over-route"][..],
                "--yes",
            ),
            (&["setup", "a@b.com", "--take-over-routes"][..], "--yes"),
            (&["setup", "a@b.com", "--enable-routing"][..], "--yes"),
            (&["setup", "--mailbox", "a@b.com"][..], "positionally"),
        ] {
            let e = run(args);
            let hint = e.hint.as_deref().unwrap_or("");
            assert!(hint.contains(expected) && hint.contains("Try: "), "{args:?}: {hint}");
        }
    }
}
