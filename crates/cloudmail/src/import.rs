//! Streaming `.mbox`, `.eml`, and directory importer (`cloudmail import`).

use serde::Serialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use cloudmail_api::client::ImportOptions;
use cloudmail_api::text::human_size;
use cloudmail_api::{Client, Error as ApiError, ErrorKind};

use crate::Ctx;
use crate::cli::{ImportArgs, ImportFolder};
use crate::mail::plural;
use crate::output::{self, CliError, CliResult, Mode, Response, crumb, shell_arg};

/// Hard cap on a single raw `.eml` message (25 MiB).
pub const MAX_MESSAGE_BYTES: usize = 25 * 1024 * 1024;
/// Buffer cap for separator inspection when draining an oversized message line.
const SEP_INSPECT_CAP: usize = 512;
/// Bounded total bytes allowed in the concurrent upload queue at once.
const MAX_QUEUE_BYTES: usize = 32 * 1024 * 1024;
/// Maximum number of per-message errors retained in the JSON report.
const MAX_RECORDED_ERRORS: usize = 200;
/// Short exponential backoff delays (ms) for transient 429 / 5xx / network errors.
const RETRY_DELAYS_MS: &[u64] = &[200, 600, 1500];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputKind {
    Mbox,
    Eml,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InputFile {
    path: PathBuf,
    kind: InputKind,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DryRunReport {
    pub dry_run: bool,
    pub total: usize,
    pub would_import: usize,
    pub would_skip_spam: usize,
    pub would_skip_trash: usize,
    pub would_skip_draft: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub too_large: usize,
    pub inbox: usize,
    pub sent: usize,
    pub starred: usize,
    pub unread: usize,
    pub labels: Vec<String>,
    pub total_bytes: u64,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ImportItemError {
    pub source: String,
    pub index: usize,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ImportReport {
    pub imported: usize,
    pub duplicates: usize,
    pub skipped: usize,
    pub failed: usize,
    pub total: usize,
    pub errors: Vec<ImportItemError>,
}

// ---------- Entrypoint ----------

pub fn run(ctx: &Ctx, args: &ImportArgs) -> CliResult {
    let user = match args.user.as_deref() {
        Some(u) => {
            let trimmed = u.trim();
            if trimmed.is_empty() {
                return Err(CliError::usage("--user cannot be empty")
                    .hint("Try: pass a user name from `cloudmail user list` or omit --user"));
            }
            Some(trimmed.to_string())
        }
        None => None,
    };
    let inputs = discover_inputs(&args.paths)?;
    if args.dry_run {
        return run_dry(ctx, &inputs, args);
    }
    let client = ctx.client()?;
    let opts = ImportOptions {
        folder: args.folder.as_str().to_string(),
        user,
        include_spam: args.include_spam,
        include_trash: args.include_trash,
        preserve_labels: !args.no_labels,
        approve_sent: !args.no_approve_sent,
    };
    run_live(ctx, client, &inputs, &opts, args.concurrency as usize)
}

// ---------- Input discovery ----------

fn expand_tilde(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_path_buf();
    };
    if s == "~" {
        return cloudmail_api::xdg::home_dir().unwrap_or_else(|| path.to_path_buf());
    }
    if let Some(rest) = s.strip_prefix("~/")
        && let Some(home) = cloudmail_api::xdg::home_dir()
    {
        return home.join(rest);
    }
    path.to_path_buf()
}

fn discover_inputs(paths: &[PathBuf]) -> CliResult<Vec<InputFile>> {
    let mut files = Vec::new();
    for raw in paths {
        let path = expand_tilde(raw);
        let meta = std::fs::metadata(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                CliError::not_found(format!("no such file or directory: {}", path.display()))
                    .hint("Try: pass an existing .mbox file, .eml file, or directory")
            } else {
                CliError::generic(format!("{}: {e}", path.display()))
            }
        })?;
        if meta.is_dir() {
            collect_dir(&path, &mut files)?;
        } else if meta.is_file() {
            let kind = detect_explicit_file_kind(&path)?;
            files.push(InputFile { path, kind });
        } else {
            return Err(CliError::usage(format!(
                "not a regular file or directory: {}",
                path.display()
            )));
        }
    }
    if files.is_empty() {
        return Err(CliError::usage("no .mbox or .eml files found")
            .hint("Try: pass an .mbox file, an .eml file, or a directory containing them"));
    }
    Ok(files)
}

fn collect_dir(dir: &Path, out: &mut Vec<InputFile>) -> CliResult<()> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| CliError::generic(format!("{}: {e}", dir.display())))?
        .collect::<io::Result<Vec<_>>>()
        .map_err(|e| CliError::generic(format!("{}: {e}", dir.display())))?;
    entries.sort_by_key(|e| e.file_name());

    let parent_is_mbox_bundle = dir
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mbox"));

    for entry in entries {
        let ft = entry
            .file_type()
            .map_err(|e| CliError::generic(format!("{}: {e}", entry.path().display())))?;
        let path = entry.path();
        if ft.is_dir() {
            // `DirEntry::file_type` does not follow symlinks, preventing symlink directory cycles.
            collect_dir(&path, out)?;
            continue;
        }
        let is_file = ft.is_file() || (ft.is_symlink() && std::fs::metadata(&path).is_ok_and(|m| m.is_file()));
        if !is_file {
            continue;
        }
        if let Some(kind) = classify_by_name(&path, parent_is_mbox_bundle) {
            out.push(InputFile { path, kind });
        }
    }
    Ok(())
}

fn classify_by_name(path: &Path, parent_is_mbox_bundle: bool) -> Option<InputKind> {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if ext.eq_ignore_ascii_case("mbox") {
            return Some(InputKind::Mbox);
        }
        if ext.eq_ignore_ascii_case("eml") {
            return Some(InputKind::Eml);
        }
    }
    if parent_is_mbox_bundle
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("mbox"))
    {
        return Some(InputKind::Mbox);
    }
    None
}

fn detect_explicit_file_kind(path: &Path) -> CliResult<InputKind> {
    if let Some(kind) = classify_by_name(path, false) {
        return Ok(kind);
    }
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("mbox"))
    {
        return Ok(InputKind::Mbox);
    }
    // Extensionless files (e.g. Thunderbird's `Inbox`/`Sent`): sniff the first non-blank line.
    let file = File::open(path).map_err(|e| CliError::generic(format!("{}: {e}", path.display())))?;
    let mut reader = BufReader::with_capacity(8 * 1024, file);
    let mut first = true;
    let mut line = Vec::new();
    for _ in 0..32 {
        line.clear();
        let n = read_bounded_line(&mut reader, &mut line, SEP_INSPECT_CAP)
            .map_err(|e| CliError::generic(format!("{}: {e}", path.display())))?;
        if n == 0 {
            break;
        }
        let mut slice = line.as_slice();
        if first {
            first = false;
            if let Some(stripped) = slice.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
                slice = stripped;
            }
        }
        if blank_line_kind(slice).is_some() || slice.is_empty() {
            continue;
        }
        return Ok(if is_from_separator(slice) {
            InputKind::Mbox
        } else {
            InputKind::Eml
        });
    }
    Ok(InputKind::Eml)
}

// ---------- Streaming .mbox parser ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlankLine {
    Lf,
    CrLf,
}

impl BlankLine {
    fn as_bytes(self) -> &'static [u8] {
        match self {
            Self::Lf => b"\n",
            Self::CrLf => b"\r\n",
        }
    }
}

