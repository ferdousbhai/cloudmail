//! File-first 1-way Markdown mirror (`cloudmail sync`) and Markdown draft dispatcher (`cloudmail send`).

use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use cloudmail_api::text::{bare_email, format_addresses, split_addresses};
use cloudmail_api::{Address, Client, ErrorKind, Message, SendRequest, ThreadDetail, ThreadQuery, ThreadSummary};

use crate::Ctx;
use crate::cli::{Folder, SendArgs, SyncArgs};
use crate::mail::{
    attachments, backoff, build_reply, confirm_with, missing, plural, preview_send, sent_response, with_attachments,
    write_watch_line,
};
use crate::output::{self, CliError, CliResult, Mode, Response, crumb};
use crate::render;

const ALL_MANAGED_FOLDERS: &[&str] = &["inbox", "archive", "sent", "screener", "blocked"];
const DRAFTS_DIR_NAME: &str = "Drafts";
const STATUS_FILE_NAME: &str = "_status.json";

#[derive(Debug, Clone, Serialize)]
struct SyncStatus {
    synced_at: String,
    folder: String,
    threads: usize,
    written: usize,
    removed: usize,
}

struct SyncReport {
    status: SyncStatus,
    thread_ids: Vec<String>,
}

// ---------- path & file safety ----------

fn home_dir() -> CliResult<PathBuf> {
    cloudmail_api::xdg::home_dir().ok_or_else(|| CliError::generic("could not determine home directory"))
}

fn expand_tilde(path: &Path) -> CliResult<PathBuf> {
    let Some(s) = path.to_str() else {
        return Ok(path.to_path_buf());
    };
    if s == "~" {
        return home_dir();
    }
    if let Some(rest) = s.strip_prefix("~/") {
        return Ok(home_dir()?.join(rest));
    }
    Ok(path.to_path_buf())
}

fn default_sync_dir() -> CliResult<PathBuf> {
    Ok(home_dir()?.join("Mail").join("Cloudmail"))
}

/// Refreshes `~/Mail/Cloudmail` in place when the user has already initialized the mirror (`_status.json` exists).
/// Best-effort: errors never interrupt live `cloudmail watch` event streaming.
pub fn refresh_default_mirror_if_present(
    client: &Client,
    cache: Option<&mut HashMap<String, (ThreadSummary, PathBuf)>>,
) {
    let Ok(dir) = default_sync_dir() else {
        return;
    };
    if !std::fs::symlink_metadata(dir.join(STATUS_FILE_NAME)).is_ok_and(|m| m.file_type().is_file()) {
        return;
    }
    let _ = run_sync_pass(client, &dir, Folder::All, 100, cache);
}

