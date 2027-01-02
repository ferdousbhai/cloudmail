#!/bin/bash
# Checks for the signed-repository installer. add_signed_repo is shared
# verbatim with the Ghost and iCloud for Omarchy installers, and each
# repository pins its hash: change it in all three together.
set -euo pipefail
cd "$(dirname "$0")"

bash -n install.sh

hash_of() { sed -n '/^# --- add_signed_repo (shared) ---$/,/^# --- end add_signed_repo ---$/p' "$1" | sed '1d;$d' | sha256sum | cut -d' ' -f1; }
[[ "$(hash_of install.sh)" == "$(cat add_signed_repo.sha256)" ]] \
  || { echo "add_signed_repo in install.sh differs from the pinned shared copy" >&2; exit 1; }

# The install commands in the README, the docs and the agent skill run the
# installer only after checking it, as root and on bytes no one else can touch:
# root downloads a release's install.sh by its version into a file of its own,
# checks the SHA-256 it must have (the tagged version's install.sh when tagged,
# else this tree's), and runs that same file. Nothing there pipes a download into
# a shell, or checks a file in the user's folder that root then runs. bin/release
# refuses a pin that is not what its version published.
pkg_version="$(sed -n 's/^version = "\(.*\)"$/\1/p' ../../Cargo.toml | head -1)"
semver_gt() {
  local -a a b
  local IFS=. i
  read -ra a <<< "$1"
  read -ra b <<< "$2"
  for ((i = 0; i < 3; i++)); do
    (( 10#${a[i]:-0} > 10#${b[i]:-0} )) && return 0
    (( 10#${a[i]:-0} < 10#${b[i]:-0} )) && return 1
  done
  return 1
}
has_git=0
shallow=0
if command -v git >/dev/null 2>&1 && [[ "$(git -C ../.. rev-parse --show-toplevel 2>/dev/null || true)" == "$(cd ../.. && pwd -P)" ]]; then
  has_git=1
  [[ "$(git -C ../.. rev-parse --is-shallow-repository)" != true ]] || shallow=1
fi
pinned=0
for page in ../../README.md ../../CONTRIBUTING.md ../../docs/*.md ../../skills/cloudmail/SKILL.md; do
  ! grep -nE '\|[[:space:]]*(sudo[[:space:]]+)?(ba|z)?sh([[:space:]]|$)' "$page" \
    || { echo "$page pipes into a shell: download install.sh, check its SHA-256, then run it" >&2; exit 1; }
  ! grep -nE 'curl.*install\.sh' "$page" | grep -vE '^[0-9]+:  curl -fsSLo "\$f" https://github\.com/ferdousbhai/cloudmail/releases/download/v[0-9.]+/install\.sh &&$' \
    || { echo "$page downloads install.sh some other way than root's own checked file" >&2; exit 1; }
  while read -r version; do
    expected_sha=""
    expected_src=""
    if (( has_git )) && git -C ../.. rev-parse -q --verify "refs/tags/v$version" >/dev/null 2>&1; then
      expected_sha="$(git -C ../.. show "v$version:packaging/repo/install.sh" | sha256sum | cut -d' ' -f1)"
      expected_src="v$version's"
    elif (( has_git && ! shallow )); then
      ! semver_gt "$pkg_version" "$version" \
        || { echo "$page downloads unknown release v$version's install.sh" >&2; exit 1; }
      expected_sha="$(sha256sum install.sh | cut -d' ' -f1)"
      expected_src="this tree's"
    elif [[ -n $pkg_version ]] && semver_gt "$version" "$pkg_version"; then
      expected_sha="$(sha256sum install.sh | cut -d' ' -f1)"
      expected_src="this tree's"
    fi
    if [[ -n $expected_sha ]]; then
      before="sudo bash -c 'f=\$(mktemp) && trap \"rm -f \$f\" EXIT &&" check="  echo \"$expected_sha  \$f\" | sha256sum -c && bash \"\$f\"" \
        awk '
          wanted { if (index($0, ENVIRON["check"]) != 1 || $0 !~ /\x27$/) bad = 1; wanted = 0 }
          /^  curl -fsSLo "\$f" https:\/\/github\.com\/ferdousbhai\/cloudmail\/releases\/download\/v[0-9.]+\/install\.sh &&$/ { wanted = 1; if (last != ENVIRON["before"]) bad = 1 }
          { last = $0 }
          END { exit bad || wanted }' "$page" \
        || { echo "$page downloads v$version's install.sh without root checking $expected_src SHA-256 and running that same file" >&2; exit 1; }
    else
      before="sudo bash -c 'f=\$(mktemp) && trap \"rm -f \$f\" EXIT &&" \
        awk '
          wanted { if ($0 !~ /^  echo "[0-9a-f]{64}  \$f" \| sha256sum -c && bash "\$f"[^\x27]*\x27$/) bad = 1; wanted = 0 }
          /^  curl -fsSLo "\$f" https:\/\/github\.com\/ferdousbhai\/cloudmail\/releases\/download\/v[0-9.]+\/install\.sh &&$/ { wanted = 1; if (last != ENVIRON["before"]) bad = 1 }
          { last = $0 }
          END { exit bad || wanted }' "$page" \
        || { echo "$page downloads v$version's install.sh without root checking its SHA-256 and running that same file" >&2; exit 1; }
    fi
    pinned=$((pinned + 1))
  done < <(sed -n 's|^  curl -fsSLo "\$f" https://github.com/ferdousbhai/cloudmail/releases/download/v\([0-9.]*\)/install.sh &&$|\1|p' "$page")
done
(( pinned >= 2 )) || { echo "The README and the agent skill each need a checked install command" >&2; exit 1; }

grep -q '^SIGNING_KEY_FINGERPRINT=[0-9A-F]\{40\}$' install.sh \
  || { echo "install.sh has no signing key fingerprint pinned" >&2; exit 1; }
grep -q '^RELEASE_TAG=v[0-9.]\+$' install.sh \
  || { echo "install.sh has no release tag pinned" >&2; exit 1; }

echo "ok - installer syntax, shared add_signed_repo hash, pinned key and checked install commands"
