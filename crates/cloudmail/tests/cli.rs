//! End-to-end tests: the real `cloudmail` binary against an in-process mock worker.

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};

mod support;

const NO_BUS: &str = "unix:path=/nonexistent/cloudmail-test-bus";
const NO_KEYCHAIN: &str = "/nonexistent/cloudmail-test.keychain-db";

#[derive(Debug, Clone)]
struct Req {
    method: String,
    path: String,
    body: Value,
    raw_body: Vec<u8>,
    content_type: String,
    auth: String,
}

struct Mock {
    url: String,
    log: Arc<Mutex<Vec<Req>>>,
}

fn mock(handler: impl Fn(&Req) -> (u16, Vec<u8>, &'static str) + Send + Sync + 'static) -> Mock {
    mock_push(handler, None)
}

/// What a stand-in worker with push does with a watcher's WebSocket: given it, and which connection it is (0 first).
type PushHandler = Arc<dyn Fn(cloudmail_api::ws::WebSocket<std::net::TcpStream>, usize) + Send + Sync>;

/// A stand-in worker that also takes `GET /api/watch` upgrades (with the test token), handing each socket to `push`.
fn mock_push(
    handler: impl Fn(&Req) -> (u16, Vec<u8>, &'static str) + Send + Sync + 'static,
    push: Option<PushHandler>,
) -> Mock {
    let connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let log = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let log2 = log.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let (handler, log, push, connections) = (handler.clone(), log2.clone(), push.clone(), connections.clone());
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        return;
                    }
                    let mut parts = line.split_whitespace();
                    let (method, path) = (
                        parts.next().unwrap_or("").to_string(),
                        parts.next().unwrap_or("").to_string(),
                    );
                    let (mut len, mut auth, mut content_type, mut upgrade, mut key) =
                        (0usize, String::new(), String::new(), false, String::new());
                    loop {
                        let mut h = String::new();
                        reader.read_line(&mut h).unwrap();
                        let h = h.trim_end();
                        if h.is_empty() {
                            break;
                        }
                        let (k, v) = h.split_once(':').unwrap_or((h, ""));
                        match k.to_ascii_lowercase().as_str() {
                            "content-length" => len = v.trim().parse().unwrap_or(0),
                            "authorization" => auth = v.trim().to_string(),
                            "content-type" => content_type = v.trim().to_string(),
                            "upgrade" => upgrade = v.trim().eq_ignore_ascii_case("websocket"),
                            "sec-websocket-key" => key = v.trim().to_string(),
                            _ => {}
                        }
                    }
                    let mut body = vec![0; len];
                    reader.read_exact(&mut body).unwrap();
                    let req = Req {
                        method,
                        path,
                        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
                        raw_body: body,
                        content_type,
                        auth,
                    };
                    log.lock().unwrap().push(req.clone());
                    if let Some(push) = push.as_ref().filter(|_| upgrade && req.path == "/api/watch")
                        && req.auth == "Bearer test-token"
                    {
                        let accept = cloudmail_api::ws::derive_accept_key(&key);
                        let head = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n\r\n"
                        );
                        stream.write_all(head.as_bytes()).unwrap();
                        let n = connections.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        push(cloudmail_api::ws::WebSocket::from_server_stream(stream), n);
                        return;
                    }
                    // Redeeming an invite is the one call without a token.
                    let (status, bytes, ctype) = if req.auth != "Bearer test-token" && req.path != "/api/connect" {
                        (401, br#"{"error":"unauthorized"}"#.to_vec(), "application/json")
                    } else {
                        handler(&req)
                    };
                    let head = format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\ncontent-disposition: attachment; filename*=UTF-8''menu%20card.pdf\r\n\r\n",
                        bytes.len()
                    );
                    if stream
                        .write_all(head.as_bytes())
                        .and_then(|_| stream.write_all(&bytes))
                        .is_err()
                    {
                        return;
                    }
                }
            });
        }
    });
    Mock { url, log }
}

fn ok(v: Value) -> (u16, Vec<u8>, &'static str) {
    (200, v.to_string().into_bytes(), "application/json")
}

fn thread_summary(id: &str, folder: &str, last_at: i64) -> Value {
    json!({
        "id": id, "subject": format!("Subject {id}"), "folder": folder, "snippet": "hi",
        "from": { "name": "Joe", "email": "joe@x.com" }, "to_address": "support@example.org",
        "message_count": 1, "unread": true, "has_attachments": true, "last_at": last_at
    })
}

fn detail() -> Value {
    json!({
        "thread": thread_summary("t_1", "inbox", 1000),
        "messages": [{
            "id": "m_1", "thread_id": "t_1", "outgoing": false,
            "from": { "name": "Joe", "email": "joe@x.com" },
            "to": [{ "name": "", "email": "support@example.org" }, { "name": "Ops", "email": "ops@x.com" }],
            "cc": [{ "name": "", "email": "hi@example.com" }], "reply_to": [],
            "subject": "Order", "date": 1000, "text": null,
            "html": "<p>Where is <b>it</b>?</p>", "message_id": "<a@x>",
            "attachments": [{ "id": "a_1", "filename": "menu card.pdf", "mime_type": "application/pdf", "size": 4, "inline": false }],
            "auth": { "dmarc": "fail", "spf": "pass", "dkim": null, "spam_score": null }
        }]
    })
}

fn default_handler(req: &Req) -> (u16, Vec<u8>, &'static str) {
    let p = req.path.as_str();
    match (req.method.as_str(), p) {
        ("GET", _) if p.starts_with("/api/senders?status=") => ok(json!({ "senders": [] })),
        ("GET", "/api/counts") => ok(json!({ "screener": 1, "inbox": 2, "inbox_unread": 1 })),
        ("GET", _) if p.starts_with("/api/threads?") => {
            if p.contains("since=2000") {
                ok(json!({ "threads": [thread_summary("t_new", "screener", 3000)] }))
            } else if p.contains("since=3000") {
                ok(json!({ "threads": [] }))
            } else if p.contains("limit=1&") || p.ends_with("limit=1") {
                ok(json!({ "threads": [thread_summary("t_top", "inbox", 2000)] }))
            } else if refinements(p).is_empty() {
                ok(json!({ "threads": [thread_summary("t_1", "inbox", 1000), thread_summary("t_2", "inbox", 900)] }))
            } else {
                // A refined search, which a current worker answers naming the refinements it applied.
                ok(json!({ "threads": [thread_summary("t_1", "inbox", 1000)], "refinements": refinements(p) }))
            }
        }
        ("GET", "/api/threads/t_1") => ok(detail()),
        ("GET", "/api/identities") => ok(json!({
            "identities": [{ "name": "Me", "email": "hi@example.com" }, { "name": "Support", "email": "support@example.org" }],
            "default": { "name": "Me", "email": "hi@example.com" }
        })),
        ("GET", "/api/screener") => ok(
            json!({ "senders": [{ "email": "new@y.com", "name": "New", "thread_count": 2, "last_subject": "Hello", "last_at": 5 }] }),
        ),
        ("GET", "/api/mailboxes") => {
            ok(json!({ "mailboxes": [{ "email": "hi@example.com", "name": "Me", "screen": true, "position": 0 }] }))
        }
        ("GET", "/api/settings") => ok(json!({ "settings": { "forward_to": "" } })),
        ("GET", "/api/attachments/a_1") => (200, b"%PDF".to_vec(), "application/pdf"),
        ("POST", "/api/threads/t_1/move") | ("POST", "/api/threads/t_1/read") => ok(json!({ "ok": true })),
        ("POST", "/api/senders/new%40y.com") => ok(json!({ "ok": true, "moved": 2 })),
        ("POST", _) if p.starts_with("/api/senders/") => ok(json!({ "ok": true, "moved": 0 })),
        ("POST", "/api/send") => ok(json!({ "ok": true, "thread_id": "t_1", "message": null })),
        ("PUT", "/api/mailboxes/support%40x.com") => ok(
            json!({ "ok": true, "mailbox": { "email": "support@x.com", "name": "X", "screen": false, "position": 1 } }),
        ),
        ("PATCH", "/api/settings") => ok(json!({ "ok": true, "settings": { "forward_to": req.body["forward_to"] } })),
        _ => (404, br#"{"error":"not found"}"#.to_vec(), "application/json"),
    }
}

/// The search refinements among a request's parameters, by the worker's names for them.
fn refinements(path: &str) -> Vec<String> {
    let known = [
        "from",
        "to",
        "subject",
        "exact",
        "any",
        "none",
        "date_since",
        "date_before",
        "in",
        "attachment",
        "starred",
        "label",
    ];
    path.split_once('?')
        .map_or("", |(_, query)| query)
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .filter(|(name, _)| known.contains(name))
        .map(|(name, _)| name.to_string())
        .collect()
}

/// A worker from before the refinements: it ignores them and names none.
fn older_worker(req: &Req) -> (u16, Vec<u8>, &'static str) {
    if req.method == "GET" && req.path.starts_with("/api/threads?") {
        return ok(json!({ "threads": [thread_summary("t_1", "inbox", 1000), thread_summary("t_2", "inbox", 900)] }));
    }
    default_handler(req)
}

fn temp_home(tag: &str) -> PathBuf {
    // Each call a folder of its own: tests run side by side, several with the same tag, and each removes its own.
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let d = std::env::temp_dir().join(format!("cloudmail-it-{tag}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn cloudmail(m: &Mock, args: &[&str], stdin: Option<&str>) -> Output {
    cloudmail_env(m, args, stdin, &[])
}

/// `cloudmail` with environment variables changed (Some) or removed (None) after the defaults.
fn cloudmail_env(m: &Mock, args: &[&str], stdin: Option<&str>, env: &[(&str, Option<&str>)]) -> Output {
    let home = temp_home("home");
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_cloudmail"));
    // Never the real session bus or login keychain: a test that needs one gives its own.
    cmd.env("DBUS_SESSION_BUS_ADDRESS", NO_BUS);
    cmd.env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN);
    cmd.args(args)
        // Nor the user's data directory: the CLI renames the app's old .desktop file in a mimeapps.list there.
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("HOME", &home)
        .env("CLOUDMAIL_API_URL", &m.url)
        .env("CLOUDMAIL_API_TOKEN", "test-token")
        .current_dir(&home)
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in env {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }
    let mut child = cmd.spawn().unwrap();
    if let Some(s) = stdin {
        child.stdin.take().unwrap().write_all(s.as_bytes()).unwrap();
    }
    let out = child.wait_with_output().unwrap();
    let _ = std::fs::remove_dir_all(&home);
    out
}

/// The JSON a command printed: its envelope on stdout when it worked, its error at the end of stderr when it failed,
/// with nothing on stdout then, so that a caller reading stdout never takes a failure for a result.
fn json_out(o: &Output) -> Value {
    let printed = if o.status.success() {
        &o.stdout
    } else {
        assert!(
            o.stdout.is_empty(),
            "a failure prints nothing on stdout: {}",
            String::from_utf8_lossy(&o.stdout)
        );
        // What the command said as it went (an install, a sign-in) comes first; the error is the last thing it says.
        let start = o.stderr.windows(2).rposition(|w| w == b"\n{").map_or(0, |i| i + 1);
        &o.stderr[start..]
    };
    serde_json::from_slice(printed).unwrap_or_else(|e| {
        panic!(
            "not JSON ({e}): {}\n{}",
            String::from_utf8_lossy(&o.stdout),
            String::from_utf8_lossy(&o.stderr)
        )
    })
}

/// Asserts that a command failed as Omarchy's command lines do, with exit 1, and that its error on stderr gives the
/// failure's class as `error.kind`: the old exit codes 2 to 5 are those kinds now.
macro_rules! assert_fails {
    ($o:expr, $kind:expr $(, $($msg:tt)+)?) => {{
        let o: &Output = &$o;
        assert_eq!(o.status.code(), Some(1) $(, $($msg)+)?);
        let v = json_out(o);
        assert_eq!(v["ok"], false, "{v}");
        assert_eq!(v["error"]["kind"], $kind, "{v}");
    }};
}

fn ids(v: &Value) -> Vec<String> {
    v["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap().to_string())
        .collect()
}

fn requests(m: &Mock) -> Vec<Req> {
    m.log.lock().unwrap().clone()
}

#[test]
fn thread_list_envelope_and_selectors() {
    let m = mock(default_handler);
    let o = cloudmail(&m, &["thread", "list"], None);
    assert!(o.status.success());
    let v = json_out(&o);
    assert_eq!(v["ok"], true);
    assert_eq!(v["summary"], "2 threads in inbox");
    assert_eq!(v["data"][0]["id"], "t_1");
    assert!(
        v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["command"] == "cloudmail thread read <thread-id>")
    );

    let o = cloudmail(&m, &["thread", "list", "--ids-only"], None);
    assert_eq!(String::from_utf8_lossy(&o.stdout), "t_1\nt_2\n");
    let o = cloudmail(&m, &["thread", "list", "--count"], None);
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "2");
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.path == "/api/threads?folder=inbox&limit=25")
    );
}

#[test]
fn a_thread_with_a_draft_waiting_says_so() {
    let m = mock(|r| {
        if r.method == "GET" && r.path.starts_with("/api/threads?") {
            let mut waiting = thread_summary("t_1", "inbox", 1000);
            waiting["has_draft"] = json!(true);
            // t_2 is as a worker from before the mark sends it: without one.
            return ok(json!({ "threads": [waiting, thread_summary("t_2", "inbox", 900)] }));
        }
        default_handler(r)
    });
    let v = json_out(&cloudmail(&m, &["thread", "list"], None));
    assert_eq!(
        (&v["data"][0]["has_draft"], &v["data"][1]["has_draft"]),
        (&json!(true), &json!(false))
    );
    let text = String::from_utf8(cloudmail(&m, &["thread", "list", "--styled"], None).stdout).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert!(
        lines[0].contains("Subject t_1") && lines[0].contains("✎ draft"),
        "{text}"
    );
    assert!(!lines[1].contains("draft"), "{text}");
    let table = String::from_utf8(cloudmail(&m, &["thread", "list", "--markdown"], None).stdout).unwrap();
    assert!(table.contains("**Subject t\\_1** (draft waiting)"), "{table}");
}

#[test]
fn thread_read_strips_html_and_flags_dmarc() {
    let m = mock(default_handler);
    let v = json_out(&cloudmail(&m, &["thread", "read", "t_1"], None));
    let msg = &v["data"]["messages"][0];
    assert_eq!(msg["text"], "Where is it?");
    assert!(msg.get("html").is_none());
    assert_eq!(msg["auth"]["dmarc"], "fail");
    assert!(
        !requests(&m).iter().any(|r| r.path.ends_with("/read")),
        "read must not mark read by default"
    );

    let o = cloudmail(&m, &["thread", "read", "t_1", "--styled"], None);
    let text = String::from_utf8_lossy(&o.stdout);
    assert!(text.contains("sender not verified (its domain"), "{text}");
    assert!(text.contains("menu card.pdf"));

    cloudmail(&m, &["thread", "read", "t_1", "--mark-read"], None);
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.path == "/api/threads/t_1/read" && r.body["unread"] == false)
    );
}

#[test]
fn screener_and_bulk_actions() {
    let m = mock(default_handler);
    let v = json_out(&cloudmail(&m, &["screener"], None));
    assert_eq!(v["data"][0]["email"], "new@y.com");

    let v = json_out(&cloudmail(&m, &["screener", "approve", "New <New@Y.com>"], None));
    assert_eq!(v["data"][0]["moved"], 2);
    let r = requests(&m)
        .into_iter()
        .find(|r| r.path == "/api/senders/new%40y.com")
        .unwrap();
    assert_eq!(r.body["status"], "approved");

    // A bad address anywhere in the list decides nobody.
    let o = cloudmail(&m, &["screener", "block", "other@y.com", "not-an-address"], None);
    assert_fails!(o, "usage");
    assert!(!requests(&m).iter().any(|r| r.path == "/api/senders/other%40y.com"));

    // A partial failure still archives what it can, but exits with the failure's code.
    let o = cloudmail(&m, &["thread", "archive", "t_1", "t_missing"], None);
    assert_fails!(o, "not_found");
    let v = json_out(&o);
    assert_eq!(v["ok"], false);
    assert_eq!(v["error"]["code"], "not_found");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("1 thread archived, 1 failed; t_missing: "),
        "{v}"
    );
    assert_eq!(v["error"]["hint"], "done: t_1");
    assert!(requests(&m).iter().any(|r| r.path == "/api/threads/t_1/move"));

    let o = cloudmail(&m, &["thread", "delete", "t_1"], None);
    assert_fails!(o, "usage");
    assert_eq!(json_out(&o)["error"]["code"], "confirmation_required");
    assert!(!requests(&m).iter().any(|r| r.method == "DELETE"));
}

#[test]
fn reply_uses_receiving_mailbox_and_threads() {
    let m = mock(default_handler);
    let v = json_out(&cloudmail(
        &m,
        &["reply", "t_1", "--all", "-m", "On its way", "--dry-run"],
        None,
    ));
    let req = &v["data"]["request"];
    assert_eq!(req["from"], "support@example.org");
    assert_eq!(req["to"], json!(["Joe <joe@x.com>"]));
    assert_eq!(req["cc"], json!(["Ops <ops@x.com>"]));
    assert_eq!(req["subject"], "Re: Order");
    assert_eq!(req["reply_to_message_id"], "m_1");
    assert!(req["text"].as_str().unwrap().starts_with("On its way\n\nOn "));
    assert!(req["text"].as_str().unwrap().contains("> Where is it?"));
    assert!(
        !requests(&m).iter().any(|r| r.path == "/api/send"),
        "dry run must not send"
    );

    let o = cloudmail(&m, &["reply", "t_1", "--no-quote"], Some("Thanks!\n"));
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
    let sent = requests(&m).into_iter().find(|r| r.path == "/api/send").unwrap();
    assert_eq!(sent.body["text"], "Thanks!\n");
    assert_eq!(sent.body["reply_to_message_id"], "m_1");
}

#[test]
fn compose_from_stdin_and_mailbox_settings() {
    let m = mock(default_handler);
    let o = cloudmail(
        &m,
        &[
            "compose",
            "--to",
            "a@b.com, \"Last, First\" <c@d.com>",
            "--subject",
            "Hi",
        ],
        Some("Body\n"),
    );
    assert!(o.status.success());
    let sent = requests(&m).into_iter().find(|r| r.path == "/api/send").unwrap();
    assert_eq!(sent.body["to"], json!(["a@b.com", "\"Last, First\" <c@d.com>"]));
    assert_eq!(sent.body["text"], "Body\n");

    let o = cloudmail(
        &m,
        &["mailbox", "add", "support@x.com", "--name", "X", "--direct"],
        None,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
    let put = requests(&m).into_iter().find(|r| r.method == "PUT").unwrap();
    assert_eq!(put.body, json!({ "name": "X", "screen": false }));

    let v = json_out(&cloudmail(&m, &["settings", "set", "forward-to", ""], None));
    assert_eq!(v["data"]["forward_to"], "");
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.method == "PATCH" && r.body == json!({ "forward_to": "" }))
    );
}

#[test]
fn reply_notes_are_set_per_mailbox_and_read_with_the_thread() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/mailboxes") => ok(json!({ "mailboxes": [
            { "email": "hi@example.com", "name": "Me", "screen": true, "position": 0, "reply_notes": "" },
            { "email": "support@example.org", "name": "Support", "screen": false, "position": 1, "reply_notes": "Warm." },
        ] })),
        ("PUT", "/api/mailboxes/support%40example.org") => ok(json!({ "ok": true, "mailbox": {
            "email": "support@example.org", "name": "Support", "screen": false, "position": 1,
            "reply_notes": r.body["reply_notes"].as_str().unwrap_or("Warm.").trim(),
        } })),
        // A worker from before reply notes: it takes the rest and says nothing of them.
        ("PUT", "/api/mailboxes/hi%40example.com") => ok(
            json!({ "ok": true, "mailbox": { "email": "hi@example.com", "name": "Me", "screen": true, "position": 0 } }),
        ),
        ("GET", "/api/threads/t_1") => {
            let mut d = detail();
            d["reply_notes"] = json!("Warm and brief.\nSign off: The Support Team");
            ok(d)
        }
        _ => default_handler(r),
    });

    let o = cloudmail(
        &m,
        &["mailbox", "set", "support@example.org", "--reply-notes", "-"],
        Some("Warm and brief.\nSign off: The Support Team\n"),
    );
    let v = json_out(&o);
    assert_eq!(
        v["data"]["reply_notes"], "Warm and brief.\nSign off: The Support Team",
        "{v}"
    );
    let put = requests(&m).into_iter().find(|r| r.method == "PUT").unwrap();
    assert_eq!(
        put.body,
        json!({ "reply_notes": "Warm and brief.\nSign off: The Support Team\n" })
    );
    let list = String::from_utf8(cloudmail(&m, &["mailbox", "list", "--styled"], None).stdout).unwrap();
    assert!(list.lines().nth(1).unwrap().contains("(reply notes)"), "{list}");
    assert!(!list.lines().next().unwrap().contains("reply notes"), "{list}");

    let o = cloudmail(
        &m,
        &["mailbox", "set", "hi@example.com", "--reply-notes", "Short."],
        None,
    );
    assert_fails!(o, "unavailable");
    assert_eq!(json_out(&o)["error"]["code"], "worker_outdated");

    let v = json_out(&cloudmail(&m, &["thread", "read", "t_1"], None));
    assert_eq!(v["data"]["reply_notes"], "Warm and brief.\nSign off: The Support Team");
    let text = String::from_utf8(cloudmail(&m, &["thread", "read", "t_1", "--styled"], None).stdout).unwrap();
    assert!(
        text.trim_end()
            .ends_with("Reply notes for support@example.org\nWarm and brief.\nSign off: The Support Team"),
        "{text}"
    );
    // A thread whose mailbox has none says so with an empty field, and nothing in the text.
    let m = mock(default_handler);
    let v = json_out(&cloudmail(&m, &["thread", "read", "t_1"], None));
    assert_eq!(v["data"]["reply_notes"], "");
    let text = String::from_utf8(cloudmail(&m, &["thread", "read", "t_1", "--styled"], None).stdout).unwrap();
    assert!(!text.contains("Reply notes"), "{text}");
}