fn blank_line_kind(line: &[u8]) -> Option<BlankLine> {
    match line {
        b"\n" => Some(BlankLine::Lf),
        b"\r\n" => Some(BlankLine::CrLf),
        _ => None,
    }
}

fn strip_eol(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    line.strip_suffix(b"\r").unwrap_or(line)
}

fn trim_ascii_start(mut s: &[u8]) -> &[u8] {
    while let Some((&b, rest)) = s.split_first() {
        if b == b' ' || b == b'\t' {
            s = rest;
        } else {
            break;
        }
    }
    s
}

/// Checks whether a line is an RFC 4155 `From ` message separator (`From <addr|-> <date>`).
pub(crate) fn is_from_separator(line: &[u8]) -> bool {
    let line = strip_eol(line);
    let Some(rest) = line.strip_prefix(b"From ") else {
        return false;
    };
    let Some(sp) = rest.iter().position(|&b| b == b' ' || b == b'\t') else {
        return false;
    };
    let date = if sp == 0 {
        // Rare Unix mbox with empty envelope sender (`From  Mon Jan 01 ...`).
        trim_ascii_start(rest)
    } else {
        trim_ascii_start(&rest[sp + 1..])
    };
    looks_like_mbox_date(date)
}

fn looks_like_mbox_date(date: &[u8]) -> bool {
    let mut parts: [&[u8]; 8] = [b""; 8];
    let mut count = 0usize;
    let mut rest = date;
    while !rest.is_empty() && count < parts.len() {
        rest = trim_ascii_start(rest);
        if rest.is_empty() {
            break;
        }
        let end = rest.iter().position(|&b| b == b' ' || b == b'\t').unwrap_or(rest.len());
        parts[count] = &rest[..end];
        count += 1;
        rest = &rest[end..];
    }
    if count == 0 {
        return false;
    }

    // ISO-8601 fallback: `2024-01-01...`
    if is_iso_date_prefix(parts[0]) {
        return true;
    }

    if count < 5 {
        return false;
    }
    let weekday = parts[0].strip_suffix(b",").unwrap_or(parts[0]);
    if !is_weekday(weekday) {
        return false;
    }

    // Standard ctime / RFC 4155 / Google Takeout / Thunderbird / Apple Mail:
    // `Mon Jan 01 12:34:56 2024` or `Mon Jan 01 12:34:56 +0000 2024` or `Mon Jan 01 12:34:56 UTC 2024`
    if is_month(parts[1]) && is_day(parts[2]) && is_hms(parts[3]) {
        return parts[4..count].iter().any(|p| is_year(p));
    }

    // RFC 2822-ish: `Mon, 01 Jan 2024 12:34:56 +0000`
    if is_day(parts[1]) && is_month(parts[2]) && is_year(parts[3]) && is_hms(parts[4]) {
        return true;
    }

    false
}

fn is_weekday(s: &[u8]) -> bool {
    s.len() == 3
        && [b"mon", b"tue", b"wed", b"thu", b"fri", b"sat", b"sun"]
            .iter()
            .any(|w| s.eq_ignore_ascii_case(*w))
}

fn is_month(s: &[u8]) -> bool {
    s.len() == 3
        && [
            b"jan", b"feb", b"mar", b"apr", b"may", b"jun", b"jul", b"aug", b"sep", b"oct", b"nov", b"dec",
        ]
        .iter()
        .any(|m| s.eq_ignore_ascii_case(*m))
}

fn is_day(s: &[u8]) -> bool {
    if !(1..=2).contains(&s.len()) || !s.iter().all(u8::is_ascii_digit) {
        return false;
    }
    let val: u32 = s.iter().fold(0, |acc, &b| acc * 10 + u32::from(b - b'0'));
    (1..=31).contains(&val)
}

fn is_year(s: &[u8]) -> bool {
    if s.len() != 4 || !s.iter().all(u8::is_ascii_digit) {
        return false;
    }
    let val: u32 = s.iter().fold(0, |acc, &b| acc * 10 + u32::from(b - b'0'));
    (1900..=2999).contains(&val)
}

fn parse_two_digits(s: &[u8]) -> Option<u32> {
    if s.len() == 2 && s[0].is_ascii_digit() && s[1].is_ascii_digit() {
        Some(u32::from(s[0] - b'0') * 10 + u32::from(s[1] - b'0'))
    } else {
        None
    }
}

fn is_hms(s: &[u8]) -> bool {
    let mut parts = s.split(|&b| b == b':');
    let Some(h) = parts.next() else { return false };
    let Some(m) = parts.next() else { return false };
    let sec = parts.next();
    if parts.next().is_some() {
        return false;
    }
    let hour_ok = match h.len() {
        1 => h[0].is_ascii_digit(),
        2 => parse_two_digits(h).is_some_and(|v| v <= 23),
        _ => false,
    };
    let min_ok = parse_two_digits(m).is_some_and(|v| v <= 59);
    let sec_ok = sec.is_none_or(|s| parse_two_digits(s).is_some_and(|v| v <= 60));
    hour_ok && min_ok && sec_ok
}

fn is_iso_date_prefix(s: &[u8]) -> bool {
    s.len() >= 10
        && is_year(&s[0..4])
        && s[4] == b'-'
        && s[5].is_ascii_digit()
        && s[6].is_ascii_digit()
        && s[7] == b'-'
        && s[8].is_ascii_digit()
        && s[9].is_ascii_digit()
}

/// mboxrd unescaping: strips one leading `>` from lines matching `^>+From `.
pub(crate) fn unescape_mboxrd(line: &[u8]) -> &[u8] {
    let gt = line.iter().take_while(|&&b| b == b'>').count();
    if gt > 0 && line[gt..].starts_with(b"From ") {
        &line[1..]
    } else {
        line
    }
}

