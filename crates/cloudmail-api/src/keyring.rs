//! Where cloudmail keeps its secrets: the OS keyring and nowhere else (Secret Service
//! `org.freedesktop.secrets` over Unix-socket D-Bus on Linux; Apple Keychain via
//! `Security.framework` C FFI on macOS). There is no file fallback: when the keyring can't be
//! reached, commands that need a secret fail and say so.
//!
//! Secrets are never passed via process argv or shell commands. Values are stored as standard
//! base64: GNOME Keyring's unencrypted keyring file writes a text secret as it is but reads it
//! back unescaped (gnome-keyring#158), and keeping the same encoding on macOS ensures uniform
//! handling of arbitrary bytes and control characters.

use crate::base64;
use crate::error::{Error, ErrorKind, Result};

const APPLICATION: &str = "cloudmail";

/// The worker's API token.
pub const API_TOKEN: &str = "api_token";

/// Optional macOS Keychain file path override (used for isolated tests so they never touch the
/// user's login keychain). Ignored on Linux.
pub const KEYCHAIN_PATH_ENV: &str = "CLOUDMAIL_KEYCHAIN_PATH";

fn encode(secret: &str) -> Vec<u8> {
    base64::encode(secret.as_bytes()).into_bytes()
}

fn decode(stored: &[u8]) -> Option<String> {
    String::from_utf8(base64::decode(stored).ok()?).ok()
}

/// A secret stored raw by a pre-release build, before base64: usable only when it has nothing the
/// keyring file could have mangled (no `\`, no control characters), so it comes back as it was saved.
fn legacy_raw(stored: &[u8]) -> Option<String> {
    let text = String::from_utf8(stored.to_vec()).ok()?;
    (!text.is_empty() && !text.contains('\\') && !text.chars().any(char::is_control)).then_some(text)
}

/// Attributes describing one generic-password Keychain item (used by the macOS Keychain backend
/// and tested on all platforms).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KeychainItemSpec<'a> {
    service: &'a str,
    account: &'a str,
    label: &'a str,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl<'a> KeychainItemSpec<'a> {
    fn new(account: &'a str, label: &'a str) -> Self {
        Self {
            service: APPLICATION,
            account,
            label,
        }
    }
}

/// Classification of Apple Security.framework `OSStatus` codes.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeychainStatus {
    Ok,
    ItemNotFound,
    DuplicateItem,
    AuthFailed,
    UserCanceled,
    NoSuchKeychain,
    InteractionNotAllowed,
    Other(i32),
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl KeychainStatus {
    const ERR_SEC_SUCCESS: i32 = 0;
    const ERR_SEC_USER_CANCELED: i32 = -128;
    const ERR_SEC_AUTH_FAILED: i32 = -25293;
    const ERR_SEC_NO_SUCH_KEYCHAIN: i32 = -25294;
    const ERR_SEC_DUPLICATE_ITEM: i32 = -25299;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

    fn from_os_status(status: i32) -> Self {
        match status {
            Self::ERR_SEC_SUCCESS => Self::Ok,
            Self::ERR_SEC_ITEM_NOT_FOUND => Self::ItemNotFound,
            Self::ERR_SEC_DUPLICATE_ITEM => Self::DuplicateItem,
            Self::ERR_SEC_AUTH_FAILED => Self::AuthFailed,
            Self::ERR_SEC_USER_CANCELED => Self::UserCanceled,
            Self::ERR_SEC_NO_SUCH_KEYCHAIN => Self::NoSuchKeychain,
            Self::ERR_SEC_INTERACTION_NOT_ALLOWED => Self::InteractionNotAllowed,
            other => Self::Other(other),
        }
    }

    fn describe(self, os_message: Option<&str>) -> String {
        match self {
            Self::Ok => "ok".into(),
            Self::ItemNotFound => "item not found".into(),
            Self::DuplicateItem => "duplicate item".into(),
            Self::AuthFailed => "authentication failed (keychain locked or access denied)".into(),
            Self::UserCanceled => "keychain prompt was dismissed".into(),
            Self::NoSuchKeychain => "keychain does not exist".into(),
            Self::InteractionNotAllowed => "keychain interaction is not allowed (keychain is locked)".into(),
            Self::Other(code) => match os_message.map(str::trim).filter(|m| !m.is_empty()) {
                Some(msg) => format!("{msg} (OSStatus {code})"),
                None => format!("OSStatus {code}"),
            },
        }
    }
}

