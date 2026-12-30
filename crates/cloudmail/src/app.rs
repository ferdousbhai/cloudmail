//! `cloudmail open`: starts the desktop app (`cloudmail-gtk` on Linux, `Cloudmail.app` on macOS) so that
//! the CLI itself links no GUI frameworks and runs cleanly where there is no display.

use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};

use cloudmail_api::open::Target;

use crate::cli::OpenArgs;
use crate::output::{CliError, CliResult};

/// The Linux desktop app binary name, wherever it is installed.
#[cfg_attr(target_os = "macos", allow(dead_code))]
const LINUX_APP: &str = "cloudmail-gtk";

/// The macOS application bundle name.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_APP_BUNDLE: &str = "Cloudmail.app";

/// Where the Linux app is, for a `cloudmail` at `exe`: `$CLOUDMAIL_APP` when set (a test's stand-in, a build of one's
/// own), else beside this program's prefix in `lib/cloudmail/` (`/usr/bin` and `/usr/lib/cloudmail`, or `~/.local/bin`
/// and `~/.local/lib/cloudmail`), else in the same directory, as a `cargo build` leaves them.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn find_linux_app(exe: &Path, override_path: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(path) = override_path {
        return Some(path);
    }
    let dir = exe.parent()?;
    let candidates = [
        dir.parent()
            .map(|prefix| prefix.join("lib").join("cloudmail").join(LINUX_APP)),
        Some(dir.join(LINUX_APP)),
    ];
    candidates.into_iter().flatten().find(|path| path.is_file())
}

/// If `exe` lives inside a `.app` bundle (e.g. `.../Cloudmail.app/Contents/Helpers/cloudmail`),
/// returns that bundle root.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn enclosing_app_bundle(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|p| p.extension().is_some_and(|ext| ext == "app") && p.is_dir())
        .map(Path::to_path_buf)
}

/// Where `Cloudmail.app` is on macOS: `$CLOUDMAIL_APP` when set, else the enclosing `.app` bundle
/// when `cloudmail` is running from `Cloudmail.app/Contents/Helpers/cloudmail`, else
/// `~/Applications/Cloudmail.app` or `/Applications/Cloudmail.app`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn find_macos_app(exe: &Path, override_path: Option<PathBuf>, app_dirs: &[PathBuf]) -> Option<PathBuf> {
    if let Some(path) = override_path {
        return Some(path);
    }
    if let Some(bundle) = enclosing_app_bundle(exe) {
        return Some(bundle);
    }
    app_dirs
        .iter()
        .map(|dir| dir.join(MACOS_APP_BUNDLE))
        .find(|bundle| bundle.is_dir())
}

/// Whether `path` points to a macOS `.app` bundle directory (launched via `open -a`) rather than
/// a direct executable file (e.g. a `$CLOUDMAIL_APP` test stub).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_app_bundle(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "app") && path.is_dir()
}

/// Arguments for macOS `open` when launching a `.app` bundle with optional `mailto:`/`cloudmail:` URLs.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_open_args(bundle: &Path, links: &[String]) -> Vec<String> {
    let mut args = vec!["-a".to_string(), bundle.to_string_lossy().into_owned()];
    args.extend(links.iter().cloned());
    args
}

/// What the app is started with for each argument: a `mailto:` link and `cloudmail:screener` as they are, a thread's
/// or a draft's ID as the link the app reads it from. One that is none of those is refused, and nothing is opened.
fn links(args: &[String]) -> Result<Vec<String>, CliError> {
    args.iter()
        .map(|arg| {
            Target::parse(arg).map(|target| target.link()).ok_or_else(|| {
                CliError::usage(format!("{arg} is not a thread, a draft or a mailto: link of Cloudmail's")).hint(
                    "cloudmail open <id>, with a thread's ID (`cloudmail thread list`) or a draft's (`cloudmail draft list`); \
                     or a mailto: link, cloudmail:screener or cloudmail:drafts",
                )
            })
        })
        .collect()
}