/// Reads up to one line ending at `\n` into `out`, keeping at most `cap` bytes in `out` and draining
/// any remainder until `\n` (or EOF). Returns the total bytes consumed from `reader` (0 on EOF).
fn read_bounded_line<R: Read>(reader: &mut BufReader<R>, out: &mut Vec<u8>, cap: usize) -> io::Result<usize> {
    out.clear();
    let mut total = 0usize;
    loop {
        let available = match reader.fill_buf() {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if available.is_empty() {
            return Ok(total);
        }
        let (take, done) = match available.iter().position(|&b| b == b'\n') {
            Some(at) => (at + 1, true),
            None => (available.len(), false),
        };
        if out.len() < cap {
            let keep = (cap - out.len()).min(take);
            out.extend_from_slice(&available[..keep]);
        }
        total = total.saturating_add(take);
        reader.consume(take);
        if done {
            return Ok(total);
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MboxItem {
    Message { index: usize, bytes: Vec<u8> },
    TooLarge { index: usize, size: usize },
}

/// Streaming constant-memory RFC 4155 / mboxrd reader.
pub(crate) struct MboxReader<R: Read> {
    reader: BufReader<R>,
    max_bytes: usize,
    eof: bool,
    started_file: bool,
    in_message: bool,
    msg_index: usize,
    msg_buf: Vec<u8>,
    oversized: bool,
    oversized_bytes: usize,
    pending_blank: Option<BlankLine>,
    line_buf: Vec<u8>,
}

impl<R: Read> MboxReader<R> {
    pub(crate) fn new(reader: R) -> Self {
        Self::with_max_bytes(reader, MAX_MESSAGE_BYTES)
    }

    pub(crate) fn with_max_bytes(reader: R, max_bytes: usize) -> Self {
        Self {
            reader: BufReader::with_capacity(64 * 1024, reader),
            max_bytes,
            eof: false,
            started_file: false,
            in_message: false,
            msg_index: 0,
            msg_buf: Vec::new(),
            oversized: false,
            oversized_bytes: 0,
            pending_blank: None,
            line_buf: Vec::with_capacity(1024),
        }
    }

    pub(crate) fn next_item(&mut self) -> io::Result<Option<MboxItem>> {
        if self.eof {
            return Ok(None);
        }
        loop {
            let cap = if self.oversized {
                SEP_INSPECT_CAP
            } else {
                self.max_bytes
                    .saturating_sub(self.msg_buf.len())
                    .max(SEP_INSPECT_CAP)
                    .saturating_add(64)
            };
            let total = read_bounded_line(&mut self.reader, &mut self.line_buf, cap)?;
            if total == 0 {
                self.eof = true;
                return Ok(self.finish_current());
            }
            let truncated = total > self.line_buf.len();
            if truncated {
                self.started_file = true;
                if !self.in_message {
                    self.in_message = true;
                    self.msg_index += 1;
                    self.oversized = true;
                    self.oversized_bytes = total;
                    self.pending_blank = None;
                    continue;
                }
                if let Some(prev) = self.pending_blank.take() {
                    self.push_static(prev.as_bytes());
                }
                self.mark_oversized(total);
                continue;
            }

            let mut start = 0usize;
            if !self.started_file {
                self.started_file = true;
                if self.line_buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
                    start = 3;
                }
            }

            if !self.in_message {
                let slice = &self.line_buf[start..];
                if slice.is_empty() || blank_line_kind(slice).is_some() {
                    continue;
                }
                self.in_message = true;
                self.msg_index += 1;
                self.oversized = false;
                self.oversized_bytes = 0;
                self.pending_blank = None;
                if is_from_separator(slice) {
                    continue;
                }
                self.push_line_unescaped(start);
                continue;
            }

            let slice = &self.line_buf[start..];
            if self.pending_blank.is_some() && is_from_separator(slice) {
                self.pending_blank = None;
                let finished = self.finish_current();
                self.in_message = true;
                self.msg_index += 1;
                self.oversized = false;
                self.oversized_bytes = 0;
                if finished.is_some() {
                    return Ok(finished);
                }
                continue;
            }

            if let Some(kind) = blank_line_kind(slice) {
                if let Some(prev) = self.pending_blank.replace(kind) {
                    self.push_static(prev.as_bytes());
                }
                continue;
            }

            if let Some(prev) = self.pending_blank.take() {
                self.push_static(prev.as_bytes());
            }
            self.push_line_unescaped(start);
        }
    }

    fn push_static(&mut self, bytes: &[u8]) {
        append_bounded(
            &mut self.msg_buf,
            &mut self.oversized,
            &mut self.oversized_bytes,
            self.max_bytes,
            bytes,
        );
    }

    fn push_line_unescaped(&mut self, start: usize) {
        let bytes = unescape_mboxrd(&self.line_buf[start..]);
        append_bounded(
            &mut self.msg_buf,
            &mut self.oversized,
            &mut self.oversized_bytes,
            self.max_bytes,
            bytes,
        );
    }

    fn mark_oversized(&mut self, extra_bytes: usize) {
        if self.oversized {
            self.oversized_bytes = self.oversized_bytes.saturating_add(extra_bytes);
        } else {
            self.oversized_bytes = self.msg_buf.len().saturating_add(extra_bytes);
            self.msg_buf = Vec::new();
            self.oversized = true;
        }
    }

    fn finish_current(&mut self) -> Option<MboxItem> {
        if !self.in_message {
            return None;
        }
        self.in_message = false;
        self.pending_blank = None;
        let index = self.msg_index;
        if self.oversized {
            let size = self.oversized_bytes;
            self.oversized = false;
            self.oversized_bytes = 0;
            return Some(MboxItem::TooLarge { index, size });
        }
        if self.msg_buf.is_empty() {
            return None;
        }
        let bytes = std::mem::take(&mut self.msg_buf);
        Some(MboxItem::Message { index, bytes })
    }
}

/// Appends `bytes` to `msg_buf` unless doing so would exceed `max_bytes`, in which case the buffer
/// is immediately freed and `oversized` is latched while continuing to count total message bytes.
fn append_bounded(
    msg_buf: &mut Vec<u8>,
    oversized: &mut bool,
    oversized_bytes: &mut usize,
    max_bytes: usize,
    bytes: &[u8],
) {
    if *oversized {
        *oversized_bytes = oversized_bytes.saturating_add(bytes.len());
        return;
    }
    if msg_buf.len().saturating_add(bytes.len()) > max_bytes {
        *oversized_bytes = msg_buf.len().saturating_add(bytes.len());
        *msg_buf = Vec::new();
        *oversized = true;
    } else {
        msg_buf.extend_from_slice(bytes);
    }
}

/// Reads a single `.eml` file with the 25 MiB cap.
fn read_eml_capped(path: &Path, max_bytes: usize) -> io::Result<MboxItem> {
    let meta = std::fs::metadata(path)?;
    let size = meta.len();
    if size > max_bytes as u64 {
        return Ok(MboxItem::TooLarge {
            index: 1,
            size: usize::try_from(size).unwrap_or(usize::MAX),
        });
    }
    let file = File::open(path)?;
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0).min(max_bytes));
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Ok(MboxItem::TooLarge {
            index: 1,
            size: bytes.len(),
        });
    }
    Ok(MboxItem::Message { index: 1, bytes })
}

// ---------- X-Gmail-Labels parsing for --dry-run ----------

/// Extracts all decoded `X-Gmail-Labels` tokens from the RFC 5322 header section of a raw message.
pub(crate) fn parse_gmail_labels(raw_eml: &[u8]) -> Vec<String> {
    let mut raw_values = Vec::new();
    let mut current: Option<String> = None;

    let mut pos = 0usize;
    while pos < raw_eml.len() {
        let line_end = raw_eml[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(raw_eml.len(), |i| pos + i + 1);
        let line = strip_eol(&raw_eml[pos..line_end]);
        pos = line_end;

        if line.is_empty() {
            // End of headers.
            break;
        }

        if line[0] == b' ' || line[0] == b'\t' {
            // Folded header continuation (normalize tabs so multi-word system labels stay intact).
            if let Some(val) = current.as_mut() {
                let text = String::from_utf8_lossy(line);
                if text.contains('\t') {
                    val.push_str(&text.replace('\t', " "));
                } else {
                    val.push_str(&text);
                }
            }
            continue;
        }

        if let Some(prev) = current.take() {
            raw_values.push(prev);
        }

        if let Some(colon) = line.iter().position(|&b| b == b':') {
            let name = &line[..colon];
            if name.eq_ignore_ascii_case(b"X-Gmail-Labels") {
                let value = trim_ascii_start(&line[colon + 1..]);
                current = Some(String::from_utf8_lossy(value).into_owned());
            }
        }
    }
    if let Some(prev) = current.take() {
        raw_values.push(prev);
    }

    let mut out = Vec::new();
    for raw in raw_values {
        let decoded = decode_rfc2047(&raw);
        split_csv_labels(&decoded, &mut out);
    }
    out
}

/// Decodes RFC 2047 encoded-words (`=?charset?Q|B?text?=`) in a header value.
fn decode_rfc2047(input: &str) -> String {
    if !input.contains("=?") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut pending_charset: Option<String> = None;
    let mut pending_bytes: Vec<u8> = Vec::new();

    let flush_pending = |charset: &mut Option<String>, bytes: &mut Vec<u8>, out: &mut String| {
        if let Some(cs) = charset.take() {
            let base = cs.split('*').next().unwrap_or(&cs);
            if base.eq_ignore_ascii_case("iso-8859-1") || base.eq_ignore_ascii_case("latin1") {
                for &b in bytes.iter() {
                    out.push(b as char);
                }
            } else {
                out.push_str(&String::from_utf8_lossy(bytes));
            }
            bytes.clear();
        }
    };

    while let Some(start) = rest.find("=?") {
        let before = &rest[..start];
        let only_ws = !before.is_empty() && before.bytes().all(|b| b == b' ' || b == b'\t');
        let after_prefix = &rest[start + 2..];

        if let Some((charset, decoded, consumed)) = parse_encoded_word(after_prefix) {
            if pending_charset.is_some() && (before.is_empty() || only_ws) {
                // RFC 2047 §6.2: linear whitespace between adjacent encoded-words is ignored.
                if pending_charset
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case(charset))
                {
                    pending_bytes.extend_from_slice(&decoded);
                } else {
                    flush_pending(&mut pending_charset, &mut pending_bytes, &mut out);
                    pending_charset = Some(charset.to_string());
                    pending_bytes = decoded;
                }
            } else {
                flush_pending(&mut pending_charset, &mut pending_bytes, &mut out);
                out.push_str(before);
                pending_charset = Some(charset.to_string());
                pending_bytes = decoded;
            }
            rest = &after_prefix[consumed..];
        } else {
            flush_pending(&mut pending_charset, &mut pending_bytes, &mut out);
            out.push_str(&rest[..start + 2]);
            rest = after_prefix;
        }
    }
    flush_pending(&mut pending_charset, &mut pending_bytes, &mut out);
    out.push_str(rest);
    out
}

