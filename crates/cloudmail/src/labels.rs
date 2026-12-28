//! Stars, labels and forwarding: Gmail's ways of keeping mail, beside HEY's, and sending a message on.

use serde_json::json;

use cloudmail_api::search::local_time_zone;
use cloudmail_api::{ErrorKind, ForwardRequest, Label, SearchQuery, SendRequest};

use crate::Ctx;
use crate::cli::*;
use crate::drafts::{draft_crumbs, show_human, show_markdown};
use crate::mail::{
    addresses, attachments, confirm_with, each, missing, plural, read_stdin, sent_response, shell_join, thread_crumbs,
    with_attachments,
};
use crate::output::{self, CliError, CliResult, Mode, Response, crumb, dim};
use crate::render::{self, clean_line, pad};

const LABELS_HINT: &str = "Try: cloudmail label list";

/// Threads a search finds, as `search` lists them.
fn listed(
    ctx: &Ctx,
    q: &SearchQuery,
    summary_suffix: String,
    empty_text: String,
    next_cmd: impl FnOnce(i64) -> String,
) -> CliResult {
    let threads = ctx.client()?.search_threads(q)?;
    let full_page = threads.len() as u32 >= q.limit.max(1);
    let oldest = threads.last().map(|t| t.last_at);
    let more_cmd = if full_page && let Some(before) = oldest {
        Some(next_cmd(before))
    } else {
        None
    };
    let summary = if more_cmd.is_some() {
        format!(
            "{} {summary_suffix} (limit {}; more available)",
            plural(threads.len(), "thread"),
            q.limit
        )
    } else {
        format!("{} {summary_suffix}", plural(threads.len(), "thread"))
    };
    let mut crumbs = thread_crumbs();
    if let Some(cmd) = &more_cmd {
        crumbs.push(crumb("more", cmd, "Next page"));
    }
    crate::sources::say(crate::sources::How::Listed, &threads);
    let mut resp = match ctx.mode {
        Mode::Json | Mode::Quiet => Response::new(&threads, summary),
        _ => Response::from_value(serde_json::Value::Null, summary),
    }
    .crumbs(crumbs)
    .meta("limit", q.limit);
    if full_page && let Some(before) = oldest {
        resp = resp.meta("has_more", true).meta("next_before", before);
    }
    match ctx.mode {
        Mode::Human => {
            let human = if threads.is_empty() {
                empty_text
            } else {
                let mut out = render::threads(&threads, true);
                if let Some(cmd) = &more_cmd {
                    out.push_str(&format!(
                        "\nShowing {} (limit {}, more available). Next: {cmd}",
                        threads.len(),
                        q.limit
                    ));
                }
                out
            };
            resp = resp.human(human);
        }
        Mode::Markdown => {
            let md = if threads.is_empty() {
                empty_text
            } else {
                render::threads_markdown(&threads)
            };
            resp = resp.markdown(md);
        }
        Mode::Ids | Mode::Count => resp = resp.ids(threads.into_iter().map(|t| t.id).collect()),
        Mode::Json | Mode::Quiet => {}
    }
    Ok(resp)
}

pub fn starred(ctx: &Ctx, a: &StarredArgs) -> CliResult {
    let q = SearchQuery {
        starred: true,
        page_before: a.before,
        ..SearchQuery::words("", a.limit)
    };
    listed(ctx, &q, "starred".into(), "No starred threads (0).".into(), |before| {
        format!("cloudmail starred --before {before} --limit {}", a.limit)
    })
}

/// A label's name for a summary, or what was asked for when it isn't known.
fn shown(l: &Label) -> String {
    clean_line(&l.name)
}

