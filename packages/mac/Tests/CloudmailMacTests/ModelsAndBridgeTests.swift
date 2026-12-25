import CloudmailCore
import Foundation
import XCTest

private final class MockRunner: CloudmailCommandRunning, @unchecked Sendable {
    var resolvedBinaryPath: String? = "/Applications/Cloudmail.app/Contents/Helpers/cloudmail"
    var invocations: [([String], Data?)] = []
    var handler: ([String], Data?) -> CommandOutput

    init(handler: @escaping ([String], Data?) -> CommandOutput) {
        self.handler = handler
    }

    func run(arguments: [String], stdin: Data?) async throws -> CommandOutput {
        invocations.append((arguments, stdin))
        return handler(arguments, stdin)
    }
}

final class ModelsAndBridgeTests: XCTestCase {
    func testDecodesStatusAndThreadsFromCLIEnvelopes() async throws {
        let runner = MockRunner { args, _ in
            if args.first == "status" {
                let json = """
                {
                  "ok": true,
                  "data": {
                    "api_url": "https://mail.example.workers.dev",
                    "config_path": "/Users/test/.config/cloudmail/config.toml",
                    "healthy": true,
                    "user": { "name": "owner", "role": "admin" },
                    "counts": { "screener": 2, "inbox": 10, "inbox_unread": 3, "drafts": 1 },
                    "mailboxes": 2,
                    "forward_to": ""
                  },
                  "summary": "ok"
                }
                """
                return CommandOutput(status: 0, stdout: Data(json.utf8))
            }
            if args.first == "inbox" {
                let json = """
                {
                  "ok": true,
                  "data": [
                    {
                      "id": "t_101",
                      "subject": "Quarterly review",
                      "folder": "inbox",
                      "snippet": "See attached deck.",
                      "from": { "name": "Jane Doe", "email": "jane@example.com" },
                      "to_address": "me@example.org",
                      "message_count": 2,
                      "unread": true,
                      "has_attachments": true,
                      "last_at": 1760000000000,
                      "starred": true,
                      "has_draft": false,
                      "labels": [{ "id": "l_1", "name": "Work", "color": "#1d76db" }]
                    }
                  ],
                  "summary": "1 thread"
                }
                """
                return CommandOutput(status: 0, stdout: Data(json.utf8))
            }
            return CommandOutput(status: 0, stdout: Data(#"{"ok":true,"data":{}}"#.utf8))
        }

        let client = CloudmailClient(runner: runner)
        let status = try await client.status()
        XCTAssertTrue(status.healthy)
        XCTAssertEqual(status.user?.name, "owner")
        XCTAssertEqual(status.counts.screener, 2)
        XCTAssertEqual(status.counts.inboxUnread, 3)
        XCTAssertEqual(status.counts.drafts, 1)

        let threads = try await client.listThreads(folder: "inbox")
        XCTAssertEqual(threads.count, 1)
        XCTAssertEqual(threads[0].id, "t_101")
        XCTAssertEqual(threads[0].displaySender, "Jane Doe")
        XCTAssertTrue(threads[0].starred)
        XCTAssertEqual(threads[0].labels.first?.name, "Work")
    }

    func testSetApiTokenPassesSecretStrictlyViaStdinNeverArgv() async throws {
        let runner = MockRunner { _, _ in
            CommandOutput(status: 0, stdout: Data(#"{"ok":true,"data":{"kept_in":"keyring"}}"#.utf8))
        }
        let client = CloudmailClient(runner: runner)
        let secret = "cm_live_super_secret_987654"
        try await client.setApiToken(secret)

        XCTAssertEqual(runner.invocations.count, 1)
        let (args, stdin) = runner.invocations[0]
        XCTAssertEqual(args, ["config", "set", "api-token", "-", "--json"])
        XCTAssertFalse(args.contains(where: { $0.contains(secret) }), "Secret must NEVER appear in process argv")
        XCTAssertEqual(stdin.flatMap { String(data: $0, encoding: .utf8) }, "\(secret)\n")
    }

    func testComposeAndReplyPassBodiesViaStdin() async throws {
        let runner = MockRunner { _, _ in
            CommandOutput(status: 0, stdout: Data(#"{"ok":true,"data":{"thread_id":"t_55"}}"#.utf8))
        }
        let client = CloudmailClient(runner: runner)
        _ = try await client.compose(
            from: "me@example.org",
            to: ["sam@example.com"],
            cc: [],
            bcc: [],
            subject: "Hello",
            body: "Line one\nLine two"
        )

        let (args, stdin) = runner.invocations[0]
        XCTAssertTrue(args.contains("-m"))
        XCTAssertTrue(args.contains("-"))
        XCTAssertFalse(args.contains("Line one\nLine two"))
        XCTAssertEqual(stdin.flatMap { String(data: $0, encoding: .utf8) }, "Line one\nLine two")
    }

    func testSurfacesStructuredCLIErrorEnvelope() async {
        let runner = MockRunner { _, _ in
            let errJSON = """
            {
              "ok": false,
              "error": {
                "code": "not_configured",
                "kind": "auth",
                "message": "cloudmail isn't configured",
                "hint": "Try: cloudmail connect <invite-link>"
              }
            }
            """
            return CommandOutput(status: 1, stdout: Data(), stderr: Data(errJSON.utf8))
        }
        let client = CloudmailClient(runner: runner)
        do {
            _ = try await client.status()
            XCTFail("Expected CLI error")
        } catch let err as CloudmailError {
            XCTAssertTrue(err.isUnconfigured)
            XCTAssertTrue(err.localizedDescription.contains("cloudmail isn't configured"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testLocatesBundledHelperCLIInsideAppBundle() throws {
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("cloudmail-locator-\(UUID().uuidString)", isDirectory: true)
        let helperDir = tmp.appendingPathComponent("Cloudmail.app/Contents/Helpers", isDirectory: true)
        try FileManager.default.createDirectory(at: helperDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmp) }

        let cli = helperDir.appendingPathComponent("cloudmail")
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: cli)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: cli.path)

        let bundle = tmp.appendingPathComponent("Cloudmail.app")
        let located = LiveCLIRunner.locateCLI(bundleURL: bundle, executableURL: nil, environment: [:])
        XCTAssertEqual(located, cli.path)
    }
}
