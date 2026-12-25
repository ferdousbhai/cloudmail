#!/usr/bin/env bash
# Assemble Cloudmail.app for Apple Silicon macOS, sign it inside-out, and package
# cloudmail-macos-arm64.tar.gz + SHA256SUMS.
#
# Compatible with macOS Bash 3.2 + BSD tar/shasum as well as Linux GNU tools
# (use --skip-codesign for cross-platform bundle layout tests).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bundle-app.sh [options]

Options:
  --version <x.y.z>         Bundle version (default: workspace Cargo.toml version)
  --out-dir <dir>           Output directory (default: <repo>/dist/macos)
  --cloudmail-app <path>    Path to CloudmailApp Swift executable
  --cloudmail <path>        Path to cloudmail Rust CLI executable
  --codesign-identity <id>  Signing identity (default: $CODESIGN_IDENTITY or "-" ad-hoc)
  --skip-codesign           Assemble bundle without invoking codesign (for fixture tests)
  --no-archive              Assemble Cloudmail.app only (skip tarball and SHA256SUMS)
  -h, --help                Show this help
EOF
}

die() {
  printf 'bundle-app.sh: %s\n' "$1" >&2
  exit 1
}

resolve_dir() {
  (CDPATH='' cd -- "$1" && pwd -P)
}

resolve_file() {
  local target="$1"
  local dir base
  dir="$(dirname -- "$target")"
  base="$(basename -- "$target")"
  printf '%s/%s\n' "$(resolve_dir "$dir")" "$base"
}

read_workspace_version() {
  awk '
    /^\[/ { in_package = ($0 == "[workspace.package]") }
    in_package && /^version[[:space:]]*=/ {
      gsub(/^[^"]*"|"[^"]*$/, "")
      print
      exit
    }
  ' "$1/Cargo.toml"
}

validate_version() {
  local ver="$1"
  local semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
  if [[ ! "$ver" =~ $semver_re || "$ver" == "0.0.0" ]]; then
    die "invalid release version: \"$ver\""
  fi
}

find_swift_bin() {
  local name="$1"
  if [[ -x "$mac_root/.build/release/$name" ]]; then
    printf '%s\n' "$mac_root/.build/release/$name"
  elif [[ -x "$mac_root/.build/arm64-apple-macosx/release/$name" ]]; then
    printf '%s\n' "$mac_root/.build/arm64-apple-macosx/release/$name"
  else
    printf '%s\n' "$mac_root/.build/release/$name"
  fi
}

sha256_write() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$file"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$file"
  else
    die "neither shasum nor sha256sum is available"
  fi
}

sha256_verify() {
  local sums="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "$sums"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$sums"
  else
    die "neither shasum nor sha256sum is available"
  fi
}

script_dir="$(resolve_dir "$(dirname -- "${BASH_SOURCE[0]}")")"
mac_root="$(resolve_dir "$script_dir/..")"
repo_root="$(resolve_dir "$mac_root/../..")"

version="${CLOUDMAIL_VERSION:-}"
out_dir="${CLOUDMAIL_OUT_DIR:-$repo_root/dist/macos}"
app_bin="${CLOUDMAIL_APP_BIN:-}"
cli_bin="${CLOUDMAIL_CLI_BIN:-}"
codesign_identity="${CODESIGN_IDENTITY:--}"
skip_codesign=0
no_archive=0

