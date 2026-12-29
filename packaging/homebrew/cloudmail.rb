# Homebrew Cask template for Cloudmail on Apple Silicon macOS.
#
# Release workflow (`release-binaries.yml`) runs `packaging/homebrew/stamp-cask.sh`
# to stamp `version` and `sha256` from `SHA256SUMS`, attaches `cloudmail.rb` to the
# release, and syncs `Casks/cloudmail.rb` to `ferdousbhai/homebrew-tap`.
cask "cloudmail" do
  version "0.18.0"
  sha256 "REPLACE_WITH_SHA256_FROM_RELEASE_SHA256SUMS"

  url "https://github.com/ferdousbhai/cloudmail/releases/download/v#{version}/cloudmail-macos-arm64.tar.gz"
  name "Cloudmail"
  desc "Private custom-domain email on Cloudflare with Screener, native app, and CLI"
  homepage "https://github.com/ferdousbhai/cloudmail"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :sequoia"

  app "Cloudmail.app"
  binary "#{appdir}/Cloudmail.app/Contents/Helpers/cloudmail"
  binary "#{appdir}/Cloudmail.app/Contents/Helpers/cloudmail", target: "cmail"

  zap trash: [
    "~/.cache/cloudmail",
    "~/.config/cloudmail",
    "~/.local/share/cloudmail",
    "~/.local/state/cloudmail",
    "~/Library/Caches/com.ferdousbhai.cloudmail",
    "~/Library/Preferences/com.ferdousbhai.cloudmail.plist",
  ]

  caveats <<~EOS
    Cloudmail.app includes the native macOS client, `cloudmail` CLI (`cmail`),
    macOS Keychain integration, and Worker source for `cloudmail setup`.

    Get started:
      cloudmail init            # paste an invite link or set up your own domains
      cloudmail open            # open Cloudmail.app
      cloudmail skill install   # optional coding-agent skill (~/.agents/skills/cloudmail)
  EOS
end
