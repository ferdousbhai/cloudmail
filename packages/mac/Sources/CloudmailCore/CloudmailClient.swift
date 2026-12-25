import Foundation

/// High-level async client backed by the bundled `cloudmail` CLI binary (JSON mode + macOS Keychain).
/// Secrets (API tokens, invite links) and message bodies are ALWAYS passed on stdin, never in argv.
/// User-supplied flags use `--flag=value` and positional arguments are preceded by `--` so leading
/// hyphens (e.g. `"-50% off"`, `"-invoice"`) are never misinterpreted as CLI options.
public final class CloudmailClient: Sendable {
    public let runner: any CloudmailCommandRunning
    private let decoder = JSONDecoder()

    public init(runner: any CloudmailCommandRunning = LiveCLIRunner()) {
        self.runner = runner
    }

    public var cliPath: String? {
        runner.resolvedBinaryPath
    }

    // MARK: - Account & Status

    public func status() async throws -> StatusInfo {
        try await invoke(["status", "--json"], as: StatusInfo.self)
    }

    public func configShow() async throws -> ConfigInfo {
        try await invoke(["config", "show", "--json"], as: ConfigInfo.self)
    }

    public func mailboxes() async throws -> [MailboxInfo] {
        try await invoke(["mailbox", "list", "--json"], as: [MailboxInfo].self)
    }

