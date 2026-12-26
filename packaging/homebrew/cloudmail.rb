# Homebrew Cask template for Cloudmail on Apple Silicon macOS.
#
# Release workflow (`release-binaries.yml`) stamps `version` and `sha256` from
# that release's `SHA256SUMS` and attaches the ready-to-install `cloudmail.rb`.
cask "cloudmail" do
  version "0.17.0"
  sha256 "REPLACE_WITH_SHA256_FROM_RELEASE_SHA256SUMS"

  url "https://github.com/ferdousbhai/cloudmail/releases/download/v#{version}/cloudmail-macos-arm64.tar.gz",
      verified: "github.com/ferdousbhai/cloudmail/"
  name "Cloudmail"
  desc "Private custom-domain email on Cloudflare with Screener, native app, and CLI"
  homepage "https://github.com/ferdousbhai/cloudmail"

  depends_on arch: :arm64
  depends_on macos: ">= :sequoia"

  app "Cloudmail.app"
  binary "#{appdir}/Cloudmail.app/Contents/Helpers/cloudmail"
  binary "#{appdir}/Cloudmail.app/Contents/Helpers/cloudmail", target: "cmail"

  caveats <<~EOS
    Cloudmail.app bundles the native macOS SwiftUI client, the `cloudmail` CLI
    (`cmail` alias), macOS Keychain integration, and Worker source for `cloudmail setup`.

    Get started:
      cloudmail init                     # paste an invite link or set up your own domains
      cloudmail open                     # open Cloudmail.app
      cloudmail skill install            # optional coding-agent skill (~/.agents/skills/cloudmail)
  EOS

  zap trash: [
    "~/Library/Preferences/com.ferdousbhai.cloudmail.plist",
    "~/Library/Caches/com.ferdousbhai.cloudmail",
  ]
end