fn parse_encoded_word(after_prefix: &str) -> Option<(&str, Vec<u8>, usize)> {
    let q1 = after_prefix.find('?')?;
    let charset = &after_prefix[..q1];
    if charset.is_empty() || charset.bytes().any(|b| b <= b' ') {
        return None;
    }
    let after_q1 = &after_prefix[q1 + 1..];
    let q2 = after_q1.find('?')?;
    if q2 != 1 {
        return None;
    }
    let enc = after_q1.as_bytes()[0];
    let after_q2 = &after_q1[2..];
    let end = after_q2.find("?=")?;
    let payload = &after_q2[..end];
    let bad_payload = match enc {
        // Gmail Takeout occasionally leaves literal spaces unencoded inside Q-words.
        b'Q' | b'q' => payload.bytes().any(|b| b < b' ' || b == b'?'),
        b'B' | b'b' => payload.bytes().any(|b| b <= b' ' || b == b'?'),
        _ => return None,
    };
    if bad_payload {
        return None;
    }
    let decoded = match enc {
        b'B' | b'b' => cloudmail_api::base64::decode(payload.as_bytes()).ok()?,
        b'Q' | b'q' => decode_q(payload),
        _ => return None,
    };
    let consumed = q1 + 1 + 2 + end + 2;
    Some((charset, decoded, consumed))
}

fn decode_q(s: &str) -> Vec<u8> {
    let hex = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    };
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'_' => {
                out.push(b' ');
                i += 1;
            }
            b'=' if i + 2 < bytes.len()
                && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) =>
            {
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    out
}