fn labels_human(list: &[Label]) -> String {
    if list.is_empty() {
        return "No labels (0).".into();
    }
    let w = list.iter().map(|l| l.name.chars().count()).max().unwrap_or(0).min(40);
    list.iter()
        .map(|l| {
            let counts = format!(
                "{} · {} unread",
                plural(l.threads.unwrap_or(0) as usize, "thread"),
                l.unread.unwrap_or(0)
            );
            format!(
                "{} {} {}",
                pad(&clean_line(&l.name), w),
                dim(&clean_line(&l.color)),
                dim(&counts)
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn label_crumbs(label: &str) -> Vec<output::Breadcrumb> {
    let label = output::shell_arg(label);
    vec![
        crumb(
            "apply",
            &format!("cloudmail label apply {label} <thread-id>"),
            "Put it on a thread",
        ),
        crumb(
            "threads",
            &format!("cloudmail label threads {label}"),
            "List its threads",
        ),
    ]
}

pub fn label(ctx: &Ctx, cmd: LabelCommand) -> CliResult {
    let client = ctx.client()?;
    let no_label = |label: &str| {
        let label = label.to_string();
        move |e: cloudmail_api::Error| -> CliError {
            if e.kind == ErrorKind::NotFound && e.message != "not found" {
                CliError::not_found(format!("no label {label}")).hint(LABELS_HINT)
            } else {
                e.into()
            }
        }
    };
    match cmd {
        LabelCommand::List => {
            let list = client.labels()?;
            let summary = plural(list.len(), "label");
            let mut crumbs = vec![crumb("create", "cloudmail label create <name>", "Make a label")];
            if let Some(first) = list.first() {
                crumbs.extend(label_crumbs(&first.name));
            }
            Ok(Response::new(&list, summary)
                .human(labels_human(&list))
                .ids(list.iter().map(|l| l.id.clone()).collect())
                .crumbs(crumbs))
        }
        LabelCommand::Create { name, color } => {
            let l = client.create_label(&name, color.as_deref())?;
            let summary = format!("Made label \"{}\" ({})", shown(&l), clean_line(&l.color));
            let crumbs = label_crumbs(&l.name);
            Ok(Response::new(&l, summary).ids(vec![l.id.clone()]).crumbs(crumbs))
        }
        LabelCommand::Rename { label, name } => {
            let l = client
                .update_label(&label, Some(&name), None)
                .map_err(no_label(&label))?;
            let summary = format!("Renamed label {} to \"{}\"", clean_line(&label), shown(&l));
            Ok(Response::new(&l, summary).ids(vec![l.id.clone()]))
        }
        LabelCommand::Color { label, color } => {
            let l = client
                .update_label(&label, None, Some(&color))
                .map_err(no_label(&label))?;
            let summary = format!("Label \"{}\" is now {}", shown(&l), clean_line(&l.color));
            Ok(Response::new(&l, summary).ids(vec![l.id.clone()]))
        }
        LabelCommand::Delete { labels, yes } => {
            confirm_with(
                ctx,
                yes,
                &format!("Delete {}? Their threads stay.", plural(labels.len(), "label")),
                "Nothing was deleted.",
                &format!(
                    "Try: re-run with --yes after owner confirmation: cloudmail label delete {} --yes",
                    shell_join(&labels)
                ),
            )?;
            let mut done = Vec::new();
            for label in &labels {
                client.delete_label(label).map_err(no_label(label)).map_err(|e| {
                    if done.is_empty() {
                        e
                    } else {
                        e.hint(format!("deleted before it: {}", done.join(", ")))
                    }
                })?;
                done.push(label.clone());
            }
            let summary = format!("Deleted {}", plural(done.len(), "label"));
            Ok(Response::new(json!({ "done": done }), summary).ids(done))
        }
        LabelCommand::Apply { label, threads } => {
            let verb = format!("labelled {}", clean_line(&label));
            each(&threads, &verb, |id| {
                client.label_thread(id, std::slice::from_ref(&label), &[]).map(drop)
            })
        }
        LabelCommand::Remove { label, threads } => {
            let verb = format!("no longer labelled {}", clean_line(&label));
            each(&threads, &verb, |id| {
                client.label_thread(id, &[], std::slice::from_ref(&label)).map(drop)
            })
        }
        LabelCommand::Threads { label, limit, before } => {
            let q = SearchQuery {
                label: Some(label.clone()),
                page_before: before,
                ..SearchQuery::words("", limit)
            };
            let cmd_label = output::shell_arg(&label);
            let label_clean = clean_line(&label);
            listed(
                ctx,
                &q,
                format!("labelled \"{label_clean}\""),
                format!("No threads labelled \"{label_clean}\" (0)."),
                |oldest| format!("cloudmail label threads {cmd_label} --before {oldest} --limit {limit}"),
            )
        }
    }
}

/// The note above a forward: -m, --message-file, or nothing (a forward needs no words of its own).
fn note(a: &ForwardArgs) -> CliResult<String> {
    Ok(match (&a.message, &a.message_file) {
        (Some(m), _) if m == "-" => read_stdin()?,
        (Some(m), _) => m.clone(),
        (None, Some(p)) if p.as_os_str() == "-" => read_stdin()?,
        (None, Some(p)) => {
            std::fs::read_to_string(p).map_err(|e| CliError::generic(format!("could not read {}: {e}", p.display())))?
        }
        (None, None) => String::new(),
    })
}

pub fn forward(ctx: &Ctx, a: &ForwardArgs) -> CliResult {
    let (to, cc, bcc) = (addresses(&a.to), addresses(&a.cc), addresses(&a.bcc));
    if to.is_empty() && cc.is_empty() && bcc.is_empty() && !a.draft {
        return Err(CliError::usage("--to needs at least one address")
            .hint("Try: pass --to <email>, or save as a draft with --draft"));
    }
    let message_id = a.id.starts_with("m_");
    if message_id && a.all {
        return Err(CliError::usage("--all forwards a thread: give a thread ID (t_…)")
            .hint("Try: cloudmail forward <thread-id> --all --to <email>"));
    }
    let text = note(a)?;
    let files = attachments(&a.attach)?;
    let client = ctx.client()?;
    let hint = "Try: cloudmail inbox (or `cloudmail thread read <thread-id>` for message IDs)";
    // A thread's forward goes out from the mailbox the thread came to, as a reply would; anything else, from the
    // first, unless --from says.
    let mut from = a.from.clone();
    let (forward_message_id, forward_thread_id) = if message_id {
        (Some(a.id.clone()), None)
    } else {
        let detail = client.thread(&a.id).map_err(missing("thread", &a.id, hint))?;
        if from.is_none()
            && let Some(to) = &detail.thread.to_address
        {
            let own: Vec<String> = client.identities()?.identities.into_iter().map(|i| i.email).collect();
            if cloudmail_api::text::identity_matches(&own, to) {
                from = Some(to.clone());
            }
        }
        if a.all {
            (None, Some(a.id.clone()))
        } else {
            // Gmail's Forward: the thread's latest message.
            let latest = detail
                .messages
                .last()
                .ok_or_else(|| CliError::not_found("the thread has no messages"))?;
            (Some(latest.id.clone()), None)
        }
    };
    let req = ForwardRequest {
        draft: SendRequest {
            from,
            to,
            cc,
            bcc,
            subject: a.subject.clone().unwrap_or_default(),
            text,
            reply_to_message_id: None,
            attachments: files,
        },
        forward_message_id,
        forward_thread_id,
        time_zone: local_time_zone(),
    };
    let what = if message_id { "message" } else { "thread" };
    let draft = client.forward_draft(&req).map_err(|e| {
        if e.kind == ErrorKind::NotFound {
            CliError::not_found(format!("no {what} {}", a.id)).hint(hint)
        } else {
            e.into()
        }
    })?;
    let with = with_attachments(draft.attachments.len());
    if a.draft {
        let summary = clean_line(&format!("Draft \"{}\"{with}, not sent", draft.subject));
        return Ok(Response::new(&draft, summary)
            .human(show_human(&draft))
            .markdown(show_markdown(&draft))
            .ids(vec![draft.id.clone()])
            .crumbs(draft_crumbs(&draft.id)));
    }
    let sent = client.send_draft(&draft.id).map_err(|e| {
        CliError::from(e).hint(format!(
            "it is kept as draft {0}: `cloudmail draft send {0}`",
            output::shell_arg(&draft.id)
        ))
    })?;
    let to_text = draft.to.iter().map(|t| t.display()).collect::<Vec<_>>().join(", ");
    let summary = clean_line(&format!("Forwarded \"{}\" to {to_text}{with}", draft.subject));
    sent_response(&sent, summary, "See the forward")
}