/// Abstract operations for a generic-password Keychain backend, allowing the macOS Keychain logic
/// (base64 encoding, duplicate->update, legacy migration, error handling) to be unit-tested on
/// every platform without touching the login keychain.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
trait KeychainOps {
    fn find(&mut self, service: &str, account: &str) -> std::result::Result<Option<Vec<u8>>, String>;
    /// Returns `Ok(true)` if inserted, `Ok(false)` if an item already exists (`errSecDuplicateItem`).
    fn add(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<bool, String>;
    fn update(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<(), String>;
    fn delete(&mut self, service: &str, account: &str) -> std::result::Result<bool, String>;
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_unavailable(detail: impl std::fmt::Display) -> Error {
    Error::new(
        ErrorKind::Config,
        format!(
            "the macOS Keychain keyring isn't available ({detail}); cloudmail keeps its secrets there. Unlock your login keychain and try again"
        ),
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn get_with_keychain(ops: &mut impl KeychainOps, name: &str) -> Result<Option<String>> {
    let Some(value) = ops.find(APPLICATION, name).map_err(macos_unavailable)? else {
        return Ok(None);
    };
    if let Some(secret) = decode(&value) {
        return Ok(Some(secret));
    }
    let Some(secret) = legacy_raw(&value) else {
        return Err(Error::new(
            ErrorKind::Config,
            format!("the keyring's cloudmail {name} isn't base64, as cloudmail stores it; set it again"),
        ));
    };
    let spec = KeychainItemSpec::new(name, "Cloudmail secret");
    let _ = ops.update(spec, &encode(&secret));
    Ok(Some(secret))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn set_with_keychain(ops: &mut impl KeychainOps, name: &str, label: &str, secret: &str) -> Result<()> {
    let spec = KeychainItemSpec::new(name, label);
    let data = encode(secret);
    let inserted = ops.add(spec, &data).map_err(macos_unavailable)?;
    if !inserted {
        ops.update(spec, &data).map_err(macos_unavailable)?;
    }
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn delete_with_keychain(ops: &mut impl KeychainOps, name: &str) -> Result<bool> {
    ops.delete(APPLICATION, name).map_err(macos_unavailable)
}

/// The secret stored under `name`, if any.
pub fn get(name: &str) -> Result<Option<String>> {
    platform::get(name)
}

/// Stores (or replaces) the secret `name`.
pub fn set(name: &str, label: &str, secret: &str) -> Result<()> {
    platform::set(name, label, secret)
}

/// Removes the secret `name`; whether there was one.
pub fn delete(name: &str) -> Result<bool> {
    platform::delete(name)
}

#[cfg(target_os = "linux")]
mod platform {
    //! Secret Service (`org.freedesktop.secrets`, GNOME Keyring or KeePassXC) over Unix-socket
    //! D-Bus (`crate::dbus`). Items carry `application=cloudmail` and `secret=<name>` in the
    //! default collection.

    use super::{APPLICATION, decode, encode, legacy_raw};
    use crate::dbus::{Connection, DbusError, DbusVal};
    use crate::error::{Error, ErrorKind, Result};

    const BUS_NAME: &str = "org.freedesktop.secrets";
    const SERVICE_PATH: &str = "/org/freedesktop/secrets";
    const SERVICE: &str = "org.freedesktop.Secret.Service";
    const COLLECTION: &str = "org.freedesktop.Secret.Collection";
    const ITEM: &str = "org.freedesktop.Secret.Item";
    const PROMPT: &str = "org.freedesktop.Secret.Prompt";
    const PROPS: &str = "org.freedesktop.DBus.Properties";
    /// The alias of the collection items are kept in (GNOME Keyring's "login").
    const DEFAULT_ALIAS: &str = "default";
    const DEFAULT_LABEL: &str = "Default";
    const CONTENT_TYPE: &str = "text/plain";

    fn unavailable(e: impl std::fmt::Display) -> Error {
        Error::new(
            ErrorKind::Config,
            format!(
                "the keyring (Secret Service) isn't available ({e}); cloudmail keeps its secrets there. Start or unlock GNOME Keyring (or another Secret Service) and try again"
            ),
        )
    }

    fn failure(msg: &str) -> DbusError {
        DbusError::Protocol(msg.into())
    }

    fn attributes(name: &str) -> DbusVal {
        DbusVal::Dict {
            key_sig: "s".into(),
            val_sig: "s".into(),
            entries: vec![
                (DbusVal::Str("application".into()), DbusVal::Str(APPLICATION.into())),
                (DbusVal::Str("secret".into()), DbusVal::Str(name.into())),
            ],
        }
    }

    fn secret_struct(session: &str, value: Vec<u8>) -> DbusVal {
        DbusVal::Struct(vec![
            DbusVal::ObjectPath(session.into()),
            DbusVal::Bytes(Vec::new()),
            DbusVal::Bytes(value),
            DbusVal::Str(CONTENT_TYPE.into()),
        ])
    }

    struct Open {
        bus: Connection,
        session: String,
    }

    impl Open {
        fn new() -> std::result::Result<Open, DbusError> {
            Self::from_connection(Connection::connect_session()?)
        }

        #[cfg(test)]
        fn connect_address(addr: &str) -> std::result::Result<Open, DbusError> {
            Self::from_connection(Connection::connect_address(addr)?)
        }

        fn from_connection(mut bus: Connection) -> std::result::Result<Open, DbusError> {
            let reply = bus.call(
                BUS_NAME,
                SERVICE_PATH,
                SERVICE,
                "OpenSession",
                &[
                    DbusVal::Str("plain".into()),
                    DbusVal::variant(DbusVal::Str(String::new())),
                ],
            )?;
            let session = reply
                .get(1)
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("OpenSession returned no session path"))?
                .to_string();
            Ok(Open { bus, session })
        }

        fn call(
            &mut self,
            path: &str,
            interface: &str,
            method: &str,
            args: &[DbusVal],
        ) -> std::result::Result<Vec<DbusVal>, DbusError> {
            self.bus.call(BUS_NAME, path, interface, method, args)
        }

        fn locked(&mut self, path: &str, interface: &str) -> std::result::Result<bool, DbusError> {
            let reply = self.call(
                path,
                PROPS,
                "Get",
                &[DbusVal::Str(interface.into()), DbusVal::Str("Locked".into())],
            )?;
            reply
                .first()
                .and_then(DbusVal::as_bool)
                .ok_or_else(|| failure("Locked property returned non-bool"))
        }

        /// Runs the prompt at `path` ("/": none) and waits for its `Completed` signal.
        fn prompt(&mut self, path: &str) -> std::result::Result<Option<DbusVal>, DbusError> {
            if path == "/" {
                return Ok(None);
            }
            if path.contains('\'') {
                return Err(failure("invalid D-Bus prompt object path"));
            }
            // Subscribe before calling `Prompt` so an immediate `Completed` signal is never missed.
            let rule = format!("type='signal',interface='{PROMPT}',member='Completed',path='{path}'");
            self.bus.add_match(&rule)?;
            self.call(path, PROMPT, "Prompt", &[DbusVal::Str(String::new())])?;
            let args = self.bus.wait_signal(path, PROMPT, "Completed")?;
            let dismissed = args
                .first()
                .and_then(DbusVal::as_bool)
                .ok_or_else(|| failure("prompt Completed signal missing dismissed flag"))?;
            if dismissed {
                return Err(failure("the keyring prompt was dismissed"));
            }
            let result = args
                .into_iter()
                .nth(1)
                .ok_or_else(|| failure("prompt Completed signal missing result"))?;
            Ok(Some(result))
        }

        fn unlock(&mut self, path: &str) -> std::result::Result<(), DbusError> {
            let objects = DbusVal::Array {
                elem_sig: "o".into(),
                items: vec![DbusVal::ObjectPath(path.into())],
            };
            let reply = self.call(SERVICE_PATH, SERVICE, "Unlock", &[objects])?;
            let prompt = reply
                .get(1)
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("Unlock returned no prompt path"))?
                .to_string();
            self.prompt(&prompt)?;
            Ok(())
        }

        /// The collection with the `default` alias, made if there is none.
        fn default_collection(&mut self) -> std::result::Result<String, DbusError> {
            let reply = self.call(
                SERVICE_PATH,
                SERVICE,
                "ReadAlias",
                &[DbusVal::Str(DEFAULT_ALIAS.into())],
            )?;
            let path = reply
                .first()
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("ReadAlias returned no path"))?
                .to_string();
            if path != "/" {
                return Ok(path);
            }
            let properties = DbusVal::Dict {
                key_sig: "s".into(),
                val_sig: "v".into(),
                entries: vec![(
                    DbusVal::Str("org.freedesktop.Secret.Collection.Label".into()),
                    DbusVal::variant(DbusVal::Str(DEFAULT_LABEL.into())),
                )],
            };
            let reply = self.call(
                SERVICE_PATH,
                SERVICE,
                "CreateCollection",
                &[properties, DbusVal::Str(DEFAULT_ALIAS.into())],
            )?;
            let created = reply
                .first()
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("CreateCollection returned no collection path"))?
                .to_string();
            let prompt = reply
                .get(1)
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("CreateCollection returned no prompt path"))?
                .to_string();
            match self.prompt(&prompt)? {
                Some(made) => made
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| failure("CreateCollection prompt returned non-path")),
                None => Ok(created),
            }
        }

        fn search(&mut self, collection: &str, name: &str) -> std::result::Result<Vec<String>, DbusError> {
            let reply = self.call(collection, COLLECTION, "SearchItems", &[attributes(name)])?;
            let items = reply
                .first()
                .and_then(DbusVal::as_array)
                .ok_or_else(|| failure("SearchItems returned non-array"))?;
            Ok(items.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        }
    }

    pub fn get(name: &str) -> Result<Option<String>> {
        let mut k = Open::new().map_err(unavailable)?;
        get_with(&mut k, name)
    }

    fn get_with(k: &mut Open, name: &str) -> Result<Option<String>> {
        let stored = (|| -> std::result::Result<Option<(String, Vec<u8>)>, DbusError> {
            let collection = k.default_collection()?;
            let Some(item) = k.search(&collection, name)?.into_iter().next() else {
                return Ok(None);
            };
            if k.locked(&item, ITEM)? {
                k.unlock(&item)?;
            }
            let session = k.session.clone();
            let reply = k.call(&item, ITEM, "GetSecret", &[DbusVal::ObjectPath(session)])?;
            let secret = reply
                .first()
                .and_then(DbusVal::as_struct)
                .ok_or_else(|| failure("GetSecret returned malformed secret struct"))?;
            let value = secret
                .get(2)
                .and_then(DbusVal::as_bytes)
                .ok_or_else(|| failure("GetSecret returned missing secret bytes"))?
                .to_vec();
            Ok(Some((item, value)))
        })()
        .map_err(unavailable)?;

        let Some((item, value)) = stored else { return Ok(None) };
        if let Some(secret) = decode(&value) {
            return Ok(Some(secret));
        }
        let Some(secret) = legacy_raw(&value) else {
            return Err(Error::new(
                ErrorKind::Config,
                format!("the keyring's cloudmail {name} isn't base64, as cloudmail stores it; set it again"),
            ));
        };
        // Store it as base64 in place (label and attributes stay); if that fails it is still usable now.
        let encoded = secret_struct(&k.session, encode(&secret));
        let _ = k.call(&item, ITEM, "SetSecret", &[encoded]);
        Ok(Some(secret))
    }

    pub fn set(name: &str, label: &str, secret: &str) -> Result<()> {
        let mut k = Open::new().map_err(unavailable)?;
        set_with(&mut k, name, label, secret)
    }

    fn set_with(k: &mut Open, name: &str, label: &str, secret: &str) -> Result<()> {
        (|| -> std::result::Result<(), DbusError> {
            let collection = k.default_collection()?;
            if k.locked(&collection, COLLECTION)? {
                k.unlock(&collection)?;
            }
            let properties = DbusVal::Dict {
                key_sig: "s".into(),
                val_sig: "v".into(),
                entries: vec![
                    (
                        DbusVal::Str("org.freedesktop.Secret.Item.Label".into()),
                        DbusVal::variant(DbusVal::Str(label.into())),
                    ),
                    (
                        DbusVal::Str("org.freedesktop.Secret.Item.Attributes".into()),
                        DbusVal::variant(attributes(name)),
                    ),
                ],
            };
            let payload = secret_struct(&k.session, encode(secret));
            let reply = k.call(
                &collection,
                COLLECTION,
                "CreateItem",
                &[properties, payload, DbusVal::Bool(true)],
            )?;
            let prompt = reply
                .get(1)
                .and_then(DbusVal::as_str)
                .ok_or_else(|| failure("CreateItem returned no prompt path"))?
                .to_string();
            k.prompt(&prompt)?;
            Ok(())
        })()
        .map_err(unavailable)
    }

    pub fn delete(name: &str) -> Result<bool> {
        let mut k = Open::new().map_err(unavailable)?;
        delete_with(&mut k, name)
    }

    fn delete_with(k: &mut Open, name: &str) -> Result<bool> {
        (|| -> std::result::Result<bool, DbusError> {
            let collection = k.default_collection()?;
            let mut any = false;
            for item in k.search(&collection, name)? {
                let reply = k.call(&item, ITEM, "Delete", &[])?;
                let prompt = reply
                    .first()
                    .and_then(DbusVal::as_str)
                    .ok_or_else(|| failure("Delete returned no prompt path"))?
                    .to_string();
                k.prompt(&prompt)?;
                any = true;
            }
            Ok(any)
        })()
        .map_err(unavailable)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::keyring::API_TOKEN;

        #[test]
        fn dbus_secret_service_create_unlock_migrate_and_delete_round_trip() {
            use std::io::{BufRead, BufReader};
            use std::process::{Command, Stdio};
            use std::sync::{Arc, Mutex, mpsc};

            let dir = std::env::temp_dir().join(format!("cloudmail-dbus-test-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let conf = dir.join("bus.conf");
            std::fs::write(
                &conf,
                r#"<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
"#,
            )
            .unwrap();
            let mut daemon = Command::new("dbus-daemon")
                .arg(format!("--config-file={}", conf.display()))
                .args(["--nofork", "--print-address=1"])
                .stdout(Stdio::piped())
                .spawn()
                .expect("dbus-daemon");
            let mut addr = String::new();
            BufReader::new(daemon.stdout.take().unwrap())
                .read_line(&mut addr)
                .unwrap();
            let addr = addr.trim().to_string();

            #[derive(Default)]
            struct State {
                has_collection: bool,
                locked: bool,
                stored: Option<Vec<u8>>,
            }
            let state = Arc::new(Mutex::new(State {
                has_collection: false,
                locked: true,
                stored: None,
            }));
            let state_bg = state.clone();
            let addr_bg = addr.clone();
            let (ready_tx, ready_rx) = mpsc::sync_channel(1);
            let server = std::thread::spawn(move || {
                let mut conn = Connection::connect_address(&addr_bg).unwrap();
                assert_eq!(conn.request_name(BUS_NAME, 0).unwrap(), 1);
                let _ = conn.set_read_timeout(None);
                let _ = ready_tx.send(());
                let col = "/org/freedesktop/secrets/collection/default";
                let item = "/org/freedesktop/secrets/collection/default/i1";
                while let Ok(msg) = conn.read_message() {
                    if msg.msg_type != crate::dbus::MSG_METHOD_CALL {
                        continue;
                    }
                    let p = msg.path.as_deref().unwrap_or("");
                    let i = msg.interface.as_deref().unwrap_or("");
                    let m = msg.member.as_deref().unwrap_or("");
                    let dst = msg.sender.as_deref();
                    match (p, i, m) {
                        (SERVICE_PATH, SERVICE, "OpenSession") => {
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[
                                    DbusVal::variant(DbusVal::Str(String::new())),
                                    DbusVal::ObjectPath("/org/freedesktop/secrets/session/s1".into()),
                                ],
                            );
                        }
                        (SERVICE_PATH, SERVICE, "ReadAlias") => {
                            let path = if state_bg.lock().unwrap().has_collection {
                                col
                            } else {
                                "/"
                            };
                            let _ = conn.send_return(msg.serial, dst, &[DbusVal::ObjectPath(path.into())]);
                        }
                        (SERVICE_PATH, SERVICE, "CreateCollection") => {
                            state_bg.lock().unwrap().has_collection = true;
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[
                                    DbusVal::ObjectPath("/".into()),
                                    DbusVal::ObjectPath("/org/freedesktop/secrets/prompt/mkcol".into()),
                                ],
                            );
                        }
                        (SERVICE_PATH, SERVICE, "Unlock") => {
                            let objs = msg.args[0].clone();
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[
                                    objs,
                                    DbusVal::ObjectPath("/org/freedesktop/secrets/prompt/unlock".into()),
                                ],
                            );
                        }
                        ("/org/freedesktop/secrets/prompt/mkcol", PROMPT, "Prompt") => {
                            let _ = conn.send_return(msg.serial, dst, &[]);
                            let _ = conn.send_signal(
                                "/org/freedesktop/secrets/prompt/mkcol",
                                PROMPT,
                                "Completed",
                                &[DbusVal::Bool(false), DbusVal::variant(DbusVal::ObjectPath(col.into()))],
                            );
                        }
                        ("/org/freedesktop/secrets/prompt/unlock", PROMPT, "Prompt") => {
                            state_bg.lock().unwrap().locked = false;
                            // Emit Completed BEFORE method return to verify signal queueing.
                            let _ = conn.send_signal(
                                "/org/freedesktop/secrets/prompt/unlock",
                                PROMPT,
                                "Completed",
                                &[
                                    DbusVal::Bool(false),
                                    DbusVal::variant(DbusVal::Array {
                                        elem_sig: "o".into(),
                                        items: vec![DbusVal::ObjectPath(col.into())],
                                    }),
                                ],
                            );
                            let _ = conn.send_return(msg.serial, dst, &[]);
                        }
                        (_, PROPS, "Get") => {
                            let locked = state_bg.lock().unwrap().locked;
                            let _ = conn.send_return(msg.serial, dst, &[DbusVal::variant(DbusVal::Bool(locked))]);
                        }
                        (c, COLLECTION, "SearchItems") if c == col => {
                            let items = if state_bg.lock().unwrap().stored.is_some() {
                                vec![DbusVal::ObjectPath(item.into())]
                            } else {
                                vec![]
                            };
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[DbusVal::Array {
                                    elem_sig: "o".into(),
                                    items,
                                }],
                            );
                        }
                        (c, COLLECTION, "CreateItem") if c == col => {
                            let bytes = msg.args[1].as_struct().unwrap()[2].as_bytes().unwrap().to_vec();
                            state_bg.lock().unwrap().stored = Some(bytes);
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[DbusVal::ObjectPath(item.into()), DbusVal::ObjectPath("/".into())],
                            );
                        }
                        (it, ITEM, "GetSecret") if it == item => {
                            let bytes = state_bg.lock().unwrap().stored.clone().unwrap();
                            let _ = conn.send_return(
                                msg.serial,
                                dst,
                                &[secret_struct(msg.args[0].as_str().unwrap(), bytes)],
                            );
                        }
                        (it, ITEM, "SetSecret") if it == item => {
                            let bytes = msg.args[0].as_struct().unwrap()[2].as_bytes().unwrap().to_vec();
                            state_bg.lock().unwrap().stored = Some(bytes);
                            let _ = conn.send_return(msg.serial, dst, &[]);
                        }
                        (it, ITEM, "Delete") if it == item => {
                            state_bg.lock().unwrap().stored = None;
                            let _ = conn.send_return(msg.serial, dst, &[DbusVal::ObjectPath("/".into())]);
                        }
                        _ => {}
                    }
                }
            });
            ready_rx.recv().unwrap();

            let mut k = Open::connect_address(&addr).unwrap();
            // Set triggers CreateCollection prompt + Unlock prompt + CreateItem.
            set_with(&mut k, API_TOKEN, "Cloudmail API token", "tok\\with\nlines").unwrap();
            assert_eq!(
                get_with(&mut k, API_TOKEN).unwrap().as_deref(),
                Some("tok\\with\nlines")
            );

            // Legacy raw token is migrated in-place to base64 via SetSecret.
            state.lock().unwrap().stored = Some(b"legacy-token-123".to_vec());
            assert_eq!(
                get_with(&mut k, API_TOKEN).unwrap().as_deref(),
                Some("legacy-token-123")
            );
            assert_eq!(
                state.lock().unwrap().stored.as_deref(),
                Some(encode("legacy-token-123").as_slice())
            );

            assert!(delete_with(&mut k, API_TOKEN).unwrap());
            assert_eq!(get_with(&mut k, API_TOKEN).unwrap(), None);
            assert!(!delete_with(&mut k, API_TOKEN).unwrap());

            drop(k);
            let _ = daemon.kill();
            let _ = daemon.wait();
            let _ = server.join();
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    //! Native macOS Keychain backend using direct `Security.framework` + `CoreFoundation.framework`
    //! C FFI. Secrets stay strictly in-process (never passed via argv, env, or subprocesses).
    //!
    //! When `CLOUDMAIL_KEYCHAIN_PATH` is set (for isolated tests), every Keychain call is scoped
    //! exclusively to that `.keychain-db` file via `kSecUseKeychain` / `kSecMatchSearchList` and
    //! never falls through to the user's login keychain.

    use std::ffi::{CStr, CString, c_char, c_void};
    use std::path::Path;
    use std::ptr;

    use super::{
        KEYCHAIN_PATH_ENV, KeychainItemSpec, KeychainOps, KeychainStatus, delete_with_keychain, get_with_keychain,
        macos_unavailable, set_with_keychain,
    };
    use crate::error::Result;

    type CFTypeRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFMutableDictionaryRef = *mut c_void;
    type CFArrayRef = *const c_void;
    type CFBooleanRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;
    type OSStatus = i32;
    type SecKeychainRef = *mut c_void;

    const CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;
    const SEC_UNLOCK_STATE_STATUS: u32 = 1 << 0;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFAllocatorDefault: CFAllocatorRef;
        static kCFBooleanTrue: CFBooleanRef;
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        static kCFTypeArrayCallBacks: u8;

        fn CFRelease(cf: CFTypeRef);
        fn CFStringCreateWithBytes(
            alloc: CFAllocatorRef,
            bytes: *const u8,
            num_bytes: CFIndex,
            encoding: CFStringEncoding,
            is_external_representation: u8,
        ) -> CFStringRef;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: CFIndex,
            encoding: CFStringEncoding,
        ) -> u8;
        fn CFDataCreate(alloc: CFAllocatorRef, bytes: *const u8, length: CFIndex) -> CFDataRef;
        fn CFDataGetLength(the_data: CFDataRef) -> CFIndex;
        fn CFDataGetBytePtr(the_data: CFDataRef) -> *const u8;
        fn CFDictionaryCreateMutable(
            alloc: CFAllocatorRef,
            capacity: CFIndex,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFMutableDictionaryRef;
        fn CFDictionarySetValue(the_dict: CFMutableDictionaryRef, key: *const c_void, value: *const c_void);
        fn CFArrayCreate(
            alloc: CFAllocatorRef,
            values: *const *const c_void,
            num_values: CFIndex,
            callbacks: *const c_void,
        ) -> CFArrayRef;
    }

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecAttrLabel: CFStringRef;
        static kSecValueData: CFStringRef;
        static kSecReturnData: CFStringRef;
        static kSecMatchLimit: CFStringRef;
        static kSecMatchLimitOne: CFStringRef;
        static kSecUseKeychain: CFStringRef;
        static kSecMatchSearchList: CFStringRef;

        fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemUpdate(query: CFDictionaryRef, attributes_to_update: CFDictionaryRef) -> OSStatus;
        fn SecItemDelete(query: CFDictionaryRef) -> OSStatus;
        fn SecCopyErrorMessageString(status: OSStatus, reserved: *mut c_void) -> CFStringRef;
        fn SecKeychainOpen(path_name: *const c_char, keychain: *mut SecKeychainRef) -> OSStatus;
        fn SecKeychainGetStatus(keychain: SecKeychainRef, keychain_status: *mut u32) -> OSStatus;
        #[cfg(test)]
        fn SecKeychainCreate(
            path_name: *const c_char,
            password_length: u32,
            password: *const c_void,
            prompt_user: u8,
            initial_access: *mut c_void,
            keychain: *mut SecKeychainRef,
        ) -> OSStatus;
        #[cfg(test)]
        fn SecKeychainUnlock(
            keychain: SecKeychainRef,
            password_length: u32,
            password: *const c_void,
            use_password: u8,
        ) -> OSStatus;
        #[cfg(test)]
        fn SecKeychainDelete(keychain: SecKeychainRef) -> OSStatus;
    }

    struct CfOwned(CFTypeRef);

    impl CfOwned {
        fn new(ptr: CFTypeRef) -> Option<Self> {
            (!ptr.is_null()).then_some(Self(ptr))
        }

        fn as_ptr(&self) -> CFTypeRef {
            self.0
        }
    }

    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is a retained CoreFoundation object owned exclusively by `self`.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_string(s: &str) -> std::result::Result<CfOwned, String> {
        let len = CFIndex::try_from(s.len()).map_err(|_| "string exceeds CFIndex".to_string())?;
        // SAFETY: `s.as_bytes()` is valid UTF-8 memory of length `len`.
        let ptr = unsafe { CFStringCreateWithBytes(kCFAllocatorDefault, s.as_ptr(), len, CF_STRING_ENCODING_UTF8, 0) };
        CfOwned::new(ptr).ok_or_else(|| "CFStringCreateWithBytes returned null".to_string())
    }

    fn cf_data(bytes: &[u8]) -> std::result::Result<CfOwned, String> {
        let len = CFIndex::try_from(bytes.len()).map_err(|_| "data exceeds CFIndex".to_string())?;
        // SAFETY: `bytes` is valid memory of length `len`.
        let ptr = unsafe { CFDataCreate(kCFAllocatorDefault, bytes.as_ptr(), len) };
        CfOwned::new(ptr).ok_or_else(|| "CFDataCreate returned null".to_string())
    }

    fn cf_mutable_dict() -> std::result::Result<CfOwned, String> {
        // SAFETY: standard CoreFoundation dictionary callbacks.
        let ptr = unsafe {
            CFDictionaryCreateMutable(
                kCFAllocatorDefault,
                0,
                (&raw const kCFTypeDictionaryKeyCallBacks).cast(),
                (&raw const kCFTypeDictionaryValueCallBacks).cast(),
            )
        };
        CfOwned::new(ptr.cast()).ok_or_else(|| "CFDictionaryCreateMutable returned null".to_string())
    }

    fn dict_set(dict: &CfOwned, key: CFTypeRef, value: CFTypeRef) {
        // SAFETY: `dict` is a valid CFMutableDictionary; `key` and `value` are valid CF objects.
        unsafe { CFDictionarySetValue(dict.as_ptr().cast_mut(), key, value) };
    }

    fn cf_array_one(item: CFTypeRef) -> std::result::Result<CfOwned, String> {
        let items = [item];
        // SAFETY: `items` holds one valid CF object and standard array callbacks retain it.
        let ptr = unsafe {
            CFArrayCreate(
                kCFAllocatorDefault,
                items.as_ptr(),
                1,
                (&raw const kCFTypeArrayCallBacks).cast(),
            )
        };
        CfOwned::new(ptr).ok_or_else(|| "CFArrayCreate returned null".to_string())
    }

    fn status_message(status: OSStatus) -> String {
        let kind = KeychainStatus::from_os_status(status);
        // SAFETY: `SecCopyErrorMessageString` returns either null or a newly retained CFString.
        let os_msg = CfOwned::new(unsafe { SecCopyErrorMessageString(status, ptr::null_mut()) }).and_then(|s| {
            let mut buf = [0 as c_char; 512];
            // SAFETY: `buf` is valid writable storage of length `buf.len()`.
            let ok = unsafe {
                CFStringGetCString(
                    s.as_ptr(),
                    buf.as_mut_ptr(),
                    buf.len() as CFIndex,
                    CF_STRING_ENCODING_UTF8,
                )
            };
            if ok != 0 {
                // SAFETY: `CFStringGetCString` NUL-terminates on success.
                Some(unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
            } else {
                None
            }
        });
        kind.describe(os_msg.as_deref())
    }

    struct MacKeychain {
        /// Optional isolated keychain file (`CLOUDMAIL_KEYCHAIN_PATH`). When `None`, uses the
        /// default macOS login keychain.
        custom: Option<CfOwned>,
    }

    impl MacKeychain {
        fn open_default_or_env() -> std::result::Result<Self, String> {
            match std::env::var(KEYCHAIN_PATH_ENV) {
                Ok(raw) if !raw.trim().is_empty() => Self::open_file(Path::new(raw.trim())),
                _ => Ok(Self { custom: None }),
            }
        }

        fn open_file(path: &Path) -> std::result::Result<Self, String> {
            if !path.is_file() {
                return Err(format!("keychain not found at {}", path.display()));
            }
            let cpath = CString::new(path.to_string_lossy().as_bytes())
                .map_err(|_| "keychain path contains interior NUL byte".to_string())?;
            let mut kc: SecKeychainRef = ptr::null_mut();
            // SAFETY: `cpath` is a valid NUL-terminated path and `kc` is a valid out-pointer.
            let st = unsafe { SecKeychainOpen(cpath.as_ptr(), &raw mut kc) };
            if st != KeychainStatus::ERR_SEC_SUCCESS || kc.is_null() {
                return Err(status_message(st));
            }
            let owned = CfOwned(kc.cast());
            let mut kc_status: u32 = 0;
            // SAFETY: `kc` is a valid open SecKeychainRef.
            let st = unsafe { SecKeychainGetStatus(kc, &raw mut kc_status) };
            if st != KeychainStatus::ERR_SEC_SUCCESS {
                return Err(status_message(st));
            }
            if (kc_status & SEC_UNLOCK_STATE_STATUS) == 0 {
                return Err("keychain is locked".to_string());
            }
            Ok(Self { custom: Some(owned) })
        }

        fn base_query(&self, service: &str, account: &str) -> std::result::Result<CfOwned, String> {
            let dict = cf_mutable_dict()?;
            let svc = cf_string(service)?;
            let acct = cf_string(account)?;
            // SAFETY: Security.framework static CFString constants are valid.
            unsafe {
                dict_set(&dict, kSecClass, kSecClassGenericPassword);
                dict_set(&dict, kSecAttrService, svc.as_ptr());
                dict_set(&dict, kSecAttrAccount, acct.as_ptr());
            }
            Ok(dict)
        }

        fn scope_search(&self, dict: &CfOwned) -> std::result::Result<(), String> {
            if let Some(kc) = &self.custom {
                let list = cf_array_one(kc.as_ptr())?;
                // SAFETY: `kSecMatchSearchList` is a valid CFString constant.
                unsafe { dict_set(dict, kSecMatchSearchList, list.as_ptr()) };
            }
            Ok(())
        }
    }

    impl KeychainOps for MacKeychain {
        fn find(&mut self, service: &str, account: &str) -> std::result::Result<Option<Vec<u8>>, String> {
            let query = self.base_query(service, account)?;
            self.scope_search(&query)?;
            // SAFETY: valid CF constants.
            unsafe {
                dict_set(&query, kSecReturnData, kCFBooleanTrue);
                dict_set(&query, kSecMatchLimit, kSecMatchLimitOne);
            }
            let mut result: CFTypeRef = ptr::null();
            // SAFETY: `query` is a valid CFDictionary; `result` receives a retained CFData on success.
            let st = unsafe { SecItemCopyMatching(query.as_ptr(), &raw mut result) };
            match KeychainStatus::from_os_status(st) {
                KeychainStatus::Ok => {
                    let Some(data) = CfOwned::new(result) else {
                        return Err("SecItemCopyMatching returned null data".into());
                    };
                    // SAFETY: `kSecReturnData = true` returns a `CFDataRef`.
                    let len = unsafe { CFDataGetLength(data.as_ptr()) };
                    let len = usize::try_from(len).map_err(|_| "negative CFData length".to_string())?;
                    if len == 0 {
                        return Ok(Some(Vec::new()));
                    }
                    // SAFETY: `CFDataGetBytePtr` returns a pointer valid for `len` bytes while `data` lives.
                    let ptr = unsafe { CFDataGetBytePtr(data.as_ptr()) };
                    if ptr.is_null() {
                        return Err("CFDataGetBytePtr returned null".into());
                    }
                    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
                    Ok(Some(slice.to_vec()))
                }
                KeychainStatus::ItemNotFound => Ok(None),
                _ => Err(status_message(st)),
            }
        }

        fn add(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<bool, String> {
            let attrs = self.base_query(spec.service, spec.account)?;
            let label = cf_string(spec.label)?;
            let payload = cf_data(data)?;
            // SAFETY: valid Security.framework constants.
            unsafe {
                dict_set(&attrs, kSecAttrLabel, label.as_ptr());
                dict_set(&attrs, kSecValueData, payload.as_ptr());
                if let Some(kc) = &self.custom {
                    dict_set(&attrs, kSecUseKeychain, kc.as_ptr());
                }
            }
            // SAFETY: `attrs` is a valid CFDictionary; null result discards item reference.
            let st = unsafe { SecItemAdd(attrs.as_ptr(), ptr::null_mut()) };
            match KeychainStatus::from_os_status(st) {
                KeychainStatus::Ok => Ok(true),
                KeychainStatus::DuplicateItem => Ok(false),
                _ => Err(status_message(st)),
            }
        }

        fn update(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<(), String> {
            let query = self.base_query(spec.service, spec.account)?;
            self.scope_search(&query)?;
            let updates = cf_mutable_dict()?;
            let label = cf_string(spec.label)?;
            let payload = cf_data(data)?;
            // SAFETY: valid Security.framework constants.
            unsafe {
                dict_set(&updates, kSecAttrLabel, label.as_ptr());
                dict_set(&updates, kSecValueData, payload.as_ptr());
            }
            // SAFETY: `query` and `updates` are valid CFDictionaries.
            let st = unsafe { SecItemUpdate(query.as_ptr(), updates.as_ptr()) };
            match KeychainStatus::from_os_status(st) {
                KeychainStatus::Ok => Ok(()),
                _ => Err(status_message(st)),
            }
        }

        fn delete(&mut self, service: &str, account: &str) -> std::result::Result<bool, String> {
            let query = self.base_query(service, account)?;
            self.scope_search(&query)?;
            // SAFETY: `query` is a valid CFDictionary.
            let st = unsafe { SecItemDelete(query.as_ptr()) };
            match KeychainStatus::from_os_status(st) {
                KeychainStatus::Ok => Ok(true),
                KeychainStatus::ItemNotFound => Ok(false),
                _ => Err(status_message(st)),
            }
        }
    }

    pub fn get(name: &str) -> Result<Option<String>> {
        let mut kc = MacKeychain::open_default_or_env().map_err(macos_unavailable)?;
        get_with_keychain(&mut kc, name)
    }

    pub fn set(name: &str, label: &str, secret: &str) -> Result<()> {
        let mut kc = MacKeychain::open_default_or_env().map_err(macos_unavailable)?;
        set_with_keychain(&mut kc, name, label, secret)
    }

    pub fn delete(name: &str) -> Result<bool> {
        let mut kc = MacKeychain::open_default_or_env().map_err(macos_unavailable)?;
        delete_with_keychain(&mut kc, name)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::keyring::{API_TOKEN, APPLICATION, encode};

        struct TempKeychain {
            dir: std::path::PathBuf,
            path: std::path::PathBuf,
            kc: CfOwned,
        }

        impl TempKeychain {
            fn create(tag: &str) -> Self {
                let dir = std::env::temp_dir().join(format!("cloudmail-kc-{tag}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).unwrap();
                let path = dir.join("test.keychain-db");
                let cpath = CString::new(path.to_string_lossy().as_bytes()).unwrap();
                let pass = b"cloudmail-test-keychain";
                let mut kc: SecKeychainRef = ptr::null_mut();
                // SAFETY: valid path and non-null password buffer, promptUser = 0.
                let st = unsafe {
                    SecKeychainCreate(
                        cpath.as_ptr(),
                        pass.len() as u32,
                        pass.as_ptr().cast(),
                        0,
                        ptr::null_mut(),
                        &raw mut kc,
                    )
                };
                assert_eq!(st, KeychainStatus::ERR_SEC_SUCCESS, "SecKeychainCreate failed: {st}");
                let owned = CfOwned(kc.cast());
                // SAFETY: unlock newly created isolated keychain in-process.
                let st = unsafe { SecKeychainUnlock(kc, pass.len() as u32, pass.as_ptr().cast(), 1) };
                assert_eq!(st, KeychainStatus::ERR_SEC_SUCCESS, "SecKeychainUnlock failed: {st}");
                Self { dir, path, kc: owned }
            }
        }

        impl Drop for TempKeychain {
            fn drop(&mut self) {
                // SAFETY: remove temporary test keychain cleanly without touching login keychain.
                unsafe {
                    let _ = SecKeychainDelete(self.kc.as_ptr().cast_mut());
                }
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }

        #[test]
        fn macos_isolated_keychain_add_update_migrate_and_delete_round_trip() {
            let temp = TempKeychain::create("roundtrip");
            let mut kc = MacKeychain::open_file(&temp.path).unwrap();

            assert_eq!(get_with_keychain(&mut kc, API_TOKEN).unwrap(), None);

            // Add + read secret containing quotes, backslashes, and newlines.
            set_with_keychain(&mut kc, API_TOKEN, "Cloudmail API token", "tok\\with\n\"quotes\"").unwrap();
            assert_eq!(
                get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(),
                Some("tok\\with\n\"quotes\"")
            );

            // Second set hits errSecDuplicateItem and updates cleanly in place.
            set_with_keychain(&mut kc, API_TOKEN, "Cloudmail API token", "rotated-token-2").unwrap();
            assert_eq!(
                get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(),
                Some("rotated-token-2")
            );

            // Legacy raw value is read and migrated in-place to base64.
            kc.update(KeychainItemSpec::new(API_TOKEN, "Cloudmail API token"), b"legacy-raw-1")
                .unwrap();
            assert_eq!(
                get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(),
                Some("legacy-raw-1")
            );
            assert_eq!(
                kc.find(APPLICATION, API_TOKEN).unwrap().as_deref(),
                Some(encode("legacy-raw-1").as_slice())
            );

            // Delete removes it and second delete returns false.
            assert!(delete_with_keychain(&mut kc, API_TOKEN).unwrap());
            assert_eq!(get_with_keychain(&mut kc, API_TOKEN).unwrap(), None);
            assert!(!delete_with_keychain(&mut kc, API_TOKEN).unwrap());
        }

        #[test]
        fn missing_custom_keychain_fails_closed_without_touching_login_keychain() {
            let missing = std::env::temp_dir().join("cloudmail-does-not-exist-test.keychain-db");
            let err = MacKeychain::open_file(&missing).err().unwrap();
            assert!(err.contains("keychain not found"), "{err}");
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
    use crate::error::{Error, ErrorKind, Result};

    fn unsupported() -> Error {
        Error::new(
            ErrorKind::Config,
            "the OS keyring isn't supported on this platform; set CLOUDMAIL_API_TOKEN",
        )
    }

    pub fn get(_name: &str) -> Result<Option<String>> {
        Err(unsupported())
    }

    pub fn set(_name: &str, _label: &str, _secret: &str) -> Result<()> {
        Err(unsupported())
    }

    pub fn delete(_name: &str) -> Result<bool> {
        Err(unsupported())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct MockKeychain {
        items: HashMap<(String, String), (String, Vec<u8>)>,
        fail_with: Option<String>,
    }

    impl KeychainOps for MockKeychain {
        fn find(&mut self, service: &str, account: &str) -> std::result::Result<Option<Vec<u8>>, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            Ok(self
                .items
                .get(&(service.to_string(), account.to_string()))
                .map(|(_, data)| data.clone()))
        }

        fn add(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<bool, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            let key = (spec.service.to_string(), spec.account.to_string());
            if self.items.contains_key(&key) {
                return Ok(false);
            }
            self.items.insert(key, (spec.label.to_string(), data.to_vec()));
            Ok(true)
        }

        fn update(&mut self, spec: KeychainItemSpec<'_>, data: &[u8]) -> std::result::Result<(), String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            let key = (spec.service.to_string(), spec.account.to_string());
            self.items.insert(key, (spec.label.to_string(), data.to_vec()));
            Ok(())
        }

        fn delete(&mut self, service: &str, account: &str) -> std::result::Result<bool, String> {
            if let Some(err) = &self.fail_with {
                return Err(err.clone());
            }
            Ok(self.items.remove(&(service.to_string(), account.to_string())).is_some())
        }
    }

    #[test]
    fn secrets_round_trip_through_base64() {
        let secret = "{\"token\":\"a\\\"b\\\\c\"}\nline two";
        let stored = encode(secret);
        assert!(
            stored.iter().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(b)),
            "{stored:?}"
        );
        assert_eq!(decode(&stored).as_deref(), Some(secret));
        assert_eq!(decode(b"not base64"), None);
    }

    #[test]
    fn a_pre_release_raw_secret_is_recovered_only_when_unmangled() {
        assert_eq!(
            legacy_raw(b"cm_live_abc-123.XYZ").as_deref(),
            Some("cm_live_abc-123.XYZ")
        );
        assert_eq!(legacy_raw(b"a\\b"), None);
        assert_eq!(legacy_raw(b"line\nbreak"), None);
        assert_eq!(legacy_raw(b""), None);
        assert_eq!(legacy_raw(&[0xff, 0xfe]), None);
    }

    #[test]
    fn keychain_ops_add_update_migrate_delete_and_fail_closed() {
        let mut kc = MockKeychain::default();
        assert_eq!(get_with_keychain(&mut kc, API_TOKEN).unwrap(), None);

        // First set inserts base64-encoded value under service="cloudmail", account="api_token".
        set_with_keychain(&mut kc, API_TOKEN, "Cloudmail API token", "tok\\line\n1").unwrap();
        let stored = kc.items.get(&(APPLICATION.to_string(), API_TOKEN.to_string())).unwrap();
        assert_eq!(stored.0, "Cloudmail API token");
        assert_eq!(stored.1, encode("tok\\line\n1"));
        assert_eq!(
            get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(),
            Some("tok\\line\n1")
        );

        // Second set exercises duplicate -> update path.
        set_with_keychain(&mut kc, API_TOKEN, "Cloudmail API token (rotated)", "tok_2").unwrap();
        assert_eq!(get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(), Some("tok_2"));

        // Legacy raw value migrates in place to base64.
        kc.items.insert(
            (APPLICATION.to_string(), API_TOKEN.to_string()),
            ("Cloudmail API token".into(), b"cm_legacy_abc".to_vec()),
        );
        assert_eq!(
            get_with_keychain(&mut kc, API_TOKEN).unwrap().as_deref(),
            Some("cm_legacy_abc")
        );
        assert_eq!(
            kc.items[&(APPLICATION.to_string(), API_TOKEN.to_string())].1,
            encode("cm_legacy_abc")
        );

        // Corrupt non-base64 secret fails clearly.
        kc.items.insert(
            (APPLICATION.to_string(), API_TOKEN.to_string()),
            ("Cloudmail API token".into(), vec![0xff, 0xfe, 0x00]),
        );
        let err = get_with_keychain(&mut kc, API_TOKEN).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Config);
        assert!(err.message.contains("isn't base64"), "{}", err.message);

        // Delete removes item; second delete returns false.
        assert!(delete_with_keychain(&mut kc, API_TOKEN).unwrap());
        assert!(!delete_with_keychain(&mut kc, API_TOKEN).unwrap());

        // Unavailable keychain fails closed with a keyring error message (no file fallback).
        kc.fail_with = Some("keychain is locked".into());
        let err = get_with_keychain(&mut kc, API_TOKEN).unwrap_err();
        assert_eq!(err.kind, ErrorKind::Config);
        assert!(err.message.contains("keyring"), "{}", err.message);
        assert!(err.message.contains("keychain is locked"), "{}", err.message);
    }

    #[test]
    fn keychain_status_maps_security_framework_codes() {
        assert_eq!(KeychainStatus::from_os_status(0), KeychainStatus::Ok);
        assert_eq!(KeychainStatus::from_os_status(-25300), KeychainStatus::ItemNotFound);
        assert_eq!(KeychainStatus::from_os_status(-25299), KeychainStatus::DuplicateItem);
        assert_eq!(KeychainStatus::from_os_status(-25293), KeychainStatus::AuthFailed);
        assert_eq!(KeychainStatus::from_os_status(-128), KeychainStatus::UserCanceled);
        assert_eq!(KeychainStatus::from_os_status(-25294), KeychainStatus::NoSuchKeychain);
        assert_eq!(
            KeychainStatus::from_os_status(-25308),
            KeychainStatus::InteractionNotAllowed
        );
        assert!(
            KeychainStatus::from_os_status(-34018)
                .describe(Some("Missing entitlement"))
                .contains("Missing entitlement (OSStatus -34018)")
        );
        assert!(KeychainStatus::from_os_status(-25308).describe(None).contains("locked"));
    }
}