fn split_csv_labels(input: &str, out: &mut Vec<String>) {
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if in_quotes => {
                if chars.peek() == Some(&'"') {
                    cur.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            }
            '"' if cur.trim().is_empty() => {
                cur.clear();
                in_quotes = true;
            }
            '\\' if in_quotes => {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            }
            ',' if !in_quotes => {
                let t = cur.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    let t = cur.trim();
    if !t.is_empty() {
        out.push(t.to_string());
    }
}

fn is_gmail_system_label(label: &str) -> bool {
    let lower = label.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "inbox"
            | "sent"
            | "draft"
            | "drafts"
            | "spam"
            | "trash"
            | "starred"
            | "unread"
            | "opened"
            | "important"
            | "archived"
            | "chat"
            | "chats"
            | "muted"
            | "snoozed"
            | "scheduled"
            | "all mail"
            | "imap_deleted"
            | "imap_draft"
            | "imap_junk"
            | "imap_notjunk"
            | "category personal"
            | "category social"
            | "category promotions"
            | "category updates"
            | "category forums"
    ) || lower.starts_with("category ")
        || lower.starts_with("category_")
}

// ---------- Dry-run execution ----------

#[derive(Default)]
struct DryRunAcc {
    total: usize,
    would_import: usize,
    would_skip_spam: usize,
    would_skip_trash: usize,
    would_skip_draft: usize,
    too_large: usize,
    inbox: usize,
    sent: usize,
    starred: usize,
    unread: usize,
    /// Lowercased label -> first-seen display casing (BTreeMap keeps deterministic sorted order).
    labels: BTreeMap<String, String>,
    total_bytes: u64,
}

impl DryRunAcc {
    fn record_message(&mut self, raw: &[u8], args: &ImportArgs) {
        self.total += 1;
        self.total_bytes = self.total_bytes.saturating_add(raw.len() as u64);

        let labels = parse_gmail_labels(raw);
        let has = |target: &str| labels.iter().any(|l| l.eq_ignore_ascii_case(target));

        if has("spam") && !args.include_spam {
            self.would_skip_spam += 1;
            return;
        }
        if has("trash") && !args.include_trash {
            self.would_skip_trash += 1;
            return;
        }
        if has("draft") || has("drafts") {
            self.would_skip_draft += 1;
            return;
        }

        self.would_import += 1;
        let goes_inbox = match args.folder {
            ImportFolder::Inbox => true,
            ImportFolder::Archive => false,
            ImportFolder::Auto => has("inbox"),
        };
        if goes_inbox {
            self.inbox += 1;
        }
        if has("sent") {
            self.sent += 1;
        }
        if has("starred") {
            self.starred += 1;
        }
        if has("unread") {
            self.unread += 1;
        }
        if !args.no_labels {
            for label in labels {
                if !is_gmail_system_label(&label) && label.chars().count() <= 120 {
                    let key = label.to_ascii_lowercase();
                    self.labels.entry(key).or_insert(label);
                }
            }
        }
    }

    fn record_too_large(&mut self, size: usize) {
        self.total += 1;
        self.too_large += 1;
        self.total_bytes = self.total_bytes.saturating_add(size as u64);
    }

    fn finish(self) -> DryRunReport {
        DryRunReport {
            dry_run: true,
            total: self.total,
            would_import: self.would_import,
            would_skip_spam: self.would_skip_spam,
            would_skip_trash: self.would_skip_trash,
            would_skip_draft: self.would_skip_draft,
            too_large: self.too_large,
            inbox: self.inbox,
            sent: self.sent,
            starred: self.starred,
            unread: self.unread,
            labels: self.labels.into_values().collect(),
            total_bytes: self.total_bytes,
        }
    }
}

fn run_dry(ctx: &Ctx, inputs: &[InputFile], args: &ImportArgs) -> CliResult {
    let mut acc = DryRunAcc::default();
    for input in inputs {
        match input.kind {
            InputKind::Eml => match read_eml_capped(&input.path, MAX_MESSAGE_BYTES)
                .map_err(|e| CliError::generic(format!("{}: {e}", input.path.display())))?
            {
                MboxItem::Message { bytes, .. } => {
                    if !bytes.is_empty() {
                        acc.record_message(&bytes, args);
                    }
                }
                MboxItem::TooLarge { size, .. } => acc.record_too_large(size),
            },
            InputKind::Mbox => {
                let file =
                    File::open(&input.path).map_err(|e| CliError::generic(format!("{}: {e}", input.path.display())))?;
                let mut reader = MboxReader::new(file);
                while let Some(item) = reader
                    .next_item()
                    .map_err(|e| CliError::generic(format!("{}: {e}", input.path.display())))?
                {
                    match item {
                        MboxItem::Message { bytes, .. } => acc.record_message(&bytes, args),
                        MboxItem::TooLarge { size, .. } => acc.record_too_large(size),
                    }
                }
            }
        }
    }
    let report = acc.finish();
    let summary = dry_run_summary(&report);
    let human = dry_run_human(&report);

    let mut next_cmd = String::from("cloudmail import");
    for p in &args.paths {
        next_cmd.push(' ');
        next_cmd.push_str(&shell_arg(&p.to_string_lossy()));
    }
    if let Some(u) = &args.user {
        next_cmd.push_str(" --user ");
        next_cmd.push_str(&shell_arg(u));
    }
    if args.folder != ImportFolder::Auto {
        next_cmd.push_str(" --folder ");
        next_cmd.push_str(args.folder.as_str());
    }
    if args.include_spam {
        next_cmd.push_str(" --include-spam");
    }
    if args.include_trash {
        next_cmd.push_str(" --include-trash");
    }
    if args.no_labels {
        next_cmd.push_str(" --no-labels");
    }
    if args.no_approve_sent {
        next_cmd.push_str(" --no-approve-sent");
    }

    let mut resp = match ctx.mode {
        Mode::Json | Mode::Quiet => Response::new(&report, &summary),
        _ => Response::from_value(serde_json::Value::Null, &summary),
    }
    .human(human);
    if report.would_import > 0 {
        resp = resp.crumbs(vec![crumb("import", &next_cmd, "Run the import")]);
    }
    Ok(resp)
}

fn dry_run_summary(r: &DryRunReport) -> String {
    if r.total == 0 {
        return "Dry run: 0 messages found".into();
    }
    let mut skipped = Vec::new();
    if r.would_skip_spam > 0 {
        skipped.push(format!("{} spam", r.would_skip_spam));
    }
    if r.would_skip_trash > 0 {
        skipped.push(format!("{} trash", r.would_skip_trash));
    }
    if r.would_skip_draft > 0 {
        skipped.push(format!("{} draft", r.would_skip_draft));
    }
    if r.too_large > 0 {
        skipped.push(format!("{} over 25 MiB", r.too_large));
    }
    if skipped.is_empty() {
        format!(
            "Dry run: {} of {} would import ({})",
            r.would_import,
            plural(r.total, "message"),
            human_size(i64::try_from(r.total_bytes).unwrap_or(i64::MAX))
        )
    } else {
        format!(
            "Dry run: {} of {} would import ({} skipped)",
            r.would_import,
            plural(r.total, "message"),
            skipped.join(", ")
        )
    }
}

fn dry_run_human(r: &DryRunReport) -> String {
    if r.total == 0 {
        return "No messages found (0).".into();
    }
    let mut lines = vec![
        "Dry run (no mail uploaded)".to_string(),
        format!(
            "Messages:  {} total · {} to import ({})",
            r.total,
            r.would_import,
            human_size(i64::try_from(r.total_bytes).unwrap_or(i64::MAX))
        ),
    ];
    let mut skipped = Vec::new();
    if r.would_skip_spam > 0 {
        skipped.push(format!("{} spam", r.would_skip_spam));
    }
    if r.would_skip_trash > 0 {
        skipped.push(format!("{} trash", r.would_skip_trash));
    }
    if r.would_skip_draft > 0 {
        skipped.push(format!("{} draft", r.would_skip_draft));
    }
    if !skipped.is_empty() {
        lines.push(format!("Skipped:   {}", skipped.join(", ")));
    }
    if r.too_large > 0 {
        lines.push(format!("Too large: {} over 25 MiB", r.too_large));
    }
    let archive = r.would_import.saturating_sub(r.inbox);
    let mut folders = format!("{} inbox, {} archive", r.inbox, archive);
    if r.sent > 0 {
        folders.push_str(&format!(" ({} sent)", r.sent));
    }
    lines.push(format!("Folders:   {folders}"));
    if r.starred > 0 || r.unread > 0 {
        lines.push(format!("Flags:     {} starred, {} unread", r.starred, r.unread));
    }
    if !r.labels.is_empty() {
        lines.push(format!("Labels:    {}", r.labels.join(", ")));
    }
    lines.join("\n")
}

// ---------- Live bounded-concurrency execution ----------

struct WorkItem {
    source: String,
    index: usize,
    raw: Vec<u8>,
}

struct QueueState {
    items: VecDeque<WorkItem>,
    bytes: usize,
    closed: bool,
}

struct BoundedQueue {
    state: Mutex<QueueState>,
    not_empty: Condvar,
    not_full: Condvar,
    max_items: usize,
    max_bytes: usize,
}

impl BoundedQueue {
    fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            state: Mutex::new(QueueState {
                items: VecDeque::with_capacity(max_items),
                bytes: 0,
                closed: false,
            }),
            not_empty: Condvar::new(),
            not_full: Condvar::new(),
            max_items: max_items.max(1),
            max_bytes: max_bytes.max(MAX_MESSAGE_BYTES),
        }
    }

    fn push(&self, item: WorkItem, abort: &AtomicBool) -> bool {
        let len = item.raw.len();
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if abort.load(Ordering::Acquire) {
                return false;
            }
            let fits_count = guard.items.len() < self.max_items;
            let fits_bytes = guard.items.is_empty() || guard.bytes.saturating_add(len) <= self.max_bytes;
            if fits_count && fits_bytes {
                guard.bytes = guard.bytes.saturating_add(len);
                guard.items.push_back(item);
                self.not_empty.notify_one();
                return true;
            }
            guard = self.not_full.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn pop(&self, abort: &AtomicBool) -> Option<WorkItem> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if abort.load(Ordering::Acquire) {
                return None;
            }
            if let Some(item) = guard.items.pop_front() {
                guard.bytes = guard.bytes.saturating_sub(item.raw.len());
                self.not_full.notify_one();
                return Some(item);
            }
            if guard.closed {
                return None;
            }
            guard = self.not_empty.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn close(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.closed = true;
        self.not_empty.notify_all();
    }

    fn wake_all(&self) {
        let _guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        self.not_empty.notify_all();
        self.not_full.notify_all();
    }
}

struct LiveStats {
    total: AtomicUsize,
    imported: AtomicUsize,
    duplicates: AtomicUsize,
    skipped: AtomicUsize,
    failed: AtomicUsize,
    abort: AtomicBool,
    fatal: Mutex<Option<ApiError>>,
    errors: Mutex<Vec<ImportItemError>>,
    thread_ids: Option<Mutex<(Vec<String>, HashSet<String>)>>,
    progress: Option<Mutex<ProgressState>>,
}

struct ProgressState {
    last_draw: Instant,
    last_len: usize,
}

