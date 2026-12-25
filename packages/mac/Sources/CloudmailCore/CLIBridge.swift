import Foundation

public struct CommandOutput: Sendable, Equatable {
    public let status: Int32
    public let stdout: Data
    public let stderr: Data

    public init(status: Int32, stdout: Data, stderr: Data = Data()) {
        self.status = status
        self.stdout = stdout
        self.stderr = stderr
    }
}

/// Abstraction over running the bundled `cloudmail` CLI so `CloudmailClient` is 100% unit-testable
/// without touching the network or macOS Keychain.
public protocol CloudmailCommandRunning: Sendable {
    var resolvedBinaryPath: String? { get }
    func run(arguments: [String], stdin: Data?) async throws -> CommandOutput
}

/// Resolves and runs the bundled `Contents/Helpers/cloudmail` CLI binary (or `CLOUDMAIL_BIN` / PATH).
public final class LiveCLIRunner: CloudmailCommandRunning, @unchecked Sendable {
    public let resolvedBinaryPath: String?

    public init(
        bundleURL: URL = Bundle.main.bundleURL,
        executableURL: URL? = Bundle.main.executableURL,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) {
        self.resolvedBinaryPath = Self.locateCLI(
            bundleURL: bundleURL,
            executableURL: executableURL,
            environment: environment
        )
    }

    public static func locateCLI(
        bundleURL: URL,
        executableURL: URL?,
        environment: [String: String]
    ) -> String? {
        let fm = FileManager.default
        var candidates: [String] = []

        if let override = environment["CLOUDMAIL_BIN"], !override.isEmpty {
            candidates.append(override)
        }
        candidates.append(
            bundleURL
                .appendingPathComponent("Contents/Helpers/cloudmail")
                .path
        )
        if let exeDir = executableURL?.deletingLastPathComponent() {
            candidates.append(
                exeDir
                    .deletingLastPathComponent()
                    .appendingPathComponent("Helpers/cloudmail")
                    .path
            )
            candidates.append(exeDir.appendingPathComponent("cloudmail").path)
        }

        let home = fm.homeDirectoryForCurrentUser.path
        candidates.append("\(home)/.local/bin/cloudmail")
        candidates.append("/opt/homebrew/bin/cloudmail")
        candidates.append("/usr/local/bin/cloudmail")

        if let pathEnv = environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                candidates.append("\(dir)/cloudmail")
            }
        }

        for candidate in candidates {
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    public func run(arguments: [String], stdin: Data? = nil) async throws -> CommandOutput {
        guard let binary = resolvedBinaryPath else {
            throw CloudmailError.cliNotFound(
                "Bundled cloudmail CLI helper was not found. Reinstall Cloudmail.app or set CLOUDMAIL_BIN."
            )
        }

        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: binary)
                proc.arguments = arguments

                let outPipe = Pipe()
                let errPipe = Pipe()
                proc.standardOutput = outPipe
                proc.standardError = errPipe

                let inPipe = Pipe()
                proc.standardInput = inPipe

                var stdoutData = Data()
                var stderrData = Data()
                let group = DispatchGroup()

                do {
                    try proc.run()
                } catch {
                    continuation.resume(throwing: CloudmailError.cliNotFound(error.localizedDescription))
                    return
                }

                // Write stdin (e.g., API token or message body — never in argv) and close EOF cleanly.
                if let stdin {
                    try? inPipe.fileHandleForWriting.write(contentsOf: stdin)
                }
                try? inPipe.fileHandleForWriting.close()

                // Drain stdout and stderr concurrently before waitUntilExit to prevent pipe deadlocks.
                group.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    stdoutData = outPipe.fileHandleForReading.readDataToEndOfFile()
                    group.leave()
                }
                group.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    stderrData = errPipe.fileHandleForReading.readDataToEndOfFile()
                    group.leave()
                }

                proc.waitUntilExit()
                group.wait()

                continuation.resume(returning: CommandOutput(
                    status: proc.terminationStatus,
                    stdout: stdoutData,
                    stderr: stderrData
                ))
            }
        }
    }
}