/// Starts the desktop app in this process's place, handing it what to show: the `mailto:` links to write to, the
/// Screener, or a thread or a draft by its ID. The app is one process, so started again it brings the window it has
/// forward and shows the item there. It only returns when the app could not be started.
pub fn open(args: &OpenArgs) -> CliResult {
    let links = links(&args.links)?;
    let exe =
        std::env::current_exe().map_err(|e| CliError::generic(format!("couldn't tell where cloudmail is: {e}")))?;
    let override_path = std::env::var_os("CLOUDMAIL_APP").map(PathBuf::from);

    #[cfg(target_os = "macos")]
    {
        let mut app_dirs = Vec::new();
        if let Some(home) = cloudmail_api::xdg::home_dir() {
            app_dirs.push(home.join("Applications"));
        }
        app_dirs.push(PathBuf::from("/Applications"));
        let app = find_macos_app(&exe, override_path, &app_dirs).ok_or_else(|| {
            CliError::not_found("Cloudmail.app isn't installed in ~/Applications or /Applications")
                .hint("install Cloudmail.app from the macOS release archive, Homebrew cask, or ./install.sh")
        })?;
        let error = if is_app_bundle(&app) {
            std::process::Command::new(cloudmail_api::open::system_open_command())
                .args(macos_open_args(&app, &links))
                .exec()
        } else {
            std::process::Command::new(&app).args(&links).exec()
        };
        Err(CliError::generic(format!("couldn't start {}: {error}", app.display())))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let app = find_linux_app(&exe, override_path).ok_or_else(|| {
            CliError::not_found("the desktop app isn't installed beside this cloudmail")
                .hint("install the cloudmail package, or run ./install.sh from a checkout without CLOUDMAIL_NO_GTK=1")
        })?;
        let error = std::process::Command::new(&app).args(&links).exec();
        Err(CliError::generic(format!("couldn't start {}: {error}", app.display())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_is_found_under_lib_then_beside_this_program() {
        let root = std::env::temp_dir().join(format!("cloudmail-open-{}", std::process::id()));
        let (bin, lib) = (root.join("bin"), root.join("lib").join("cloudmail"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&lib).unwrap();
        let exe = bin.join("cloudmail");
        assert_eq!(find_linux_app(&exe, None), None, "not installed");
        std::fs::write(bin.join(LINUX_APP), "").unwrap();
        assert_eq!(find_linux_app(&exe, None), Some(bin.join(LINUX_APP)), "a cargo build's");
        std::fs::write(lib.join(LINUX_APP), "").unwrap();
        assert_eq!(
            find_linux_app(&exe, None),
            Some(lib.join(LINUX_APP)),
            "the package's comes first"
        );
        assert_eq!(
            find_linux_app(&exe, Some("/opt/x".into())),
            Some(PathBuf::from("/opt/x"))
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn macos_app_bundle_resolution_and_open_args() {
        let root = std::env::temp_dir().join(format!("cloudmail-macos-open-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundled = root.join("Cloudmail.app/Contents/Helpers");
        std::fs::create_dir_all(&bundled).unwrap();
        let bundled_exe = bundled.join("cloudmail");
        std::fs::write(&bundled_exe, "").unwrap();
        assert_eq!(
            find_macos_app(&bundled_exe, None, &[]),
            Some(root.join("Cloudmail.app")),
            "enclosing bundle is preferred when launched from Helpers"
        );
        assert!(is_app_bundle(&root.join("Cloudmail.app")));
        assert!(!is_app_bundle(&bundled_exe));

        let user_apps = root.join("user-apps");
        let sys_apps = root.join("sys-apps");
        std::fs::create_dir_all(sys_apps.join("Cloudmail.app")).unwrap();
        let standalone = root.join("bin/cloudmail");
        assert_eq!(
            find_macos_app(&standalone, None, &[user_apps.clone(), sys_apps.clone()]),
            Some(sys_apps.join("Cloudmail.app"))
        );
        std::fs::create_dir_all(user_apps.join("Cloudmail.app")).unwrap();
        assert_eq!(
            find_macos_app(&standalone, None, &[user_apps.clone(), sys_apps]),
            Some(user_apps.join("Cloudmail.app")),
            "~/Applications wins over /Applications"
        );
        assert_eq!(
            find_macos_app(&standalone, Some(PathBuf::from("/tmp/stub")), &[]),
            Some(PathBuf::from("/tmp/stub"))
        );

        assert_eq!(
            macos_open_args(
                Path::new("/Applications/Cloudmail.app"),
                &["cloudmail:thread/t_1".into()]
            ),
            ["-a", "/Applications/Cloudmail.app", "cloudmail:thread/t_1"]
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn each_argument_becomes_what_the_app_is_started_with() {
        let args = |args: &[&str]| args.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert_eq!(
            links(&args(&[
                "mailto:sam@example.com?subject=Lake%20photos",
                "cloudmail:screener",
                "cloudmail:drafts",
                "t_4f0c2a9be1d3",
                "d_4f0c2a9be1d3",
            ]))
            .unwrap(),
            [
                "mailto:sam@example.com?subject=Lake%20photos",
                "cloudmail:screener",
                "cloudmail:drafts",
                "cloudmail:thread/t_4f0c2a9be1d3",
                "cloudmail:draft/d_4f0c2a9be1d3",
            ]
        );
        // One that is not Cloudmail's refuses them all: nothing is opened.
        for bad in ["inbox", "work:t1", "https://example.com", "m_4f0c2a9be1d3"] {
            let e = links(&args(&["t_4f0c2a9be1d3", bad])).unwrap_err();
            assert_eq!(e.code, "usage", "{bad}");
        }
    }
}