impl LiveStats {
    fn new(collect_ids: bool, show_progress: bool) -> Self {
        Self {
            total: AtomicUsize::new(0),
            imported: AtomicUsize::new(0),
            duplicates: AtomicUsize::new(0),
            skipped: AtomicUsize::new(0),
            failed: AtomicUsize::new(0),
            abort: AtomicBool::new(false),
            fatal: Mutex::new(None),
            errors: Mutex::new(Vec::new()),
            thread_ids: collect_ids.then(|| Mutex::new((Vec::new(), HashSet::new()))),
            progress: show_progress.then(|| {
                Mutex::new(ProgressState {
                    last_draw: Instant::now() - Duration::from_secs(1),
                    last_len: 0,
                })
            }),
        }
    }

    fn record_error(&self, source: String, index: usize, error: String) {
        self.failed.fetch_add(1, Ordering::Relaxed);
        let mut list = self.errors.lock().unwrap_or_else(|e| e.into_inner());
        if list.len() < MAX_RECORDED_ERRORS {
            list.push(ImportItemError { source, index, error });
        }
    }

    fn record_thread_id(&self, tid: &str) {
        if let Some(lock) = &self.thread_ids {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.1.insert(tid.to_string()) {
                guard.0.push(tid.to_string());
            }
        }
    }

    fn set_fatal(&self, err: ApiError, queue: &BoundedQueue) {
        let mut slot = self.fatal.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(err);
        }
        self.abort.store(true, Ordering::Release);
        queue.wake_all();
    }

    fn maybe_draw_progress(&self) {
        let Some(lock) = &self.progress else { return };
        let Ok(mut st) = lock.try_lock() else { return };
        if st.last_draw.elapsed() < Duration::from_millis(100) {
            return;
        }
        let imported = self.imported.load(Ordering::Relaxed);
        let duplicates = self.duplicates.load(Ordering::Relaxed);
        let skipped = self.skipped.load(Ordering::Relaxed);
        let failed = self.failed.load(Ordering::Relaxed);
        let done = imported + duplicates + skipped + failed;
        let line = format!(
            "Importing: {done} processed ({imported} imported, {duplicates} duplicates, {skipped} skipped, {failed} failed)"
        );
        let pad = st.last_len.saturating_sub(line.len());
        eprint!("\r{line}{}", " ".repeat(pad));
        let _ = io::stderr().flush();
        st.last_len = line.len();
        st.last_draw = Instant::now();
    }

    fn clear_progress(&self) {
        let Some(lock) = &self.progress else { return };
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        if st.last_len > 0 {
            eprint!("\r{}\r", " ".repeat(st.last_len));
            let _ = io::stderr().flush();
            st.last_len = 0;
        }
    }
}

fn is_fatal_error(err: &ApiError, opts: &ImportOptions) -> bool {
    matches!(err.kind, ErrorKind::WorkerOutdated | ErrorKind::Unauthorized)
        || (opts.user.is_some() && err.kind == ErrorKind::NotFound && err.message.to_ascii_lowercase().contains("user"))
}

fn is_retryable(kind: ErrorKind) -> bool {
    matches!(kind, ErrorKind::RateLimited | ErrorKind::Api | ErrorKind::Network)
}

fn sleep_interruptible(total_ms: u64, abort: &AtomicBool) {
    let mut left = total_ms;
    while left > 0 && !abort.load(Ordering::Acquire) {
        let step = left.min(50);
        std::thread::sleep(Duration::from_millis(step));
        left -= step;
    }
}

fn upload_with_retry(
    client: &Client,
    raw: &[u8],
    opts: &ImportOptions,
    abort: &AtomicBool,
) -> Result<cloudmail_api::client::ImportResponse, ApiError> {
    let mut attempt = 0usize;
    loop {
        match client.import_eml(raw, opts) {
            Ok(resp) => return Ok(resp),
            Err(e) if is_retryable(e.kind) && attempt < RETRY_DELAYS_MS.len() && !abort.load(Ordering::Acquire) => {
                sleep_interruptible(RETRY_DELAYS_MS[attempt], abort);
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

fn run_live(ctx: &Ctx, client: &Client, inputs: &[InputFile], opts: &ImportOptions, concurrency: usize) -> CliResult {
    let workers = concurrency.clamp(1, 10);
    let queue = BoundedQueue::new(workers * 2, MAX_QUEUE_BYTES);
    let show_progress = std::io::stderr().is_terminal() && ctx.mode == Mode::Human;
    let stats = LiveStats::new(matches!(ctx.mode, Mode::Ids | Mode::Count), show_progress);

    let producer_err: Option<CliError> = std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                while let Some(item) = queue.pop(&stats.abort) {
                    match upload_with_retry(client, &item.raw, opts, &stats.abort) {
                        Ok(resp) => match resp.status.as_str() {
                            "imported" => {
                                stats.imported.fetch_add(1, Ordering::Relaxed);
                                if let Some(tid) = resp.thread_id.as_deref() {
                                    stats.record_thread_id(tid);
                                }
                            }
                            "duplicate" => {
                                stats.duplicates.fetch_add(1, Ordering::Relaxed);
                            }
                            "skipped" => {
                                stats.skipped.fetch_add(1, Ordering::Relaxed);
                            }
                            other => {
                                stats.record_error(
                                    item.source,
                                    item.index,
                                    format!("unexpected import status: {other}"),
                                );
                            }
                        },
                        Err(err) if is_fatal_error(&err, opts) => {
                            stats.set_fatal(err, &queue);
                            break;
                        }
                        Err(err) => {
                            stats.record_error(item.source, item.index, err.message);
                        }
                    }
                    stats.maybe_draw_progress();
                }
            });
        }

        let res = stream_inputs(inputs, &queue, &stats);
        queue.close();
        res.err()
    });

    stats.clear_progress();

    if let Some(fatal) = stats.fatal.into_inner().unwrap_or_else(|e| e.into_inner()) {
        let mut err = CliError::from(fatal);
        let imported = stats.imported.load(Ordering::Relaxed);
        if imported > 0 {
            err.message = format!(
                "{} ({} imported before aborting)",
                err.message,
                plural(imported, "message")
            );
        }
        return Err(err);
    }
    if let Some(err) = producer_err {
        return Err(err);
    }

    let mut errors = stats.errors.into_inner().unwrap_or_else(|e| e.into_inner());
    errors.sort_by(|a, b| a.source.cmp(&b.source).then(a.index.cmp(&b.index)));

    let report = ImportReport {
        imported: stats.imported.load(Ordering::Relaxed),
        duplicates: stats.duplicates.load(Ordering::Relaxed),
        skipped: stats.skipped.load(Ordering::Relaxed),
        failed: stats.failed.load(Ordering::Relaxed),
        total: stats.total.load(Ordering::Relaxed),
        errors,
    };

    let summary = live_summary(&report);
    let human = live_human(&report);

    let mut crumbs = Vec::new();
    if report.imported > 0 {
        crumbs.push(crumb("inbox", "cloudmail thread list", "List Inbox threads"));
        crumbs.push(crumb(
            "archive",
            "cloudmail thread list --folder archive",
            "List archived threads",
        ));
        if opts.preserve_labels {
            crumbs.push(crumb("labels", "cloudmail label list", "List imported labels"));
        }
    }

    let mut resp = match ctx.mode {
        Mode::Json | Mode::Quiet => Response::new(&report, &summary),
        _ => Response::from_value(serde_json::Value::Null, &summary),
    }
    .human(human)
    .crumbs(crumbs);

    if report.failed > report.errors.len() {
        resp = resp.meta("errors_omitted", report.failed - report.errors.len());
    }
    if let Some(lock) = stats.thread_ids {
        let (ids, _) = lock.into_inner().unwrap_or_else(|e| e.into_inner());
        resp = resp.ids(ids);
    }
    Ok(resp)
}

