#!/usr/bin/env bash
# Stamp packaging/homebrew/cloudmail.rb with a release version and verified SHA-256
# from a release SHA256SUMS file. Compatible with macOS Bash 3.2 and Linux Bash.
#
# Usage:
#   bash packaging/homebrew/stamp-cask.sh <version> <sha256sums-file> <output-file>
set -euo pipefail

die() {
  printf 'stamp-cask.sh: %s\n' "$1" >&2
  exit 1
}

(( $# == 3 )) || die "usage: stamp-cask.sh <version> <sha256sums-file> <output-file>"

ver="${1#v}"
sums_file="$2"
out_file="$3"

semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ ! "$ver" =~ $semver_re || "$ver" == "0.0.0" ]]; then
  die "invalid version: $1"
fi
[[ -f "$sums_file" ]] || die "SHA256SUMS file not found: $sums_file"

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
template="$script_dir/cloudmail.rb"
[[ -f "$template" ]] || die "missing cask template: $template"

archive="cloudmail-macos-arm64.tar.gz"
sha="$(awk -v target="$archive" '$2 == target || $2 == "*" target { print $1; found=1; exit } END { exit !found }' "$sums_file")" \
  || die "$sums_file does not contain an entry for $archive"
hex_re='^[0-9a-f]{64}$'
sha_lower="$(printf '%s' "$sha" | tr '[:upper:]' '[:lower:]')"
[[ "$sha_lower" =~ $hex_re ]] || die "invalid SHA-256 digest for $archive: $sha"

out_dir="$(dirname -- "$out_file")"
mkdir -p "$out_dir"
tmp_out="$(mktemp "${out_dir}/.cloudmail.rb.XXXXXX")"
cleanup() {
  rm -f -- "$tmp_out"
}
trap cleanup EXIT

awk -v ver="$ver" -v sha="$sha_lower" '
  BEGIN { started = 0; v_done = 0; s_done = 0 }
  !started && /^#/ { next }
  { started = 1 }
  /^  version "/ && !v_done { print "  version \"" ver "\""; v_done = 1; next }
  /^  sha256 "/ && !s_done { print "  sha256 \"" sha "\""; s_done = 1; next }
  { print }
  END { if (!v_done || !s_done) exit 1 }
' "$template" > "$tmp_out" || die "failed to stamp version and sha256 into $template"

grep -qxF "  version \"${ver}\"" "$tmp_out" || die "stamped cask is missing expected version"
grep -qxF "  sha256 \"${sha_lower}\"" "$tmp_out" || die "stamped cask is missing expected sha256"
if grep -q 'REPLACE_WITH_SHA256' "$tmp_out"; then
  die "stamped cask still contains placeholder digest"
fi

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$tmp_out" >/dev/null
fi

mv -- "$tmp_out" "$out_file"
trap - EXIT