#[test]
fn mailboxes_are_shared_listed_with_their_members_and_unshared() {
    let support = |members: &[&str]| json!({ "email": "support@example.org", "name": "Support", "screen": false, "position": 1, "user": members[0], "members": members });
    let m = mock(move |r| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/api/mailboxes/support%40example.org/members") => {
            ok(json!({ "ok": true, "mailbox": support(&["owner", "sam"]) }))
        }
        ("DELETE", "/api/mailboxes/support%40example.org/members/sam") => {
            ok(json!({ "ok": true, "mailbox": support(&["owner"]) }))
        }
        ("DELETE", "/api/mailboxes/support%40example.org/members/owner") => (
            409,
            json!({ "error": "owner is the last member of support@example.org; remove the mailbox instead" })
                .to_string()
                .into_bytes(),
            "application/json",
        ),
        ("POST", "/api/mailboxes/old%40example.org/members") => (
            404,
            json!({ "error": "not found" }).to_string().into_bytes(),
            "application/json",
        ),
        ("GET", "/api/mailboxes?all=1") => ok(json!({ "mailboxes": [
            { "email": "me@example.org", "name": "Me", "screen": true, "position": 0, "user": "owner", "members": ["owner"] },
            support(&["owner", "sam"]),
        ] })),
        _ => default_handler(r),
    });

    let v = json_out(&cloudmail(
        &m,
        &["mailbox", "share", "Support@Example.org", "sam"],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(v["data"]["mailbox"]["members"], json!(["owner", "sam"]));
    assert_eq!(v["summary"], "support@example.org is shared by owner, sam");
    let shared = requests(&m).into_iter().find(|r| r.method == "POST").unwrap();
    assert_eq!(shared.body, json!({ "user": "sam" }));

    let o = cloudmail(&m, &["mailbox", "list", "--all", "--styled"], None);
    let text = String::from_utf8_lossy(&o.stdout);
    assert!(text.contains("(shared: owner, sam)"), "{text}");
    assert_eq!(text.lines().filter(|l| l.contains("shared")).count(), 1, "{text}");

    let v = json_out(&cloudmail(
        &m,
        &["mailbox", "unshare", "support@example.org", "sam"],
        None,
    ));
    assert_eq!(v["data"]["mailbox"]["members"], json!(["owner"]));
    let o = cloudmail(&m, &["mailbox", "unshare", "support@example.org", "owner"], None);
    assert_fails!(o, "usage");
    assert!(
        json_out(&o)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("last member")
    );
    // A worker from before shared mailboxes says so.
    let o = cloudmail(&m, &["mailbox", "share", "old@example.org", "sam"], None);
    assert_eq!(json_out(&o)["error"]["code"], "worker_outdated");
}

#[test]
fn users_are_invited_listed_and_revoked() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/api/users") => ok(json!({
            "ok": true,
            "user": { "name": r.body["name"], "role": "user", "mailboxes": r.body["mailboxes"], "connected": false },
            "invite": { "code": "inv_1", "url": "https://w.example/invite/inv_1", "expires_at": 1_800_000_000_000i64 },
        })),
        ("PUT", _) => ok(json!({ "ok": true, "mailbox": { "email": "x", "name": "", "screen": true, "position": 0 } })),
        ("GET", "/api/users") => ok(json!({ "users": [
            { "name": "owner", "role": "admin", "mailboxes": ["me@example.org"], "connected": true, "revoked": false },
            { "name": "sara", "role": "user", "mailboxes": ["sara@example.net"], "connected": true, "revoked": false },
        ] })),
        ("DELETE", _) => ok(json!({ "ok": true })),
        _ => default_handler(r),
    });

    let v = json_out(&cloudmail(
        &m,
        &["user", "invite", "Sara", "--mailbox", "sara@example.net"],
        None,
    ));
    assert_eq!(v["data"]["invite"]["url"], "https://w.example/invite/inv_1");
    let created = requests(&m).into_iter().find(|r| r.path == "/api/users").unwrap();
    assert_eq!(
        created.body,
        json!({ "name": "sara", "mailboxes": ["sara@example.net"] })
    );
    assert!(
        v["breadcrumbs"]
            .to_string()
            .contains("mailbox add sara@example.net --user sara --route")
    );

    let v = json_out(&cloudmail(&m, &["user", "list"], None));
    assert_eq!(v["data"][1]["mailboxes"], json!(["sara@example.net"]));

    let o = cloudmail(&m, &["user", "revoke", "sara"], None);
    assert_eq!(json_out(&o)["error"]["code"], "confirmation_required");
    assert!(
        json_out(&cloudmail(&m, &["user", "revoke", "sara", "--purge", "--yes"], None))["ok"]
            .as_bool()
            .unwrap()
    );
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/api/users/sara?purge=1")
    );
}

#[test]
fn sending_limits_are_shown_set_and_explained() {
    let m = mock(|r| {
        match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/settings?user=sam") => {
            ok(json!({ "settings": { "forward_to": "", "send_per_hour": 50, "send_per_day": 300 } }))
        }
        ("PATCH", "/api/settings?user=sam") => ok(json!({ "ok": true, "settings": {
            "forward_to": "",
            "send_per_hour": r.body["send_per_hour"].as_i64().unwrap_or(50),
            "send_per_day": r.body["send_per_day"].as_i64().unwrap_or(300),
        } })),
        // A worker from before sending limits knows only forward_to.
        (_, "/api/settings?user=old") => ok(json!({ "settings": { "forward_to": "" } })),
        ("POST", "/api/send") => (
            429,
            br#"{"error":"sending limit reached: you have sent 50 messages in the last hour, and your limit is 50; you can send again in 12 minutes"}"#.to_vec(),
            "application/json",
        ),
        _ => default_handler(r),
    }
    });

    let v = json_out(&cloudmail(&m, &["user", "limit", "Sam"], None));
    assert_eq!(
        v["data"],
        json!({ "user": "sam", "send_per_hour": 50, "send_per_day": 300 })
    );
    assert_eq!(v["summary"], "sam may send 50 messages an hour and 300 a day");
    assert!(
        !requests(&m).iter().any(|r| r.method == "PATCH"),
        "showing changes nothing"
    );

    let v = json_out(&cloudmail(
        &m,
        &["user", "limit", "sam", "--per-hour", "0", "--per-day", "20"],
        None,
    ));
    assert_eq!(v["summary"], "sam may send 0 messages an hour and 20 a day");
    cloudmail(&m, &["user", "limit", "sam", "--reset"], None);
    let patches: Vec<Value> = requests(&m)
        .into_iter()
        .filter(|r| r.method == "PATCH")
        .map(|r| r.body)
        .collect();
    assert_eq!(
        patches,
        [
            json!({ "send_per_hour": 0, "send_per_day": 20 }),
            json!({ "send_per_hour": null, "send_per_day": null })
        ]
    );
    assert_fails!(
        cloudmail(&m, &["user", "limit", "sam", "--reset", "--per-day", "5"], None),
        "usage"
    );
    assert_fails!(
        cloudmail(&m, &["user", "limit", "sam", "--per-hour", "-1"], None),
        "usage"
    );

    let o = cloudmail(&m, &["user", "limit", "old", "--per-hour", "5"], None);
    assert_fails!(o, "unavailable");
    assert_eq!(json_out(&o)["error"]["code"], "worker_outdated");

    // A send over the limit: nothing to retry now, and the hint says what to do.
    let o = cloudmail(&m, &["compose", "--to", "a@b.com", "--subject", "Hi", "-m", "x"], None);
    assert_fails!(o, "unavailable");
    let v = json_out(&o);
    assert_eq!(v["error"]["code"], "rate_limited");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .ends_with("you can send again in 12 minutes"),
        "{v}"
    );
    assert!(
        v["error"]["hint"].as_str().unwrap().contains("cloudmail user limit"),
        "{v}"
    );
}

#[test]
fn machines_are_added_listed_and_removed() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("POST", "/api/machines") => ok(json!({
            "ok": true,
            "invite": { "code": "inv_2", "url": "https://w.example/invite/inv_2", "expires_at": 1_800_000_000_000i64 },
        })),
        ("GET", "/api/machines") => ok(json!({ "machines": [
            { "id": "k_1", "name": "desk", "created_at": 1_700_000_000_000i64, "current": false },
            { "id": "k_2", "name": "laptop", "created_at": 1_700_000_100_000i64, "current": true },
        ] })),
        ("DELETE", _) => ok(json!({ "ok": true })),
        _ => default_handler(r),
    });

    let v = json_out(&cloudmail(&m, &["machine", "add"], None));
    assert_eq!(v["data"]["invite"]["url"], "https://w.example/invite/inv_2");

    let v = json_out(&cloudmail(&m, &["machine", "list"], None));
    assert_eq!(v["data"][1]["current"], true);
    assert_eq!(v["summary"], "2 machines");
    let ids = String::from_utf8(cloudmail(&m, &["machine", "list", "--ids-only"], None).stdout).unwrap();
    assert_eq!(ids, "k_1\nk_2\n");

    let o = cloudmail(&m, &["machine", "remove", "k_1"], None);
    assert_eq!(json_out(&o)["error"]["code"], "confirmation_required");
    assert!(
        json_out(&cloudmail(&m, &["machine", "remove", "k_1", "--yes"], None))["ok"]
            .as_bool()
            .unwrap()
    );
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/api/machines/k_1")
    );
}

#[test]
fn apps_connected_through_mcp_are_listed_and_revoked() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/mcp/clients") => ok(json!({
            "clients": [
                { "id": "mc_1", "name": "Claude", "site": "claude.ai", "client_id": "mcp_client_a",
                  "connected_at": 1_700_000_000_000i64, "used_at": 1_700_000_500_000i64 },
                { "id": "mc_2", "name": "", "site": "com.example.app:", "client_id": "mcp_client_b",
                  "connected_at": 1_700_000_100_000i64, "used_at": 1_700_000_100_000i64 },
            ],
            "url": "https://mail.example.com/mcp",
        })),
        ("DELETE", "/api/mcp/clients/mc_1") => ok(json!({ "ok": true })),
        ("DELETE", _) => (
            404,
            br#"{"error":"no such connected app"}"#.to_vec(),
            "application/json",
        ),
        _ => default_handler(r),
    });

    let v = json_out(&cloudmail(&m, &["mcp", "list"], None));
    assert_eq!(v["summary"], "2 apps connected through MCP");
    assert_eq!(v["data"]["url"], "https://mail.example.com/mcp");
    assert_eq!(v["data"]["clients"][0]["site"], "claude.ai");
    assert_eq!(v["data"]["clients"][1]["used_at"], 1_700_000_100_000i64);
    let ids = String::from_utf8(cloudmail(&m, &["mcp", "list", "--ids-only"], None).stdout).unwrap();
    assert_eq!(ids, "mc_1\nmc_2\n");

    let o = cloudmail(&m, &["mcp", "revoke", "mc_1"], None);
    assert_eq!(json_out(&o)["error"]["code"], "confirmation_required");
    assert!(!requests(&m).iter().any(|r| r.method == "DELETE"));
    let v = json_out(&cloudmail(&m, &["mcp", "revoke", "mc_1", "--yes"], None));
    assert_eq!(v["summary"], "Disconnected app mc_1");
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/api/mcp/clients/mc_1")
    );
    // One that isn't there (or isn't yours) is named, not taken for an old worker.
    let o = cloudmail(&m, &["mcp", "revoke", "mc_9", "--yes"], None);
    assert_fails!(o, "not_found");
    assert_eq!(json_out(&o)["error"]["message"], "no such connected app");

    // None yet, on a worker whose web client has no host.
    let empty = mock(|r| match r.path.as_str() {
        "/api/mcp/clients" => ok(json!({ "clients": [], "url": null })),
        _ => default_handler(r),
    });
    let o = cloudmail(&empty, &["mcp", "list"], None);
    let v = json_out(&o);
    assert_eq!(v["summary"], "No apps connected through MCP");
    assert_eq!(v["data"]["clients"], json!([]));

    // A worker from before MCP answers a plain "not found".
    let old = mock(default_handler);
    for args in [&["mcp", "list"][..], &["mcp", "revoke", "mc_1", "--yes"][..]] {
        let o = cloudmail(&old, args, None);
        assert_fails!(o, "unavailable");
        assert_eq!(json_out(&o)["error"]["code"], "worker_outdated", "{args:?}");
    }
}

#[test]
fn setup_is_only_for_the_admin() {
    let m = mock(|r| match r.path.as_str() {
        "/api/me" => ok(json!({ "user": { "name": "sara", "role": "user" } })),
        _ => default_handler(r),
    });
    let v = json_out(&cloudmail(&m, &["setup", "sara@example.net", "--dry-run"], None));
    assert_eq!(v["error"]["code"], "usage", "{v}");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("connected to it as sara")
    );
    // Nothing else was asked of the worker, and cf never ran.
    assert!(requests(&m).iter().all(|r| r.path == "/api/me"));
}

#[cfg(target_os = "linux")]
#[test]
fn connect_trades_an_invite_for_a_token_in_the_keyring() {
    let m = mock(|r| match r.path.as_str() {
        "/api/connect" if r.body["code"] == "inv_good" => {
            ok(json!({ "ok": true, "token": "cm_secret", "user": { "name": "sara", "role": "user" } }))
        }
        "/api/connect" => (
            403,
            br#"{"error":"this invite is invalid, used or expired; ask for a new one"}"#.to_vec(),
            "application/json",
        ),
        _ => default_handler(r),
    });
    let home = temp_home("connect");
    let mut bus = support::Bus::start(&home.join("bus"));
    let keyring = support::keyring(&mut bus, &[]);
    let config = home.join("config");
    let run = |args: &[&str]| {
        cloudmail_env(
            &m,
            args,
            None,
            &[
                ("DBUS_SESSION_BUS_ADDRESS", Some(bus.address.as_str())),
                ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
                ("CLOUDMAIL_API_URL", None),
                ("CLOUDMAIL_API_TOKEN", None),
            ],
        )
    };

    let o = run(&["connect", "https://example.org/not-an-invite"]);
    assert_eq!(json_out(&o)["error"]["code"], "usage");

    let used = format!("{}/invite/inv_used", m.url);
    let v = json_out(&run(&["connect", &used]));
    assert_eq!(v["error"]["code"], "unauthorized");
    assert!(v["error"]["hint"].as_str().unwrap().contains("new link"));
    assert_eq!(support::secret(&keyring, "api_token"), None);

    let good = format!("{}/invite/inv_good", m.url);
    let v = json_out(&run(&["connect", &good]));
    assert_eq!(v["data"]["user"]["name"], "sara", "{v}");
    assert_eq!(support::secret(&keyring, "api_token").as_deref(), Some("cm_secret"));
    let file = std::fs::read_to_string(config.join("cloudmail/config.toml")).unwrap();
    assert!(
        file.contains(&format!("api_url = \"{}\"", m.url)) && !file.contains("cm_secret"),
        "{file}"
    );

    // Already connected: only with --force (also accepts `-` on stdin so the invite never appears in argv).
    let v = json_out(&run(&["connect", &good]));
    assert_eq!(v["error"]["code"], "error");
    let v = json_out(&cloudmail_env(
        &m,
        &["connect", "-", "--force"],
        Some(&format!("{good}\n")),
        &[
            ("DBUS_SESSION_BUS_ADDRESS", Some(bus.address.as_str())),
            ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
            ("CLOUDMAIL_API_URL", None),
            ("CLOUDMAIL_API_TOKEN", None),
        ],
    ));
    assert!(v["ok"].as_bool().unwrap(), "{v}");
    let _ = std::fs::remove_dir_all(&home);
}

#[cfg(target_os = "macos")]
#[test]
fn connect_trades_an_invite_for_a_token_in_the_keyring() {
    let m = mock(|r| match r.path.as_str() {
        "/api/connect" if r.body["code"] == "inv_good" => {
            ok(json!({ "ok": true, "token": "cm_secret", "user": { "name": "sara", "role": "user" } }))
        }
        "/api/connect" => (
            403,
            br#"{"error":"this invite is invalid, used or expired; ask for a new one"}"#.to_vec(),
            "application/json",
        ),
        _ => default_handler(r),
    });
    let home = temp_home("connect-mac");
    let kc = support::TestKeychain::create(&home.join("kc"));
    let config = home.join("config");
    let run = |args: &[&str]| {
        cloudmail_env(
            &m,
            args,
            None,
            &[
                (cloudmail_api::keyring::KEYCHAIN_PATH_ENV, Some(kc.path_str())),
                ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
                ("CLOUDMAIL_API_URL", None),
                ("CLOUDMAIL_API_TOKEN", None),
            ],
        )
    };

    let o = run(&["connect", "https://example.org/not-an-invite"]);
    assert_eq!(json_out(&o)["error"]["code"], "usage");

    let used = format!("{}/invite/inv_used", m.url);
    let v = json_out(&run(&["connect", &used]));
    assert_eq!(v["error"]["code"], "unauthorized");
    assert!(v["error"]["hint"].as_str().unwrap().contains("new link"));

    let good = format!("{}/invite/inv_good", m.url);
    let v = json_out(&run(&["connect", &good]));
    assert_eq!(v["data"]["user"]["name"], "sara", "{v}");
    let shown = json_out(&run(&["config", "show", "--show-token"]));
    assert_eq!(shown["data"]["api_token"], "cm_secret", "{shown}");
    let file = std::fs::read_to_string(config.join("cloudmail/config.toml")).unwrap();
    assert!(
        file.contains(&format!("api_url = \"{}\"", m.url)) && !file.contains("cm_secret"),
        "{file}"
    );

    // Already connected: only with --force (also accepts `-` on stdin so the invite never appears in argv).
    let v = json_out(&run(&["connect", &good]));
    assert_eq!(v["error"]["code"], "error");
    let v = json_out(&cloudmail_env(
        &m,
        &["connect", "-", "--force"],
        Some(&format!("{good}\n")),
        &[
            (cloudmail_api::keyring::KEYCHAIN_PATH_ENV, Some(kc.path_str())),
            ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
            ("CLOUDMAIL_API_URL", None),
            ("CLOUDMAIL_API_TOKEN", None),
        ],
    ));
    assert!(v["ok"].as_bool().unwrap(), "{v}");
    drop(kc);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn watch_streams_jsonl_from_newest_activity() {
    let threads = Arc::new(Mutex::new(vec![thread_summary("t_top", "inbox", 2000)]));
    let store = threads.clone();
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let m = mock(move |req: &Req| {
        if req.path.starts_with("/api/threads?") && seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            store.lock().unwrap().push(thread_summary("t_new", "screener", 3000));
        }
        mailbox(threads.clone())(req)
    });
    let o = cloudmail(&m, &["watch", "--interval", "0", "--max-polls", "2"], None);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let lines: Vec<Value> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0]["event"], "thread");
    assert_eq!(lines[0]["thread"]["id"], "t_new");
}

