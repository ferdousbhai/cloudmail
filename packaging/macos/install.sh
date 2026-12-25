#!/usr/bin/env bash
# Install Cloudmail.app and the `cloudmail` CLI (`cmail` alias) on Apple Silicon macOS
# without sudo, verifying the downloaded archive against the release's SHA256SUMS before
# extracting anything.
#
# Usage:
#   bash install-macos.sh [--user] [--with-skill] [--version vX.Y.Z]
set -euo pipefail

die() {
  printf 'cloudmail macOS installer: %s\n' "$1" >&2
  exit 1
}

use_user_apps=0
with_skill=0
version=""

while (( $# > 0 )); do
  case "$1" in
    --user)
      use_user_apps=1
      shift
      ;;
    --with-skill)
      with_skill=1
      shift
      ;;
    --version)
      (( $# >= 2 )) || die "--version requires an argument (e.g. v0.16.0)"
      version="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install-macos.sh [--user] [--with-skill] [--version vX.Y.Z]

Downloads cloudmail-macos-arm64.tar.gz and SHA256SUMS, verifies the SHA-256
digest before extracting, installs Cloudmail.app without sudo, and links
`cloudmail` (and `cmail`) into ~/.local/bin.
EOF
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || die "this installer is for macOS (Darwin); on Omarchy/Arch Linux use the signed repository installer"
[[ "$(uname -m)" == "arm64" ]] || die "Cloudmail for macOS requires Apple Silicon (arm64); detected $(uname -m)"
if command -v sw_vers >/dev/null 2>&1; then
  macos_ver="$(sw_vers -productVersion 2>/dev/null || true)"
  macos_major="${macos_ver%%.*}"
  if [[ "$macos_major" =~ ^[0-9]+$ ]] && (( macos_major < 15 )); then
    die "Cloudmail.app requires macOS 15 (Sequoia) or newer; detected macOS $macos_ver"
  fi
fi

if [[ -n "${CLOUDMAIL_RELEASES_URL:-}" ]]; then
  releases_url="${CLOUDMAIL_RELEASES_URL%/}"
elif [[ -n "$version" ]]; then
  tag="${version#v}"
  releases_url="https://github.com/ferdousbhai/cloudmail/releases/download/v${tag}"
else
  releases_url="https://github.com/ferdousbhai/cloudmail/releases/latest/download"
fi

archive="cloudmail-macos-arm64.tar.gz"
bin_dir="${CLOUDMAIL_BIN_DIR:-$HOME/.local/bin}"
if [[ -n "${CLOUDMAIL_APP_DIR:-}" ]]; then
  app_dir="$CLOUDMAIL_APP_DIR"
elif (( use_user_apps )) || [[ ! -w /Applications ]]; then
  app_dir="$HOME/Applications"
else
  app_dir="/Applications"
fi

tmp_base="${TMPDIR:-/tmp}"
tmp_base="${tmp_base%/}"
work="$(mktemp -d "${tmp_base}/cloudmail-install.XXXXXX")"
stage_dst=""
backup_dst=""
cleanup() {
  if [[ -n "$backup_dst" && -d "$backup_dst" && ! -e "$app_dir/Cloudmail.app" ]]; then
    mv -- "$backup_dst" "$app_dir/Cloudmail.app" 2>/dev/null || true
  fi
  [[ -z "$stage_dst" ]] || rm -rf -- "$stage_dst" 2>/dev/null || true
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Downloading %s and SHA256SUMS...\n' "$archive"
curl -fsSLo "$work/$archive" "$releases_url/$archive"
curl -fsSLo "$work/SHA256SUMS" "$releases_url/SHA256SUMS"

# Verify SHA-256 strictly before extracting anything (fail closed if missing, malformed, or mismatched).
expected_digest="$(awk -v target="$archive" '$2 == target || $2 == "*" target { print $1; found=1; exit } END { exit !found }' "$work/SHA256SUMS")" \
  || die "SHA256SUMS does not contain an entry for $archive"
[[ "$expected_digest" =~ ^[0-9a-fA-F]{64}$ ]] || die "SHA256SUMS entry for $archive is not a valid 64-hex SHA-256 digest"
printf '%s  %s\n' "$expected_digest" "$archive" > "$work/expected.sha256"

(
  cd -- "$work"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c expected.sha256 >/dev/null
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c expected.sha256 >/dev/null
  else
    die "neither shasum nor sha256sum is available"
  fi
) || die "SHA-256 verification failed for $archive; aborting without installing"

mkdir -p "$work/unpack"
tar -xzf "$work/$archive" -C "$work/unpack"
[[ -d "$work/unpack/Cloudmail.app" ]] || die "archive did not contain Cloudmail.app"
[[ -x "$work/unpack/Cloudmail.app/Contents/Helpers/cloudmail" ]] || die "Cloudmail.app is missing Contents/Helpers/cloudmail"

mkdir -p "$app_dir" "$bin_dir"
stage_dst="$app_dir/.Cloudmail.app.install.$$"
backup_dst="$app_dir/.Cloudmail.app.prev.$$"
rm -rf -- "$stage_dst" "$backup_dst"
cp -Rp "$work/unpack/Cloudmail.app" "$stage_dst"
if [[ -e "$app_dir/Cloudmail.app" || -L "$app_dir/Cloudmail.app" ]]; then
  mv -- "$app_dir/Cloudmail.app" "$backup_dst"
fi
mv -- "$stage_dst" "$app_dir/Cloudmail.app"
stage_dst=""
if [[ -e "$backup_dst" || -L "$backup_dst" ]]; then
  rm -rf -- "$backup_dst"
fi
backup_dst=""

cli_target="$app_dir/Cloudmail.app/Contents/Helpers/cloudmail"
ln -sfn "$cli_target" "$bin_dir/cloudmail"
if [[ "${CLOUDMAIL_NO_ALIAS:-}" != "1" ]]; then
  if [[ ! -e "$bin_dir/cmail" || -L "$bin_dir/cmail" ]]; then
    ln -sfn "$cli_target" "$bin_dir/cmail"
  else
    printf 'Skipped cmail alias: %s/cmail already exists and is not a symlink\n' "$bin_dir" >&2
  fi
fi

if (( with_skill )); then
  "$cli_target" skill install >/dev/null 2>&1 || true
fi

printf 'Installed %s/Cloudmail.app and linked %s/cloudmail\n' "$app_dir" "$bin_dir"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) printf "Note: add %s to your PATH (e.g. export PATH=\"%s:\$PATH\")\n" "$bin_dir" "$bin_dir" ;;
esac

if [[ -z "${CLOUDMAIL_NO_INIT:-}" && -t 0 && -t 1 ]]; then
  "$cli_target" init || true
else
  printf 'Next: cloudmail init (or: open %s/Cloudmail.app)\n' "$app_dir"
fi