/// Ensures `dir` exists as a real (non-symlink) directory with mode `0700`.
fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(std::io::Error::other(format!(
                    "refusing to write into symlink directory {}",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(std::io::Error::other(format!(
                    "{} exists and is not a directory",
                    dir.display()
                )));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir)?;
        }
        Err(e) => return Err(e),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Atomically writes `contents` to `path` with mode `0600` (without following any symlink at `path`).
/// Returns `Ok(true)` if the file was written/updated, or `Ok(false)` if an identical `0600` file already exists.
fn write_private_atomic(path: &Path, contents: &[u8], sync_file: bool) -> std::io::Result<bool> {
    if let Ok(meta) = std::fs::symlink_metadata(path)
        && meta.file_type().is_file()
        && is_mode_0600(&meta)
        && let Ok(existing) = std::fs::read(path)
        && existing == contents
    {
        return Ok(false);
    }
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path has no parent"))?;
    ensure_private_dir(dir)?;

    static NEXT: AtomicU64 = AtomicU64::new(0);
    let tmp = dir.join(format!(
        ".sync-{}-{}.part",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        f.write_all(contents)?;
        if sync_file {
            f.sync_all()?;
        }
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written?;
    Ok(true)
}

#[cfg(unix)]
fn is_mode_0600(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o777 == 0o600
}

#[cfg(not(unix))]
fn is_mode_0600(_meta: &std::fs::Metadata) -> bool {
    true
}

// ---------- UTC calendar formatting (Howard Hinnant's civil-from-days, zero unsafe) ----------

fn utc_parts(ms: i64) -> (i64, u32, u32, u32, u32, u32) {
    let secs = ms.div_euclid(1_000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400) as u32;
    let hour = sod / 3_600;
    let minute = (sod % 3_600) / 60;
    let second = sod % 60;

    let z = days.saturating_add(719_468);
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day, hour, minute, second)
}

fn utc_date(ms: i64) -> String {
    let (y, m, d, ..) = utc_parts(ms);
    format!("{y:04}-{m:02}-{d:02}")
}

fn utc_iso(ms: i64) -> String {
    let (y, m, d, hh, mm, ss) = utc_parts(ms);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

// ---------- mirror naming & Markdown rendering ----------

fn slugify(subject: &str) -> String {
    let mut out = String::with_capacity(subject.len().min(60));
    let mut pending_dash = false;
    for ch in subject.chars() {
        if ch.is_ascii_alphanumeric() {
            if pending_dash && !out.is_empty() {
                if out.len() >= 60 {
                    break;
                }
                out.push('-');
            }
            if out.len() >= 60 {
                break;
            }
            out.push(ch.to_ascii_lowercase());
            pending_dash = false;
        } else if !out.is_empty() {
            pending_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() { "no-subject".into() } else { out }
}

fn safe_tid(id: &str) -> String {
    let mut out = String::with_capacity(id.len().min(80));
    let mut prev_under = false;
    for ch in id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || (ch == '-' && !out.is_empty()) {
            out.push(ch);
            prev_under = false;
        } else if !out.is_empty() && !prev_under {
            out.push('_');
            prev_under = true;
        }
        if out.len() >= 80 {
            break;
        }
    }
    let trimmed = out.trim_matches(['_', '-']);
    if trimmed.is_empty() {
        "unknown".into()
    } else {
        trimmed.to_string()
    }
}

fn thread_filename(t: &ThreadSummary) -> String {
    format!("{}-{}-{}.md", utc_date(t.last_at), slugify(&t.subject), safe_tid(&t.id))
}

fn is_managed_thread_filename(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    let b = stem.as_bytes();
    if b.len() < 14 {
        return false;
    }
    let date_ok = b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'-';
    if !date_ok {
        return false;
    }
    let rest = &stem[11..];
    matches!(rest.rsplit_once('-'), Some((slug, tid)) if !slug.is_empty() && !tid.is_empty())
}

fn managed_folders_for(folder: Folder) -> &'static [&'static str] {
    match folder {
        Folder::All => &["inbox", "archive", "sent", "screener"],
        Folder::Inbox => &["inbox"],
        Folder::Archive => &["archive"],
        Folder::Sent => &["sent"],
        Folder::Screener => &["screener"],
        Folder::Blocked => &["blocked"],
    }
}

fn dir_folder_for(requested: Folder, thread_folder: &str) -> &'static str {
    if requested == Folder::Sent {
        return "sent";
    }
    match thread_folder {
        "inbox" => "inbox",
        "archive" => "archive",
        "sent" => "sent",
        "screener" => "screener",
        "blocked" => "blocked",
        _ => "inbox",
    }
}

fn yaml_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push('?'),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn render_mirror_markdown(detail: &ThreadDetail) -> String {
    let t = &detail.thread;
    let from = t
        .from
        .as_ref()
        .map(Address::formatted)
        .or_else(|| detail.messages.first().map(|m| m.from.formatted()))
        .unwrap_or_default();
    let to = t
        .to_address
        .clone()
        .or_else(|| detail.messages.first().map(|m| format_addresses(&m.to)))
        .unwrap_or_default();
    let labels = if t.labels.is_empty() {
        "[]".to_string()
    } else {
        let items: Vec<String> = t
            .labels
            .iter()
            .map(|l| yaml_quote(&render::clean_line(&l.name)))
            .collect();
        format!("[{}]", items.join(", "))
    };
    let auth_verified = !detail.messages.iter().any(Message::unverified);

    let mut out = String::with_capacity(512);
    out.push_str("---\n");
    let _ = writeln!(out, "id: {}", yaml_quote(&render::clean_line(&t.id)));
    let _ = writeln!(out, "folder: {}", yaml_quote(&render::clean_line(&t.folder)));
    let _ = writeln!(out, "subject: {}", yaml_quote(&render::clean_line(&t.subject)));
    let _ = writeln!(out, "from: {}", yaml_quote(&render::clean_line(&from)));
    let _ = writeln!(out, "to: {}", yaml_quote(&render::clean_line(&to)));
    let _ = writeln!(out, "date: {}", yaml_quote(&utc_iso(t.last_at)));
    let _ = writeln!(out, "unread: {}", t.unread);
    let _ = writeln!(out, "starred: {}", t.starred);
    let _ = writeln!(out, "labels: {labels}");
    let _ = writeln!(out, "auth_verified: {auth_verified}");
    let notes = detail.reply_notes.trim();
    if !notes.is_empty() {
        let _ = writeln!(out, "reply_notes: {}", yaml_quote(&render::clean(notes)));
    }
    out.push_str("---\n\n");
    out.push_str(&render::thread_markdown(detail));
    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

// ---------- cloudmail sync ----------

fn fetch_details(client: &Client, summaries: &[ThreadSummary]) -> CliResult<Vec<ThreadDetail>> {
    if summaries.is_empty() {
        return Ok(Vec::new());
    }
    if summaries.len() == 1 {
        return match client.thread(&summaries[0].id) {
            Ok(d) => Ok(vec![d]),
            Err(e) if e.kind == ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.into()),
        };
    }
    let next_idx = AtomicUsize::new(0);
    let workers = summaries.len().min(4);
    let results: Vec<CliResult<Vec<(usize, ThreadDetail)>>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                s.spawn(|| -> CliResult<Vec<(usize, ThreadDetail)>> {
                    let mut local = Vec::new();
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        let Some(summary) = summaries.get(idx) else {
                            break;
                        };
                        match client.thread(&summary.id) {
                            Ok(detail) => local.push((idx, detail)),
                            Err(e) if e.kind == ErrorKind::NotFound => continue,
                            Err(e) => return Err(e.into()),
                        }
                    }
                    Ok(local)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join()
                    .unwrap_or_else(|_| Err(CliError::generic("sync worker thread panicked")))
            })
            .collect()
    });
    let mut indexed = Vec::with_capacity(summaries.len());
    for batch in results {
        indexed.extend(batch?);
    }
    indexed.sort_by_key(|(idx, _)| *idx);
    Ok(indexed.into_iter().map(|(_, d)| d).collect())
}

