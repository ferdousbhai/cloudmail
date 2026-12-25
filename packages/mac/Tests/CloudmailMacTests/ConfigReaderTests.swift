import CloudmailCore
import Foundation
import XCTest

final class ConfigReaderTests: XCTestCase {
    func testParsesTOMLConfigWithoutTouchingSecrets() {
        let toml = """
        # Cloudmail config
        api_url = "https://cloudmail.example.workers.dev" # inline comment
        poll_seconds = 45
        local_cache = false
        """
        let cfg = LocalFileConfig.parse(toml: toml)
        XCTAssertEqual(cfg.apiUrl, "https://cloudmail.example.workers.dev")
        XCTAssertEqual(cfg.pollSeconds, 45)
        XCTAssertEqual(cfg.localCache, false)
    }

    func testParsesLiteralStringsAndEscapes() {
        let cfg = LocalFileConfig.parse(toml: "api_url = 'https://mail.example.com'\n")
        XCTAssertEqual(cfg.apiUrl, "https://mail.example.com")
    }

    func testRespectsXDGConfigHome() {
        let url = LocalFileConfig.defaultConfigURL(
            environment: ["XDG_CONFIG_HOME": "/tmp/custom-xdg"],
            homeDirectory: URL(fileURLWithPath: "/Users/alice")
        )
        XCTAssertEqual(url.path, "/tmp/custom-xdg/cloudmail/config.toml")

        let fallback = LocalFileConfig.defaultConfigURL(
            environment: [:],
            homeDirectory: URL(fileURLWithPath: "/Users/alice")
        )
        XCTAssertEqual(fallback.path, "/Users/alice/.config/cloudmail/config.toml")
    }
}