while (( $# > 0 )); do
  case "$1" in
    --version)
      (( $# >= 2 )) || die "--version requires an argument"
      version="$2"
      shift 2
      ;;
    --out-dir)
      (( $# >= 2 )) || die "--out-dir requires an argument"
      out_dir="$2"
      shift 2
      ;;
    --cloudmail-app)
      (( $# >= 2 )) || die "--cloudmail-app requires an argument"
      app_bin="$2"
      shift 2
      ;;
    --cloudmail)
      (( $# >= 2 )) || die "--cloudmail requires an argument"
      cli_bin="$2"
      shift 2
      ;;
    --codesign-identity)
      (( $# >= 2 )) || die "--codesign-identity requires an argument"
      codesign_identity="$2"
      shift 2
      ;;
    --skip-codesign)
      skip_codesign=1
      shift
      ;;
    --no-archive)
      no_archive=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

if [[ -z "$version" ]]; then
  version="$(read_workspace_version "$repo_root")"
fi
validate_version "$version"

if [[ -z "$app_bin" ]]; then
  app_bin="$(find_swift_bin CloudmailApp)"
fi
if [[ -z "$cli_bin" ]]; then
  if [[ -x "$repo_root/target/aarch64-apple-darwin/release/cloudmail" ]]; then
    cli_bin="$repo_root/target/aarch64-apple-darwin/release/cloudmail"
  else
    cli_bin="$repo_root/target/release/cloudmail"
  fi
fi

[[ -x "$app_bin" ]] || die "CloudmailApp executable not found or not executable: $app_bin"
[[ -x "$cli_bin" ]] || die "cloudmail executable not found or not executable: $cli_bin"

entitlements_src="$mac_root/Resources/CloudmailApp.entitlements"
skill_dir_src="$repo_root/skills/cloudmail"
worker_src="$repo_root/worker"

[[ -f "$entitlements_src" ]] || die "missing entitlements file: $entitlements_src"
[[ -f "$skill_dir_src/SKILL.md" ]] || die "missing skill file: $skill_dir_src/SKILL.md"
[[ -f "$worker_src/cloudflare.config.ts" ]] || die "missing worker source: $worker_src/cloudflare.config.ts"

app_bin="$(resolve_file "$app_bin")"
cli_bin="$(resolve_file "$cli_bin")"

tmp_base="${TMPDIR:-/tmp}"
tmp_base="${tmp_base%/}"
work="$(mktemp -d "${tmp_base}/cloudmail-bundle.XXXXXX")"
cleanup() {
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

stage_app="$work/Cloudmail.app"
contents="$stage_app/Contents"

mkdir -p \
  "$contents/MacOS" \
  "$contents/Helpers" \
  "$contents/Resources/worker" \
  "$contents/Resources/skills/cloudmail/references"

printf 'APPL????' > "$contents/PkgInfo"

install -m 755 -- "$app_bin" "$contents/MacOS/CloudmailApp"
install -m 755 -- "$cli_bin" "$contents/Helpers/cloudmail"
ln -sfn cloudmail "$contents/Helpers/cmail"

install -m 644 -- "$entitlements_src" "$contents/Resources/CloudmailApp.entitlements"
install -m 644 -- "$skill_dir_src/SKILL.md" "$contents/Resources/skills/cloudmail/SKILL.md"
for ref in "$skill_dir_src"/references/*.md; do
  if [[ -f "$ref" ]]; then
    install -m 644 -- "$ref" "$contents/Resources/skills/cloudmail/references/$(basename -- "$ref")"
  fi
done

# Bundle the Worker source so `cloudmail setup` works out of the box on macOS.
tar -C "$worker_src" -cf - \
  --exclude=./test \
  --exclude=./.gitignore \
  --exclude=./node_modules \
  --exclude=./.cloudflare \
  --exclude=./.wrangler \
  --exclude=./install.json \
  . | tar -C "$contents/Resources/worker" -xf -

cat > "$contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>Cloudmail</string>
	<key>CFBundleExecutable</key>
	<string>CloudmailApp</string>
	<key>CFBundleIdentifier</key>
	<string>com.ferdousbhai.cloudmail</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Cloudmail</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${version}</string>
	<key>CFBundleURLTypes</key>
	<array>
		<dict>
			<key>CFBundleTypeRole</key>
			<string>Editor</string>
			<key>CFBundleURLName</key>
			<string>Mailto URL</string>
			<key>CFBundleURLSchemes</key>
			<array>
				<string>mailto</string>
			</array>
		</dict>
		<dict>
			<key>CFBundleTypeRole</key>
			<string>Viewer</string>
			<key>CFBundleURLName</key>
			<string>Cloudmail Deep Link</string>
			<key>CFBundleURLSchemes</key>
			<array>
				<string>cloudmail</string>
			</array>
		</dict>
	</array>
	<key>CFBundleVersion</key>
	<string>${version}</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.productivity</string>
	<key>LSMinimumSystemVersion</key>
	<string>15.0</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSPrincipalClass</key>
	<string>NSApplication</string>
	<key>NSSupportsAutomaticTermination</key>
	<false/>
	<key>NSSupportsSuddenTermination</key>
	<false/>
</dict>
</plist>
EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$contents/Info.plist" >/dev/null
  plutil -lint "$contents/Resources/CloudmailApp.entitlements" >/dev/null
fi

if (( skip_codesign == 0 )); then
  command -v codesign >/dev/null 2>&1 || die "codesign not found (run on macOS or pass --skip-codesign)"
  entitlements_dst="$contents/Resources/CloudmailApp.entitlements"
  if [[ "$codesign_identity" == "-" ]]; then
    codesign --force --sign - "$contents/Helpers/cloudmail"
    codesign --force --sign - --entitlements "$entitlements_dst" "$stage_app"
  else
    sign_flags=(--force --options runtime --sign "$codesign_identity")
    if [[ "$codesign_identity" == Developer\ ID* || "${CODESIGN_TIMESTAMP:-0}" == "1" ]]; then
      sign_flags+=(--timestamp)
    fi
    codesign "${sign_flags[@]}" "$contents/Helpers/cloudmail"
    codesign "${sign_flags[@]}" --entitlements "$entitlements_dst" "$stage_app"
  fi
  codesign --verify --deep --strict --verbose=2 "$stage_app"
fi

mkdir -p "$out_dir"
out_dir="$(resolve_dir "$out_dir")"
rm -rf -- "$out_dir/Cloudmail.app"
mv -- "$stage_app" "$out_dir/Cloudmail.app"

if (( no_archive == 0 )); then
  archive_name="cloudmail-macos-arm64.tar.gz"
  tmp_archive="$work/$archive_name"
  COPYFILE_DISABLE=1 tar -czf "$tmp_archive" -C "$out_dir" Cloudmail.app
  mv -- "$tmp_archive" "$out_dir/$archive_name"
  (
    cd -- "$out_dir"
    sha256_write "$archive_name" > SHA256SUMS
    sha256_verify SHA256SUMS >/dev/null
  )
  printf 'Bundled Cloudmail.app (%s) -> %s/%s\n' "$version" "$out_dir" "$archive_name"
else
  printf 'Bundled Cloudmail.app (%s) -> %s/Cloudmail.app\n' "$version" "$out_dir"
fi