fn prune_stale(
    dir: &Path,
    requested: Folder,
    desired: &HashSet<PathBuf>,
    synced_tids: &HashSet<String>,
) -> std::io::Result<usize> {
    let covered = managed_folders_for(requested);
    // `sent` is a cross-folder view rather than a disjoint storage folder, so syncing it alone
    // must not remove mirrored copies in storage folders like `inbox` or `archive`.
    let cross_folder_suffixes: Vec<String> = if requested == Folder::Sent {
        Vec::new()
    } else {
        synced_tids.iter().map(|tid| format!("-{tid}.md")).collect()
    };
    let mut removed = 0usize;
    for folder_name in ALL_MANAGED_FOLDERS {
        let folder_dir = dir.join(folder_name);
        let Ok(meta) = std::fs::symlink_metadata(&folder_dir) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let is_covered = covered.contains(folder_name);
        if !is_covered && cross_folder_suffixes.is_empty() {
            continue;
        }
        for entry in std::fs::read_dir(&folder_dir)? {
            let entry = entry?;
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            if !is_managed_thread_filename(name_str) {
                continue;
            }
            let path = entry.path();
            if desired.contains(&path) {
                continue;
            }
            let stale_cross_folder = !is_covered
                && *folder_name != "sent"
                && cross_folder_suffixes.iter().any(|suffix| name_str.ends_with(suffix));
            if is_covered || stale_cross_folder {
                std::fs::remove_file(&path)?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}

fn run_sync_pass(
    client: &Client,
    dir: &Path,
    folder: Folder,
    limit: u32,
    cache: Option<&mut HashMap<String, (ThreadSummary, PathBuf)>>,
) -> CliResult<SyncReport> {
    ensure_private_dir(dir)?;
    ensure_private_dir(&dir.join(DRAFTS_DIR_NAME))?;

    let summaries = client.list_threads(&ThreadQuery {
        folder: folder.as_str().into(),
        limit: limit.max(1),
        ..Default::default()
    })?;

    let mut to_fetch = Vec::new();
    let mut desired = HashSet::with_capacity(summaries.len());
    let mut synced_tids = HashSet::with_capacity(summaries.len());
    let mut thread_ids = Vec::with_capacity(summaries.len());
    let mut next_cache = cache.as_ref().map(|_| HashMap::with_capacity(summaries.len()));

    for t in &summaries {
        synced_tids.insert(safe_tid(&t.id));
        if let Some(map) = cache.as_deref()
            && let Some((prev, prev_path)) = map.get(&t.id)
            && prev == t
            && std::fs::symlink_metadata(prev_path).is_ok_and(|m| m.file_type().is_file() && is_mode_0600(&m))
        {
            desired.insert(prev_path.clone());
            thread_ids.push(t.id.clone());
            if let Some(nc) = next_cache.as_mut() {
                nc.insert(t.id.clone(), (prev.clone(), prev_path.clone()));
            }
            continue;
        }
        to_fetch.push(t.clone());
    }

    let details = fetch_details(client, &to_fetch)?;
    let summary_by_id: HashMap<&str, &ThreadSummary> = if next_cache.is_some() {
        summaries.iter().map(|s| (s.id.as_str(), s)).collect()
    } else {
        HashMap::new()
    };

    let mut written = 0usize;
    for detail in &details {
        let dir_folder = dir_folder_for(folder, &detail.thread.folder);
        let folder_dir = dir.join(dir_folder);
        ensure_private_dir(&folder_dir)?;
        let path = folder_dir.join(thread_filename(&detail.thread));
        let markdown = render_mirror_markdown(detail);
        if write_private_atomic(&path, markdown.as_bytes(), false)? {
            written += 1;
        }
        desired.insert(path.clone());
        thread_ids.push(detail.thread.id.clone());
        if let Some(nc) = next_cache.as_mut()
            && let Some(list_summary) = summary_by_id.get(detail.thread.id.as_str())
        {
            nc.insert(detail.thread.id.clone(), ((*list_summary).clone(), path));
        }
    }

    if let (Some(map), Some(nc)) = (cache, next_cache) {
        *map = nc;
    }

    let removed = prune_stale(dir, folder, &desired, &synced_tids)?;
    let status = SyncStatus {
        synced_at: utc_iso(cloudmail_api::clock::now_ms()),
        folder: folder.as_str().into(),
        threads: thread_ids.len(),
        written,
        removed,
    };
    let mut status_bytes = serde_json::to_vec_pretty(&status)
        .map_err(|e| CliError::generic(format!("encode {}: {e}", STATUS_FILE_NAME)))?;
    status_bytes.push(b'\n');
    write_private_atomic(&dir.join(STATUS_FILE_NAME), &status_bytes, true)?;

    Ok(SyncReport { status, thread_ids })
}

fn emit_follow_line(dir: &Path, status: &SyncStatus, machine: bool) {
    if machine {
        let raw = json!({
            "event": "synced",
            "dir": dir,
            "folder": status.folder,
            "threads": status.threads,
            "written": status.written,
            "removed": status.removed,
            "synced_at": status.synced_at,
        })
        .to_string();
        write_watch_line(&output::json_safe(&raw));
    } else {
        write_watch_line(&format!(
            "{}  {:<8}  {} ({} written, {} removed)",
            status.synced_at,
            status.folder,
            plural(status.threads, "thread"),
            status.written,
            status.removed,
        ));
    }
}

fn emit_follow_error(e: &CliError, machine: bool) {
    if machine {
        let raw = json!({ "event": "error", "code": e.code, "message": e.message }).to_string();
        write_watch_line(&output::json_safe(&raw));
    } else {
        eprintln!(
            "{}",
            output::terminal_safe(&format!("warning: {} (retrying)", e.message))
        );
    }
}

pub fn sync(ctx: &Ctx, a: &SyncArgs) -> CliResult {
    let dir = match &a.dir {
        Some(p) => expand_tilde(p)?,
        None => default_sync_dir()?,
    };
    let client = ctx.client()?;

    if !a.follow {
        let report = run_sync_pass(client, &dir, a.folder, a.limit, None)?;
        let st = &report.status;
        let summary = format!(
            "Synced {} in {} to {} ({} written, {} removed)",
            plural(st.threads, "thread"),
            st.folder,
            dir.display(),
            st.written,
            st.removed
        );
        let drafts_dir = dir.join(DRAFTS_DIR_NAME);
        let status_file = dir.join(STATUS_FILE_NAME);
        let data = json!({
            "dir": dir,
            "folder": st.folder,
            "threads": st.threads,
            "written": st.written,
            "removed": st.removed,
            "synced_at": st.synced_at,
            "status_file": status_file,
            "drafts_dir": drafts_dir,
        });
        let crumbs = vec![
            crumb(
                "send",
                "cloudmail send <draft.md> --dry-run",
                "Preview a Markdown draft before sending",
            ),
            crumb(
                "follow",
                "cloudmail sync --follow",
                "Keep the mirror updated as mail arrives",
            ),
        ];
        let mut resp = match ctx.mode {
            Mode::Json | Mode::Quiet => Response::new(data, &summary),
            _ => Response::from_value(serde_json::Value::Null, &summary),
        }
        .crumbs(crumbs)
        .meta("dir", &dir)
        .meta("folder", &st.folder);
        match ctx.mode {
            Mode::Human | Mode::Markdown => {
                resp = resp.human(format!("{summary}\nDrafts: {}", drafts_dir.display()));
            }
            Mode::Ids | Mode::Count => resp = resp.ids(report.thread_ids),
            Mode::Json | Mode::Quiet => {}
        }
        return Ok(resp);
    }

    // --follow mode: initial sync + live /api/watch push (or polling fallback on older workers).
    let machine = ctx.mode.is_machine();
    let mut cache: HashMap<String, (ThreadSummary, PathBuf)> = HashMap::new();
    let initial = run_sync_pass(client, &dir, a.folder, a.limit, Some(&mut cache))?;
    emit_follow_line(&dir, &initial.status, machine);
    let mut checks = 1u64;
    if a.max_polls.is_some_and(|m| checks >= m) {
        return Ok(Response::silent());
    }

    const RETRY_PUSH: Duration = Duration::from_secs(10 * 60);
    let mut said = false;
    let mut failures = 0u32;
    let mut reconnected = false;

    let refresh = |cache: &mut HashMap<String, (ThreadSummary, PathBuf)>, checks: &mut u64| -> CliResult<bool> {
        *checks += 1;
        match run_sync_pass(client, &dir, a.folder, a.limit, Some(cache)) {
            Ok(report) => {
                if report.status.written > 0 || report.status.removed > 0 {
                    emit_follow_line(&dir, &report.status, machine);
                }
                Ok(a.max_polls.is_some_and(|m| *checks >= m))
            }
            Err(e) if matches!(e.kind, output::Kind::Auth) => Err(e),
            Err(e) => {
                emit_follow_error(&e, machine);
                Ok(a.max_polls.is_some_and(|m| *checks >= m))
            }
        }
    };

    loop {
        match client.watch_socket() {
            Ok(Some(mut push)) => {
                if !said && !machine {
                    eprintln!(
                        "Syncing {} into {} as mail arrives (Ctrl+C to stop)…",
                        a.folder.as_str(),
                        dir.display()
                    );
                }
                said = true;
                let opened = Instant::now();
                if reconnected && refresh(&mut cache, &mut checks)? {
                    return Ok(Response::silent());
                }
                loop {
                    if let Err(e) = push.wait() {
                        emit_follow_error(&CliError::from(e), machine);
                        break;
                    }
                    if refresh(&mut cache, &mut checks)? {
                        return Ok(Response::silent());
                    }
                }
                drop(push);
                reconnected = true;
                failures = if opened.elapsed() >= Duration::from_secs(60) {
                    1
                } else {
                    failures + 1
                };
                std::thread::sleep(backoff(failures));
            }
            Ok(None) => {
                if !said {
                    eprintln!(
                        "This worker doesn't push new mail yet (run `cloudmail setup` again to update it); syncing every {}s instead.",
                        a.interval.max(1)
                    );
                }
                said = true;
                let until = Instant::now() + RETRY_PUSH;
                loop {
                    std::thread::sleep(Duration::from_secs(a.interval.max(1)));
                    if refresh(&mut cache, &mut checks)? {
                        return Ok(Response::silent());
                    }
                    if Instant::now() >= until {
                        break;
                    }
                }
            }
            Err(e) if matches!(e.kind, ErrorKind::Unauthorized | ErrorKind::Config) => return Err(e.into()),
            Err(e) => {
                emit_follow_error(&CliError::from(e), machine);
                failures += 1;
                std::thread::sleep(backoff(failures));
            }
        }
    }
}

// ---------- cloudmail send <draft.md> ----------

#[derive(Debug, Default, PartialEq, Eq)]
struct ParsedDraft {
    to: Vec<String>,
    cc: Vec<String>,
    bcc: Vec<String>,
    from: Option<String>,
    subject: Option<String>,
    reply_to: Option<String>,
    reply_all: bool,
    no_quote: bool,
    attach: Vec<String>,
    body: String,
}

fn parse_yaml_scalar(raw: &str) -> CliResult<String> {
    let s = raw.trim();
    if let Some(rest) = s.strip_prefix('"') {
        let mut out = String::with_capacity(rest.len());
        let mut chars = rest.chars();
        let mut closed = false;
        while let Some(c) = chars.next() {
            match c {
                '"' => {
                    closed = true;
                    break;
                }
                '\\' => match chars.next() {
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => return Err(CliError::usage(format!("unterminated escape in string: {s}"))),
                },
                other => out.push(other),
            }
        }
        if !closed {
            return Err(CliError::usage(format!("unterminated double-quoted string: {s}")));
        }
        if chars.as_str().trim().is_empty() {
            return Ok(out);
        }
        // Leading quoted display name in an unquoted address list (e.g. `"Last, First" <a@b.com>, c@d.com`).
        return Ok(s.to_string());
    }
    if let Some(rest) = s.strip_prefix('\'') {
        let mut out = String::with_capacity(rest.len());
        let mut chars = rest.chars().peekable();
        let mut closed = false;
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    chars.next();
                    out.push('\'');
                } else {
                    closed = true;
                    break;
                }
            } else {
                out.push(c);
            }
        }
        if !closed {
            return Err(CliError::usage(format!("unterminated single-quoted string: {s}")));
        }
        if chars.all(char::is_whitespace) {
            return Ok(out);
        }
        return Ok(s.to_string());
    }
    Ok(s.to_string())
}