#[test]
fn unread_is_filtered_by_the_worker_and_kept_in_the_next_page_hint() {
    // A full page of unread threads, as a worker that honours unread=1 returns it.
    let m = mock(|_: &Req| {
        let threads: Vec<Value> = (1..=2i64)
            .map(|i| thread_summary(&format!("t_{i}"), "inbox", 100 - i))
            .collect();
        ok(json!({ "threads": threads }))
    });
    let v = json_out(&cloudmail(
        &m,
        &["thread", "list", "--unread", "--limit", "2", "--since", "5"],
        None,
    ));
    let path = requests(&m)
        .into_iter()
        .map(|r| r.path)
        .find(|p| p.starts_with("/api/threads"))
        .unwrap();
    assert!(path.contains("unread=1") && path.contains("since=5"), "{path}");
    let more = v["breadcrumbs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["action"] == "more")
        .expect("a next-page hint");
    let cmd = more["command"].as_str().unwrap();
    assert!(
        cmd.contains("--before 98") && cmd.contains("--unread") && cmd.contains("--since 5"),
        "{cmd}"
    );
}

#[test]
fn watch_pages_back_through_a_burst_larger_than_one_page() {
    // 250 threads changed after `since`; the worker returns at most `limit` per request, newest first.
    let m = mock(|req: &Req| {
        let q = |k: &str| {
            req.path
                .split(['?', '&'])
                .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                .and_then(|v| v.parse::<i64>().ok())
        };
        let (since, before, limit) = (
            q("since").unwrap_or(0),
            q("before").unwrap_or(i64::MAX),
            q("limit").unwrap_or(50),
        );
        let threads: Vec<Value> = (1..=250i64)
            .rev()
            .filter(|at| *at > since && *at < before)
            .take(limit as usize)
            .map(|at| thread_summary(&format!("t_{at}"), "inbox", at))
            .collect();
        ok(json!({ "threads": threads }))
    });
    let o = cloudmail(
        &m,
        &["watch", "--since", "0", "--interval", "0", "--max-polls", "1"],
        None,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let ids: Vec<String> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| {
            serde_json::from_str::<Value>(l).unwrap()["thread"]["id"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(ids.len(), 250);
    assert_eq!(ids.first().map(String::as_str), Some("t_1"));
    assert_eq!(ids.last().map(String::as_str), Some("t_250"));
}

/// A worker's mail as `/api/threads` serves it: `since`, `before` and `limit` honoured, newest first.
fn mailbox(threads: Arc<Mutex<Vec<Value>>>) -> impl Fn(&Req) -> (u16, Vec<u8>, &'static str) + Send + Sync + 'static {
    move |req: &Req| {
        if !req.path.starts_with("/api/threads?") {
            return default_handler(req);
        }
        let q = |k: &str| {
            req.path
                .split(['?', '&'])
                .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                .and_then(|v| v.parse::<i64>().ok())
        };
        let (since, before, limit) = (
            q("since").unwrap_or(0),
            q("before").unwrap_or(i64::MAX),
            q("limit").unwrap_or(50),
        );
        let mut all = threads.lock().unwrap().clone();
        all.sort_by_key(|t| -t["last_at"].as_i64().unwrap());
        let page: Vec<Value> = all
            .into_iter()
            .filter(|t| {
                (since..before).contains(&t["last_at"].as_i64().unwrap()) && t["last_at"].as_i64() != Some(since)
            })
            .take(limit as usize)
            .collect();
        ok(json!({ "threads": page }))
    }
}

/// `cloudmail watch` with these arguments, which must end on its own within `secs` seconds.
fn watch_within(m: &Mock, args: &[&str], secs: u64) -> Output {
    let home = temp_home("watch");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cloudmail"))
        .arg("watch")
        .args(args)
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("HOME", &home)
        .env("CLOUDMAIL_API_URL", &m.url)
        .env("CLOUDMAIL_API_TOKEN", "test-token")
        .current_dir(&home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            child.kill().unwrap();
            let o = child.wait_with_output().unwrap();
            let _ = std::fs::remove_dir_all(&home);
            panic!(
                "watch still running after {secs}s: {}",
                String::from_utf8_lossy(&o.stderr)
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let o = child.wait_with_output().unwrap();
    let _ = std::fs::remove_dir_all(&home);
    o
}

fn printed_ids(o: &Output) -> Vec<String> {
    String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|v| v["event"] == "thread")
        .map(|v| v["thread"]["id"].as_str().unwrap().to_string())
        .collect()
}

const NOTICE: &str = r#"{"event":"changed"}"#;

/// Keeps a pushed socket open, answering what the watcher sends, until the watcher goes.
fn hold(mut ws: cloudmail_api::ws::WebSocket<std::net::TcpStream>) {
    while ws.read().is_ok() {}
}

#[test]
fn watch_prints_new_mail_the_moment_the_worker_says_so() {
    let threads = Arc::new(Mutex::new(vec![thread_summary("t_old", "inbox", 1000)]));
    let store = threads.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        std::thread::sleep(std::time::Duration::from_millis(300));
        store.lock().unwrap().push(thread_summary("t_new", "screener", 2000));
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(mailbox(threads), Some(push));
    // An hour between checks: only the push can bring the new mail in time.
    let o = watch_within(&m, &["--interval", "3600", "--max-polls", "2"], 20);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(printed_ids(&o), ["t_new"]);
    assert!(!String::from_utf8_lossy(&o.stderr).contains("checking every"));
    let paths: Vec<String> = requests(&m).into_iter().map(|r| r.path).collect();
    assert_eq!(paths.iter().filter(|p| *p == "/api/watch").count(), 1, "{paths:?}");
    // The socket was opened with the API token.
    assert!(
        requests(&m)
            .iter()
            .filter(|r| r.path == "/api/watch")
            .all(|r| r.auth == "Bearer test-token")
    );
}

#[test]
fn watch_reconnects_and_catches_up_on_what_came_while_it_was_away() {
    let threads = Arc::new(Mutex::new(vec![thread_summary("t_old", "inbox", 1000)]));
    let store = threads.clone();
    let push: PushHandler = Arc::new(move |mut ws, n| {
        if n == 0 {
            // Mail comes, and the connection drops before anyone is told.
            store.lock().unwrap().push(thread_summary("t_away", "inbox", 2000));
            let _ = ws.close(None, "");
            let _ = ws.flush();
            std::thread::sleep(std::time::Duration::from_millis(100));
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
        store.lock().unwrap().push(thread_summary("t_back", "inbox", 3000));
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(mailbox(threads), Some(push));
    // Caught up on each connection, then told once: three reads.
    let o = watch_within(&m, &["--interval", "3600", "--max-polls", "3"], 20);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(printed_ids(&o), ["t_away", "t_back"]);
    let opened = requests(&m).into_iter().filter(|r| r.path == "/api/watch").count();
    assert_eq!(opened, 2);
}

#[test]
fn watch_polls_a_worker_without_push_and_says_so_once() {
    // A worker deployed before push answers /api/watch with 404.
    let threads = Arc::new(Mutex::new(vec![thread_summary("t_top", "inbox", 2000)]));
    let store = threads.clone();
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let m = mock(move |req: &Req| {
        if req.path.starts_with("/api/threads?") && seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            store.lock().unwrap().push(thread_summary("t_new", "screener", 3000));
        }
        mailbox(threads.clone())(req)
    });
    let o = watch_within(&m, &["--interval", "0", "--max-polls", "3"], 20);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(printed_ids(&o), ["t_new"]);
    let err = String::from_utf8_lossy(&o.stderr);
    assert_eq!(err.matches("checking every 1s instead").count(), 1, "{err}");
    let paths: Vec<String> = requests(&m).into_iter().map(|r| r.path).collect();
    assert_eq!(
        paths.iter().filter(|p| p.starts_with("/api/threads?")).count(),
        4,
        "{paths:?}"
    );
}

#[test]
fn watch_stops_when_the_token_is_refused() {
    let m = mock_push(default_handler, Some(Arc::new(|ws, _| hold(ws))));
    let home = temp_home("watch");
    let o = Command::new(env!("CARGO_BIN_EXE_cloudmail"))
        .args(["watch", "--since", "0"])
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("HOME", &home)
        .env("CLOUDMAIL_API_URL", &m.url)
        .env("CLOUDMAIL_API_TOKEN", "wrong-token")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!o.status.success());
    assert!(
        String::from_utf8_lossy(&o.stderr).contains("unauthorized"),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn watch_emits_deleted_and_updated_events() {
    let threads = Arc::new(Mutex::new(vec![
        thread_summary("t_keep", "inbox", 2000),
        thread_summary("t_del", "inbox", 1500),
    ]));
    let store = threads.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        std::thread::sleep(std::time::Duration::from_millis(250));
        {
            let mut list = store.lock().unwrap();
            list.retain(|t| t["id"] != "t_del");
            list[0]["folder"] = json!("archive");
            list[0]["unread"] = json!(false);
        }
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(mailbox(threads), Some(push));
    let o = watch_within(&m, &["--interval", "3600", "--max-polls", "2"], 20);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let lines: Vec<Value> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        lines
            .iter()
            .any(|v| v["event"] == "deleted" && v["id"] == "t_del" && v["folder"] == "inbox"),
        "{lines:?}"
    );
    assert!(
        lines
            .iter()
            .any(|v| v["event"] == "updated" && v["thread"]["id"] == "t_keep" && v["thread"]["folder"] == "archive"),
        "{lines:?}"
    );
}

#[test]
fn watch_thread_filters_events_to_one_thread() {
    let threads = Arc::new(Mutex::new(vec![
        thread_summary("t_target", "inbox", 2000),
        thread_summary("t_other", "inbox", 1500),
    ]));
    let store = threads.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        std::thread::sleep(std::time::Duration::from_millis(200));
        {
            let mut list = store.lock().unwrap();
            list.push(thread_summary("t_noise", "inbox", 2500));
            list.retain(|t| t["id"] != "t_other");
            if let Some(t) = list.iter_mut().find(|t| t["id"] == "t_target") {
                t["folder"] = json!("archive");
                t["unread"] = json!(false);
            }
        }
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(mailbox(threads), Some(push));
    let o = watch_within(
        &m,
        &["--thread", "t_target", "--interval", "3600", "--max-polls", "2"],
        20,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let lines: Vec<Value> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0]["event"], "updated");
    assert_eq!(lines[0]["thread"]["id"], "t_target");
    assert_eq!(lines[0]["thread"]["folder"], "archive");
}

#[test]
fn watch_exit_on_first_ignores_sent_echo_and_exits_on_unread_reply() {
    let mut sent = thread_summary("t_target", "archive", 2000);
    sent["unread"] = json!(false);
    let threads = Arc::new(Mutex::new(vec![sent, thread_summary("t_other", "inbox", 2100)]));
    let store = threads.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        // First push: only unrelated incoming mail and an updated read state, no reply on t_target.
        std::thread::sleep(std::time::Duration::from_millis(150));
        store.lock().unwrap().push(thread_summary("t_other_2", "inbox", 2500));
        ws.send_text(NOTICE).unwrap();

        // Second push: incoming unread reply arrives on t_target.
        std::thread::sleep(std::time::Duration::from_millis(150));
        {
            let mut list = store.lock().unwrap();
            if let Some(t) = list.iter_mut().find(|t| t["id"] == "t_target") {
                t["folder"] = json!("inbox");
                t["unread"] = json!(true);
                t["last_at"] = json!(3000);
                t["snippet"] = json!("Sounds good!");
            }
        }
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(mailbox(threads), Some(push));
    let o = watch_within(
        &m,
        &[
            "--folder",
            "all",
            "--thread",
            "t_target",
            "--since",
            "1900",
            "--exit-on-first",
            "--timeout",
            "15s",
            "--interval",
            "3600",
        ],
        20,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let lines: Vec<Value> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0]["event"], "thread");
    assert_eq!(lines[0]["thread"]["id"], "t_target");
    assert_eq!(lines[0]["thread"]["unread"], true);
    assert_eq!(lines[0]["thread"]["last_at"], 3000);
}

#[test]
fn watch_timeout_exits_cleanly_on_push_and_poll() {
    // 1. Push WebSocket stays open and quiet: --timeout exits 0 promptly with empty stdout/stderr.
    let threads = Arc::new(Mutex::new(vec![thread_summary("t_old", "inbox", 1000)]));
    let m_push = mock_push(mailbox(threads.clone()), Some(Arc::new(|ws, _| hold(ws))));
    let started = std::time::Instant::now();
    let o = watch_within(
        &m_push,
        &[
            "--folder",
            "all",
            "--thread",
            "t_old",
            "--exit-on-first",
            "--timeout",
            "250ms",
            "--interval",
            "3600",
        ],
        10,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(o.stdout.is_empty(), "{}", String::from_utf8_lossy(&o.stdout));
    assert!(o.stderr.is_empty(), "{}", String::from_utf8_lossy(&o.stderr));

    // 2. Pre-push worker (404 on /api/watch) with huge --interval: --timeout still bounds the sleep cleanly.
    let m_poll = mock(mailbox(threads));
    let started = std::time::Instant::now();
    let o = watch_within(&m_poll, &["--timeout", "250ms", "--interval", "3600"], 10);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(o.stdout.is_empty(), "{}", String::from_utf8_lossy(&o.stdout));
}

#[test]
fn watch_rejects_invalid_timeout_and_empty_thread() {
    let m = mock(default_handler);
    for args in [
        &["watch", "--timeout", "0s"][..],
        &["watch", "--timeout", "90"][..],
        &["watch", "--timeout", "bogus"][..],
        &["watch", "--thread", "   "][..],
    ] {
        let o = cloudmail(&m, args, None);
        assert_fails!(o, "usage");
    }
}

#[test]
fn attachment_save_uses_server_filename() {
    let m = mock(default_handler);
    let dir = temp_home("att");
    let out = format!("{}/", dir.display());
    let v = json_out(&cloudmail(&m, &["attachment", "save", "a_1", "-o", &out], None));
    let path = PathBuf::from(v["data"]["path"].as_str().unwrap());
    assert_eq!(path.file_name().unwrap(), "menu card.pdf");
    assert_eq!(std::fs::read(&path).unwrap(), b"%PDF");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn errors_exit_one_on_stderr_with_their_kind() {
    let m = mock(default_handler);
    let o = cloudmail(&m, &["thread", "read", "t_nope"], None);
    assert_fails!(o, "not_found");
    assert_eq!(json_out(&o)["error"]["message"], "no thread t_nope");

    let o = cloudmail_env(&m, &["thread", "list"], None, &[("CLOUDMAIL_API_TOKEN", Some("wrong"))]);
    assert_fails!(o, "auth");
    assert_eq!(json_out(&o)["error"]["code"], "unauthorized");

    let o = cloudmail_env(
        &m,
        &["status"],
        None,
        &[("CLOUDMAIL_API_URL", None), ("CLOUDMAIL_API_TOKEN", None)],
    );
    assert_fails!(o, "auth");
    assert_eq!(json_out(&o)["error"]["code"], "not_configured");

    // A preview works unconfigured, and says nothing can be sent yet.
    let o = cloudmail_env(
        &m,
        &["compose", "--to", "a@b.com", "--subject", "Hi", "-m", "x", "--dry-run"],
        None,
        &[("CLOUDMAIL_API_URL", None), ("CLOUDMAIL_API_TOKEN", None)],
    );
    assert_eq!(o.status.code(), Some(0));
    let v = json_out(&o);
    assert!(
        v["summary"].as_str().unwrap().ends_with(
            "nothing can be sent until cloudmail is connected (`cloudmail connect <invite link>` or `cloudmail setup`)"
        ),
        "{v}"
    );
    assert_eq!(v["meta"]["warnings"][0]["code"], "not_configured");

    let o = cloudmail(&m, &["thread", "list", "--nope"], None);
    assert_fails!(o, "usage");
    assert_eq!(json_out(&o)["error"]["code"], "usage");

    // For a person (--styled) the same failures are a line of text on stderr, and still exit 1, never 2 or 4.
    for args in [
        &["thread", "read", "t_nope", "--styled"][..],
        &["thread", "list", "--nope", "--styled"],
    ] {
        let o = cloudmail(&m, args, None);
        assert_eq!(o.status.code(), Some(1), "{args:?}");
        assert!(o.stdout.is_empty(), "{args:?}: {}", String::from_utf8_lossy(&o.stdout));
        assert!(String::from_utf8_lossy(&o.stderr).starts_with("error: "), "{args:?}");
    }
}

#[test]
fn self_documentation() {
    let m = mock(default_handler);
    let o = cloudmail(&m, &["reply", "--help"], None);
    let help = String::from_utf8_lossy(&o.stdout).to_string();
    for part in [
        "\nUSAGE\n  cloudmail reply",
        "\nARGUMENTS\n",
        "\nFLAGS\n",
        "\nEXAMPLES\n  $ cloudmail reply",
        "\nLEARN MORE\n  cloudmail --help",
    ] {
        assert!(help.contains(part), "{part:?} in:\n{help}");
    }
    // `thread --help` shows thread mutation subcommands while hiding internal GUI/bar RPC `list`/`read`.
    let o = cloudmail(&m, &["thread", "--help"], None);
    assert!(o.status.success());
    let thread_help = String::from_utf8_lossy(&o.stdout).to_string();
    assert!(thread_help.contains("archive"), "{thread_help}");
    assert!(!thread_help.contains("\n  list "), "{thread_help}");
    assert!(!thread_help.contains("\n  read "), "{thread_help}");

    // The root help groups visible commands under headings, on stdout, with or without a pipe.
    for args in [&["--help"][..], &["-h"]] {
        let o = cloudmail(&m, args, None);
        assert!(o.status.success());
        let help = String::from_utf8_lossy(&o.stdout).to_string();
        for part in [
            "\nCORE COMMANDS\n",
            "\nMAIL\n",
            "\nORGANIZE\n",
            "\nACCOUNT & SYSTEM\n",
            "\nFLAGS\n  --json",
            "\nEXAMPLES\n",
            "\nLEARN MORE\n",
        ] {
            assert!(help.contains(part), "{args:?}: {part:?} in:\n{help}");
        }
        for hidden_or_removed in [
            "\n  search ",
            "\n  compose ",
            "\n  draft ",
            "\n  bar ",
            "\n  commands ",
            "\n  agent-guide ",
            "\n  help ",
            "\nHELP TOPICS\n",
        ] {
            assert!(!help.contains(hidden_or_removed), "{hidden_or_removed:?} in:\n{help}");
        }
    }
    for removed in [&["commands"][..], &["agent-guide"], &["help", "output"]] {
        assert_fails!(cloudmail(&m, removed, None), "usage");
    }
    let v = json_out(&cloudmail(&m, &[], None));
    assert_eq!(v["data"]["configured"], true);
}

/// `cloudmail open` starts the desktop app in its place with the links it was given (what `cloudmail.desktop` runs)
/// or the link for the thread or draft whose ID it was given, refuses what is neither, and fails as any command does
/// when there is no app to start.
#[test]
fn open_starts_the_desktop_app_with_its_links() {
    let m = mock(default_handler);
    let dir = temp_home("open");
    let (app, said) = (dir.join("cloudmail-gtk"), dir.join("args"));
    std::fs::write(
        &app,
        format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n", said.display()),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&app, std::fs::Permissions::from_mode(0o755)).unwrap();
    let link = "mailto:sam@example.com?subject=Lake%20photos";
    let o = cloudmail_env(
        &m,
        &["open", link],
        None,
        &[("CLOUDMAIL_APP", Some(app.to_str().unwrap()))],
    );
    assert_eq!(o.status.code(), Some(0), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(std::fs::read_to_string(&said).unwrap(), format!("{link}\n"));

    // A thread's or a draft's ID reaches the app as the link it reads the item
    // from; the IDs are those the sources lines carry (`<app> open <id>` is what a card under Ghost's answer runs).
    let env = [("CLOUDMAIL_APP", Some(app.to_str().unwrap()))];
    for (id, link) in [
        ("t_4f0c2a9be1d34c7a8b10", "cloudmail:thread/t_4f0c2a9be1d34c7a8b10"),
        ("d_4f0c2a9be1d34c7a8b10", "cloudmail:draft/d_4f0c2a9be1d34c7a8b10"),
        ("cloudmail:screener", "cloudmail:screener"),
    ] {
        let o = cloudmail_env(&m, &["open", id], None, &env);
        assert_eq!(o.status.code(), Some(0), "{id}: {}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_to_string(&said).unwrap(), format!("{link}\n"), "{id}");
    }
    // With no argument the app is started as it is.
    let o = cloudmail_env(&m, &["open"], None, &env);
    assert_eq!(o.status.code(), Some(0), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(std::fs::read_to_string(&said).unwrap(), "\n");
    // What is none of Cloudmail's is a usage error, and the app is not started: another program's ID,
    // a message's ID, a web link, a word.
    std::fs::remove_file(&said).unwrap();
    for other in [
        "work:t1",
        "m_4f0c2a9be1d34c7a8b10",
        "https://example.com/",
        "inbox",
        "cloudmail:inbox",
    ] {
        let o = cloudmail_env(&m, &["open", other], None, &env);
        assert_fails!(o, "usage");
        assert!(!said.exists(), "{other} started the app");
    }
    let o = cloudmail_env(&m, &["open", "t_4f0c2a9be1d34c7a8b10", "inbox"], None, &env);
    assert_fails!(o, "usage");
    assert!(!said.exists(), "one bad argument opens nothing");

    let o = cloudmail_env(
        &m,
        &["open", "--json"],
        None,
        &[("CLOUDMAIL_APP", Some(dir.join("missing").to_str().unwrap()))],
    );
    assert_fails!(o, "other");
    assert!(
        json_out(&o)["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("couldn't start "),
        "{}",
        json_out(&o)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A default mail app chosen before the app was renamed (0.8) names its old `.desktop` file: any run of the CLI points
/// it at `cloudmail.desktop`, once, in both places a mimeapps.list may be, and leaves the rest of the file alone.
#[cfg(target_os = "linux")]
#[test]
fn a_mailto_default_follows_the_app_to_its_new_name() {
    let m = mock(default_handler);
    let home = temp_home("mimeapps");
    let (config, data) = (home.join("config"), home.join("data"));
    std::fs::create_dir_all(&config).unwrap();
    std::fs::create_dir_all(data.join("applications")).unwrap();
    let before = "[Default Applications]\nx-scheme-handler/mailto=com.ferdousbhai.Cloudmail.desktop;\ntext/html=firefox.desktop\n";
    std::fs::write(config.join("mimeapps.list"), before).unwrap();
    std::fs::write(data.join("applications/mimeapps.list"), before).unwrap();
    let env = [
        ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
        ("XDG_DATA_HOME", Some(data.to_str().unwrap())),
    ];
    let o = cloudmail_env(&m, &["status", "--json"], None, &env);
    assert_eq!(o.status.code(), Some(0), "{}", String::from_utf8_lossy(&o.stderr));
    let after = "[Default Applications]\nx-scheme-handler/mailto=cloudmail.desktop;\ntext/html=firefox.desktop\n";
    assert_eq!(std::fs::read_to_string(config.join("mimeapps.list")).unwrap(), after);
    assert_eq!(
        std::fs::read_to_string(data.join("applications/mimeapps.list")).unwrap(),
        after
    );
    let _ = std::fs::remove_dir_all(&home);
}

/// The command line is GUI-free: it links nothing of GTK/AppKit, and `--help` and `--version` need no display.
#[test]
fn the_command_line_needs_no_display_and_links_no_gtk() {
    let exe = env!("CARGO_BIN_EXE_cloudmail");
    #[cfg(target_os = "macos")]
    let libraries = {
        let out = Command::new("otool").args(["-L", exe]).output().expect("otool runs");
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    #[cfg(not(target_os = "macos"))]
    let libraries = {
        let out = Command::new("ldd").arg(exe).output().expect("ldd runs");
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    for gui in ["libgtk", "libgdk", "libwebkit", "libadwaita", "AppKit", "WebKit"] {
        assert!(!libraries.contains(gui), "cloudmail links {gui}:\n{libraries}");
    }
    let home = temp_home("nodisplay");
    for flag in ["--help", "--version"] {
        let o = Command::new(exe)
            .arg(flag)
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
            .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_DATA_HOME", home.join("data"))
            .output()
            .unwrap();
        assert_eq!(o.status.code(), Some(0), "{flag}");
        assert!(String::from_utf8_lossy(&o.stdout).contains("cloudmail"), "{flag}");
    }
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn init_reports_what_is_set_up_and_what_is_next() {
    let m = mock(default_handler);
    // Piped with no flags: nothing changes, it says what's there and what's next.
    let v = json_out(&cloudmail(&m, &["init"], None));
    assert_eq!(v["ok"], true);
    assert_eq!(v["data"], json!({ "worker": true, "steps": [] }));
    assert_eq!(v["breadcrumbs"][0]["command"], "cloudmail sync");

    // No worker yet: how to get one.
    let o = cloudmail_env(
        &m,
        &["init"],
        None,
        &[("CLOUDMAIL_API_URL", None), ("CLOUDMAIL_API_TOKEN", None)],
    );
    let v = json_out(&o);
    assert_eq!(v["data"], json!({ "worker": false, "steps": [] }));
    assert_eq!(v["summary"], "Nothing set up yet");
    let next: Vec<&str> = v["breadcrumbs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["action"].as_str().unwrap())
        .collect();
    assert_eq!(next, ["connect", "setup"]);
}

#[test]
fn senders_lists_every_decision() {
    let m = mock(|r| match r.path.as_str() {
        "/api/senders?status=blocked" => ok(json!({ "senders": [
            { "email": "joe@x.com", "name": "Joe", "status": "blocked", "decided_at": 5 },
        ] })),
        "/api/senders?status=approved" => ok(json!({ "senders": [
            { "email": "ana@example.net", "name": "Ana", "status": "approved", "decided_at": 9 },
            { "email": "bob@example.com", "name": "", "status": "approved", "decided_at": 1 },
        ] })),
        _ => default_handler(r),
    });
    let emails = |v: &Value| -> Vec<String> {
        v["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["email"].as_str().unwrap().to_string())
            .collect()
    };
    let v = json_out(&cloudmail(&m, &["screener", "senders"], None));
    assert_eq!(
        emails(&v),
        ["joe@x.com", "ana@example.net", "bob@example.com"],
        "blocked first"
    );
    assert_eq!(v["summary"], "2 approved, 1 blocked");
    assert_eq!(
        v["data"][0],
        json!({ "email": "joe@x.com", "name": "Joe", "status": "blocked", "decided_at": 5 })
    );
    let v = json_out(&cloudmail(&m, &["screener", "senders", "--search", "JOE"], None));
    assert_eq!(emails(&v), ["joe@x.com"]);
    let v = json_out(&cloudmail(
        &m,
        &["screener", "senders", "--status", "approved", "--search", "example.net"],
        None,
    ));
    assert_eq!(emails(&v), ["ana@example.net"]);
    assert!(
        !requests(&m)
            .iter()
            .rev()
            .take(1)
            .any(|r| r.path.contains("status=blocked")),
        "only the status asked for is read"
    );
}

/// Files to attach, in a directory of their own: report.pdf (binary), notes.txt, and a second notes.txt.
fn attachment_files(tag: &str) -> PathBuf {
    let dir = temp_home(&format!("files-{tag}"));
    std::fs::write(dir.join("report.pdf"), [0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]).unwrap();
    std::fs::write(dir.join("notes.txt"), "first").unwrap();
    std::fs::create_dir_all(dir.join("other")).unwrap();
    std::fs::write(dir.join("other/notes.txt"), "second").unwrap();
    dir
}

fn path_arg(dir: &std::path::Path, name: &str) -> String {
    dir.join(name).display().to_string()
}

#[test]
fn compose_and_reply_attach_files_through_the_worker() {
    let m = mock(default_handler);
    let files = attachment_files("worker");
    let (pdf, notes) = (path_arg(&files, "report.pdf"), path_arg(&files, "notes.txt"));
    let o = cloudmail(
        &m,
        &[
            "compose",
            "--to",
            "a@b.com",
            "--subject",
            "Files",
            "-m",
            "Attached",
            "--attach",
            &pdf,
            "--attach",
            &notes,
        ],
        None,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
    assert_eq!(json_out(&o)["summary"], "Sent \"Files\" to a@b.com with 2 attachments");
    let sent = requests(&m).into_iter().find(|r| r.path == "/api/send").unwrap();
    assert_eq!(
        sent.body["attachments"],
        json!([
            { "filename": "report.pdf", "mime_type": "application/pdf", "content": "JVBERgD/EA==" },
            { "filename": "notes.txt", "mime_type": "text/plain", "content": "Zmlyc3Q=" },
        ])
    );

    // A dry run lists the files instead of carrying them.
    let v = json_out(&cloudmail(
        &m,
        &[
            "compose",
            "--to",
            "a@b.com",
            "--subject",
            "Files",
            "-m",
            "x",
            "--attach",
            &pdf,
            "--dry-run",
        ],
        None,
    ));
    assert_eq!(
        v["data"]["request"]["attachments"],
        json!([{ "filename": "report.pdf", "mime_type": "application/pdf", "size": 7 }])
    );
    assert_eq!(
        v["summary"],
        "Would send \"Files\" to a@b.com with 1 attachment (dry run)"
    );

    let o = cloudmail(
        &m,
        &["reply", "t_1", "--no-quote", "-m", "Here", "--attach", &notes],
        None,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
    let sent = requests(&m).into_iter().rfind(|r| r.path == "/api/send").unwrap();
    assert_eq!(sent.body["reply_to_message_id"], "m_1");
    assert_eq!(sent.body["attachments"][0]["filename"], "notes.txt");

    // Without --attach the request is as it always was.
    let o = cloudmail(
        &m,
        &["compose", "--to", "a@b.com", "--subject", "Plain", "-m", "x"],
        None,
    );
    assert!(o.status.success());
    assert!(
        requests(&m)
            .into_iter()
            .rfind(|r| r.path == "/api/send")
            .unwrap()
            .body
            .get("attachments")
            .is_none()
    );
    assert_eq!(requests(&m).iter().filter(|r| r.path == "/api/send").count(), 3);
    let _ = std::fs::remove_dir_all(&files);
}

#[test]
fn bad_attachments_fail_before_anything_is_sent() {
    let m = mock(default_handler);
    let files = attachment_files("bad");
    let missing = path_arg(&files, "nope.pdf");
    let o = cloudmail(
        &m,
        &[
            "compose",
            "--to",
            "a@b.com",
            "--subject",
            "x",
            "-m",
            "x",
            "--attach",
            &missing,
        ],
        None,
    );
    assert_fails!(o, "usage");
    assert_eq!(
        json_out(&o)["error"]["message"],
        format!("can't attach {missing}: no such file")
    );
    let o = cloudmail(
        &m,
        &["reply", "t_1", "-m", "x", "--attach", &files.display().to_string()],
        None,
    );
    assert_fails!(o, "usage");
    assert!(
        json_out(&o)["error"]["message"]
            .as_str()
            .unwrap()
            .ends_with("it's a directory")
    );

    // Over the worker's limit: refused here, with the limit in the message, even on a dry run.
    let big = files.join("big.bin");
    std::fs::write(&big, vec![0u8; 3700 * 1024]).unwrap();
    for extra in [&[][..], &["--dry-run"]] {
        let mut args = vec![
            "compose",
            "--to",
            "a@b.com",
            "--subject",
            "x",
            "-m",
            "x",
            "--attach",
            big.to_str().unwrap(),
        ];
        args.extend(extra);
        let o = cloudmail(&m, &args, None);
        assert_fails!(o, "usage", "{extra:?}");
        let v = json_out(&o);
        assert_eq!(v["error"]["code"], "bad_request");
        assert_eq!(
            v["error"]["message"],
            "the attachments are too large to send through Cloudmail: 3.6 MB in all, and it takes at most 3.5 MB"
        );
    }
    assert!(!requests(&m).iter().any(|r| r.path == "/api/send"));

    // The worker's own refusal (413) is a bad request too.
    let m = mock(|req| {
        if req.path == "/api/send" {
            (
                413,
                br#"{"error":"the attachments are too large"}"#.to_vec(),
                "application/json",
            )
        } else {
            default_handler(req)
        }
    });
    let o = cloudmail(
        &m,
        &[
            "compose",
            "--to",
            "a@b.com",
            "--subject",
            "x",
            "-m",
            "x",
            "--attach",
            &path_arg(&files, "notes.txt"),
        ],
        None,
    );
    assert_fails!(o, "usage");
    assert_eq!(json_out(&o)["error"]["message"], "the attachments are too large");
    let _ = std::fs::remove_dir_all(&files);
}

// ---------- the keyring (tests/support) ----------

#[cfg(target_os = "linux")]
#[test]
fn secrets_live_in_the_keyring() {
    let m = mock(default_handler);
    let home = temp_home("keyring");
    let config = home.join("config");
    let cfg = config.join("cloudmail/config.toml");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(&cfg, format!("api_url = \"{}\"\napi_token = \"test-token\"\n", m.url)).unwrap();
    let mut bus = support::Bus::start(&home.join("bus"));
    let keyring = support::keyring(&mut bus, &[]);
    let run = |args: &[&str], stdin: Option<&str>, address: &str| {
        cloudmail_env(
            &m,
            args,
            stdin,
            &[
                ("DBUS_SESSION_BUS_ADDRESS", Some(address)),
                ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
                ("CLOUDMAIL_API_URL", None),
                ("CLOUDMAIL_API_TOKEN", None),
            ],
        )
    };
    let o = run(&["thread", "list"], None, &bus.address);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
    assert_eq!(
        support::secret(&keyring, "api_token").as_deref(),
        Some("test-token"),
        "an older config's token moves to the keyring"
    );
    assert!(!std::fs::read_to_string(&cfg).unwrap().contains("api_token"));
    assert!(
        run(&["thread", "list"], None, &bus.address).status.success(),
        "and is read from there"
    );

    let o = run(&["config", "set", "api-token", "rotated"], None, &bus.address);
    assert!(o.status.success());
    assert_eq!(support::secret(&keyring, "api_token").as_deref(), Some("rotated"));
    assert!(!std::fs::read_to_string(&cfg).unwrap().contains("rotated"));

    // Token can also be piped via stdin (`-`) so it never appears in argv.
    let o = run(&["config", "set", "api-token", "-"], Some("from-stdin\n"), &bus.address);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(support::secret(&keyring, "api_token").as_deref(), Some("from-stdin"));

    // No Secret Service: a clear error, never a file.
    let lonely = support::Bus::start(&home.join("lonely-bus"));
    let o = run(&["thread", "list"], None, &lonely.address);
    assert_fails!(o, "auth");
    let v = json_out(&o);
    assert_eq!(v["error"]["code"], "not_configured");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("keyring (Secret Service) isn't available"),
        "{v}"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[cfg(target_os = "macos")]
#[test]
fn secrets_live_in_the_keyring() {
    let m = mock(default_handler);
    let home = temp_home("keyring-mac");
    let config = home.join("config");
    let cfg = config.join("cloudmail/config.toml");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    std::fs::write(&cfg, format!("api_url = \"{}\"\napi_token = \"test-token\"\n", m.url)).unwrap();
    let kc = support::TestKeychain::create(&home.join("kc"));
    let run = |args: &[&str], stdin: Option<&str>, kc_path: &str| {
        cloudmail_env(
            &m,
            args,
            stdin,
            &[
                (cloudmail_api::keyring::KEYCHAIN_PATH_ENV, Some(kc_path)),
                ("XDG_CONFIG_HOME", Some(config.to_str().unwrap())),
                ("CLOUDMAIL_API_URL", None),
                ("CLOUDMAIL_API_TOKEN", None),
            ],
        )
    };
    let o = run(&["thread", "list"], None, kc.path_str());
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(!std::fs::read_to_string(&cfg).unwrap().contains("api_token"));
    let shown = json_out(&run(&["config", "show", "--show-token"], None, kc.path_str()));
    assert_eq!(shown["data"]["api_token"], "test-token", "{shown}");
    assert!(
        run(&["thread", "list"], None, kc.path_str()).status.success(),
        "and is read from macOS Keychain"
    );

    // Token piped via stdin (`-`) never touches argv or config.toml.
    let o = run(
        &["config", "set", "api-token", "-"],
        Some("rotated-stdin\n"),
        kc.path_str(),
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let shown = json_out(&run(&["config", "show", "--show-token"], None, kc.path_str()));
    assert_eq!(shown["data"]["api_token"], "rotated-stdin", "{shown}");
    assert!(!std::fs::read_to_string(&cfg).unwrap().contains("rotated-stdin"));

    // Missing keychain fails closed with a clear keyring error (never a plaintext fallback).
    let o = run(&["thread", "list"], None, NO_KEYCHAIN);
    assert_fails!(o, "auth");
    let v = json_out(&o);
    assert_eq!(v["error"]["code"], "not_configured");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("macOS Keychain keyring isn't available"),
        "{v}"
    );
    drop(kc);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn search_refinements_reach_the_worker() {
    let m = mock(default_handler);
    let dir = temp_home("search-sources");
    let sources = dir.join("sources.jsonl");
    let args = [
        "search",
        "invoice",
        "march",
        "--from",
        "Jane Doe",
        "--to",
        "me@example.org",
        "--subject",
        "invoice",
        "--exact",
        "find attached",
        "--any",
        "pdf scan",
        "--none",
        "draft",
        "--since",
        "1000",
        "--before",
        "2000",
        "--in",
        "sent",
        "--attachment",
        "calendar_invites",
        "--limit",
        "7",
    ];
    let o = cloudmail_env(&m, &args, None, &[("GHOST_SOURCES", Some(sources.to_str().unwrap()))]);
    let v = json_out(&o);
    assert_eq!(ids(&v), ["t_1"]);
    let asked = requests(&m)
        .into_iter()
        .find(|r| r.path.starts_with("/api/threads?"))
        .unwrap();
    assert_eq!(
        asked.path,
        "/api/threads?folder=all&limit=7&q=invoice%20march&from=Jane%20Doe&to=me%40example.org&subject=invoice&exact=find%20attached&any=pdf%20scan&none=draft&date_since=1000&date_before=2000&in=sent&attachment=calendar_invites"
    );
    assert_eq!(
        v["summary"],
        r#"1 thread matching "invoice march", from "Jane Doe", to "me@example.org", subject "invoice", exactly "find attached", any of "pdf scan", none of "draft", since 1000, before 2000, in sent, attachment calendar_invites"#
    );
    assert_eq!(v["meta"]["query"], "invoice march");
    assert_eq!(v["meta"]["refinements"]["in"], "sent");
    assert_eq!(v["meta"]["refinements"]["date_since"], "1000");
    // What a search printed is said where a harness asked, refined or not.
    let said = std::fs::read_to_string(&sources).unwrap();
    let line: Value = serde_json::from_str(said.lines().next().unwrap()).unwrap();
    assert_eq!(
        (said.lines().count(), &line["id"], &line["how"]),
        (1, &json!("t_1"), &json!("listed"))
    );

    // A refinement is enough to search by, and a named range is times to the worker.
    let v = json_out(&cloudmail(
        &m,
        &["search", "--date", "2025", "--attachment", "pdfs"],
        None,
    ));
    assert_eq!(v["summary"], "1 thread matching date 2025, attachment pdfs");
    let asked = requests(&m).last().unwrap().path.clone();
    assert!(
        !asked.contains("&q=") && asked.contains("&date_since=") && asked.contains("&date_before="),
        "{asked}"
    );
    let o = cloudmail(&m, &["search", "--date", "last_30_days", "--count"], None);
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "1");
    assert!(!requests(&m).last().unwrap().path.contains("date_before"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn search_refused_before_anything_is_asked() {
    let m = mock(default_handler);
    for args in [
        &["search"][..],
        &["search", "--date", "yesterday"],
        &["search", "--date", "2025", "--since", "5"],
        &["search", "x", "--in", "screener"],
        &["search", "x", "--attachment", "fonts"],
    ] {
        let o = cloudmail(&m, &[args, &["--json"]].concat(), None);
        assert_fails!(o, "usage", "{args:?}");
    }
    assert!(requests(&m).is_empty());
    let v = json_out(&cloudmail(&m, &["search", "--json"], None));
    assert!(v["error"]["hint"].as_str().unwrap().contains("--from"), "{v}");
}

#[test]
fn an_older_worker_says_it_needs_updating() {
    let m = mock(older_worker);
    // Words alone are asked for as they always were.
    let v = json_out(&cloudmail(&m, &["search", "invoice"], None));
    assert_eq!(ids(&v), ["t_1", "t_2"]);
    let o = cloudmail(&m, &["search", "invoice", "--from", "jane"], None);
    assert_fails!(o, "unavailable");
    let v = json_out(&o);
    let message = v["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("older than this cloudmail") && message.contains("--from"),
        "{v}"
    );
    assert!(message.contains("`cloudmail setup`"), "{v}");
    assert_eq!(v["error"]["code"], "worker_outdated");
    let v = json_out(&cloudmail(&m, &["search", "--date", "2025"], None));
    assert!(v["error"]["message"].as_str().unwrap().contains("--date"), "{v}");
}

#[test]
fn markdown_is_a_table_for_a_list_and_a_document_for_a_thread() {
    let m = mock(default_handler);
    for args in [&["thread", "list", "--markdown"][..], &["search", "x", "--markdown"]] {
        let o = cloudmail(&m, args, None);
        assert!(o.status.success());
        let out = String::from_utf8_lossy(&o.stdout).to_string();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "| ID | From | Subject | Folder | Date |", "{out}");
        assert_eq!(lines[1], "|---|---|---|---|---|");
        assert!(
            lines[2].starts_with("| `t_1` | Joe | **Subject t\\_1** | inbox | "),
            "{out}"
        );
        assert_eq!(lines.len(), 4, "{out}");
    }
    let o = cloudmail(&m, &["thread", "read", "t_1", "--markdown"], None);
    let out = String::from_utf8_lossy(&o.stdout).to_string();
    assert!(
        out.starts_with("# Subject t\\_1\n\n`t_1`\n\n## Joe \\<joe@x.com\\>\n\n"),
        "{out}"
    );
    assert!(out.contains("**Sender not verified"), "{out}");
    assert!(out.contains("- Attachment: menu card.pdf (4 B) `a_1`\n"), "{out}");
    assert!(out.trim_end().ends_with("Where is it?"), "{out}");
    // A command with neither prints what it prints for people.
    let o = cloudmail(&m, &["thread", "archive", "t_1", "--markdown"], None);
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "1 thread archived");
}

// ---------- drafts ----------

/// The default worker, keeping drafts as a current worker does, and listing at most three a page.
fn drafts_worker() -> impl Fn(&Req) -> (u16, Vec<u8>, &'static str) + Send + Sync + 'static {
    let kept: Arc<Mutex<(usize, Vec<Value>)>> = Default::default();
    move |req: &Req| {
        let (p, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
        if p != "/api/drafts" && !p.starts_with("/api/drafts/") {
            return default_handler(req);
        }
        let people = |v: &Value| -> Value {
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|a| match a.split_once(" <") {
                    Some((name, email)) => json!({ "name": name, "email": email.trim_end_matches('>') }),
                    None => json!({ "name": "", "email": a }),
                })
                .collect()
        };
        let files = |v: &Value, n: &mut usize| -> Vec<Value> {
            v.as_array()
                .into_iter()
                .flatten()
                .map(|a| {
                    *n += 1;
                    let content = a["content"].as_str().unwrap_or("");
                    let size = content.len() / 4 * 3 - content.bytes().rev().take_while(|b| *b == b'=').count();
                    json!({ "id": format!("da_{n}"), "filename": a["filename"], "mime_type": a["mime_type"], "size": size, "inline": false })
                })
                .collect()
        };
        let missing = (404, br#"{"error":"draft not found"}"#.to_vec(), "application/json");
        let mut kept = kept.lock().unwrap();
        let (n, drafts) = &mut *kept;
        match (req.method.as_str(), p) {
            ("GET", "/api/drafts") => {
                let param = |name: &str| query.split('&').find_map(|q| q.strip_prefix(name)?.strip_prefix('='));
                let cursor = |d: &Value| format!("{}.{}", d["updated_at"], d["id"].as_str().unwrap());
                let from = param("cursor").map_or(0, |c| drafts.iter().position(|d| cursor(d) == c).unwrap() + 1);
                let limit = param("limit").unwrap().parse::<usize>().unwrap().min(3);
                let to = (from + limit).min(drafts.len());
                let listed: Vec<Value> = drafts[from..to]
                    .iter()
                    .map(|d| {
                        let mut row = d.clone();
                        let o = row.as_object_mut().unwrap();
                        o.insert("snippet".into(), o["text"].clone());
                        o.insert(
                            "attachment_count".into(),
                            json!(o["attachments"].as_array().unwrap().len()),
                        );
                        o.remove("text");
                        o.remove("attachments");
                        row
                    })
                    .collect();
                let mut page = json!({ "drafts": listed });
                if to < drafts.len() {
                    page["next_cursor"] = json!(cursor(&drafts[to - 1]));
                }
                ok(page)
            }
            ("POST", "/api/drafts") => {
                *n += 1;
                let b = &req.body;
                let at = 1_790_000_000_000i64 + *n as i64;
                let draft = json!({
                    "id": format!("d_{n}"), "from": b["from"].as_str().unwrap_or(""), "to": people(&b["to"]), "cc": people(&b["cc"]),
                    "bcc": people(&b["bcc"]), "subject": b["subject"], "text": b["text"], "reply_to_message_id": b["reply_to_message_id"],
                    "thread_id": if b["reply_to_message_id"].is_string() { json!("t_1") } else { Value::Null },
                    "attachments": files(&b["attachments"], n), "updated_at": at,
                });
                drafts.insert(0, draft.clone());
                ok(json!({ "ok": true, "draft": draft }))
            }
            (method, _) => {
                let rest = &p["/api/drafts/".len()..];
                let (id, send) = rest.strip_suffix("/send").map_or((rest, false), |id| (id, true));
                let Some(at) = drafts.iter().position(|d| d["id"] == id) else {
                    return missing;
                };
                match (method, send) {
                    ("POST", true) => {
                        drafts.remove(at);
                        ok(json!({ "ok": true, "thread_id": "t_sent", "message": null }))
                    }
                    ("GET", false) => ok(json!({ "draft": drafts[at] })),
                    ("DELETE", false) => {
                        drafts.remove(at);
                        ok(json!({ "ok": true }))
                    }
                    ("PATCH", false) => {
                        let b = &req.body;
                        let added = files(&b["attachments"], n);
                        let d = &mut drafts[at];
                        for name in ["to", "cc", "bcc"] {
                            if !b[name].is_null() {
                                d[name] = people(&b[name]);
                            }
                        }
                        for name in ["from", "subject", "text"] {
                            if !b[name].is_null() {
                                d[name] = b[name].clone();
                            }
                        }
                        let mut now: Vec<Value> = d["attachments"].as_array().cloned().unwrap_or_default();
                        if let Some(keep) = b["keep_attachments"].as_array() {
                            now.retain(|f| keep.contains(&f["id"]));
                        }
                        now.extend(added);
                        d["attachments"] = json!(now);
                        ok(json!({ "ok": true, "draft": d }))
                    }
                    _ => missing,
                }
            }
        }
    }
}

/// Every ID a command says it showed (`GHOST_SOURCES`) is one `cloudmail open <id>` takes: a thread's opens in the
/// window and a draft's in the composer. Ghost's bar runs exactly that for the card of a line.
#[test]
fn every_id_a_command_says_is_one_open_takes() {
    let m = mock(drafts_worker());
    let home = temp_home("open-said");
    let sources = home.join("sources.jsonl");
    let (app, started) = (home.join("cloudmail-gtk"), home.join("args"));
    std::fs::write(
        &app,
        format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n", started.display()),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&app, std::fs::Permissions::from_mode(0o755)).unwrap();
    let env = [
        ("GHOST_SOURCES", Some(sources.to_str().unwrap())),
        ("CLOUDMAIL_APP", Some(app.to_str().unwrap())),
    ];
    let o = cloudmail(&m, &["draft", "create", "--to", "al@b.com", "-m", "Soon."], None);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    for shown in [
        &["thread", "list"][..],
        &["thread", "list", "--folder", "archive"],
        &["thread", "list", "--folder", "sent"],
        &["draft", "list"],
    ] {
        let o = cloudmail_env(&m, shown, None, &env);
        assert!(o.status.success(), "{shown:?}: {}", String::from_utf8_lossy(&o.stderr));
    }
    let ids: Vec<String> = said(&sources)
        .iter()
        .map(|line| line["id"].as_str().unwrap().to_string())
        .collect();
    for kind in ["t_", "d_"] {
        assert!(ids.iter().any(|id| id.starts_with(kind)), "no {kind} among {ids:?}");
    }
    for id in &ids {
        let _ = std::fs::remove_file(&started);
        let o = cloudmail_env(&m, &["open", id], None, &env);
        assert_eq!(o.status.code(), Some(0), "{id}: {}", String::from_utf8_lossy(&o.stderr));
        let kind = if id.starts_with("d_") { "draft" } else { "thread" };
        assert_eq!(
            std::fs::read_to_string(&started).unwrap(),
            format!("cloudmail:{kind}/{id}\n"),
            "{id}"
        );
    }
    let _ = std::fs::remove_dir_all(&home);
}

/// What a command said it showed, where `GHOST_SOURCES` named a file.
fn said(file: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[test]
fn a_draft_is_written_shown_changed_and_sent_only_when_asked() {
    let m = mock(drafts_worker());
    let files = attachment_files("drafts");
    let (pdf, notes) = (path_arg(&files, "report.pdf"), path_arg(&files, "notes.txt"));
    let dir = temp_home("drafts-sources");
    let sources = dir.join("sources.jsonl");
    let env = [("GHOST_SOURCES", sources.to_str())];
    let run = |args: &[&str]| cloudmail_env(&m, args, None, &env);
    let last = |method: &str| requests(&m).into_iter().rfind(|r| r.method == method).unwrap();

    // Written with compose's flags, and kept: nothing is sent.
    let o = run(&[
        "draft",
        "create",
        "--to",
        "Al <al@b.com>",
        "--subject",
        "Plan",
        "-m",
        "First go.",
        "--attach",
        &pdf,
    ]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["data"]["id"], "d_1");
    assert_eq!(
        v["summary"],
        "Draft saved, not sent: \"Plan\" to Al with 1 attachment (d_1)"
    );
    assert!(
        v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["command"] == "cloudmail draft send d_1")
    );
    let made = last("POST");
    assert_eq!(made.path, "/api/drafts");
    assert_eq!(made.body["to"], json!(["Al <al@b.com>"]));
    assert_eq!(
        made.body["attachments"],
        json!([{ "filename": "report.pdf", "mime_type": "application/pdf", "content": "JVBERgD/EA==" }])
    );
    assert!(
        said(&sources).is_empty(),
        "writing a draft shows nothing of the owner's"
    );

    // Listed with its first words, and said as listed.
    let v = json_out(&run(&["draft", "list"]));
    assert_eq!(ids(&v), ["d_1"]);
    assert_eq!(v["summary"], "1 draft");
    assert_eq!(v["data"][0]["snippet"], "First go.");
    assert!(v["data"][0].get("text").is_none(), "a listing carries no whole text");
    assert_eq!(v["data"][0]["attachment_count"], 1);
    assert!(v["meta"].get("next_cursor").is_none(), "{v}");
    assert_eq!(
        said(&sources),
        [
            json!({ "app": "cloudmail", "id": "d_1", "how": "listed", "title": "Plan", "from": "Draft to Al", "at": 1_790_000_000_001i64, "text": "First go." })
        ]
    );
    assert_eq!(
        String::from_utf8_lossy(&run(&["draft", "list", "--ids-only"]).stdout),
        "d_1\n"
    );
    assert_eq!(
        String::from_utf8_lossy(&run(&["draft", "list", "--count"]).stdout),
        "1\n"
    );

    // Shown whole, with its file, and said as read.
    let v = json_out(&run(&["draft", "show", "d_1"]));
    assert_eq!(v["data"]["text"], "First go.");
    assert_eq!(v["data"]["to"], json!([{ "name": "Al", "email": "al@b.com" }]));
    assert_eq!(v["data"]["attachments"][0]["filename"], "report.pdf");
    assert_eq!(v["data"]["attachments"][0]["size"], 7);
    let lines = said(&sources);
    assert_eq!(
        (
            lines.last().unwrap()["how"].as_str(),
            lines.last().unwrap()["id"].as_str()
        ),
        (Some("read"), Some("d_1"))
    );
    let styled = run(&["draft", "show", "d_1", "--styled"]);
    let text = String::from_utf8_lossy(&styled.stdout);
    assert!(
        text.contains("To: Al <al@b.com>") && text.contains("First go.") && text.contains("📎 report.pdf"),
        "{text}"
    );

    // A change names what changes, and nothing else is sent to the worker.
    let o = run(&["draft", "edit", "d_1", "--subject", "Plan B"]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(last("PATCH").body, json!({ "subject": "Plan B" }));
    let v = json_out(&o);
    assert_eq!(v["data"]["to"][0]["email"], "al@b.com", "the recipients stay");
    assert_eq!(v["data"]["attachments"][0]["filename"], "report.pdf", "and the file");
    let o = run(&[
        "draft",
        "edit",
        "d_1",
        "--to",
        "",
        "-m",
        "Second go.",
        "--detach",
        "report.pdf",
        "--attach",
        &notes,
    ]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(
        last("PATCH").body,
        json!({ "to": [], "text": "Second go.", "keep_attachments": [], "attachments": [{ "filename": "notes.txt", "mime_type": "text/plain", "content": "Zmlyc3Q=" }] })
    );
    let patches = requests(&m).iter().filter(|r| r.method == "PATCH").count();
    assert_fails!(run(&["draft", "edit", "d_1"]), "usage");
    let o = run(&["draft", "edit", "d_1", "--detach", "nope.pdf"]);
    assert_fails!(o, "usage");
    assert!(json_out(&o)["error"]["hint"].as_str().unwrap().contains("notes.txt"));
    assert_eq!(requests(&m).iter().filter(|r| r.method == "PATCH").count(), patches);

    // Sent only by `draft send`, and not while nobody is named.
    let o = run(&["draft", "send", "d_1"]);
    assert_fails!(o, "usage");
    let v = json_out(&o);
    assert!(v["error"]["message"].as_str().unwrap().contains("no recipient"), "{v}");
    assert!(
        v["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("cloudmail draft edit d_1 --to"),
        "{v}"
    );
    assert!(run(&["draft", "edit", "d_1", "--to", "al@b.com"]).status.success());
    assert!(
        !requests(&m)
            .iter()
            .any(|r| r.path.ends_with("/send") || r.path == "/api/send")
    );
    let o = run(&["draft", "send", "d_1"]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["summary"], "Sent draft d_1");
    assert_eq!(v["data"]["thread_id"], "t_sent");
    assert_eq!(last("POST").path, "/api/drafts/d_1/send");
    assert!(!requests(&m).iter().any(|r| r.path == "/api/send"));
    let o = run(&["draft", "show", "d_1"]);
    assert_fails!(o, "not_found");
    assert_eq!(json_out(&o)["error"]["message"], "no draft d_1");
    assert_fails!(run(&["draft", "send", "d_1"]), "not_found");

    // A reply's draft is addressed, quoted and threaded as `reply` does it.
    let o = run(&["draft", "create", "--reply-to", "t_1", "-m", "Thursday works."]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let made = last("POST");
    assert_eq!(made.path, "/api/drafts");
    assert_eq!(made.body["reply_to_message_id"], "m_1");
    assert_eq!(made.body["to"], json!(["Joe <joe@x.com>"]));
    assert_eq!(made.body["subject"], "Re: Order");
    assert_eq!(made.body["from"], "support@example.org");
    let text = made.body["text"].as_str().unwrap();
    assert!(
        text.starts_with("Thursday works.\n\nOn ") && text.contains("> Where is"),
        "{text}"
    );
    let reply = json_out(&o);
    assert_eq!(reply["data"]["thread_id"], "t_1");
    let reply = reply["data"]["id"].as_str().unwrap();
    assert_fails!(run(&["draft", "create", "--all", "-m", "x"]), "usage");
    assert_fails!(run(&["draft", "create", "--to", "a@b.com", "-m", " "]), "usage");

    // Deleting asks first, and says which draft isn't there.
    let o = run(&["draft", "delete", reply]);
    assert_fails!(o, "usage");
    assert_eq!(json_out(&o)["error"]["code"], "confirmation_required");
    let v = json_out(&run(&["draft", "delete", reply, "--yes"]));
    assert_eq!(v["summary"], "1 draft deleted");
    assert_fails!(run(&["draft", "delete", reply, "--yes"]), "not_found");
    assert_eq!(json_out(&run(&["draft", "list"]))["summary"], "0 drafts");
    let _ = std::fs::remove_dir_all(&files);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn drafts_are_listed_whole_a_page_at_a_time_or_as_many_as_asked_for() {
    let m = mock(drafts_worker());
    for i in 1..=7 {
        let o = cloudmail(
            &m,
            &["draft", "create", "--subject", &format!("Plan {i}"), "-m", "x"],
            None,
        );
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }
    let list = |args: &[&str]| json_out(&cloudmail(&m, &[&["draft", "list"], args].concat(), None));
    let asked = || {
        requests(&m)
            .iter()
            .filter(|r| r.path.starts_with("/api/drafts?"))
            .count()
    };

    // All of them, across three pages of the worker's.
    let v = list(&[]);
    assert_eq!(ids(&v), ["d_7", "d_6", "d_5", "d_4", "d_3", "d_2", "d_1"]);
    assert_eq!(v["summary"], "7 drafts");
    assert!(v["meta"].get("next_cursor").is_none(), "{v}");
    assert_eq!(asked(), 3);
    let o = cloudmail(&m, &["draft", "list", "--count"], None);
    assert_eq!(String::from_utf8_lossy(&o.stdout), "7\n");

    // As many as asked for, and the command that goes on from there.
    let v = list(&["--limit", "4"]);
    assert_eq!(ids(&v), ["d_7", "d_6", "d_5", "d_4"]);
    let next = v["meta"]["next_cursor"].as_str().unwrap();
    assert_eq!(next, "1790000000004.d_4");
    let more = v["breadcrumbs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["action"] == "more")
        .unwrap();
    assert_eq!(
        more["command"],
        format!("cloudmail draft list --cursor {next} --limit 4")
    );
    let v = list(&["--cursor", next, "--limit", "4"]);
    assert_eq!(ids(&v), ["d_3", "d_2", "d_1"]);
    assert!(v["meta"].get("next_cursor").is_none(), "{v}");
    assert!(
        !v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["action"] == "more"),
        "{v}"
    );
}

#[test]
fn an_older_worker_says_it_keeps_no_drafts() {
    // The worker from before drafts answers every /api/drafts path with a plain 404.
    let m = mock(default_handler);
    for args in [
        &["draft", "list"][..],
        &["draft", "create", "--to", "a@b.com", "--subject", "Hi", "-m", "Hello"],
        &["draft", "show", "d_1"],
        &["draft", "edit", "d_1", "--subject", "Hi"],
        &["draft", "send", "d_1"],
        &["draft", "delete", "d_1", "--yes"],
    ] {
        let o = cloudmail(&m, args, None);
        assert_fails!(o, "unavailable", "{args:?}");
        let v = json_out(&o);
        assert_eq!(v["error"]["code"], "worker_outdated", "{args:?}: {v}");
        let message = v["error"]["message"].as_str().unwrap();
        assert!(
            message.contains("older than this cloudmail") && message.contains("`cloudmail setup`"),
            "{v}"
        );
    }
    assert!(!requests(&m).iter().any(|r| r.path == "/api/send"));
}

/// Only the old worker's own answer, a plain "not found", says the worker is old. A current worker's other 404s on
/// these paths are what they say they are.
#[test]
fn a_current_worker_s_not_found_is_not_an_older_worker() {
    let m = mock(|req: &Req| {
        let p = req.path.as_str();
        let json = "application/json";
        if p == "/api/drafts" && req.method == "POST" {
            (404, br#"{"error":"reply_to_message_id not found"}"#.to_vec(), json)
        } else if p.starts_with("/api/drafts/") {
            (404, br#"{"error":"draft not found"}"#.to_vec(), json)
        } else {
            default_handler(req)
        }
    });
    for args in [
        &["draft", "show", "other:draft:5"][..],
        &["draft", "show", "my draft"],
        &["draft", "edit", "d_abc.", "--subject", "Hi"],
        &["draft", "send", "d_gone"],
        &["draft", "delete", "d_1/again", "--yes"],
        &["draft", "create", "--to", "a@b.com", "--subject", "Hi", "-m", "Hello"],
    ] {
        let o = cloudmail(&m, args, None);
        assert_fails!(o, "not_found", "{args:?}");
        let v = json_out(&o);
        assert_ne!(v["error"]["code"], "worker_outdated", "{args:?}: {v}");
        assert!(
            !v["error"]["message"].as_str().unwrap().contains("cloudmail setup"),
            "{v}"
        );
    }
}

/// A worker directory as setup leaves it (its install.json given), and a stand-in cf in it that keeps what it is asked
/// (cf.log) and answers with `answers`, a shell `case` on its arguments.
fn worker_dir(name: &str, install: &str, answers: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("cloudmail-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("node_modules")).unwrap();
    std::fs::write(dir.join("node_modules/.package-lock.json"), "{}").unwrap();
    std::fs::write(dir.join("cloudflare.config.ts"), "").unwrap();
    std::fs::write(dir.join("install.json"), install).unwrap();
    let cf = dir.join("cf");
    std::fs::write(
        &cf,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$(dirname \"$0\")/cf.log\"\ncase \"$*\" in\n{answers}\n  *) echo '{{}}' ;;\nesac\n"
        ),
    )
    .unwrap();
    std::fs::set_permissions(&cf, std::fs::Permissions::from_mode(0o755)).unwrap();
    dir
}

fn read(dir: &std::path::Path, file: &str) -> String {
    std::fs::read_to_string(dir.join(file)).unwrap_or_default()
}

#[test]
fn web_enable_takes_access_away_and_says_how_to_make_the_oauth_client() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/web/signin") => ok(json!({ "cloudflare": null, "google": null })),
        _ => default_handler(r),
    });
    // An install whose web client an older cloudmail put behind Cloudflare Access.
    let dir = worker_dir(
        "web-enable",
        r#"{"name":"cloudmail","database":{"name":"cloudmail","id":"d1"},"bucket":"cloudmail","web":{"host":"mail.example.org","teamDomain":"https://team.cloudflareaccess.com","aud":"aud-1","appId":"app-1","policyId":"pol-1"}}"#,
        r#"  "zero-trust access applications list") echo '[{"id":"app-1","name":"Cloudmail","domain":"mail.example.org"},{"id":"app-2","name":"Cloudmail","domain":"intranet.example.org"},{"id":"app-3","name":"Wiki","domain":"wiki.example.org"}]' ;;
  "zero-trust access policies list") echo '[{"id":"pol-1","name":"Cloudmail web sign-in"},{"id":"pol-2","name":"Staff"}]' ;;"#,
    );
    let (cf, wd) = (dir.join("cf"), dir.to_str().unwrap().to_string());
    let cf = cf.to_str().unwrap();

    let v = json_out(&cloudmail(
        &m,
        &["web", "enable", "Mail.Example.org", "--cf", cf, "--worker-dir", &wd],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(v["data"]["url"], "https://mail.example.org/");
    let install: Value = serde_json::from_str(&read(&dir, "install.json")).unwrap();
    assert_eq!(
        install["web"],
        json!({ "host": "mail.example.org" }),
        "nothing of Access is kept"
    );
    assert_eq!(install["database"]["id"], "d1", "the rest of the install stays");
    let log = read(&dir, "cf.log");
    assert!(
        log.contains("zero-trust access applications delete app-1 --force\n"),
        "{log}"
    );
    assert!(
        log.contains("zero-trust access policies delete pol-1 --force\n"),
        "{log}"
    );
    assert!(
        !log.contains("app-2") && !log.contains("app-3") && !log.contains("pol-2"),
        "only what cloudmail made goes: {log}"
    );
    assert!(!log.contains("create"), "{log}");
    assert_eq!(log.lines().last(), Some("deploy"), "{log}");
    assert_eq!(
        v["data"]["removed"],
        json!([
            "Access application Cloudmail (mail.example.org)",
            "Access policy Cloudmail web sign-in"
        ])
    );
    // No Cloudflare sign-in yet: the steps that make its OAuth client.
    let next = v["data"]["next"].as_array().unwrap();
    assert!(
        next.iter()
            .any(|s| s == "Redirect URL: https://mail.example.org/auth/callback"),
        "{v}"
    );
    let text = String::from_utf8(
        cloudmail(
            &m,
            &[
                "web",
                "enable",
                "mail.example.org",
                "--cf",
                cf,
                "--worker-dir",
                &wd,
                "--styled",
            ],
            None,
        )
        .stdout,
    )
    .unwrap();
    assert!(
        text.contains("Manage Account → OAuth clients → Create client"),
        "{text}"
    );
    assert!(text.contains("cloudmail web cloudflare --client-id"), "{text}");

    // More hosts: the first is the address, the rest are kept as `also`, and each needs its redirect URL.
    let v = json_out(&cloudmail(
        &m,
        &[
            "web",
            "enable",
            "mail.example.org",
            "https://Mails.Example.org/",
            "mail.example.org",
            "--cf",
            cf,
            "--worker-dir",
            &wd,
        ],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    let install: Value = serde_json::from_str(&read(&dir, "install.json")).unwrap();
    assert_eq!(
        install["web"],
        json!({ "host": "mail.example.org", "also": ["mails.example.org"] })
    );
    assert!(
        v["data"]["next"].as_array().unwrap().iter().any(|s| s
            == "Redirect URLs, one for each host: https://mail.example.org/auth/callback, https://mails.example.org/auth/callback"),
        "{v}"
    );
    // One host again: the other is dropped.
    let v = json_out(&cloudmail(
        &m,
        &["web", "enable", "mail.example.org", "--cf", cf, "--worker-dir", &wd],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    let install: Value = serde_json::from_str(&read(&dir, "install.json")).unwrap();
    assert_eq!(install["web"], json!({ "host": "mail.example.org" }));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn web_cloudflare_lets_in_the_cloudflare_user_cf_is_signed_in_as() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", "/api/web/signin") if r.body.get("cloudflare_client_id") == Some(&json!("old-worker")) => {
            (404, br#"{"error":"not found"}"#.to_vec(), "application/json")
        }
        ("PUT", "/api/web/signin") => ok(json!({
            "cloudflare": { "client_id": r.body["cloudflare_client_id"], "admin_id": r.body["admin_cloudflare_id"] },
            "google": null,
        })),
        _ => default_handler(r),
    });
    let dir = worker_dir(
        "web-cloudflare",
        r#"{"name":"cloudmail","database":{"name":"cloudmail","id":"d1"},"bucket":"cloudmail","web":{"host":"mail.example.org"}}"#,
        r#"  "user get") echo '{"id":"cf-user-9","email":"me@example.org"}' ;;"#,
    );
    let (cf, wd) = (dir.join("cf"), dir.to_str().unwrap().to_string());
    let cf = cf.to_str().unwrap();
    let v = json_out(&cloudmail(
        &m,
        &[
            "web",
            "cloudflare",
            "--client-id",
            "cid-1",
            "--cf",
            cf,
            "--worker-dir",
            &wd,
        ],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(v["data"]["admin_id"], "cf-user-9");
    let put = requests(&m).into_iter().find(|r| r.method == "PUT").unwrap();
    assert_eq!(
        put.body,
        json!({ "cloudflare_client_id": "cid-1", "admin_cloudflare_id": "cf-user-9" })
    );
    assert_eq!(read(&dir, "cf.log"), "user get\n");

    // Told whom: cf isn't asked.
    std::fs::remove_file(dir.join("cf.log")).unwrap();
    let v = json_out(&cloudmail(
        &m,
        &[
            "web",
            "cloudflare",
            "--client-id",
            "cid-1",
            "--user-id",
            "cf-user-7",
            "--cf",
            cf,
            "--worker-dir",
            &wd,
        ],
        None,
    ));
    assert_eq!(v["data"]["admin_id"], "cf-user-7", "{v}");
    assert_eq!(read(&dir, "cf.log"), "");

    assert_fails!(
        cloudmail(
            &m,
            &[
                "web",
                "cloudflare",
                "--client-id",
                "a b",
                "--cf",
                cf,
                "--worker-dir",
                &wd
            ],
            None
        ),
        "usage"
    );
    let o = cloudmail(
        &m,
        &[
            "web",
            "cloudflare",
            "--client-id",
            "old-worker",
            "--cf",
            cf,
            "--worker-dir",
            &wd,
        ],
        None,
    );
    assert_fails!(o, "unavailable");
    assert_eq!(json_out(&o)["error"]["code"], "worker_outdated");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn web_google_takes_its_secret_from_stdin_never_the_command_line() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", "/api/web/signin") => ok(json!({
            "cloudflare": null,
            "google": if r.body["google_client_id"] == "" { Value::Null } else { json!({ "client_id": r.body["google_client_id"], "secret_set": true }) },
        })),
        _ => default_handler(r),
    });
    let dir = worker_dir(
        "web-google",
        r#"{"name":"cloudmail","database":{"name":"cloudmail","id":"d1"},"bucket":"cloudmail","web":{"host":"mail.example.org"}}"#,
        concat!(
            r#"  "workers secrets list --worker cloudmail") echo '[{"name":"API_TOKEN","type":"secret_text"},{"name":"GOOGLE_CLIENT_SECRET","type":"secret_text"}]' ;;"#,
            "\n",
            r#"  "workers secrets bulk-edit --worker cloudmail --file /dev/stdin") cat > "$(dirname "$0")/cf.stdin"; echo '{}' ;;"#,
        ),
    );
    let (cf, wd) = (dir.join("cf"), dir.to_str().unwrap().to_string());
    let cf = cf.to_str().unwrap();

    // Nothing on stdin: nothing set.
    assert_fails!(
        cloudmail(
            &m,
            &["web", "google", "--client-id", "g-1", "--cf", cf, "--worker-dir", &wd],
            None
        ),
        "usage"
    );
    assert_eq!(read(&dir, "cf.log"), "");

    let v = json_out(&cloudmail(
        &m,
        &["web", "google", "--client-id", "g-1", "--cf", cf, "--worker-dir", &wd],
        Some("GOCSPX-s3cret\n"),
    ));
    assert_eq!(v["ok"], true, "{v}");
    let log = read(&dir, "cf.log");
    // Secrets travel over stdin to `workers secrets bulk-edit --file /dev/stdin`, never in argv.
    assert_eq!(log, "workers secrets bulk-edit --worker cloudmail --file /dev/stdin\n");
    let stdin_json: Value = serde_json::from_str(&read(&dir, "cf.stdin")).unwrap();
    assert_eq!(
        stdin_json,
        json!({
            "secrets": {
                "GOOGLE_CLIENT_SECRET": {
                    "name": "GOOGLE_CLIENT_SECRET",
                    "type": "secret_text",
                    "text": "GOCSPX-s3cret",
                }
            }
        })
    );
    assert!(!v.to_string().contains("GOCSPX-s3cret"), "{v}");
    assert!(!v.to_string().contains("s3cret"), "the secret is never printed: {v}");
    let puts: Vec<Value> = requests(&m)
        .into_iter()
        .filter(|r| r.method == "PUT")
        .map(|r| r.body)
        .collect();
    assert_eq!(puts, vec![json!({ "google_client_id": "g-1" })]);

    // Off: the client first, then the secret.
    std::fs::remove_file(dir.join("cf.log")).unwrap();
    let v = json_out(&cloudmail(
        &m,
        &["web", "google", "--remove", "--cf", cf, "--worker-dir", &wd],
        None,
    ));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        read(&dir, "cf.log"),
        "workers secrets list --worker cloudmail\nworkers secrets delete GOOGLE_CLIENT_SECRET --worker cloudmail --force\n"
    );
    assert_eq!(
        requests(&m)
            .into_iter()
            .filter(|r| r.method == "PUT")
            .map(|r| r.body)
            .next_back(),
        Some(json!({ "google_client_id": "" }))
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn web_allow_gives_a_google_account_to_a_user_and_status_shows_who_signs_in_how() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("PUT", "/api/web/logins/sara%40gmail.com") => ok(json!({ "ok": true })),
        ("DELETE", "/api/web/logins/sara%40gmail.com") => ok(json!({ "ok": true })),
        ("GET", "/api/web/logins") => {
            ok(json!({ "logins": [{ "email": "sara@gmail.com", "user": "sara", "source": "google" }] }))
        }
        ("GET", "/api/web/signin") => ok(json!({
            "cloudflare": { "client_id": "cid-1", "admin_id": "cf-user-9" },
            "google": { "client_id": "g-1", "secret_set": true },
        })),
        _ => default_handler(r),
    });
    let v = json_out(&cloudmail(&m, &["web", "allow", "Sara@Gmail.com", "sara"], None));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        v["data"],
        json!({ "email": "sara@gmail.com", "user": "sara", "google": true })
    );
    assert!(requests(&m).iter().any(|r| r.method == "PUT"
        && r.path == "/api/web/logins/sara%40gmail.com"
        && r.body == json!({ "user": "sara" })));
    let v = json_out(&cloudmail(&m, &["web", "remove", "sara@gmail.com"], None));
    assert_eq!(v["ok"], true, "{v}");

    let dir = worker_dir(
        "web-status",
        r#"{"name":"cloudmail","database":{"name":"cloudmail","id":"d1"},"bucket":"cloudmail","web":{"host":"mail.example.org"}}"#,
        "",
    );
    let wd = dir.to_str().unwrap().to_string();
    let v = json_out(&cloudmail(&m, &["web", "status", "--worker-dir", &wd], None));
    assert_eq!(v["data"]["host"], "mail.example.org", "{v}");
    assert_eq!(v["data"]["signin"]["cloudflare"]["admin_id"], "cf-user-9");
    let text =
        String::from_utf8(cloudmail(&m, &["web", "status", "--worker-dir", &wd, "--styled"], None).stdout).unwrap();
    assert!(
        text.contains("the admin is Cloudflare user cf-user-9 (admin)"),
        "{text}"
    );
    assert!(text.contains("Google      client g-1"), "{text}");
    assert!(text.contains("sara@gmail.com  sara"), "{text}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A worker with stars, labels and forwarding: what it was asked is in the mock's log.
fn labels_worker(req: &Req) -> (u16, Vec<u8>, &'static str) {
    let p = req.path.as_str();
    let travel = json!({ "id": "l_1", "name": "Travel", "color": "#1d76db" });
    match (req.method.as_str(), p) {
        ("GET", "/api/labels") => {
            ok(json!({ "labels": [{ "id": "l_1", "name": "Travel", "color": "#1d76db", "threads": 2, "unread": 1 }] }))
        }
        ("POST", "/api/labels") => {
            ok(json!({ "ok": true, "label": { "id": "l_2", "name": req.body["name"], "color": "#0e8a16" } }))
        }
        ("PATCH", "/api/labels/Travel") => ok(json!({ "ok": true, "label": {
            "id": "l_1",
            "name": req.body.get("name").cloned().unwrap_or(json!("Travel")),
            "color": req.body.get("color").cloned().unwrap_or(json!("#1d76db")),
        } })),
        ("PATCH" | "DELETE", _) if p.starts_with("/api/labels/") && p != "/api/labels/Travel" => {
            (404, br#"{"error":"no such label"}"#.to_vec(), "application/json")
        }
        ("DELETE", "/api/labels/Travel") => ok(json!({ "ok": true })),
        ("POST", "/api/threads/t_1/star") | ("POST", "/api/threads/t_2/star") => {
            ok(json!({ "ok": true, "starred": req.body["starred"] }))
        }
        ("POST", "/api/threads/t_1/labels") | ("POST", "/api/threads/t_2/labels") => {
            ok(json!({ "ok": true, "labels": [travel] }))
        }
        ("GET", _) if p.starts_with("/api/threads?") && !refinements(p).is_empty() => {
            let mut t = thread_summary("t_1", "inbox", 1000);
            t["starred"] = json!(true);
            t["labels"] = json!([travel]);
            ok(json!({ "threads": [t], "refinements": refinements(p) }))
        }
        ("POST", "/api/drafts") => {
            let b = &req.body;
            let mut text = b["text"].as_str().unwrap_or("").to_string();
            text.push_str("\n\n---------- Forwarded message ---------\nFrom: Joe <joe@x.com>\n\nWhere is it?\n");
            ok(json!({
                "ok": true,
                "draft": {
                    "id": "d_9", "from": "", "to": b["to"].as_array().unwrap().iter().map(|t| json!({ "name": "", "email": t })).collect::<Vec<_>>(),
                    "cc": [], "bcc": [], "subject": "Fwd: Order", "text": text, "thread_id": null,
                    "attachments": [{ "id": "da_1", "filename": "menu card.pdf", "mime_type": "application/pdf", "size": 4, "inline": false }],
                    "updated_at": 5
                },
                "forwarded": { "messages": 1, "attachments": 1 }
            }))
        }
        ("GET", "/api/drafts/d_9") => ok(json!({ "draft": {
            "id": "d_9", "from": "", "to": [{ "name": "", "email": "ann@example.com" }], "cc": [], "bcc": [],
            "subject": "Fwd: Order", "text": "x", "thread_id": null, "attachments": [], "updated_at": 5
        } })),
        ("POST", "/api/drafts/d_9/send") => ok(json!({ "ok": true, "thread_id": "t_fwd", "message": null })),
        _ => default_handler(req),
    }
}

#[test]
fn stars_and_labels_reach_the_worker() {
    let m = mock(labels_worker);
    let v = json_out(&cloudmail(&m, &["thread", "star", "t_1", "t_2"], None));
    assert_eq!(v["data"]["done"], json!(["t_1", "t_2"]), "{v}");
    json_out(&cloudmail(&m, &["thread", "unstar", "t_1"], None));
    let stars: Vec<Value> = requests(&m)
        .iter()
        .filter(|r| r.path.ends_with("/star"))
        .map(|r| json!([r.path, r.body["starred"]]))
        .collect();
    assert_eq!(
        stars,
        [
            json!(["/api/threads/t_1/star", true]),
            json!(["/api/threads/t_2/star", true]),
            json!(["/api/threads/t_1/star", false])
        ]
    );

    // Starred and labelled threads are refined searches: each says what it asked.
    let v = json_out(&cloudmail(&m, &["search", "--starred"], None));
    assert_eq!(ids(&v), ["t_1"]);
    assert_eq!(v["data"][0]["starred"], true);
    assert_eq!(v["data"][0]["labels"][0]["name"], "Travel");
    let v = json_out(&cloudmail(&m, &["search", "--label", "Travel"], None));
    assert_eq!(ids(&v), ["t_1"]);
    json_out(&cloudmail(&m, &["search", "--starred", "--label", "Tax 2026"], None));
    let asked: Vec<String> = requests(&m)
        .iter()
        .filter(|r| r.path.starts_with("/api/threads?"))
        .map(|r| r.path.clone())
        .collect();
    assert!(asked[0].contains("&starred=1"), "{asked:?}");
    assert!(asked[1].contains("&label=Travel"), "{asked:?}");
    assert!(asked[2].contains("&starred=1&label=Tax%202026"), "{asked:?}");
    // A human list marks the star and names the labels.
    let o = cloudmail(&m, &["search", "--starred", "--styled"], None);
    let text = String::from_utf8_lossy(&o.stdout);
    assert!(text.contains('★') && text.contains("[Travel] Subject t_1"), "{text}");

    let v = json_out(&cloudmail(&m, &["label", "list"], None));
    assert_eq!(v["data"][0]["threads"], 2);
    assert_eq!(v["summary"], "1 label");
    let v = json_out(&cloudmail(
        &m,
        &["label", "create", "Tax 2026", "--color", "#0e8a16"],
        None,
    ));
    assert_eq!(v["data"]["name"], "Tax 2026");
    assert_eq!(
        requests(&m).last().unwrap().body,
        json!({ "name": "Tax 2026", "color": "#0e8a16" })
    );
    let v = json_out(&cloudmail(&m, &["label", "rename", "Travel", "Trips"], None));
    assert_eq!(v["data"]["name"], "Trips");
    json_out(&cloudmail(&m, &["label", "color", "Travel", "#b60205"], None));
    assert_eq!(requests(&m).last().unwrap().body, json!({ "color": "#b60205" }));
    json_out(&cloudmail(&m, &["label", "apply", "Travel", "t_1", "t_2"], None));
    json_out(&cloudmail(&m, &["label", "remove", "Travel", "t_1"], None));
    let labelled: Vec<Value> = requests(&m)
        .iter()
        .filter(|r| r.path.ends_with("/labels") && r.path.starts_with("/api/threads/"))
        .map(|r| r.body.clone())
        .collect();
    assert_eq!(
        labelled,
        [
            json!({ "add": ["Travel"], "remove": [] }),
            json!({ "add": ["Travel"], "remove": [] }),
            json!({ "add": [], "remove": ["Travel"] })
        ]
    );

    // Deleting asks first; an unknown label is named.
    assert_fails!(cloudmail(&m, &["label", "delete", "Travel"], None), "usage");
    json_out(&cloudmail(&m, &["label", "delete", "Travel", "--yes"], None));
    let o = cloudmail(&m, &["label", "rename", "Nope", "X"], None);
    assert_fails!(o, "not_found");
    assert!(
        json_out(&o)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("no label Nope")
    );
}

#[test]
fn a_forward_quotes_through_a_draft_and_sends_it() {
    let m = mock(labels_worker);
    // A thread's latest message, sent at once.
    let v = json_out(&cloudmail_env(
        &m,
        &["forward", "t_1", "--to", "ann@example.com", "-m", "FYI"],
        None,
        &[("TZ", Some("Europe/Copenhagen"))],
    ));
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        v["summary"],
        "Forwarded \"Fwd: Order\" to ann@example.com with 1 attachment"
    );
    let made = requests(&m)
        .into_iter()
        .find(|r| r.method == "POST" && r.path == "/api/drafts")
        .unwrap();
    assert_eq!(made.body["forward_message_id"], "m_1");
    assert_eq!(made.body["text"], "FYI");
    assert_eq!(made.body["time_zone"], "Europe/Copenhagen");
    // From the mailbox the thread came to.
    assert_eq!(made.body["from"], "support@example.org");
    assert!(made.body.get("forward_thread_id").is_none(), "{}", made.body);
    assert!(requests(&m).iter().any(|r| r.path == "/api/drafts/d_9/send"));

    // A whole thread, kept as a draft: nothing is sent.
    let m = mock(labels_worker);
    let v = json_out(&cloudmail(
        &m,
        &["forward", "t_1", "--all", "--to", "ann@example.com", "--draft"],
        None,
    ));
    assert_eq!(v["data"]["id"], "d_9");
    let made = requests(&m).into_iter().find(|r| r.path == "/api/drafts").unwrap();
    assert_eq!(made.body["forward_thread_id"], "t_1");
    assert!(!requests(&m).iter().any(|r| r.path.ends_with("/send")));
    // One message by its ID.
    json_out(&cloudmail(&m, &["forward", "m_1", "--to", "ann@example.com"], None));
    assert_eq!(
        requests(&m).iter().rfind(|r| r.path == "/api/drafts").unwrap().body["forward_message_id"],
        "m_1"
    );

    assert_fails!(cloudmail(&m, &["forward", "t_1"], None), "usage");
    assert_fails!(
        cloudmail(&m, &["forward", "m_1", "--all", "--to", "a@x.com"], None),
        "usage"
    );
}

#[test]
fn a_worker_without_labels_or_forwarding_says_it_needs_updating() {
    // The default stand-in knows neither: its every unknown path is a plain "not found", and a draft it saves says
    // nothing of a forward.
    let older = |req: &Req| {
        if req.method == "POST" && req.path == "/api/drafts" {
            return ok(
                json!({ "ok": true, "draft": { "id": "d_old", "from": "", "to": [], "cc": [], "bcc": [], "subject": "", "text": "", "attachments": [], "updated_at": 1 } }),
            );
        }
        if req.method == "DELETE" && req.path == "/api/drafts/d_old" {
            return ok(json!({ "ok": true }));
        }
        default_handler(req)
    };
    let m = mock(older);
    for args in [
        &["label", "list"][..],
        &["thread", "star", "t_1"],
        &["label", "apply", "Travel", "t_1"],
        &["forward", "m_1", "--to", "a@x.com"],
    ] {
        let o = cloudmail(&m, args, None);
        assert_fails!(o, "unavailable", "{args:?}");
        assert_eq!(json_out(&o)["error"]["code"], "worker_outdated", "{args:?}");
    }
    // The plain draft it made in the forward's place is taken back.
    assert!(
        requests(&m)
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/api/drafts/d_old")
    );
    // Before refinements too: a search for starred threads is refused, not answered with everything.
    assert_fails!(
        cloudmail(&mock(older_worker), &["search", "--starred"], None),
        "unavailable"
    );
}

#[test]
fn skill_refresh_requires_explicit_opt_in_and_does_not_adopt_unmarked_copies() {
    let run_in = |home: &std::path::Path, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_cloudmail"))
            .args(args)
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_DATA_HOME", home.join("data"))
            .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
            .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
            .output()
            .unwrap()
    };

    // 1. An unmarked SKILL.md is neither silently adopted on startup nor overwritten by `skill install`.
    let custom_home = temp_home("skill-custom");
    let custom_dir = custom_home.join(".agents/skills/cloudmail");
    std::fs::create_dir_all(&custom_dir).unwrap();
    std::fs::create_dir_all(custom_home.join(".claude")).unwrap();
    std::fs::write(custom_dir.join("SKILL.md"), "my custom skill\n").unwrap();

    let out = run_in(&custom_home, &["--version"]);
    assert!(out.status.success());
    assert_eq!(
        std::fs::read_to_string(custom_dir.join("SKILL.md")).unwrap(),
        "my custom skill\n"
    );
    assert!(!custom_dir.join(".managed-by-cloudmail").exists());
    assert!(!custom_home.join(".claude/skills/cloudmail").exists());

    let out = run_in(&custom_home, &["skill", "install"]);
    assert!(!out.status.success(), "must refuse unmarked skill dir");
    assert_eq!(
        std::fs::read_to_string(custom_dir.join("SKILL.md")).unwrap(),
        "my custom skill\n"
    );
    let _ = std::fs::remove_dir_all(&custom_home);

    // 2. A pre-0.13.4 `.managed-by-cloudmail` copy without `.opted-in-by-cloudmail` is never refreshed passively.
    let home = temp_home("skill-optin");
    let dir = home.join(".agents/skills/cloudmail");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(dir.join(".managed-by-cloudmail"), "legacy\n").unwrap();
    std::fs::write(dir.join("SKILL.md"), "old pre-0.13.4 skill\n").unwrap();
    std::fs::write(dir.join(".installed-version"), "0.13.3").unwrap();

    let out = run_in(&home, &["--version"]);
    assert!(out.status.success());
    assert_eq!(
        std::fs::read_to_string(dir.join("SKILL.md")).unwrap(),
        "old pre-0.13.4 skill\n"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join(".installed-version")).unwrap(),
        "0.13.3"
    );
    assert!(!home.join(".claude/skills/cloudmail").exists());

    // 3. Explicit `cloudmail skill install` records opt-in, writes the skill, and enables future upgrade refreshes.
    let out = run_in(&home, &["skill", "install"]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(dir.join(".opted-in-by-cloudmail").is_file());
    assert!(
        std::fs::read_to_string(dir.join("SKILL.md"))
            .unwrap()
            .contains("# cloudmail")
    );
    assert!(home.join(".claude/skills/cloudmail").is_symlink());

    std::fs::write(dir.join("SKILL.md"), "stale opted-in skill\n").unwrap();
    std::fs::write(dir.join(".installed-version"), "0.13.5").unwrap();
    let out = run_in(&home, &["--version"]);
    assert!(out.status.success());
    assert!(
        std::fs::read_to_string(dir.join("SKILL.md"))
            .unwrap()
            .contains("# cloudmail")
    );
    assert_eq!(
        std::fs::read_to_string(dir.join(".installed-version")).unwrap(),
        env!("CARGO_PKG_VERSION")
    );

    // 4. Explicit `cloudmail skill remove` cleans up the opt-in marker and removes the directory cleanly.
    let out = run_in(&home, &["skill", "remove"]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let v = json_out(&out);
    assert!(
        v["data"]["notices"].as_array().unwrap().is_empty(),
        "unexpected notices: {v}"
    );
    assert!(!dir.exists());
    assert!(!home.join(".claude/skills/cloudmail").exists());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn listing_starred_and_labelled_threads_auto_page_past_200_and_emit_more_breadcrumb() {
    // 260 threads, newest first: last_at 260_000 down to 1_000.
    let all: Vec<Value> = (0..260)
        .map(|i| {
            let mut t = thread_summary(&format!("t_{i}"), "inbox", (260 - i as i64) * 1000);
            t["starred"] = json!(true);
            t
        })
        .collect();
    let m = mock(move |req| {
        if req.method == "GET" && req.path.starts_with("/api/threads?") {
            let query = req.path.split_once('?').map_or("", |(_, q)| q);
            let param = |name: &str| {
                query
                    .split('&')
                    .filter_map(|p| p.split_once('='))
                    .find(|(k, _)| *k == name)
                    .map(|(_, v)| v)
            };
            // Mirror worker/src/api.ts: clamp each single HTTP page at 200.
            let limit: usize = param("limit").and_then(|v| v.parse().ok()).unwrap_or(50).clamp(1, 200);
            let before: i64 = param("before").and_then(|v| v.parse().ok()).unwrap_or(i64::MAX);
            let slice: Vec<Value> = all
                .iter()
                .filter(|t| t["last_at"].as_i64().unwrap() < before)
                .take(limit)
                .cloned()
                .collect();
            let refs = refinements(&req.path);
            return if refs.is_empty() {
                ok(json!({ "threads": slice }))
            } else {
                ok(json!({ "threads": slice, "refinements": refs }))
            };
        }
        default_handler(req)
    });

    // Asking for 250 threads pages across the worker's 200 cap and emits a "more" breadcrumb because 250 == limit.
    let v = json_out(&cloudmail(&m, &["thread", "list", "--limit", "250"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 250);
    let more = v["breadcrumbs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["action"] == "more")
        .expect("full 250-item page should emit more breadcrumb");
    assert_eq!(
        more["command"],
        "cloudmail thread list --folder inbox --before 11000 --limit 250"
    );

    // Asking for 300 when only 260 exist pages twice (200 + 60), returns all 260, and omits "more".
    let v = json_out(&cloudmail(&m, &["thread", "list", "--limit", "300"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 260);
    assert!(
        !v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["action"] == "more")
    );

    // Starred and label searches auto-page past 200 and emit a "more" breadcrumb on full pages.
    let v = json_out(&cloudmail(&m, &["search", "--starred", "--limit", "250"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 250);
    assert!(
        v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["action"] == "more" && b["command"] == "cloudmail search --starred --limit 500")
    );

    let v = json_out(&cloudmail(
        &m,
        &["search", "--label", "Work 2026", "--limit", "250"],
        None,
    ));
    assert_eq!(v["data"].as_array().unwrap().len(), 250);
    let last_req = requests(&m).last().unwrap().path.clone();
    assert!(last_req.contains("&label=Work%202026"), "{last_req}");
}

#[test]
fn local_cache_defaults_on_and_wipes_on_disable_or_logout() {
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/machines") => ok(json!({ "machines": [
            { "id": "k_other", "name": "desk", "created_at": 1_700_000_000_000i64, "current": false },
            { "id": "k_here", "name": "laptop", "created_at": 1_700_000_100_000i64, "current": true },
        ] })),
        ("DELETE", _) => ok(json!({ "ok": true })),
        _ => default_handler(r),
    });
    let home = temp_home("local-cache-cli");
    let config_dir = home.join("config");
    let cache_dir = home.join("cache");
    let db_path = cache_dir.join("cloudmail/cache.db");
    let run = |args: &[&str]| {
        cloudmail_env(
            &m,
            args,
            None,
            &[
                ("XDG_CONFIG_HOME", Some(config_dir.to_str().unwrap())),
                ("XDG_CACHE_HOME", Some(cache_dir.to_str().unwrap())),
            ],
        )
    };

    // Defaults to enabled.
    let v = json_out(&run(&["config", "show"]));
    assert_eq!(v["data"]["local_cache"], true);

    // Turning off writes config.toml and deletes any existing local cache.db.
    std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();
    std::fs::write(&db_path, b"sqlite").unwrap();
    assert!(run(&["config", "set", "local-cache", "false"]).status.success());
    assert!(!db_path.exists());
    assert_eq!(json_out(&run(&["config", "show"]))["data"]["local_cache"], false);

    // Re-enabling persists true.
    assert!(run(&["config", "set", "local-cache", "true"]).status.success());
    assert_eq!(json_out(&run(&["config", "show"]))["data"]["local_cache"], true);

    // Signing out another machine leaves this machine's cache alone; signing out this machine wipes it.
    std::fs::write(&db_path, b"sqlite").unwrap();
    assert!(run(&["machine", "remove", "k_other", "--yes"]).status.success());
    assert!(db_path.exists());
    assert!(run(&["machine", "remove", "k_here", "--yes"]).status.success());
    assert!(!db_path.exists());

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn bar_uses_single_boot_request_and_falls_back_cleanly_on_older_workers() {
    // Current worker: 1 HTTP call to /api/boot returns both unread inbox and screener.
    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", p) if p.starts_with("/api/boot?") => ok(json!({
            "user": { "name": "owner", "role": "admin" },
            "identities": [{ "name": "Me", "email": "hi@example.com" }],
            "default_identity": { "name": "Me", "email": "hi@example.com" },
            "counts": { "screener": 1, "inbox": 2, "inbox_unread": 1, "drafts": 2 },
            "labels": [],
            "screener": [{ "email": "new@y.com", "name": "New", "thread_count": 1, "last_subject": "Hi", "last_at": 5 }],
            "threads": [thread_summary("t_1", "inbox", 1000)]
        })),
        _ => default_handler(r),
    });
    let out = cloudmail(&m, &["bar", "--limit", "100", "--json"], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let v = json_out(&out);
    assert_eq!(v["ok"], true);
    assert_eq!(v["data"]["screener_ok"], true);
    assert_eq!(v["data"]["inbox"].as_array().unwrap().len(), 1);
    assert_eq!(v["data"]["inbox"][0]["id"], "t_1");
    assert_eq!(v["data"]["screener"].as_array().unwrap().len(), 1);
    assert_eq!(v["data"]["screener"][0]["email"], "new@y.com");
    assert_eq!(v["data"]["drafts"], 2);
    assert!(v["summary"].as_str().unwrap().contains("2 drafts"), "{v}");
    let reqs = requests(&m);
    assert_eq!(reqs.len(), 1, "should collapse into 1 HTTP request: {reqs:?}");
    assert_eq!(reqs[0].path, "/api/boot?folder=inbox&limit=100&unread=1");

    // Older worker without /api/boot (404): falls back to parallel inbox + screener.
    let old = mock(default_handler);
    let out = cloudmail(&old, &["bar", "--limit", "100", "--json"], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let v = json_out(&out);
    assert_eq!(v["data"]["screener_ok"], true);
    assert_eq!(v["data"]["inbox"].as_array().unwrap().len(), 2);
    assert_eq!(v["data"]["screener"].as_array().unwrap().len(), 1);

    // Older worker where screener fails with 503: returns ok: true with screener_ok: false and unread inbox intact.
    let partial = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", "/api/screener") => (503, br#"{"error":"busy"}"#.to_vec(), "application/json"),
        _ => default_handler(r),
    });
    let out = cloudmail(&partial, &["bar", "--limit", "100", "--json"], None);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let v = json_out(&out);
    assert_eq!(v["data"]["screener_ok"], false);
    assert_eq!(v["data"]["inbox"].as_array().unwrap().len(), 2);
    assert!(v["data"]["screener"].as_array().unwrap().is_empty());
}

#[test]
fn sync_mirrors_threads_to_private_markdown_with_status_and_drafts() {
    use std::os::unix::fs::PermissionsExt;

    let m = mock(|r| match (r.method.as_str(), r.path.as_str()) {
        ("GET", p) if p.starts_with("/api/threads?") => {
            let mut t1 = thread_summary("t_1", "inbox", 1_709_251_199_000);
            t1["subject"] = json!("Order #42");
            t1["starred"] = json!(true);
            t1["labels"] = json!([{ "id": "l_1", "name": "VIP", "color": "#112233" }]);
            let mut t2 = thread_summary("t_2", "archive", 1_709_078_400_000);
            t2["subject"] = json!("Welcome aboard");
            t2["unread"] = json!(false);
            ok(json!({ "threads": [t1, t2] }))
        }
        ("GET", "/api/threads/t_1") => {
            let mut d = detail();
            d["thread"]["subject"] = json!("Order #42");
            d["thread"]["starred"] = json!(true);
            d["thread"]["last_at"] = json!(1_709_251_199_000i64);
            d["thread"]["labels"] = json!([{ "id": "l_1", "name": "VIP", "color": "#112233" }]);
            d["messages"][0]["html"] = json!("<script>alert(1)</script><p>Where is <b>it</b>?</p>");
            d["reply_notes"] = json!("Warm and brief.\nSign: Support");
            ok(d)
        }
        ("GET", "/api/threads/t_2") => ok(json!({
            "thread": {
                "id": "t_2", "subject": "Welcome aboard", "folder": "archive", "snippet": "hello",
                "from": { "name": "Ann", "email": "ann@example.com" }, "to_address": "hi@example.com",
                "message_count": 1, "unread": false, "has_attachments": false, "last_at": 1_709_078_400_000i64
            },
            "messages": [{
                "id": "m_2", "thread_id": "t_2", "outgoing": false,
                "from": { "name": "Ann", "email": "ann@example.com" },
                "to": [{ "name": "Me", "email": "hi@example.com" }],
                "cc": [], "reply_to": [],
                "subject": "Welcome aboard", "date": 1_709_078_400_000i64,
                "text": "Glad you are here.", "html": null, "attachments": [],
                "auth": { "verified": true, "dmarc": "pass" }
            }]
        })),
        _ => default_handler(r),
    });

    let root = temp_home("sync-mirror");
    let mirror = root.join("mirror");
    let sources = root.join("ghost_sources.jsonl");
    let mirror_s = mirror.to_str().unwrap();
    let sources_s = sources.to_str().unwrap();

    let out = cloudmail_env(
        &m,
        &["sync", "--dir", mirror_s, "--json"],
        None,
        &[("GHOST_SOURCES", Some(sources_s))],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(!sources.exists(), "sync must never write GHOST_SOURCES");

    let v = json_out(&out);
    assert_eq!(v["ok"], true);
    assert_eq!(v["data"]["threads"], 2);
    assert_eq!(v["data"]["written"], 2);
    assert_eq!(v["data"]["removed"], 0);
    assert_eq!(v["data"]["folder"], "all");
    assert_eq!(v["meta"]["folder"], "all");
    assert!(!v["breadcrumbs"].as_array().unwrap().is_empty());

    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&mirror), 0o700);
    assert_eq!(mode(&mirror.join("Drafts")), 0o700);
    assert_eq!(mode(&mirror.join("inbox")), 0o700);
    assert_eq!(mode(&mirror.join("archive")), 0o700);

    let status_path = mirror.join("_status.json");
    assert_eq!(mode(&status_path), 0o600);
    let status: Value = serde_json::from_str(&std::fs::read_to_string(&status_path).unwrap()).unwrap();
    assert_eq!(status["folder"], "all");
    assert_eq!(status["threads"], 2);
    assert_eq!(status["written"], 2);
    assert_eq!(status["removed"], 0);
    assert!(status["synced_at"].as_str().unwrap().ends_with('Z'));

    let f1 = mirror.join("inbox").join("2024-02-29-order-42-t_1.md");
    let f2 = mirror.join("archive").join("2024-02-28-welcome-aboard-t_2.md");
    assert_eq!(mode(&f1), 0o600);
    assert_eq!(mode(&f2), 0o600);

    let md1 = std::fs::read_to_string(&f1).unwrap();
    assert!(md1.starts_with("---\nid: \"t_1\"\nfolder: \"inbox\"\n"), "{md1}");
    assert!(md1.contains("subject: \"Order #42\"\n"), "{md1}");
    assert!(md1.contains("from: \"Joe <joe@x.com>\"\n"), "{md1}");
    assert!(md1.contains("to: \"support@example.org\"\n"), "{md1}");
    assert!(md1.contains("date: \"2024-02-29T23:59:59Z\"\n"), "{md1}");
    assert!(md1.contains("unread: true\nstarred: true\n"), "{md1}");
    assert!(md1.contains("labels: [\"VIP\"]\n"), "{md1}");
    assert!(md1.contains("auth_verified: false\n"), "{md1}");
    assert!(
        md1.contains("reply_notes: \"Warm and brief.\\nSign: Support\"\n"),
        "{md1}"
    );
    assert!(md1.contains("Where is it?"), "{md1}");
    assert!(
        !md1.contains("<script>") && !md1.contains("<b>") && !md1.contains("test-token"),
        "{md1}"
    );

    let md2 = std::fs::read_to_string(&f2).unwrap();
    assert!(md2.contains("auth_verified: true\n"), "{md2}");
    assert!(!md2.contains("reply_notes:"), "{md2}");
    assert!(md2.contains("Glad you are here."), "{md2}");

    // Second sync with identical state writes nothing.
    let v2 = json_out(&cloudmail(&m, &["sync", "--dir", mirror_s, "--json"], None));
    assert_eq!(v2["data"]["threads"], 2);
    assert_eq!(v2["data"]["written"], 0);
    assert_eq!(v2["data"]["removed"], 0);

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn sync_removes_stale_files_on_move_and_delete_while_preserving_drafts() {
    let state = Arc::new(Mutex::new(vec![
        thread_summary("t_1", "inbox", 1_709_251_199_000),
        thread_summary("t_2", "inbox", 1_709_078_400_000),
    ]));
    let store = state.clone();
    let m = mock(move |r| {
        let list = store.lock().unwrap();
        match (r.method.as_str(), r.path.as_str()) {
            ("GET", p) if p.starts_with("/api/threads?") => ok(json!({ "threads": *list })),
            ("GET", p) if p.starts_with("/api/threads/") => {
                let id = p.trim_start_matches("/api/threads/");
                if let Some(t) = list.iter().find(|t| t["id"] == id) {
                    ok(json!({
                        "thread": t,
                        "messages": [{
                            "id": format!("m_{id}"), "thread_id": id, "outgoing": false,
                            "from": { "name": "Joe", "email": "joe@x.com" },
                            "to": [{ "name": "", "email": "hi@example.com" }],
                            "cc": [], "reply_to": [],
                            "subject": t["subject"], "date": t["last_at"],
                            "text": format!("Body for {id}"), "html": null, "attachments": [],
                            "auth": { "verified": true }
                        }]
                    }))
                } else {
                    (404, br#"{"error":"not found"}"#.to_vec(), "application/json")
                }
            }
            _ => default_handler(r),
        }
    });

    let root = temp_home("sync-prune");
    let mirror = root.join("mirror");
    let mirror_s = mirror.to_str().unwrap();

    let v1 = json_out(&cloudmail(&m, &["sync", "--dir", mirror_s, "--json"], None));
    assert_eq!(v1["data"]["written"], 2);
    let old_t1 = mirror.join("inbox").join("2024-02-29-subject-t-1-t_1.md");
    let old_t2 = mirror.join("inbox").join("2024-02-28-subject-t-2-t_2.md");
    assert!(old_t1.is_file() && old_t2.is_file());

    // User draft in Drafts/ and an unrelated non-managed file in inbox/ must never be touched.
    let user_draft = mirror.join("Drafts").join("2024-02-29-my-reply-t_2.md");
    std::fs::write(&user_draft, "---\nto: joe@x.com\n---\nHello\n").unwrap();
    let custom_note = mirror.join("inbox").join("notes.md");
    std::fs::write(&custom_note, "keep me\n").unwrap();

    // Move t_1 to archive and delete t_2.
    {
        let mut list = state.lock().unwrap();
        list.retain(|t| t["id"] != "t_2");
        list[0]["folder"] = json!("archive");
    }

    let v2 = json_out(&cloudmail(&m, &["sync", "--dir", mirror_s, "--json"], None));
    assert_eq!(v2["data"]["threads"], 1);
    assert_eq!(v2["data"]["written"], 1);
    assert_eq!(v2["data"]["removed"], 2);

    assert!(!old_t1.exists(), "moved thread's old inbox file must be removed");
    assert!(!old_t2.exists(), "deleted thread's file must be removed");
    let moved_t1 = mirror.join("archive").join("2024-02-29-subject-t-1-t_1.md");
    assert!(moved_t1.is_file());
    assert!(
        std::fs::read_to_string(&moved_t1)
            .unwrap()
            .contains("folder: \"archive\"")
    );
    assert_eq!(
        std::fs::read_to_string(&user_draft).unwrap(),
        "---\nto: joe@x.com\n---\nHello\n"
    );
    assert_eq!(std::fs::read_to_string(&custom_note).unwrap(), "keep me\n");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn sync_follow_updates_mirror_on_live_push() {
    let state = Arc::new(Mutex::new(vec![
        thread_summary("t_keep", "inbox", 1_709_251_199_000),
        thread_summary("t_del", "inbox", 1_709_078_400_000),
    ]));
    let store_http = state.clone();
    let store_push = state.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        std::thread::sleep(std::time::Duration::from_millis(250));
        {
            let mut list = store_push.lock().unwrap();
            list.retain(|t| t["id"] != "t_del");
            list[0]["folder"] = json!("archive");
            list.push(thread_summary("t_new", "screener", 1_709_251_200_000));
        }
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(
        move |r| {
            let list = store_http.lock().unwrap();
            match (r.method.as_str(), r.path.as_str()) {
                ("GET", p) if p.starts_with("/api/threads?") => ok(json!({ "threads": *list })),
                ("GET", p) if p.starts_with("/api/threads/") => {
                    let id = p.trim_start_matches("/api/threads/");
                    if let Some(t) = list.iter().find(|t| t["id"] == id) {
                        ok(json!({
                            "thread": t,
                            "messages": [{
                                "id": format!("m_{id}"), "thread_id": id, "outgoing": false,
                                "from": { "name": "Joe", "email": "joe@x.com" },
                                "to": [{ "name": "", "email": "hi@example.com" }],
                                "cc": [], "reply_to": [],
                                "subject": t["subject"], "date": t["last_at"],
                                "text": format!("Body {id}"), "html": null, "attachments": [],
                                "auth": { "verified": true }
                            }]
                        }))
                    } else {
                        (404, br#"{"error":"not found"}"#.to_vec(), "application/json")
                    }
                }
                _ => default_handler(r),
            }
        },
        Some(push),
    );

    let root = temp_home("sync-follow");
    let mirror = root.join("mirror");
    let mut child = Command::new(env!("CARGO_BIN_EXE_cloudmail"))
        .args([
            "sync",
            "--dir",
            mirror.to_str().unwrap(),
            "--follow",
            "--interval",
            "3600",
            "--max-polls",
            "2",
        ])
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .env("HOME", &root)
        .env("CLOUDMAIL_API_URL", &m.url)
        .env("CLOUDMAIL_API_TOKEN", "test-token")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            child.kill().unwrap();
            let o = child.wait_with_output().unwrap();
            let _ = std::fs::remove_dir_all(&root);
            panic!("sync --follow timed out: {}", String::from_utf8_lossy(&o.stderr));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));

    let events: Vec<Value> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(events.len(), 2, "{events:?}");
    assert_eq!(events[0]["event"], "synced");
    assert_eq!(events[0]["written"], 2);
    assert_eq!(events[1]["event"], "synced");
    assert_eq!(events[1]["written"], 2);
    assert_eq!(events[1]["removed"], 2);

    assert!(!mirror.join("inbox").join("2024-02-28-subject-t-del-t_del.md").exists());
    assert!(
        !mirror
            .join("inbox")
            .join("2024-02-29-subject-t-keep-t_keep.md")
            .exists()
    );
    assert!(
        mirror
            .join("archive")
            .join("2024-02-29-subject-t-keep-t_keep.md")
            .is_file()
    );
    assert!(
        mirror
            .join("screener")
            .join("2024-03-01-subject-t-new-t_new.md")
            .is_file()
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn watch_refreshes_default_mirror_when_opted_in() {
    let state = Arc::new(Mutex::new(vec![thread_summary("t_seed", "inbox", 1_709_251_199_000)]));
    let store_http = state.clone();
    let store_push = state.clone();
    let push: PushHandler = Arc::new(move |mut ws, _| {
        std::thread::sleep(std::time::Duration::from_millis(250));
        {
            let mut list = store_push.lock().unwrap();
            list.push(thread_summary("t_pushed", "inbox", 1_709_251_200_000));
        }
        ws.send_text(NOTICE).unwrap();
        hold(ws);
    });
    let m = mock_push(
        move |r| {
            let list = store_http.lock().unwrap();
            match (r.method.as_str(), r.path.as_str()) {
                ("GET", p) if p.starts_with("/api/threads?") => ok(json!({ "threads": *list })),
                ("GET", p) if p.starts_with("/api/threads/") => {
                    let id = p.trim_start_matches("/api/threads/");
                    if let Some(t) = list.iter().find(|t| t["id"] == id) {
                        ok(json!({
                            "thread": t,
                            "messages": [{
                                "id": format!("m_{id}"), "thread_id": id, "outgoing": false,
                                "from": { "name": "Joe", "email": "joe@x.com" },
                                "to": [{ "name": "", "email": "hi@example.com" }],
                                "cc": [], "reply_to": [],
                                "subject": t["subject"], "date": t["last_at"],
                                "text": format!("Body {id}"), "html": null, "attachments": [],
                                "auth": { "verified": true }
                            }]
                        }))
                    } else {
                        (404, br#"{"error":"not found"}"#.to_vec(), "application/json")
                    }
                }
                _ => default_handler(r),
            }
        },
        Some(push),
    );

    let root = temp_home("watch-auto-mirror");
    let root_s = root.to_str().unwrap();
    let seed = cloudmail_env(&m, &["sync"], None, &[("HOME", Some(root_s))]);
    assert!(seed.status.success(), "{}", String::from_utf8_lossy(&seed.stderr));
    let mirror = root.join("Mail").join("Cloudmail");
    assert!(
        mirror
            .join("inbox")
            .join("2024-02-29-subject-t-seed-t_seed.md")
            .is_file()
    );

    let mut child = Command::new(env!("CARGO_BIN_EXE_cloudmail"))
        .args(["watch", "--folder", "all", "--max-polls", "2"])
        .env("DBUS_SESSION_BUS_ADDRESS", NO_BUS)
        .env(cloudmail_api::keyring::KEYCHAIN_PATH_ENV, NO_KEYCHAIN)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .env("HOME", &root)
        .env("CLOUDMAIL_API_URL", &m.url)
        .env("CLOUDMAIL_API_TOKEN", "test-token")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            child.kill().unwrap();
            let o = child.wait_with_output().unwrap();
            let _ = std::fs::remove_dir_all(&root);
            panic!("watch timed out: {}", String::from_utf8_lossy(&o.stderr));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(
        mirror
            .join("inbox")
            .join("2024-03-01-subject-t-pushed-t_pushed.md")
            .is_file(),
        "watch must refresh ~/Mail/Cloudmail when _status.json exists"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn send_draft_file_validates_previews_dispatches_and_cleans_up() {
    let fail_send = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_flag = fail_send.clone();
    let m = mock(move |r| {
        if r.method == "POST" && r.path == "/api/send" && fail_flag.load(std::sync::atomic::Ordering::SeqCst) {
            return (500, br#"{"error":"upstream smtp down"}"#.to_vec(), "application/json");
        }
        default_handler(r)
    });

    let root = temp_home("send-draft");
    let drafts = root.join("Mail").join("Cloudmail").join("Drafts");
    std::fs::create_dir_all(&drafts).unwrap();
    let att_file = root.join("report.txt");
    std::fs::write(&att_file, b"Q1 numbers").unwrap();

    let compose_draft = drafts.join("compose.md");
    std::fs::write(
        &compose_draft,
        "---\n\
         to:\n\
           - alice@example.com\n\
           - \"Bob <bob@example.com>\"\n\
         cc: carol@example.com\n\
         bcc: [dan@example.com]\n\
         from: support@example.org\n\
         subject: Q1 Report\n\
         attach: ~/report.txt\n\
         ---\n\n\
         Here is the Q1 report.\n",
    )
    .unwrap();
    let compose_s = compose_draft.to_str().unwrap();
    let root_s = root.to_str().unwrap();

    // 1. Off a TTY without --yes fails cleanly without sending or deleting the file.
    let o = cloudmail_env(&m, &["send", compose_s], None, &[("HOME", Some(root_s))]);
    assert_fails!(o, "usage");
    let err = json_out(&o);
    assert_eq!(err["error"]["code"], "confirmation_required");
    assert!(err["error"]["hint"].as_str().unwrap().contains("--yes"));
    assert!(compose_draft.is_file(), "file must stay when confirmation fails");
    assert!(!requests(&m).iter().any(|r| r.path == "/api/send"));

    // 2. --dry-run validates and previews exact payload without --yes, without sending, and without deleting.
    let o = cloudmail_env(&m, &["send", compose_s, "--dry-run"], None, &[("HOME", Some(root_s))]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["data"]["dry_run"], true);
    let req = &v["data"]["request"];
    assert_eq!(req["to"], json!(["alice@example.com", "Bob <bob@example.com>"]));
    assert_eq!(req["cc"], json!(["carol@example.com"]));
    assert_eq!(req["bcc"], json!(["dan@example.com"]));
    assert_eq!(req["from"], "support@example.org");
    assert_eq!(req["subject"], "Q1 Report");
    assert_eq!(req["text"], "Here is the Q1 report.\n");
    assert_eq!(req["attachments"][0]["filename"], "report.txt");
    assert_eq!(req["attachments"][0]["size"], 10);
    assert!(compose_draft.is_file(), "dry-run must preserve file");
    assert!(!requests(&m).iter().any(|r| r.path == "/api/send"));

    // 3. --yes dispatches /api/send and deletes the draft file upon confirmed success.
    let o = cloudmail_env(&m, &["send", compose_s, "--yes"], None, &[("HOME", Some(root_s))]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["ok"], true);
    assert_eq!(v["meta"]["removed"], true);
    assert!(!compose_draft.exists(), "confirmed send must remove draft file");
    let sent = requests(&m)
        .into_iter()
        .find(|r| r.path == "/api/send")
        .expect("send request");
    assert_eq!(sent.body["to"], json!(["alice@example.com", "Bob <bob@example.com>"]));
    assert_eq!(sent.body["subject"], "Q1 Report");
    assert_eq!(sent.body["attachments"][0]["filename"], "report.txt");

    // 4. --yes --keep sends and keeps the file on disk.
    let keep_draft = drafts.join("keep.md");
    std::fs::write(
        &keep_draft,
        "---\nto: alice@example.com\nsubject: Keep\n---\nStill here.\n",
    )
    .unwrap();
    let o = cloudmail_env(
        &m,
        &["send", keep_draft.to_str().unwrap(), "--yes", "--keep"],
        None,
        &[("HOME", Some(root_s))],
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["meta"]["removed"], false);
    assert!(keep_draft.is_file(), "--keep must preserve draft file");

    // 5. reply_to draft (without explicit to:/subject:) resolves recipients, threading, and removes on send.
    let reply_draft = drafts.join("reply.md");
    std::fs::write(
        &reply_draft,
        "---\nreply_to: t_1\nreply_all: true\n---\n\nOn its way!\n",
    )
    .unwrap();
    let reply_s = reply_draft.to_str().unwrap();
    let v = json_out(&cloudmail_env(
        &m,
        &["send", reply_s, "--dry-run"],
        None,
        &[("HOME", Some(root_s))],
    ));
    let rreq = &v["data"]["request"];
    assert_eq!(rreq["from"], "support@example.org");
    assert_eq!(rreq["to"], json!(["Joe <joe@x.com>"]));
    assert_eq!(rreq["cc"], json!(["Ops <ops@x.com>"]));
    assert_eq!(rreq["subject"], "Re: Order");
    assert_eq!(rreq["reply_to_message_id"], "m_1");
    assert!(rreq["text"].as_str().unwrap().starts_with("On its way!\n\nOn "));
    assert!(rreq["text"].as_str().unwrap().contains("> Where is it?"));
    assert!(reply_draft.is_file());

    let o = cloudmail_env(&m, &["send", reply_s, "--yes"], None, &[("HOME", Some(root_s))]);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(!reply_draft.exists(), "confirmed reply send must remove draft file");
    let reply_sent = requests(&m)
        .into_iter()
        .rev()
        .find(|r| r.path == "/api/send")
        .expect("reply send request");
    assert_eq!(reply_sent.body["reply_to_message_id"], "m_1");
    assert_eq!(reply_sent.body["subject"], "Re: Order");

    // 6. Send failure leaves draft file intact on disk.
    fail_send.store(true, std::sync::atomic::Ordering::SeqCst);
    let fail_draft = drafts.join("retry.md");
    std::fs::write(
        &fail_draft,
        "---\nto: alice@example.com\nsubject: Retry\n---\nTry again.\n",
    )
    .unwrap();
    let o = cloudmail_env(
        &m,
        &["send", fail_draft.to_str().unwrap(), "--yes"],
        None,
        &[("HOME", Some(root_s))],
    );
    assert_fails!(o, "unavailable");
    assert!(fail_draft.is_file(), "failed send must preserve draft file");

    let _ = std::fs::remove_dir_all(&root);
}

// ---------- Ghost E2B empathy: self-healing errors, bounded lists, explicit empty states, ANSI-free ----------

#[test]
fn self_healing_cli_errors_in_machine_and_human_modes() {
    let m = mock(default_handler);

    // Unknown verbs, removed forms, missing subcommands, and unknown flags give runnable `Try:` hints in BOTH modes.
    let cases: &[(&[&str], &str)] = &[
        (&["inbox"], "Try: cloudmail sync"),
        (&["archive"], "Try: cloudmail sync --folder archive"),
        (&["sent"], "Try: cloudmail sync --folder sent"),
        (&["blocked"], "Try: cloudmail sync --folder blocked"),
        (&["threads"], "Try: cloudmail sync"),
        (&["threads", "list"], "Try: cloudmail sync"),
        (&["starred"], "Try: rg '^starred: true' ~/Mail/Cloudmail/"),
        (&["senders"], "Try: cloudmail screener senders"),
        (&["screener", "list"], "Try: cloudmail screener"),
        (&["thread", "show", "t_1"], "Try: rg -l t_1 ~/Mail/Cloudmail/"),
        (
            &["draft", "read", "d_7"],
            "Try: read ~/Mail/Cloudmail/Drafts/<draft>.md",
        ),
        (
            &["label", "threads", "Work"],
            "Try: rg '^labels:.*Work' ~/Mail/Cloudmail/",
        ),
        (&["mailbox", "add", "a@b.com", "--route", "--take-over-route"], "--yes"),
        (&["setup", "a@b.com", "--take-over-routes"], "--yes"),
        (&["setup", "a@b.com", "--enable-routing"], "--yes"),
        (&["setup", "--mailbox", "a@b.com"], "positionally"),
        (&["list"], "Try: cloudmail sync"),
        (&["messages"], "Try: cloudmail sync"),
        (&["mail"], "Try: cloudmail sync"),
        (&["read", "t_1"], "Try: rg -l t_1 ~/Mail/Cloudmail/"),
        (&["show", "d_7"], "Try: cloudmail sync"),
        (&["delete", "t_1"], "Try: cloudmail thread delete t_1 --yes"),
        (&["thread"], "Try: cloudmail thread archive"),
        (
            &["draft", "add", "--to", "a@b.com"],
            "Try: cloudmail send ~/Mail/Cloudmail/Drafts/<draft>.md --dry-run",
        ),
        (&["screener", "allow", "a@b.com"], "Try: cloudmail screener approve"),
        (&["commands"], "Try: cloudmail --help"),
        (&["agent-guide"], "Try: cloudmail --help"),
        (&["help", "reply"], "Try: cloudmail reply --help"),
        (
            &["thread", "list", "--mailbox", "work"],
            "Try: cloudmail thread list --help",
        ),
        (&["search", "--revenue", "100"], "not supported on `cloudmail search`"),
        (&["search", "--revenue", "100"], "Try: cloudmail search --help"),
        (&["search", "--form", "alice@x.com"], "Did you mean `--from`?"),
    ];

    for (args, expected_hint) in cases {
        // Machine (piped JSON) mode
        let o = cloudmail(&m, args, None);
        assert_fails!(o, "usage", "{args:?}");
        let v = json_out(&o);
        let hint = v["error"]["hint"].as_str().unwrap_or("");
        assert!(
            hint.contains(expected_hint),
            "machine {args:?}: expected {expected_hint:?} in {hint:?}"
        );
        assert!(!String::from_utf8_lossy(&o.stderr).contains('\x1b'), "{args:?}");

        // Human (--styled) mode: plain stderr with error: and hint: Try:, zero stdout, zero ANSI.
        let mut styled_args = args.to_vec();
        styled_args.push("--styled");
        let o = cloudmail(&m, &styled_args, None);
        assert_eq!(o.status.code(), Some(1), "styled {args:?}");
        assert!(o.stdout.is_empty(), "styled {args:?}");
        let stderr = String::from_utf8_lossy(&o.stderr);
        assert!(stderr.starts_with("error: "), "styled {args:?}: {stderr}");
        assert!(
            stderr.contains("hint: ") && stderr.contains(expected_hint),
            "styled {args:?}: expected {expected_hint:?} in {stderr}"
        );
        assert!(!stderr.contains('\x1b'), "styled {args:?} leaked ANSI: {stderr:?}");
    }
}

#[test]
fn confirmation_errors_plainly_state_nothing_changed_with_try_hint() {
    let m = mock(drafts_worker());
    let o = cloudmail(&m, &["thread", "delete", "t_1"], None);
    assert_fails!(o, "usage");
    let v = json_out(&o);
    assert_eq!(v["error"]["code"], "confirmation_required");
    assert!(
        v["error"]["message"].as_str().unwrap().contains("Nothing was deleted."),
        "{v}"
    );
    assert!(
        v["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("Try: re-run with --yes after owner confirmation: cloudmail thread delete t_1 --yes"),
        "{v}"
    );

    let o = cloudmail(&m, &["draft", "delete", "d_1"], None);
    assert_fails!(o, "usage");
    let v = json_out(&o);
    assert!(
        v["error"]["message"].as_str().unwrap().contains("Nothing was deleted."),
        "{v}"
    );
    assert!(
        v["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("cloudmail draft delete d_1 --yes"),
        "{v}"
    );

    // `send` without `--yes` states nothing was sent/changed and suggests both `--dry-run` and `--yes`.
    let root = temp_home("confirm-send");
    let draft = root.join("draft.md");
    std::fs::write(&draft, "---\nto: a@b.com\nsubject: Hi\n---\nHello\n").unwrap();
    let o = cloudmail(&m, &["send", draft.to_str().unwrap()], None);
    assert_fails!(o, "usage");
    let v = json_out(&o);
    assert_eq!(v["error"]["code"], "confirmation_required");
    assert!(
        v["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Nothing was sent and the draft file was not changed."),
        "{v}"
    );
    let hint = v["error"]["hint"].as_str().unwrap();
    assert!(hint.contains("--dry-run") && hint.contains("--yes"), "{v}");
    let _ = std::fs::remove_dir_all(&root);

    // Missing config and missing resources include `Try:` recovery hints.
    let o = cloudmail_env(
        &m,
        &["status"],
        None,
        &[("CLOUDMAIL_API_URL", None), ("CLOUDMAIL_API_TOKEN", None)],
    );
    assert_fails!(o, "auth");
    assert!(
        json_out(&o)["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("Try: cloudmail init --json")
    );

    let o = cloudmail(&m, &["thread", "read", "t_missing"], None);
    assert_fails!(o, "not_found");
    assert!(
        json_out(&o)["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("Try: cloudmail thread list")
    );
}

#[test]
fn bounded_defaults_emit_truncation_cues_across_drafts_screener_senders_and_search() {
    // 30 waiting senders, 30 decided senders, 30 threads for search/inbox.
    let m = mock(|req| {
        let (p, query) = req.path.split_once('?').unwrap_or((&req.path, ""));
        match (req.method.as_str(), p) {
            ("GET", "/api/screener") => {
                let senders: Vec<Value> = (1..=30)
                    .map(|i| json!({ "email": format!("s{i}@example.com"), "name": format!("S{i}"), "thread_count": 1, "last_subject": "Hi", "last_at": 1000 - i }))
                    .collect();
                ok(json!({ "senders": senders }))
            }
            ("GET", "/api/senders") => {
                let status = query.strip_prefix("status=").unwrap_or("approved");
                let senders: Vec<Value> = (1..=15)
                    .map(|i| json!({ "email": format!("{status}{i}@example.com"), "name": status, "status": status, "decided_at": 1000 - i }))
                    .collect();
                ok(json!({ "senders": senders }))
            }
            _ => default_handler(req),
        }
    });

    // Screener defaults to 25 and shows `showing 25 of 30` in both JSON summary/meta and --styled footer.
    let v = json_out(&cloudmail(&m, &["screener"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 25);
    assert_eq!(v["meta"]["total"], 30);
    assert_eq!(v["meta"]["limit"], 25);
    assert_eq!(v["meta"]["truncated"], true);
    assert!(v["summary"].as_str().unwrap().contains("showing 25 of 30"), "{v}");
    let styled = String::from_utf8(cloudmail(&m, &["screener", "--styled"], None).stdout).unwrap();
    assert!(styled.contains("Showing 25 of 30 senders."), "{styled}");
    assert!(!styled.contains('\x1b'), "ANSI leaked: {styled:?}");

    // Senders defaults to 25 and shows `showing 25 of 30`.
    let v = json_out(&cloudmail(&m, &["screener", "senders"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 25);
    assert_eq!(v["meta"]["total"], 30);
    assert_eq!(v["meta"]["truncated"], true);
    assert!(v["summary"].as_str().unwrap().contains("showing 25 of 30"), "{v}");
    let styled = String::from_utf8(cloudmail(&m, &["screener", "senders", "--styled"], None).stdout).unwrap();
    assert!(styled.contains("Showing 25 of 30 senders."), "{styled}");
    assert!(!styled.contains('\x1b'), "ANSI leaked: {styled:?}");

    // Thread list and search with `--limit 1` emit `meta.has_more`, `more` breadcrumb, and truncation footer.
    let v = json_out(&cloudmail(&m, &["thread", "list", "--limit", "1"], None));
    assert_eq!(v["meta"]["has_more"], true);
    assert_eq!(v["meta"]["limit"], 1);
    let styled =
        String::from_utf8(cloudmail(&m, &["thread", "list", "--limit", "1", "--styled"], None).stdout).unwrap();
    assert!(
        styled.contains("Showing 1 (limit 1, more available). Next:"),
        "{styled}"
    );

    let v = json_out(&cloudmail(&m, &["search", "invoice", "--limit", "1"], None));
    assert_eq!(v["meta"]["has_more"], true);
    assert!(
        v["breadcrumbs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["action"] == "more"),
        "{v}"
    );
    let styled =
        String::from_utf8(cloudmail(&m, &["search", "invoice", "--limit", "1", "--styled"], None).stdout).unwrap();
    assert!(styled.contains("Showing 1 (limit 1, more may exist)."), "{styled}");

    // Draft list defaults to 25 (bounded!) instead of dumping all drafts unbounded.
    let dm = mock(drafts_worker());
    for i in 1..=28 {
        let o = cloudmail(
            &dm,
            &["draft", "create", "--subject", &format!("Draft {i}"), "-m", "body"],
            None,
        );
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    }
    let v = json_out(&cloudmail(&dm, &["draft", "list"], None));
    assert_eq!(v["data"].as_array().unwrap().len(), 25);
    assert_eq!(v["meta"]["limit"], 25);
    assert_eq!(v["meta"]["has_more"], true);
    assert!(v["meta"]["next_cursor"].is_string(), "{v}");
    assert!(v["summary"].as_str().unwrap().contains("more available"), "{v}");
    let styled = String::from_utf8(cloudmail(&dm, &["draft", "list", "--styled"], None).stdout).unwrap();
    assert!(
        styled.contains("Showing 25 (limit 25, more available). Next: cloudmail draft list --cursor"),
        "{styled}"
    );
    assert!(!styled.contains('\x1b'), "ANSI leaked: {styled:?}");

    let first_id = v["data"][0]["id"].as_str().unwrap().to_string();
    let o = cloudmail(&dm, &["draft", "show", &first_id], None);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert_eq!(json_out(&o)["data"]["id"], first_id);
}

#[test]
fn empty_states_are_explicit_and_never_silent_or_ansi_polluted() {
    let m = mock(|req| {
        let (p, _) = req.path.split_once('?').unwrap_or((&req.path, ""));
        match (req.method.as_str(), p) {
            ("GET", "/api/threads") => ok(json!({ "threads": [], "refinements": refinements(&req.path) })),
            ("GET", "/api/drafts") => ok(json!({ "drafts": [] })),
            ("GET", "/api/screener") => ok(json!({ "senders": [] })),
            ("GET", "/api/senders") => ok(json!({ "senders": [] })),
            ("GET", "/api/labels") => ok(json!({ "labels": [] })),
            _ => default_handler(req),
        }
    });

    let cases: &[(&[&str], &str)] = &[
        (&["thread", "list"], "No threads in inbox (0)."),
        (&["thread", "list", "--unread"], "No unread threads in inbox (0)."),
        (&["search", "nonexistent"], "No matching threads (0)"),
        (&["search", "--starred"], "No matching threads (0)"),
        (&["label", "list"], "No labels (0)."),
        (&["search", "--label", "Work"], "No matching threads (0)"),
        (&["draft", "list"], "No drafts (0)."),
        (&["screener"], "No senders waiting (0)."),
        (&["screener", "senders"], "No senders decided yet (0)."),
        (
            &["screener", "senders", "--search", "nobody"],
            "No matching senders (0).",
        ),
    ];

    for (args, expected_text) in cases {
        // Text (--styled) mode: non-empty explicit 0-count message, zero ANSI.
        let mut styled_args = args.to_vec();
        styled_args.push("--styled");
        let o = cloudmail(&m, &styled_args, None);
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        let out = String::from_utf8(o.stdout).unwrap();
        assert!(
            out.contains(expected_text),
            "styled {args:?}: expected {expected_text:?} in {out:?}"
        );
        assert!(!out.contains('\x1b'), "ANSI leaked in {args:?}: {out:?}");

        // JSON mode: `data: []` with explicit 0 summary.
        let v = json_out(&cloudmail(&m, args, None));
        assert_eq!(v["data"], json!([]), "{args:?}");
        assert!(v["summary"].as_str().unwrap().contains('0'), "{args:?}: {v}");

        // Quiet mode: bare `[]`.
        let mut quiet_args = args.to_vec();
        quiet_args.push("--quiet");
        let o = cloudmail(&m, &quiet_args, None);
        assert!(o.status.success());
        assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "[]", "{args:?}");
    }

    // Empty body on piped compose fails fast without launching $EDITOR, with a `Try:` hint.
    let o = cloudmail(&m, &["compose", "--to", "a@b.com", "--subject", "Hi"], Some(""));
    assert_fails!(o, "usage");
    let v = json_out(&o);
    assert!(v["error"]["hint"].as_str().unwrap().contains("Try: pass -m"), "{v}");
}

// ---------- cloudmail import ----------

#[test]
fn import_dry_run_scans_mbox_locally_without_network() {
    let m = mock(default_handler);
    let dir = temp_home("import-dry");
    let mbox = dir.join("takeout.mbox");
    let contents = concat!(
        "From 111@xxx Mon Jan 01 10:00:00 +0000 2024\r\n",
        "X-Gmail-Labels: Inbox,Important,Starred,Unread,Category Personal,\r\n",
        " Work,\"Receipts, 2024\",=?UTF-8?Q?Caf=C3=A9?=\r\n",
        "From: alice@example.com\r\n",
        "Subject: Budget\r\n",
        "\r\n",
        "Hello budget.\r\n",
        "\r\n",
        "From 222@xxx Tue Jan 02 11:00:00 +0000 2024\r\n",
        "X-Gmail-Labels: Sent,Opened,Travel\r\n",
        "From: me@example.com\r\n",
        "Subject: Flight\r\n",
        "\r\n",
        "Booked!\r\n",
        "\r\n",
        "From 333@xxx Wed Jan 03 12:00:00 +0000 2024\r\n",
        "X-Gmail-Labels: Spam\r\n",
        "From: spam@bad.biz\r\n",
        "Subject: Win\r\n",
        "\r\n",
        "Spam.\r\n",
        "\r\n",
        "From 444@xxx Thu Jan 04 13:00:00 +0000 2024\r\n",
        "X-Gmail-Labels: Trash,Inbox\r\n",
        "From: old@example.com\r\n",
        "Subject: Trashed\r\n",
        "\r\n",
        "Deleted.\r\n",
        "\r\n",
        "From 555@xxx Fri Jan 05 14:00:00 +0000 2024\r\n",
        "X-Gmail-Labels: Draft\r\n",
        "From: me@example.com\r\n",
        "Subject: WIP\r\n",
        "\r\n",
        "Draft.\r\n",
        "\r\n",
        "From 666@xxx Sat Jan 06 15:00:00 +0000 2024\r\n",
        "From: plain@example.com\r\n",
        "Subject: Plain\r\n",
        "\r\n",
        "No gmail labels.\r\n"
    );
    std::fs::write(&mbox, contents).unwrap();

    // Works completely offline (no CLOUDMAIL_API_URL / CLOUDMAIL_API_TOKEN configured).
    let o = cloudmail_env(
        &m,
        &["import", mbox.to_str().unwrap(), "--dry-run"],
        None,
        &[("CLOUDMAIL_API_URL", None), ("CLOUDMAIL_API_TOKEN", None)],
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(requests(&m).is_empty(), "dry-run must make zero HTTP calls");

    let v = json_out(&o);
    assert_eq!(v["ok"], true);
    let d = &v["data"];
    assert_eq!(d["dry_run"], true);
    assert_eq!(d["total"], 6);
    assert_eq!(d["would_import"], 3);
    assert_eq!(d["would_skip_spam"], 1);
    assert_eq!(d["would_skip_trash"], 1);
    assert_eq!(d["would_skip_draft"], 1);
    assert_eq!(d["inbox"], 1);
    assert_eq!(d["sent"], 1);
    assert_eq!(d["starred"], 1);
    assert_eq!(d["unread"], 1);
    assert_eq!(d["labels"], json!(["Café", "Receipts, 2024", "Travel", "Work"]));
    assert!(d["total_bytes"].as_u64().unwrap() > 0);

    // Flags adjust dry-run preview counts (--folder archive, --include-spam, --include-trash, --no-labels).
    let o2 = cloudmail(
        &m,
        &[
            "import",
            mbox.to_str().unwrap(),
            "--dry-run",
            "--folder",
            "archive",
            "--include-spam",
            "--include-trash",
            "--no-labels",
        ],
        None,
    );
    assert!(o2.status.success(), "{}", String::from_utf8_lossy(&o2.stderr));
    let d2 = &json_out(&o2)["data"];
    assert_eq!(d2["would_import"], 5);
    assert_eq!(d2["would_skip_spam"], 0);
    assert_eq!(d2["would_skip_trash"], 0);
    assert_eq!(d2["would_skip_draft"], 1);
    assert_eq!(d2["inbox"], 0);
    assert_eq!(d2["labels"], json!([]));

    // Human (--styled) output is concise and ANSI-free.
    let styled = cloudmail(&m, &["import", mbox.to_str().unwrap(), "--dry-run", "--styled"], None);
    assert!(styled.status.success());
    let text = String::from_utf8(styled.stdout).unwrap();
    assert!(text.contains("Dry run (no mail uploaded)"), "{text}");
    assert!(text.contains("6 total"), "{text}");
    assert!(!text.contains('\x1b'), "ANSI leaked: {text:?}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn import_live_mbox_query_params_dedupe_skipped_and_retry() {
    let transient_once = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let transient_bg = transient_once.clone();
    let m = mock(move |req| {
        if req.method == "POST" && req.path.starts_with("/api/import?") {
            let text = String::from_utf8_lossy(&req.raw_body);
            if text.contains("Subject: Transient") && !transient_bg.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return (503, br#"{"error":"temporary overload"}"#.to_vec(), "application/json");
            }
            if text.contains("Subject: Duplicate") {
                return ok(json!({ "ok": true, "status": "duplicate", "thread_id": "t_dup" }));
            }
            if text.contains("Subject: SkipMe") {
                return ok(json!({ "ok": true, "status": "skipped", "reason": "draft" }));
            }
            if text.contains("Subject: BadMsg") {
                return (400, br#"{"error":"malformed message"}"#.to_vec(), "application/json");
            }
            return ok(json!({
                "ok": true,
                "status": "imported",
                "thread_id": "t_imp",
                "message_id": "m_imp"
            }));
        }
        default_handler(req)
    });

    let dir = temp_home("import-live");
    let mbox = dir.join("mail.mbox");
    let contents = concat!(
        "From a@example.com Mon Jan 01 00:00:00 +0000 2024\n",
        "From: a@example.com\n",
        "Subject: Transient\n",
        "\n",
        ">From Alice\n",
        ">>From Bob\n",
        "\n",
        "From b@example.com Mon Jan 01 00:01:00 +0000 2024\n",
        "From: b@example.com\n",
        "Subject: Duplicate\n",
        "\n",
        "Already there.\n",
        "\n",
        "From c@example.com Mon Jan 01 00:02:00 +0000 2024\n",
        "From: c@example.com\n",
        "Subject: SkipMe\n",
        "\n",
        "Skip me.\n",
        "\n",
        "From d@example.com Mon Jan 01 00:03:00 +0000 2024\n",
        "From: d@example.com\n",
        "Subject: Good\n",
        "\n",
        "All good.\n",
        "\n",
        "From e@example.com Mon Jan 01 00:04:00 +0000 2024\n",
        "From: e@example.com\n",
        "Subject: BadMsg\n",
        "\n",
        "Corrupt.\n"
    );
    std::fs::write(&mbox, contents).unwrap();

    let o = cloudmail(
        &m,
        &[
            "import",
            mbox.to_str().unwrap(),
            "--user",
            "sam",
            "--folder",
            "archive",
            "--include-spam",
            "--include-trash",
            "--no-labels",
            "--no-approve-sent",
            "--concurrency",
            "2",
        ],
        None,
    );
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["ok"], true);
    assert_eq!(v["data"]["total"], 5);
    assert_eq!(v["data"]["imported"], 2);
    assert_eq!(v["data"]["duplicates"], 1);
    assert_eq!(v["data"]["skipped"], 1);
    assert_eq!(v["data"]["failed"], 1);
    assert_eq!(v["data"]["errors"].as_array().unwrap().len(), 1);
    assert_eq!(v["data"]["errors"][0]["index"], 5);
    assert_eq!(v["data"]["errors"][0]["error"], "malformed message");
    assert!(v["summary"].as_str().unwrap().contains("1 failed"), "{v}");

    let reqs = requests(&m);
    assert_eq!(reqs.len(), 6, "5 messages + 1 retry for transient 503");
    for r in &reqs {
        assert_eq!(r.method, "POST");
        assert_eq!(
            r.path,
            "/api/import?folder=archive&user=sam&include_spam=1&include_trash=1&preserve_labels=0&approve_sent=0"
        );
        assert_eq!(r.content_type, "message/rfc822");
    }
    let transient_req = reqs
        .iter()
        .find(|r| String::from_utf8_lossy(&r.raw_body).contains("Subject: Transient"))
        .unwrap();
    let body_text = String::from_utf8_lossy(&transient_req.raw_body);
    assert!(
        body_text.contains("\nFrom Alice\n>From Bob\n"),
        "unescaped body:\n{body_text}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn import_directory_walk_and_single_eml() {
    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter_bg = counter.clone();
    let m = mock(move |req| {
        if req.method == "POST" && req.path.starts_with("/api/import?") {
            let n = counter_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            return ok(json!({
                "ok": true,
                "status": "imported",
                "thread_id": format!("t_{n}"),
                "message_id": format!("m_{n}")
            }));
        }
        default_handler(req)
    });

    let dir = temp_home("import-dir");
    let sub = dir.join("b_sub");
    let apple = dir.join("c_apple.mbox");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir_all(&apple).unwrap();

    // Unrelated file must be ignored.
    std::fs::write(dir.join("notes.txt"), "ignore me").unwrap();
    std::fs::write(
        dir.join("a_first.eml"),
        "From: a@example.com\r\nSubject: First EML\r\n\r\nOne\r\n",
    )
    .unwrap();
    std::fs::write(
        sub.join("nested.mbox"),
        concat!(
            "From x@example.com Mon Jan 01 00:00:00 +0000 2024\n",
            "From: x@example.com\nSubject: Second MBOX 1\n\nTwo\n\n",
            "From y@example.com Mon Jan 01 00:01:00 +0000 2024\n",
            "From: y@example.com\nSubject: Third MBOX 2\n\nThree\n"
        ),
    )
    .unwrap();
    std::fs::write(
        apple.join("mbox"),
        "From z@example.com Mon Jan 01 00:02:00 +0000 2024\nFrom: z@example.com\nSubject: Fourth Apple\n\nFour\n",
    )
    .unwrap();

    // Recursive directory walk with --concurrency 1 verifies deterministic sorted order.
    let o = cloudmail(&m, &["import", dir.to_str().unwrap(), "--concurrency", "1"], None);
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let v = json_out(&o);
    assert_eq!(v["data"]["total"], 4);
    assert_eq!(v["data"]["imported"], 4);
    assert_eq!(v["data"]["failed"], 0);

    let subjects: Vec<String> = requests(&m)
        .iter()
        .map(|r| {
            String::from_utf8_lossy(&r.raw_body)
                .lines()
                .find(|l| l.starts_with("Subject:"))
                .unwrap_or("")
                .trim()
                .to_string()
        })
        .collect();
    assert_eq!(
        subjects,
        vec![
            "Subject: First EML",
            "Subject: Second MBOX 1",
            "Subject: Third MBOX 2",
            "Subject: Fourth Apple",
        ]
    );

    // Single .eml import with --ids-only returns imported thread ID.
    let single = dir.join("a_first.eml");
    let o_ids = cloudmail(&m, &["import", single.to_str().unwrap(), "--ids-only"], None);
    assert!(o_ids.status.success(), "{}", String::from_utf8_lossy(&o_ids.stderr));
    assert_eq!(String::from_utf8_lossy(&o_ids.stdout).trim(), "t_5");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn import_outdated_worker_and_validation_errors() {
    // Default mock returns 404 {"error":"not found"} on /api/import -> worker_outdated.
    let m = mock(default_handler);
    let dir = temp_home("import-err");
    let eml = dir.join("one.eml");
    std::fs::write(&eml, "From: a@example.com\nSubject: Hi\n\nBody\n").unwrap();

    let o = cloudmail(&m, &["import", eml.to_str().unwrap()], None);
    assert_fails!(o, "unavailable");
    assert_eq!(json_out(&o)["error"]["code"], "worker_outdated");

    // Nonexistent path -> not_found.
    let missing = dir.join("does-not-exist.mbox");
    let o = cloudmail(&m, &["import", missing.to_str().unwrap(), "--dry-run"], None);
    assert_fails!(o, "not_found");

    // Empty directory -> usage.
    let empty = dir.join("empty_dir");
    std::fs::create_dir_all(&empty).unwrap();
    let o = cloudmail(&m, &["import", empty.to_str().unwrap(), "--dry-run"], None);
    assert_fails!(o, "usage");

    // Out-of-range concurrency -> usage.
    let o = cloudmail(&m, &["import", eml.to_str().unwrap(), "--concurrency", "0"], None);
    assert_fails!(o, "usage");
    let o = cloudmail(&m, &["import", eml.to_str().unwrap(), "--concurrency", "11"], None);
    assert_fails!(o, "usage");

    // Empty --user -> usage.
    let o = cloudmail(&m, &["import", eml.to_str().unwrap(), "--user", "   "], None);
    assert_fails!(o, "usage");

    let _ = std::fs::remove_dir_all(&dir);
}
