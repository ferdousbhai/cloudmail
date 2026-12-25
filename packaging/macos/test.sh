#!/usr/bin/env bash
# Offline fixture tests for Cloudmail macOS bundling, Homebrew Cask, and SHA-256-verified macOS installer.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/../.." && pwd -P)"

bash -n "$repo_root/packages/mac/scripts/bundle-app.sh"
bash -n "$repo_root/packaging/macos/install.sh"
bash -n "$repo_root/install.sh"

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$repo_root/packaging/homebrew/cloudmail.rb" >/dev/null
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/cloudmail-mac-test.XXXXXX")"
cleanup() {
  rm -rf -- "$work"
}
trap cleanup EXIT

# 1. Fixture-test bundle-app.sh layout, Info.plist, Worker/Skill bundling, tarball, and SHA256SUMS.
mkdir -p "$work/stubs" "$work/dist"
printf '#!/bin/sh\necho CloudmailApp\n' > "$work/stubs/CloudmailApp"
printf '#!/bin/sh\necho cloudmail 0.16.0\n' > "$work/stubs/cloudmail"
chmod +x "$work/stubs/CloudmailApp" "$work/stubs/cloudmail"

bash "$repo_root/packages/mac/scripts/bundle-app.sh" \
  --version 0.16.0 \
  --cloudmail-app "$work/stubs/CloudmailApp" \
  --cloudmail "$work/stubs/cloudmail" \
  --out-dir "$work/dist" \
  --skip-codesign >/dev/null

app="$work/dist/Cloudmail.app"
[[ -x "$app/Contents/MacOS/CloudmailApp" ]] || { echo "missing CloudmailApp binary" >&2; exit 1; }
[[ -x "$app/Contents/Helpers/cloudmail" ]] || { echo "missing Helpers/cloudmail" >&2; exit 1; }
[[ -L "$app/Contents/Helpers/cmail" ]] || { echo "missing Helpers/cmail symlink" >&2; exit 1; }
[[ -f "$app/Contents/Resources/worker/cloudflare.config.ts" ]] || { echo "missing bundled worker" >&2; exit 1; }
[[ ! -d "$app/Contents/Resources/worker/test" ]] || { echo "worker/test should be excluded" >&2; exit 1; }
[[ ! -d "$app/Contents/Resources/worker/node_modules" ]] || { echo "worker/node_modules should be excluded" >&2; exit 1; }
[[ -f "$app/Contents/Resources/skills/cloudmail/SKILL.md" ]] || { echo "missing bundled SKILL.md" >&2; exit 1; }
grep -q '<string>com.ferdousbhai.cloudmail</string>' "$app/Contents/Info.plist"
grep -q '<string>mailto</string>' "$app/Contents/Info.plist"
grep -q '<string>cloudmail</string>' "$app/Contents/Info.plist"
[[ -f "$work/dist/cloudmail-macos-arm64.tar.gz" ]] || { echo "missing macOS tarball" >&2; exit 1; }
[[ -f "$work/dist/SHA256SUMS" ]] || { echo "missing SHA256SUMS" >&2; exit 1; }

# 2. Fixture-test packaging/macos/install.sh offline (happy path, tampered checksum fail-closed, Intel refusal).
mkdir -p "$work/mockbin" "$work/home/bin" "$work/home/Applications"
cat > "$work/mockbin/uname" <<'EOF'
#!/bin/sh
case "$1" in
  -s) printf '%s\n' "${MOCK_UNAME_S:-Darwin}" ;;
  -m) printf '%s\n' "${MOCK_UNAME_M:-arm64}" ;;
  *) command uname "$@" ;;
esac
EOF
cat > "$work/mockbin/curl" <<'EOF'
#!/bin/sh
# Supports: curl -fsSLo <dest> <url>
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -fsSLo|-o) out="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
file="${url##*/}"
cp "$MOCK_DIST/$file" "$out"
EOF
cat > "$work/mockbin/sw_vers" <<'EOF'
#!/bin/sh
printf '%s\n' "${MOCK_MACOS_VER:-15.2}"
EOF
chmod +x "$work/mockbin/uname" "$work/mockbin/curl" "$work/mockbin/sw_vers"

# Happy path: Darwin arm64 installs without sudo and verifies SHA256SUMS (including trailing-slash TMPDIR).
PATH="$work/mockbin:$PATH" \
  HOME="$work/home" \
  TMPDIR="$work/" \
  MOCK_DIST="$work/dist" \
  MOCK_UNAME_S=Darwin \
  MOCK_UNAME_M=arm64 \
  MOCK_MACOS_VER=15.2 \
  CLOUDMAIL_RELEASES_URL="https://mock.local/releases" \
  CLOUDMAIL_APP_DIR="$work/home/Applications" \
  CLOUDMAIL_BIN_DIR="$work/home/bin" \
  CLOUDMAIL_NO_INIT=1 \
  bash "$repo_root/packaging/macos/install.sh" --user >/dev/null