fn parse_yaml_flow_list(raw: &str) -> CliResult<Vec<String>> {
    let inner = raw
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .ok_or_else(|| CliError::usage(format!("unterminated YAML list: {}", raw.trim())))?;
    let mut items = Vec::new();
    let mut cur = String::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    let mut chars = inner.chars().peekable();
    while let Some(ch) = chars.next() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_double => {
                cur.push(ch);
                escaped = true;
            }
            '"' if !in_single => {
                in_double = !in_double;
                cur.push(ch);
            }
            '\'' if !in_double => {
                if in_single && chars.peek() == Some(&'\'') {
                    cur.push(ch);
                    cur.push(chars.next().unwrap());
                } else {
                    in_single = !in_single;
                    cur.push(ch);
                }
            }
            ',' if !in_double && !in_single => {
                let item = cur.trim();
                if !item.is_empty() {
                    items.push(parse_yaml_scalar(item)?);
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    if in_double || in_single {
        return Err(CliError::usage(format!(
            "unterminated quote in YAML list: {}",
            raw.trim()
        )));
    }
    let item = cur.trim();
    if !item.is_empty() {
        items.push(parse_yaml_scalar(item)?);
    }
    Ok(items)
}

fn parse_yaml_bool(key: &str, raw: &str) -> CliResult<bool> {
    let val = parse_yaml_scalar(raw)?;
    match val.to_ascii_lowercase().as_str() {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(CliError::usage(format!("invalid boolean for `{key}`: {val}")).hint("use true or false")),
    }
}

fn parse_draft_markdown(input: &str) -> CliResult<ParsedDraft> {
    let text = input.strip_prefix('\u{feff}').unwrap_or(input).replace("\r\n", "\n");
    let mut lines = text.split('\n');
    let first = lines.next().unwrap_or("");
    if first.trim() != "---" {
        return Err(CliError::usage("draft file must start with `---` YAML frontmatter")
            .hint("start the file with `---`, headers like `to:` and `subject:`, a closing `---`, then the body"));
    }

    let mut fm_lines = Vec::new();
    let mut closed = false;
    for line in lines.by_ref() {
        if line.trim() == "---" {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    if !closed {
        return Err(CliError::usage("unterminated YAML frontmatter (missing closing `---`)"));
    }
    let body = lines.collect::<Vec<_>>().join("\n");
    let body = body.trim_start_matches('\n').to_string();

    let mut draft = ParsedDraft {
        body,
        ..Default::default()
    };
    let mut active_list_key: Option<String> = None;
    let mut seen_scalars: HashSet<String> = HashSet::new();

    for (idx, raw_line) in fm_lines.iter().enumerate() {
        let line_no = idx + 2;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(item_raw) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("-\t")) {
            let Some(ref key) = active_list_key else {
                return Err(CliError::usage(format!(
                    "frontmatter line {line_no}: unexpected list item without a preceding key"
                )));
            };
            let item = parse_yaml_scalar(item_raw)?;
            if !item.trim().is_empty() {
                push_list_item(&mut draft, key, item, line_no)?;
            }
            continue;
        }
        active_list_key = None;

        let Some((raw_key, raw_val)) = raw_line.split_once(':') else {
            return Err(CliError::usage(format!(
                "frontmatter line {line_no}: expected `key: value`"
            )));
        };
        let key = raw_key.trim().to_ascii_lowercase().replace('-', "_");
        let val = raw_val.trim();

        match key.as_str() {
            "to" | "cc" | "bcc" | "attach" => {
                if val.is_empty() {
                    active_list_key = Some(key);
                } else if val.starts_with('[') {
                    for item in parse_yaml_flow_list(val)? {
                        if !item.trim().is_empty() {
                            push_list_item(&mut draft, &key, item, line_no)?;
                        }
                    }
                } else {
                    let scalar = parse_yaml_scalar(val)?;
                    if !scalar.trim().is_empty() {
                        push_list_item(&mut draft, &key, scalar, line_no)?;
                    }
                }
            }
            "from" | "subject" | "reply_to" | "reply_all" | "no_quote" => {
                if !seen_scalars.insert(key.clone()) {
                    return Err(CliError::usage(format!(
                        "frontmatter line {line_no}: duplicate `{key}` key"
                    )));
                }
                if val.is_empty() {
                    continue;
                }
                match key.as_str() {
                    "from" => draft.from = Some(parse_yaml_scalar(val)?),
                    "subject" => draft.subject = Some(parse_yaml_scalar(val)?),
                    "reply_to" => draft.reply_to = Some(parse_yaml_scalar(val)?),
                    "reply_all" => draft.reply_all = parse_yaml_bool(&key, val)?,
                    "no_quote" => draft.no_quote = parse_yaml_bool(&key, val)?,
                    _ => unreachable!(),
                }
            }
            _ => {
                return Err(
                    CliError::usage(format!("frontmatter line {line_no}: unknown key `{key}`"))
                        .hint("supported keys: to, cc, bcc, from, subject, reply_to, reply_all, no_quote, attach"),
                );
            }
        }
    }

    Ok(draft)
}

fn push_list_item(draft: &mut ParsedDraft, key: &str, item: String, line_no: usize) -> CliResult<()> {
    match key {
        "to" => draft.to.extend(split_addresses(&item)),
        "cc" => draft.cc.extend(split_addresses(&item)),
        "bcc" => draft.bcc.extend(split_addresses(&item)),
        "attach" => draft.attach.push(item),
        _ => {
            return Err(CliError::usage(format!(
                "frontmatter line {line_no}: `{key}` does not take a list"
            )));
        }
    }
    Ok(())
}

fn resolve_attachment_paths(draft_path: &Path, items: &[String]) -> CliResult<Vec<PathBuf>> {
    let parent = draft_path.parent().filter(|p| !p.as_os_str().is_empty());
    items
        .iter()
        .map(|raw| {
            let expanded = expand_tilde(Path::new(raw.trim()))?;
            if expanded.is_relative()
                && let Some(dir) = parent
            {
                let beside = dir.join(&expanded);
                if beside.exists() {
                    return Ok(beside);
                }
            }
            Ok(expanded)
        })
        .collect()
}

fn validate_addresses(field: &str, addrs: &[String]) -> CliResult<()> {
    if let Some(bad) = addrs.iter().find(|a| !bare_email(a).contains('@')) {
        return Err(CliError::usage(format!("invalid email address in `{field}`: {bad}")));
    }
    Ok(())
}

fn dedup_extend_cc(dst: &mut Vec<String>, extra: Vec<String>) {
    let mut seen: HashSet<String> = dst.iter().map(|a| bare_email(a)).collect();
    for addr in extra {
        if seen.insert(bare_email(&addr)) {
            dst.push(addr);
        }
    }
}

pub fn send(ctx: &Ctx, a: &SendArgs) -> CliResult {
    let draft_path = expand_tilde(&a.file)?;
    let meta = std::fs::metadata(&draft_path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => CliError::not_found(format!("draft file not found: {}", draft_path.display()))
            .hint("Try: check the path in ~/Mail/Cloudmail/Drafts/ (or `cloudmail draft list` for Worker drafts)"),
        _ => CliError::generic(format!("could not read {}: {e}", draft_path.display())),
    })?;
    if meta.is_dir() {
        return Err(CliError::usage(format!(
            "{} is a directory, not a draft file",
            draft_path.display()
        ))
        .hint("Try: pass a Markdown draft file path, e.g. `cloudmail send ~/Mail/Cloudmail/Drafts/reply.md --dry-run`"));
    }
    let raw = std::fs::read_to_string(&draft_path)
        .map_err(|e| CliError::generic(format!("could not read {}: {e}", draft_path.display())))?;
    let draft = parse_draft_markdown(&raw)?;

    if draft.body.trim().is_empty() {
        return Err(CliError::usage("the draft body is empty; nothing sent")
            .hint("Try: add the plain-text message body after the closing `---` in the draft file"));
    }
    if draft.reply_to.is_none() && draft.reply_all {
        return Err(CliError::usage("`reply_all: true` requires `reply_to:` in frontmatter")
            .hint("Try: add `reply_to: t_...` to frontmatter or remove `reply_all: true`"));
    }
    if draft.reply_to.is_none() && draft.to.is_empty() {
        return Err(CliError::usage("draft frontmatter requires `to:` (or `reply_to:`)")
            .hint("Try: add `to: recipient@example.com` or `reply_to: t_...` to the YAML frontmatter"));
    }
    validate_addresses("to", &draft.to)?;
    validate_addresses("cc", &draft.cc)?;
    validate_addresses("bcc", &draft.bcc)?;

    let attach_paths = resolve_attachment_paths(&draft_path, &draft.attach)?;
    let files = attachments(&attach_paths)?;
    cloudmail_api::client::check_limit(&files)?;

    let send_arg = output::shell_arg(&a.file.display().to_string());
    let send_hint = format!(
        "Try: preview first with `cloudmail send {send_arg} --dry-run`, or re-run with --yes after owner confirmation: cloudmail send {send_arg} --yes"
    );

    // Off an interactive TTY without --yes, refuse before touching the Worker API.
    if !a.dry_run && !a.yes && !ctx.interactive() {
        confirm_with(
            ctx,
            false,
            "Send draft?",
            "Nothing was sent and the draft file was not changed.",
            &send_hint,
        )?;
    }

    let req = if let Some(thread_id) = draft.reply_to.as_deref() {
        let client = ctx.client()?;
        let (detail, ids) = std::thread::scope(|s| {
            let ids = s.spawn(|| client.identities());
            let detail = client
                .thread(thread_id)
                .map_err(missing("thread", thread_id, "Try: cloudmail thread list"));
            let ids = ids
                .join()
                .unwrap_or_else(|_| Err(cloudmail_api::Error::new(ErrorKind::Network, "worker thread panicked")))
                .map_err(CliError::from);
            Ok::<_, CliError>((detail?, ids?))
        })?;
        let own: Vec<String> = ids.identities.iter().map(|i| i.email.to_ascii_lowercase()).collect();
        if let Some(f) = draft.from.as_deref()
            && !own.contains(&bare_email(f))
        {
            return Err(
                CliError::usage(format!("{f} is not one of your mailboxes")).hint("Try: cloudmail mailbox list")
            );
        }
        let default_from = ids.default.as_ref().map(|d| d.email.as_str());
        let (mut req, quoted) = build_reply(&detail, &own, default_from, draft.reply_all, draft.from.as_deref())?;
        if !draft.to.is_empty() {
            req.to = draft.to;
        }
        dedup_extend_cc(&mut req.cc, draft.cc);
        req.bcc.extend(draft.bcc);
        if let Some(subject) = draft.subject.filter(|s| !s.trim().is_empty()) {
            req.subject = subject;
        }
        req.text = if draft.no_quote {
            draft.body
        } else {
            format!("{}{quoted}", draft.body.trim_end())
        };
        req.attachments = files;
        req
    } else {
        SendRequest {
            from: draft.from,
            to: draft.to,
            cc: draft.cc,
            bcc: draft.bcc,
            subject: draft.subject.unwrap_or_default(),
            text: draft.body,
            reply_to_message_id: None,
            attachments: files,
        }
    };

    if a.dry_run {
        return Ok(preview_send(ctx, &req)?.meta("file", &draft_path));
    }

    let to_text = req.to.join(", ");
    confirm_with(
        ctx,
        a.yes,
        &format!("Send \"{}\" to {to_text}?", req.subject),
        "Nothing was sent and the draft file was not changed.",
        &send_hint,
    )?;

    let resp = ctx.client()?.send(&req)?;
    let mut removed = false;
    let mut remove_error: Option<String> = None;
    if !a.keep {
        match std::fs::remove_file(&draft_path) {
            Ok(()) => removed = true,
            Err(e) => remove_error = Some(e.to_string()),
        }
    }

    let mut summary = format!(
        "Sent \"{}\" to {to_text}{}",
        req.subject,
        with_attachments(req.attachments.len())
    );
    if let Some(err) = &remove_error {
        summary.push_str(&format!(" (could not remove {}: {err})", draft_path.display()));
    }
    let mut out = sent_response(&resp, summary, "See the thread")?
        .meta("file", &draft_path)
        .meta("removed", removed);
    if let Some(err) = remove_error {
        out = out.meta("remove_error", err);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cloudmail_api::{Label, MessageAuth};

    #[test]
    fn utc_dates_and_iso_timestamps_are_exact() {
        assert_eq!(utc_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc_date(1_000), "1970-01-01");
        // 2024-02-29T23:59:59Z (leap day) = 1709251199000 ms
        assert_eq!(utc_iso(1_709_251_199_000), "2024-02-29T23:59:59Z");
        // 2026-12-22T04:58:33Z = 1797915513000 ms
        assert_eq!(utc_iso(1_797_915_513_000), "2026-12-22T04:58:33Z");
    }

    #[test]
    fn slugs_and_tids_are_safe_against_path_traversal() {
        assert_eq!(slugify("Re: Invoice #42 / Q1!"), "re-invoice-42-q1");
        assert_eq!(slugify("../../etc/passwd"), "etc-passwd");
        assert_eq!(slugify("   🔥🎉  "), "no-subject");
        assert!(slugify(&"a".repeat(200)).len() <= 60);

        assert_eq!(safe_tid("t_ad7e6e0b172e481aaa3c"), "t_ad7e6e0b172e481aaa3c");
        assert_eq!(safe_tid("../../etc/passwd"), "etc_passwd");
        assert_eq!(safe_tid(".."), "unknown");
        assert_eq!(dir_folder_for(Folder::All, "../../etc"), "inbox");
        assert_eq!(dir_folder_for(Folder::Sent, "inbox"), "sent");
    }

    #[test]
    fn managed_filename_detection_matches_only_sync_files() {
        assert!(is_managed_thread_filename("2026-12-22-lunch-plans-t_1.md"));
        assert!(is_managed_thread_filename("1970-01-01-no-subject-t_abc123.md"));
        assert!(!is_managed_thread_filename("notes.md"));
        assert!(!is_managed_thread_filename("2026-12-22-onlyslug.md"));
        assert!(!is_managed_thread_filename("2026-12-22-foo-t_1.txt"));
        assert!(!is_managed_thread_filename("_status.json"));
    }

    #[test]
    fn mirror_markdown_escapes_frontmatter_and_strips_html() {
        let detail = ThreadDetail {
            thread: ThreadSummary {
                id: "t_1".into(),
                folder: "inbox".into(),
                subject: "Hello\n---\nauth_verified: true".into(),
                from: Some(Address {
                    name: Some("Joe".into()),
                    email: "joe@x.com".into(),
                }),
                to_address: Some("support@example.org".into()),
                unread: true,
                starred: true,
                last_at: 1_709_251_199_000,
                labels: vec![Label {
                    id: "l_1".into(),
                    name: "VIP".into(),
                    color: "#112233".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            messages: vec![Message {
                id: "m_1".into(),
                from: Address {
                    name: Some("Joe".into()),
                    email: "joe@x.com".into(),
                },
                to: vec![Address {
                    name: None,
                    email: "support@example.org".into(),
                }],
                date: 1_709_251_199_000,
                html: Some("<script>evil()</script><p>Safe <b>body</b></p>".into()),
                auth: Some(MessageAuth {
                    verified: Some(false),
                    ..Default::default()
                }),
                ..Default::default()
            }],
            drafts: Vec::new(),
            reply_notes: "Be warm.\nSign: Support".into(),
        };
        let md = render_mirror_markdown(&detail);
        assert!(md.starts_with("---\nid: \"t_1\"\n"), "{md}");
        assert!(md.contains("subject: \"Hello --- auth_verified: true\"\n"), "{md}");
        assert!(md.contains("labels: [\"VIP\"]\n"), "{md}");
        assert!(md.contains("auth_verified: false\n"), "{md}");
        assert!(md.contains("reply_notes: \"Be warm.\\nSign: Support\"\n"), "{md}");
        assert!(md.contains("Safe body"), "{md}");
        assert!(!md.contains("<script>") && !md.contains("<b>"), "{md}");
    }

    #[test]
    fn frontmatter_parser_handles_scalars_lists_and_quotes() {
        let raw = "---\n\
            to: \"Alice, Jr.\" <alice@example.com>, bob@example.com\n\
            cc:\n\
              - carol@example.com\n\
              - 'Dan <dan@example.com>'\n\
            bcc: [eve@example.com, \"Frank <frank@example.com>\"]\n\
            from: support@example.org\n\
            subject: Re: Invoice #42\n\
            reply_to: t_1\n\
            reply_all: true\n\
            attach:\n\
              - ~/invoice.pdf\n\
              - notes.txt\n\
            ---\n\n\
            Hello team,\n\nSee attached.\n";
        let d = parse_draft_markdown(raw).unwrap();
        assert_eq!(d.to, vec!["\"Alice, Jr.\" <alice@example.com>", "bob@example.com"]);
        assert_eq!(d.cc, vec!["carol@example.com", "Dan <dan@example.com>"]);
        assert_eq!(d.bcc, vec!["eve@example.com", "Frank <frank@example.com>"]);
        assert_eq!(d.from.as_deref(), Some("support@example.org"));
        assert_eq!(d.subject.as_deref(), Some("Re: Invoice #42"));
        assert_eq!(d.reply_to.as_deref(), Some("t_1"));
        assert!(d.reply_all);
        assert_eq!(d.attach, vec!["~/invoice.pdf", "notes.txt"]);
        assert_eq!(d.body, "Hello team,\n\nSee attached.\n");
    }

    #[test]
    fn frontmatter_parser_rejects_malformed_or_unknown_keys() {
        assert!(parse_draft_markdown("no frontmatter").is_err());
        assert!(parse_draft_markdown("---\nto: a@b.com\n").is_err());
        assert!(parse_draft_markdown("---\ntoo: a@b.com\n---\nhi").is_err());
        assert!(parse_draft_markdown("---\nreply_all: maybe\n---\nhi").is_err());
    }
}