    /// Redeems a single-use invite link via `cloudmail connect -` (piped on stdin so the invite
    /// secret never appears in process argv).
    public func connect(inviteURL: String, force: Bool = false) async throws -> ConnectResult {
        let trimmed = inviteURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw CloudmailError.cliFailed(CLIErrorBody(code: "usage", kind: "usage", message: "Invite link cannot be empty"))
        }
        var args = ["connect", "-", "--json"]
        if force { args.append("--force") }
        return try await invoke(args, stdin: Data((trimmed + "\n").utf8), as: ConnectResult.self)
    }

    public func setApiURL(_ url: String) async throws {
        _ = try await invokeRaw([
            "config", "set", "--json", "--", "api-url", url.trimmingCharacters(in: .whitespacesAndNewlines)
        ])
    }

    /// Stores the API token in macOS Keychain via `cloudmail config set api-token -` (piped on stdin,
    /// NEVER placed in process argv).
    public func setApiToken(_ token: String) async throws {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw CloudmailError.cliFailed(CLIErrorBody(code: "usage", kind: "usage", message: "API token cannot be empty"))
        }
        let payload = Data((trimmed + "\n").utf8)
        _ = try await invokeRaw(["config", "set", "api-token", "-", "--json"], stdin: payload)
    }

    // MARK: - Folders, Search, Labels

    public func listThreads(folder: String, limit: Int = 50, unreadOnly: Bool = false) async throws -> [ThreadSummary] {
        var args: [String]
        switch folder {
        case "starred":
            args = ["starred", "--limit=\(limit)", "--json"]
        case "inbox", "archive", "sent", "blocked":
            args = [folder, "--limit=\(limit)", "--json"]
            if unreadOnly { args.append("--unread") }
        default:
            args = ["threads", "list", "--folder=\(folder)", "--limit=\(limit)", "--json"]
            if unreadOnly { args.append("--unread") }
        }
        return try await invoke(args, as: [ThreadSummary].self)
    }

    public func listLabelThreads(label: String, limit: Int = 50) async throws -> [ThreadSummary] {
        try await invoke(["label", "threads", "--limit=\(limit)", "--json", "--", label], as: [ThreadSummary].self)
    }

    public func search(query: String, limit: Int = 50) async throws -> [ThreadSummary] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        return try await invoke(["search", "--limit=\(limit)", "--json", "--", trimmed], as: [ThreadSummary].self)
    }

    public func listLabels() async throws -> [MailLabel] {
        try await invoke(["label", "list", "--json"], as: [MailLabel].self)
    }

    public func createLabel(name: String, color: String? = nil) async throws -> MailLabel {
        var args = ["label", "create", "--json"]
        if let color, !color.isEmpty {
            args.append("--color=\(color)")
        }
        args.append(contentsOf: ["--", name])
        return try await invoke(args, as: MailLabel.self)
    }

    public func applyLabel(_ label: String, to threadID: String) async throws {
        _ = try await invokeRaw(["label", "apply", "--json", "--", label, threadID])
    }

    public func removeLabel(_ label: String, from threadID: String) async throws {
        _ = try await invokeRaw(["label", "remove", "--json", "--", label, threadID])
    }

    // MARK: - Screener

    public func listScreener(limit: Int = 50) async throws -> [PendingSender] {
        try await invoke(["screener", "--limit=\(limit)", "--json"], as: [PendingSender].self)
    }

    public func approveSender(_ email: String) async throws {
        _ = try await invokeRaw(["screener", "approve", "--json", "--", email])
    }

    public func blockSender(_ email: String) async throws {
        _ = try await invokeRaw(["screener", "block", "--json", "--", email])
    }

    // MARK: - Threads & Attachments

    public func readThread(id: String, markRead: Bool = true) async throws -> ThreadDetail {
        var args = ["thread", "read", "--html", "--json"]
        if markRead { args.append("--mark-read") }
        args.append(contentsOf: ["--", id])
        return try await invoke(args, as: ThreadDetail.self)
    }

    public func archiveThread(id: String) async throws {
        _ = try await invokeRaw(["thread", "archive", "--json", "--", id])
    }

    public func unarchiveThread(id: String) async throws {
        _ = try await invokeRaw(["thread", "unarchive", "--json", "--", id])
    }

    public func markRead(id: String) async throws {
        _ = try await invokeRaw(["thread", "markread", "--json", "--", id])
    }

    public func markUnread(id: String) async throws {
        _ = try await invokeRaw(["thread", "unread", "--json", "--", id])
    }

    public func starThread(id: String) async throws {
        _ = try await invokeRaw(["thread", "star", "--json", "--", id])
    }

    public func unstarThread(id: String) async throws {
        _ = try await invokeRaw(["thread", "unstar", "--json", "--", id])
    }

    public func deleteThread(id: String) async throws {
        _ = try await invokeRaw(["thread", "delete", "--yes", "--json", "--", id])
    }

    public func saveAttachment(id: String, to destination: URL) async throws {
        _ = try await invokeRaw(["attachment", "save", "--output=\(destination.path)", "--json", "--", id])
    }

    // MARK: - Drafts, Compose, Reply, Forward

    public func listDrafts(limit: Int = 50) async throws -> [DraftSummary] {
        try await invoke(["draft", "list", "--limit=\(limit)", "--json"], as: [DraftSummary].self)
    }

    public func showDraft(id: String) async throws -> MailDraft {
        try await invoke(["draft", "show", "--json", "--", id], as: MailDraft.self)
    }

    public func createDraft(
        from: String?,
        to: [String],
        cc: [String],
        bcc: [String],
        subject: String,
        body: String,
        attachments: [URL] = [],
        replyToThreadID: String? = nil,
        replyAll: Bool = false
    ) async throws -> MailDraft {
        var args = ["draft", "create", "--json"]
        if let from, !from.isEmpty { args.append("--from=\(from)") }
        for addr in to where !addr.isEmpty { args.append("--to=\(addr)") }
        for addr in cc where !addr.isEmpty { args.append("--cc=\(addr)") }
        for addr in bcc where !addr.isEmpty { args.append("--bcc=\(addr)") }
        if !subject.isEmpty { args.append("--subject=\(subject)") }
        if let replyToThreadID, !replyToThreadID.isEmpty {
            args.append("--reply-to=\(replyToThreadID)")
            if replyAll { args.append("--all") }
        }
        for file in attachments {
            args.append("--attach=\(file.path)")
        }
        args.append("--message=-")
        return try await invoke(args, stdin: Data(body.utf8), as: MailDraft.self)
    }

    public func editDraft(
        id: String,
        from: String?,
        to: [String],
        cc: [String],
        bcc: [String],
        subject: String,
        body: String,
        attachments: [URL] = []
    ) async throws -> MailDraft {
        var args = ["draft", "edit", "--json"]
        if let from, !from.isEmpty { args.append("--from=\(from)") }
        if to.isEmpty {
            args.append("--to=")
        } else {
            for addr in to where !addr.isEmpty { args.append("--to=\(addr)") }
        }
        if cc.isEmpty {
            args.append("--cc=")
        } else {
            for addr in cc where !addr.isEmpty { args.append("--cc=\(addr)") }
        }
        if bcc.isEmpty {
            args.append("--bcc=")
        } else {
            for addr in bcc where !addr.isEmpty { args.append("--bcc=\(addr)") }
        }
        args.append("--subject=\(subject)")
        for file in attachments {
            args.append("--attach=\(file.path)")
        }
        args.append("--message=-")
        args.append(contentsOf: ["--", id])
        return try await invoke(args, stdin: Data(body.utf8), as: MailDraft.self)
    }

    public func sendDraft(id: String) async throws -> SendResult {
        try await invoke(["draft", "send", "--json", "--", id], as: SendResult.self)
    }

    public func deleteDraft(id: String) async throws {
        _ = try await invokeRaw(["draft", "delete", "--yes", "--json", "--", id])
    }

    public func compose(
        from: String?,
        to: [String],
        cc: [String],
        bcc: [String],
        subject: String,
        body: String,
        attachments: [URL] = []
    ) async throws -> SendResult {
        var args = ["compose", "--json", "--subject=\(subject)"]
        if let from, !from.isEmpty { args.append("--from=\(from)") }
        for addr in to where !addr.isEmpty { args.append("--to=\(addr)") }
        for addr in cc where !addr.isEmpty { args.append("--cc=\(addr)") }
        for addr in bcc where !addr.isEmpty { args.append("--bcc=\(addr)") }
        for file in attachments {
            args.append("--attach=\(file.path)")
        }
        args.append("--message=-")
        return try await invoke(args, stdin: Data(body.utf8), as: SendResult.self)
    }

    public func reply(
        threadID: String,
        all: Bool,
        from: String?,
        body: String,
        attachments: [URL] = []
    ) async throws -> SendResult {
        var args = ["reply", "--json"]
        if all { args.append("--all") }
        if let from, !from.isEmpty { args.append("--from=\(from)") }
        for file in attachments {
            args.append("--attach=\(file.path)")
        }
        args.append("--message=-")
        args.append(contentsOf: ["--", threadID])
        return try await invoke(args, stdin: Data(body.utf8), as: SendResult.self)
    }

    public func forwardAsDraft(
        threadID: String,
        all: Bool = false,
        to: [String] = [],
        note: String = ""
    ) async throws -> MailDraft {
        var args = ["forward", "--draft", "--json"]
        if all { args.append("--all") }
        for addr in to where !addr.isEmpty { args.append("--to=\(addr)") }
        if !note.isEmpty {
            args.append("--message=-")
            args.append(contentsOf: ["--", threadID])
            return try await invoke(args, stdin: Data(note.utf8), as: MailDraft.self)
        }
        args.append(contentsOf: ["--", threadID])
        return try await invoke(args, as: MailDraft.self)
    }

    // MARK: - Envelope Execution

    private func invoke<T: Decodable>(
        _ arguments: [String],
        stdin: Data? = nil,
        as type: T.Type
    ) async throws -> T {
        let data = try await invokeRaw(arguments, stdin: stdin)
        do {
            return try decoder.decode(CLIEnvelope<T>.self, from: data).data
        } catch {
            throw CloudmailError.decodeFailed("\(error.localizedDescription)")
        }
    }

    private func invokeRaw(_ arguments: [String], stdin: Data? = nil) async throws -> Data {
        let output = try await runner.run(arguments: arguments, stdin: stdin)
        if output.status == 0 {
            return output.stdout
        }
        if let errEnv = try? decoder.decode(CLIErrorEnvelope.self, from: output.stderr) {
            throw CloudmailError.cliFailed(errEnv.error)
        }
        let rawErr = String(data: output.stderr, encoding: .utf8) ?? ""
        throw CloudmailError.processFailed(output.status, rawErr)
    }
}

/// Thread-safe byte buffer that splits streaming JSONL output strictly on `\n` boundaries so
/// frames spanning multiple `FileHandle` reads are reassembled cleanly without drops.
public final class JSONLineBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = Data()

    public init() {}

    /// Appends a raw chunk and returns all complete newline-terminated lines (stripped of `\r\n`).
    public func append(_ chunk: Data) -> [Data] {
        lock.lock()
        defer { lock.unlock() }
        pending.append(chunk)
        var lines: [Data] = []
        let newline: UInt8 = 0x0A
        while let idx = pending.firstIndex(of: newline) {
            var line = Data(pending[..<idx])
            pending.removeSubrange(...idx)
            if line.last == 0x0D {
                line.removeLast()
            }
            if !line.isEmpty {
                lines.append(line)
            }
        }
        return lines
    }

    /// Flushes any trailing non-empty line on EOF.
    public func finish() -> [Data] {
        lock.lock()
        defer { lock.unlock() }
        guard !pending.isEmpty else { return [] }
        var line = pending
        pending.removeAll(keepingCapacity: false)
        if line.last == 0x0D {
            line.removeLast()
        }
        return line.isEmpty ? [] : [line]
    }
}