[[ -x "$work/home/Applications/Cloudmail.app/Contents/MacOS/CloudmailApp" ]] || { echo "install did not unpack Cloudmail.app" >&2; exit 1; }
[[ -L "$work/home/bin/cloudmail" && -L "$work/home/bin/cmail" ]] || { echo "install did not symlink cloudmail/cmail" >&2; exit 1; }

# Atomic upgrade over an existing Cloudmail.app leaves no leftover .prev/.install staging dirs.
printf 'old' > "$work/home/Applications/Cloudmail.app/stale-marker"
PATH="$work/mockbin:$PATH" \
  HOME="$work/home" \
  TMPDIR="$work/" \
  MOCK_DIST="$work/dist" \
  MOCK_UNAME_S=Darwin \
  MOCK_UNAME_M=arm64 \
  MOCK_MACOS_VER=15.2 \
  CLOUDMAIL_RELEASES_URL="https://mock.local/releases" \
  CLOUDMAIL_APP_DIR="$work/home/Applications" \
  CLOUDMAIL_BIN_DIR="$work/home/bin" \
  CLOUDMAIL_NO_INIT=1 \
  bash "$repo_root/packaging/macos/install.sh" --user >/dev/null
[[ ! -e "$work/home/Applications/Cloudmail.app/stale-marker" ]] || { echo "upgrade did not replace old Cloudmail.app" >&2; exit 1; }
for stray in "$work/home/Applications"/.Cloudmail.app.*; do
  if [[ -e "$stray" || -L "$stray" ]]; then
    echo "upgrade left stray staging/backup directory: $stray" >&2
    exit 1
  fi
done

# Reject malformed non-64-hex SHA256SUMS entry.
mkdir -p "$work/malformed-dist"
cp "$work/dist/cloudmail-macos-arm64.tar.gz" "$work/malformed-dist/"
printf 'not-a-sha256  cloudmail-macos-arm64.tar.gz\n' > "$work/malformed-dist/SHA256SUMS"
if PATH="$work/mockbin:$PATH" \
  HOME="$work/bad-home" \
  MOCK_DIST="$work/malformed-dist" \
  MOCK_UNAME_S=Darwin \
  MOCK_UNAME_M=arm64 \
  MOCK_MACOS_VER=15.2 \
  CLOUDMAIL_RELEASES_URL="https://mock.local/releases" \
  CLOUDMAIL_APP_DIR="$work/bad-home/Applications" \
  CLOUDMAIL_BIN_DIR="$work/bad-home/bin" \
  CLOUDMAIL_NO_INIT=1 \
  bash "$repo_root/packaging/macos/install.sh" >/dev/null 2>&1; then
  echo "install.sh should reject malformed SHA-256 digest" >&2
  exit 1
fi

# Fail closed on Intel macOS.
if PATH="$work/mockbin:$PATH" MOCK_DIST="$work/dist" MOCK_UNAME_S=Darwin MOCK_UNAME_M=x86_64 \
  bash "$repo_root/packaging/macos/install.sh" >/dev/null 2>&1; then
  echo "install.sh should reject x86_64 macOS" >&2
  exit 1
fi

# Fail closed on macOS < 15.
if PATH="$work/mockbin:$PATH" MOCK_DIST="$work/dist" MOCK_UNAME_S=Darwin MOCK_UNAME_M=arm64 MOCK_MACOS_VER=14.7 \
  bash "$repo_root/packaging/macos/install.sh" >/dev/null 2>&1; then
  echo "install.sh should reject macOS < 15" >&2
  exit 1
fi

# Fail closed on checksum mismatch without touching existing destination.
mkdir -p "$work/bad-dist"
cp "$work/dist/cloudmail-macos-arm64.tar.gz" "$work/bad-dist/"
printf '0000000000000000000000000000000000000000000000000000000000000000  cloudmail-macos-arm64.tar.gz\n' \
  > "$work/bad-dist/SHA256SUMS"
mkdir -p "$work/bad-home/Applications" "$work/bad-home/bin"
if PATH="$work/mockbin:$PATH" \
  HOME="$work/bad-home" \
  MOCK_DIST="$work/bad-dist" \
  MOCK_UNAME_S=Darwin \
  MOCK_UNAME_M=arm64 \
  CLOUDMAIL_RELEASES_URL="https://mock.local/releases" \
  CLOUDMAIL_APP_DIR="$work/bad-home/Applications" \
  CLOUDMAIL_BIN_DIR="$work/bad-home/bin" \
  CLOUDMAIL_NO_INIT=1 \
  bash "$repo_root/packaging/macos/install.sh" >/dev/null 2>&1; then
  echo "install.sh should reject mismatched SHA-256" >&2
  exit 1
fi
[[ ! -e "$work/bad-home/Applications/Cloudmail.app" ]] || { echo "tampered archive must never be installed" >&2; exit 1; }

echo "ok - macOS bundle layout, Homebrew cask, and verified macOS installer"
