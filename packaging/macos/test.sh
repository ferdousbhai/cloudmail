#!/usr/bin/env bash
# Offline fixture tests for Cloudmail macOS bundling, Homebrew Cask, and SHA-256-verified macOS installer.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "$script_dir/../.." && pwd -P)"

bash -n "$repo_root/packages/mac/scripts/bundle-app.sh"
bash -n "$repo_root/packaging/macos/install.sh"
bash -n "$repo_root/packaging/homebrew/stamp-cask.sh"
bash -n "$repo_root/packaging/homebrew/sync-tap.sh"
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

# 3. Fixture-test packaging/homebrew/stamp-cask.sh (happy path, stripped template comments, malformed/missing SHA fail-closed).
dist_sha="$(awk '$2 == "cloudmail-macos-arm64.tar.gz" { print $1; exit }' "$work/dist/SHA256SUMS")"
bash "$repo_root/packaging/homebrew/stamp-cask.sh" 0.16.0 "$work/dist/SHA256SUMS" "$work/stamped.rb"
[[ "$(head -n 1 "$work/stamped.rb")" == 'cask "cloudmail" do' ]] || { echo "stamp-cask.sh should strip leading template comments" >&2; exit 1; }
grep -qxF '  version "0.16.0"' "$work/stamped.rb" || { echo "stamp-cask.sh did not stamp version" >&2; exit 1; }
grep -qxF "  sha256 \"${dist_sha}\"" "$work/stamped.rb" || { echo "stamp-cask.sh did not stamp sha256" >&2; exit 1; }
! grep -q 'REPLACE_WITH_SHA256' "$work/stamped.rb" || { echo "stamp-cask.sh left placeholder sha256" >&2; exit 1; }
if command -v ruby >/dev/null 2>&1; then
  ruby -c "$work/stamped.rb" >/dev/null
fi
if bash "$repo_root/packaging/homebrew/stamp-cask.sh" 0.16.0 "$work/malformed-dist/SHA256SUMS" "$work/bad.rb" >/dev/null 2>&1; then
  echo "stamp-cask.sh should reject malformed SHA-256 digest" >&2
  exit 1
fi
[[ ! -e "$work/bad.rb" ]] || { echo "stamp-cask.sh should not leave output on error" >&2; exit 1; }

# 4. Fixture-test packaging/homebrew/sync-tap.sh offline with a mock gh CLI.
mkdir -p "$work/ghbin"
cat > "$work/ghbin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
# Supports:
#   gh api repos/<owner>/<repo>/contents/<path>?ref=<branch>
#   gh api --method PUT repos/<owner>/<repo>/contents/<path> --input -
if [[ "$1" != "api" ]]; then
  echo "unexpected gh command: $*" >&2
  exit 1
fi
shift
method="GET"
while (( $# > 0 )); do
  case "$1" in
    --method) method="$2"; shift 2 ;;
    --input) shift 2 ;;
    *) endpoint="$1"; shift ;;
  esac
done
printf '%s %s\n' "$method" "$endpoint" >> "$MOCK_GH_LOG"
if [[ "$method" == "GET" ]]; then
  case "${MOCK_GH_MODE:-404}" in
    404)
      echo 'gh: Not Found (HTTP 404)' >&2
      echo '{"message":"Not Found","status":"404"}'
      exit 1
      ;;
    500)
      echo 'gh: Internal Server Error (HTTP 500)' >&2
      exit 1
      ;;
    same)
      python3 - "$MOCK_GH_CONTENT" <<'PY'
import base64, json, sys
with open(sys.argv[1], "rb") as f:
    b64 = base64.b64encode(f.read()).decode("ascii")
print(json.dumps({"sha": "deadbeef01", "content": b64}))
PY
      ;;
    old)
      python3 - <<'PY'
import base64, json
b64 = base64.b64encode(b'cask "cloudmail" do\n  version "0.15.0"\nend\n').decode("ascii")
print(json.dumps({"sha": "cafebabe02", "content": b64}))
PY
      ;;
  esac
elif [[ "$method" == "PUT" ]]; then
  cat > "$MOCK_GH_PUT_BODY"
  echo '{"content":{"sha":"newsha03"}}'
fi
EOF
chmod +x "$work/ghbin/gh"

# 4a. 404 -> creates Casks/cloudmail.rb without sha field.
: > "$work/gh.log"
rm -f "$work/put.json"
PATH="$work/ghbin:$PATH" MOCK_GH_MODE=404 MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.16.0 "$work/stamped.rb" >/dev/null
grep -q '^PUT repos/ferdousbhai/homebrew-tap/contents/Casks/cloudmail.rb$' "$work/gh.log"
python3 - "$work/put.json" "$work/stamped.rb" <<'PY'
import base64, json, sys
body = json.load(open(sys.argv[1]))
assert body["branch"] == "main"
assert "sha" not in body
assert base64.b64decode(body["content"]) == open(sys.argv[2], "rb").read()
PY

# 4b. Identical remote content -> skips PUT.
: > "$work/gh.log"
rm -f "$work/put.json"
PATH="$work/ghbin:$PATH" MOCK_GH_MODE=same MOCK_GH_CONTENT="$work/stamped.rb" MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.16.0 "$work/stamped.rb" >/dev/null
[[ ! -e "$work/put.json" ]] || { echo "sync-tap.sh should not PUT when content is identical" >&2; exit 1; }

# 4c. Outdated remote content -> PUTs with existing sha.
: > "$work/gh.log"
rm -f "$work/put.json"
PATH="$work/ghbin:$PATH" MOCK_GH_MODE=old MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.16.0 "$work/stamped.rb" >/dev/null
python3 - "$work/put.json" <<'PY'
import json, sys
body = json.load(open(sys.argv[1]))
assert body["sha"] == "cafebabe02"
assert body["message"] == "Update cloudmail to 0.16.0"
PY

# 4d. Non-404 API error fails closed (no PUT).
: > "$work/gh.log"
rm -f "$work/put.json"
if PATH="$work/ghbin:$PATH" MOCK_GH_MODE=500 MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.16.0 "$work/stamped.rb" >/dev/null 2>&1; then
  echo "sync-tap.sh should fail closed on non-404 API errors" >&2
  exit 1
fi
[[ ! -e "$work/put.json" ]] || { echo "sync-tap.sh should not PUT on API error" >&2; exit 1; }

# 4e. Unstamped template or version mismatch fails closed.
if PATH="$work/ghbin:$PATH" MOCK_GH_MODE=404 MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.21.0 "$repo_root/packaging/homebrew/cloudmail.rb" >/dev/null 2>&1; then
  echo "sync-tap.sh should reject unstamped template" >&2
  exit 1
fi
if PATH="$work/ghbin:$PATH" MOCK_GH_MODE=404 MOCK_GH_LOG="$work/gh.log" MOCK_GH_PUT_BODY="$work/put.json" \
  bash "$repo_root/packaging/homebrew/sync-tap.sh" 0.99.0 "$work/stamped.rb" >/dev/null 2>&1; then
  echo "sync-tap.sh should reject version mismatch" >&2
  exit 1
fi

echo "ok - macOS bundle layout, Homebrew cask stamp/tap sync, and verified macOS installer"
