#!/usr/bin/env bash
# Push a stamped Cloudmail Homebrew Cask (`cloudmail.rb`) to ferdousbhai/homebrew-tap
# via the GitHub Contents API (`gh api`), authenticating from GH_TOKEN or the local gh keyring.
#
# Usage:
#   bash packaging/homebrew/sync-tap.sh <version> <cask-file>
#
# Optional environment variables:
#   TAP_REPO    Target repository (default: ferdousbhai/homebrew-tap)
#   TAP_BRANCH  Target branch (default: main)
#   TAP_PATH    Cask path in tap repo (default: Casks/cloudmail.rb)
set -euo pipefail

die() {
  printf 'sync-tap.sh: %s\n' "$1" >&2
  exit 1
}

(( $# == 2 )) || die "usage: sync-tap.sh <version> <cask-file>"

ver="${1#v}"
cask_file="$2"
tap_repo="${TAP_REPO:-ferdousbhai/homebrew-tap}"
tap_branch="${TAP_BRANCH:-main}"
tap_path="${TAP_PATH:-Casks/cloudmail.rb}"

semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ ! "$ver" =~ $semver_re || "$ver" == "0.0.0" ]]; then
  die "invalid version: $1"
fi
[[ -f "$cask_file" ]] || die "cask file not found: $cask_file"
command -v gh >/dev/null 2>&1 || die "gh CLI is required"
command -v python3 >/dev/null 2>&1 || die "python3 is required"

grep -qxF "  version \"${ver}\"" "$cask_file" \
  || die "$cask_file does not contain version \"${ver}\""
grep -qE '^  sha256 "[0-9a-f]{64}"$' "$cask_file" \
  || die "$cask_file does not contain a valid 64-hex sha256"
if grep -q 'REPLACE_WITH_SHA256' "$cask_file"; then
  die "$cask_file still contains placeholder sha256"
fi
if command -v ruby >/dev/null 2>&1; then
  ruby -c "$cask_file" >/dev/null
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/cloudmail-tap-sync.XXXXXX")"
cleanup() {
  rm -rf -- "$work"
}
trap cleanup EXIT

existing_json="$work/existing.json"
existing_err="$work/existing.err"
existing_sha=""

if gh api "repos/${tap_repo}/contents/${tap_path}?ref=${tap_branch}" > "$existing_json" 2> "$existing_err"; then
  read_status=0
else
  read_status=$?
fi

if (( read_status == 0 )); then
  state="$(python3 - "$existing_json" "$cask_file" <<'PY'
import base64, json, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    remote = json.load(f)
with open(sys.argv[2], "rb") as f:
    local_bytes = f.read()

remote_sha = remote.get("sha", "")
remote_b64 = remote.get("content", "")
if not remote_sha:
    sys.exit("remote response missing sha")

remote_bytes = base64.b64decode(remote_b64) if remote_b64 else b""
if remote_bytes == local_bytes:
    print("SAME")
else:
    print(f"UPDATE {remote_sha}")
PY
)"
  if [[ "$state" == "SAME" ]]; then
    printf '%s:%s is already up to date for Cloudmail %s\n' "$tap_repo" "$tap_path" "$ver"
    exit 0
  fi
  existing_sha="${state#UPDATE }"
else
  if grep -q 'HTTP 404' "$existing_err" || grep -q '"status": *"404"' "$existing_json" 2>/dev/null; then
    existing_sha=""
  else
    cat "$existing_err" >&2
    die "failed to read ${tap_repo}:${tap_path}"
  fi
fi

python3 - "$ver" "$cask_file" "$tap_branch" "$existing_sha" <<'PY' \
  | gh api --method PUT "repos/${tap_repo}/contents/${tap_path}" --input - >/dev/null
import base64, json, sys

ver, cask_path, branch, sha = sys.argv[1:5]
with open(cask_path, "rb") as f:
    content_b64 = base64.b64encode(f.read()).decode("ascii")

payload = {
    "message": f"Update cloudmail to {ver}" if sha else f"Add cloudmail {ver}",
    "content": content_b64,
    "branch": branch,
}
if sha:
    payload["sha"] = sha

json.dump(payload, sys.stdout)
PY

printf 'Synced %s:%s (%s) to Cloudmail %s\n' "$tap_repo" "$tap_path" "$tap_branch" "$ver"