fn stream_inputs(inputs: &[InputFile], queue: &BoundedQueue, stats: &LiveStats) -> CliResult<()> {
    for input in inputs {
        if stats.abort.load(Ordering::Acquire) {
            break;
        }
        let source = input.path.display().to_string();
        match input.kind {
            InputKind::Eml => match read_eml_capped(&input.path, MAX_MESSAGE_BYTES)
                .map_err(|e| CliError::generic(format!("{source}: {e}")))?
            {
                MboxItem::Message { index, bytes } => {
                    if bytes.is_empty() {
                        continue;
                    }
                    stats.total.fetch_add(1, Ordering::Relaxed);
                    if !queue.push(
                        WorkItem {
                            source,
                            index,
                            raw: bytes,
                        },
                        &stats.abort,
                    ) {
                        break;
                    }
                }
                MboxItem::TooLarge { index, size } => {
                    stats.total.fetch_add(1, Ordering::Relaxed);
                    stats.record_error(
                        source,
                        index,
                        format!(
                            "message exceeds 25 MiB limit ({})",
                            human_size(i64::try_from(size).unwrap_or(i64::MAX))
                        ),
                    );
                    stats.maybe_draw_progress();
                }
            },
            InputKind::Mbox => {
                let file = File::open(&input.path).map_err(|e| CliError::generic(format!("{source}: {e}")))?;
                let mut reader = MboxReader::new(file);
                while !stats.abort.load(Ordering::Acquire) {
                    let Some(item) = reader
                        .next_item()
                        .map_err(|e| CliError::generic(format!("{source}: {e}")))?
                    else {
                        break;
                    };
                    match item {
                        MboxItem::Message { index, bytes } => {
                            stats.total.fetch_add(1, Ordering::Relaxed);
                            if !queue.push(
                                WorkItem {
                                    source: source.clone(),
                                    index,
                                    raw: bytes,
                                },
                                &stats.abort,
                            ) {
                                break;
                            }
                        }
                        MboxItem::TooLarge { index, size } => {
                            stats.total.fetch_add(1, Ordering::Relaxed);
                            stats.record_error(
                                source.clone(),
                                index,
                                format!(
                                    "message exceeds 25 MiB limit ({})",
                                    human_size(i64::try_from(size).unwrap_or(i64::MAX))
                                ),
                            );
                            stats.maybe_draw_progress();
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

fn live_summary(r: &ImportReport) -> String {
    if r.total == 0 {
        return "No messages imported (0)".into();
    }
    let mut parts = Vec::new();
    if r.duplicates > 0 {
        parts.push(plural(r.duplicates, "duplicate"));
    }
    if r.skipped > 0 {
        parts.push(format!("{} skipped", r.skipped));
    }
    if r.failed > 0 {
        parts.push(format!("{} failed", r.failed));
    }
    if parts.is_empty() {
        format!("Imported {}", plural(r.imported, "message"))
    } else {
        format!("Imported {} ({})", plural(r.imported, "message"), parts.join(", "))
    }
}

fn live_human(r: &ImportReport) -> String {
    if r.total == 0 {
        return "No messages found (0).".into();
    }
    let mut out = format!(
        "Imported {} of {} ({} duplicates, {} skipped, {} failed)",
        r.imported,
        plural(r.total, "message"),
        r.duplicates,
        r.skipped,
        r.failed
    );
    if !r.errors.is_empty() {
        out.push_str("\n\nErrors:");
        for err in r.errors.iter().take(10) {
            out.push_str(&format!(
                "\n  {} #{}: {}",
                output::terminal_safe(&err.source),
                err.index,
                output::terminal_safe(&err.error)
            ));
        }
        if r.failed > 10 {
            out.push_str(&format!("\n  … and {} more", r.failed - 10));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect_mbox(input: &[u8]) -> Vec<MboxItem> {
        let mut r = MboxReader::new(input);
        let mut out = Vec::new();
        while let Some(item) = r.next_item().unwrap() {
            out.push(item);
        }
        out
    }

    #[test]
    fn splits_multi_message_mbox_lf_and_crlf() {
        let lf = concat!(
            "From 12345@xxx Mon Jan 01 12:34:56 +0000 2024\n",
            "From: alice@example.com\n",
            "Subject: First\n",
            "\n",
            "Hello one.\n",
            "\n",
            "From bob@example.com Tue Jan  2 08:05:00 2024\n",
            "From: bob@example.com\n",
            "Subject: Second\n",
            "\n",
            "Hello two.\n",
            "\n",
            "From - Wed Jan 03 09:00:00 UTC 2024\n",
            "From: carol@example.com\n",
            "Subject: Third\n",
            "\n",
            "Hello three.\n"
        );
        let items = collect_mbox(lf.as_bytes());
        assert_eq!(items.len(), 3);
        assert_eq!(
            items[0],
            MboxItem::Message {
                index: 1,
                bytes: b"From: alice@example.com\nSubject: First\n\nHello one.\n".to_vec(),
            }
        );
        assert_eq!(
            items[1],
            MboxItem::Message {
                index: 2,
                bytes: b"From: bob@example.com\nSubject: Second\n\nHello two.\n".to_vec(),
            }
        );
        assert_eq!(
            items[2],
            MboxItem::Message {
                index: 3,
                bytes: b"From: carol@example.com\nSubject: Third\n\nHello three.\n".to_vec(),
            }
        );

        let crlf = lf.replace('\n', "\r\n");
        let crlf_items = collect_mbox(crlf.as_bytes());
        assert_eq!(crlf_items.len(), 3);
        assert_eq!(
            crlf_items[0],
            MboxItem::Message {
                index: 1,
                bytes: b"From: alice@example.com\r\nSubject: First\r\n\r\nHello one.\r\n".to_vec(),
            }
        );
        assert_eq!(
            crlf_items[2],
            MboxItem::Message {
                index: 3,
                bytes: b"From: carol@example.com\r\nSubject: Third\r\n\r\nHello three.\r\n".to_vec(),
            }
        );
    }

    #[test]
    fn unescapes_mboxrd_from_lines_and_keeps_other_quotes() {
        let raw = concat!(
            "From a@example.com Mon Jan 01 00:00:00 +0000 2024\n",
            "From: a@example.com\n",
            "Subject: Quoting\n",
            "\n",
            ">From Alice yesterday\n",
            ">>From Bob before that\n",
            ">>>From Carol\n",
            "> Normal quote line\n",
            ">From: not a separator\n",
            "From the desk of Alice,\n",
            "no blank line before:\n",
            "From fake@example.com Mon Jan 01 00:00:00 +0000 2024\n"
        );
        let items = collect_mbox(raw.as_bytes());
        assert_eq!(items.len(), 1);
        let MboxItem::Message { bytes, .. } = &items[0] else {
            panic!("expected message");
        };
        let text = String::from_utf8_lossy(bytes);
        let expected_body = concat!(
            "From Alice yesterday\n",
            ">From Bob before that\n",
            ">>From Carol\n",
            "> Normal quote line\n",
            ">From: not a separator\n",
            "From the desk of Alice,\n",
            "no blank line before:\n",
            "From fake@example.com Mon Jan 01 00:00:00 +0000 2024\n"
        );
        assert!(text.ends_with(expected_body), "got:\n{text}");
    }

    #[test]
    fn preserves_multiple_empty_lines_and_ignores_prose_from_after_blank() {
        let raw = concat!(
            "\n\nFrom a@example.com Mon Jan 01 00:00:00 +0000 2024\n",
            "Subject: Blanks\n",
            "\n",
            "Para 1\n",
            "\n",
            "\n",
            "From the team at Acme\n",
            "\n",
            "Para 2\n",
            "\n",
            "\n",
            "From b@example.com Mon Jan 01 00:01:00 +0000 2024\n",
            "Subject: Second\n",
            "\n",
            "End"
        );
        let items = collect_mbox(raw.as_bytes());
        assert_eq!(items.len(), 2);
        let MboxItem::Message { bytes: b1, .. } = &items[0] else {
            panic!("expected message 1");
        };
        assert_eq!(
            String::from_utf8_lossy(b1),
            "Subject: Blanks\n\nPara 1\n\n\nFrom the team at Acme\n\nPara 2\n\n"
        );
        let MboxItem::Message { bytes: b2, .. } = &items[1] else {
            panic!("expected message 2");
        };
        assert_eq!(String::from_utf8_lossy(b2), "Subject: Second\n\nEnd");
    }

    #[test]
    fn caps_oversized_messages_at_25_mib_and_continues() {
        let mut data = Vec::new();
        data.extend_from_slice(b"From a@example.com Mon Jan 01 00:00:00 +0000 2024\nSubject: Small 1\n\nHi\n\n");
        data.extend_from_slice(b"From b@example.com Mon Jan 01 00:01:00 +0000 2024\nSubject: Huge\n\n");
        let chunk = vec![b'A'; 64 * 1024];
        // 26 MiB across many lines.
        for _ in 0..(26 * 16) {
            data.extend_from_slice(&chunk);
            data.push(b'\n');
        }
        data.extend_from_slice(b"\nFrom c@example.com Mon Jan 01 00:02:00 +0000 2024\nSubject: Small 2\n\nBye\n");

        let items = collect_mbox(&data);
        assert_eq!(items.len(), 3);
        assert!(matches!(items[0], MboxItem::Message { index: 1, .. }));
        match &items[1] {
            MboxItem::TooLarge { index, size } => {
                assert_eq!(*index, 2);
                assert!(*size > MAX_MESSAGE_BYTES);
            }
            other => panic!("expected TooLarge, got {other:?}"),
        }
        assert_eq!(
            items[2],
            MboxItem::Message {
                index: 3,
                bytes: b"Subject: Small 2\n\nBye\n".to_vec(),
            }
        );

        // Also test a single unbroken line exceeding a custom cap.
        let mut single_line = b"From a@x Mon Jan 01 00:00:00 2024\nSubject: Big\n\n".to_vec();
        single_line.extend(std::iter::repeat_n(b'Z', 4096));
        single_line.extend_from_slice(b"\n\nFrom b@x Mon Jan 01 00:01:00 2024\nSubject: Ok\n\nYes\n");
        let mut r = MboxReader::with_max_bytes(single_line.as_slice(), 1024);
        assert!(matches!(
            r.next_item().unwrap(),
            Some(MboxItem::TooLarge { index: 1, .. })
        ));
        assert_eq!(
            r.next_item().unwrap(),
            Some(MboxItem::Message {
                index: 2,
                bytes: b"Subject: Ok\n\nYes\n".to_vec(),
            })
        );
        assert_eq!(r.next_item().unwrap(), None);
    }

    #[test]
    fn parses_gmail_labels_folded_quoted_rfc2047_and_computes_dry_run_stats() {
        let msg_inbox = concat!(
            "X-Gmail-Labels: Inbox,Important,Starred,Unread,Category Personal,\r\n",
            " Work/2025,\"Receipts, Tax\",=?UTF-8?Q?Caf=C3=A9?=\r\n",
            "From: a@example.com\r\n",
            "Subject: One\r\n",
            "\r\n",
            "X-Gmail-Labels: BodyFake\r\n"
        );
        let parsed = parse_gmail_labels(msg_inbox.as_bytes());
        assert_eq!(
            parsed,
            vec![
                "Inbox",
                "Important",
                "Starred",
                "Unread",
                "Category Personal",
                "Work/2025",
                "Receipts, Tax",
                "Café"
            ]
        );

        let args = ImportArgs {
            paths: vec![],
            user: None,
            folder: ImportFolder::Auto,
            include_spam: false,
            include_trash: false,
            no_labels: false,
            no_approve_sent: false,
            concurrency: 4,
            dry_run: true,
        };
        let mut acc = DryRunAcc::default();
        acc.record_message(msg_inbox.as_bytes(), &args);
        acc.record_message(
            b"X-Gmail-Labels: Sent,Opened,Travel\nFrom: me@x.com\n\nSent mail\n",
            &args,
        );
        acc.record_message(b"X-Gmail-Labels: Spam\nFrom: bad@x.com\n\nSpam\n", &args);
        acc.record_message(b"X-Gmail-Labels: Trash,Inbox\nFrom: old@x.com\n\nTrash\n", &args);
        acc.record_message(b"X-Gmail-Labels: Draft\nFrom: me@x.com\n\nDraft\n", &args);
        acc.record_message(b"From: plain@x.com\nSubject: No labels\n\nPlain\n", &args);

        let report = acc.finish();
        assert!(report.dry_run);
        assert_eq!(report.total, 6);
        assert_eq!(report.would_import, 3);
        assert_eq!(report.would_skip_spam, 1);
        assert_eq!(report.would_skip_trash, 1);
        assert_eq!(report.would_skip_draft, 1);
        assert_eq!(report.inbox, 1);
        assert_eq!(report.sent, 1);
        assert_eq!(report.starred, 1);
        assert_eq!(report.unread, 1);
        assert_eq!(report.labels, vec!["Café", "Receipts, Tax", "Travel", "Work/2025"]);
        assert!(report.total_bytes > 0);

        // With --folder archive, --include-spam, --no-labels:
        let args2 = ImportArgs {
            folder: ImportFolder::Archive,
            include_spam: true,
            no_labels: true,
            ..args.clone()
        };
        let mut acc2 = DryRunAcc::default();
        acc2.record_message(msg_inbox.as_bytes(), &args2);
        acc2.record_message(b"X-Gmail-Labels: Spam\nFrom: bad@x.com\n\nSpam\n", &args2);
        let r2 = acc2.finish();
        assert_eq!(r2.would_import, 2);
        assert_eq!(r2.would_skip_spam, 0);
        assert_eq!(r2.inbox, 0);
        assert!(r2.labels.is_empty());

        // Gmail Takeout Q-word with literal space and >120-char custom label filtering match worker/src/import.ts.
        let spaced = parse_gmail_labels(b"X-Gmail-Labels: =?UTF-8?Q?Caf=C3=A9 Menu?=\r\n\r\n");
        assert_eq!(spaced, vec!["Café Menu"]);
        let long_label = "x".repeat(121);
        let mut acc3 = DryRunAcc::default();
        acc3.record_message(
            format!("X-Gmail-Labels: Inbox,{long_label},Short\n\nHi\n").as_bytes(),
            &args,
        );
        assert_eq!(acc3.finish().labels, vec!["Short"]);

        // Epoch-0 timezone offset year (1969) and single-digit hour are accepted; bogus day/time rejected.
        assert!(is_from_separator(b"From - Wed Dec 31 19:00:00 1969\n"));
        assert!(is_from_separator(b"From a@b.com Mon Jan 01 9:05:00 2024\n"));
        assert!(!is_from_separator(b"From a@b.com Mon Jan 32 12:00:00 2024\n"));
        assert!(!is_from_separator(b"From a@b.com Mon Jan 01 99:99:99 2024\n"));
    }
}
