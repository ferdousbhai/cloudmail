import Foundation

// MARK: - CLI Envelope & Errors

public struct CLIEnvelope<T: Decodable>: Decodable {
    public let ok: Bool
    public let data: T
    public let summary: String?
}

public struct CLIErrorEnvelope: Decodable {
    public let ok: Bool
    public let error: CLIErrorBody
}

public struct CLIErrorBody: Decodable, Sendable, Equatable {
    public let code: String
    public let kind: String
    public let message: String
    public let hint: String?

    public init(code: String, kind: String, message: String, hint: String? = nil) {
        self.code = code
        self.kind = kind
        self.message = message
        self.hint = hint
    }
}

public enum CloudmailError: Error, LocalizedError, Sendable, Equatable {
    case cliNotFound(String)
    case cliFailed(CLIErrorBody)
    case processFailed(Int32, String)
    case decodeFailed(String)

    public var errorDescription: String? {
        switch self {
        case .cliNotFound(let msg):
            return msg
        case .cliFailed(let body):
            if let hint = body.hint, !hint.isEmpty {
                return "\(body.message)\n\(hint)"
            }
            return body.message
        case .processFailed(let code, let stderr):
            let trimmed = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "cloudmail exited with status \(code)" : trimmed
        case .decodeFailed(let detail):
            return "Could not decode cloudmail output: \(detail)"
        }
    }

    public var isUnconfigured: Bool {
        if case .cliFailed(let body) = self {
            return body.code == "not_configured" || body.kind == "auth"
        }
        return false
    }
}

// MARK: - Domain Types (mirroring crates/cloudmail-api/src/types.rs)

public struct MailAddress: Codable, Hashable, Sendable {
    public let name: String?
    public let email: String

    public init(name: String? = nil, email: String) {
        self.name = name
        self.email = email
    }

    public var displayName: String {
        if let n = name?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty {
            return n
        }
        return email
    }

    public var formatted: String {
        if let n = name?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty {
            return "\(n) <\(email)>"
        }
        return email
    }
}

public struct MailLabel: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let color: String
    public let threads: Int?
    public let unread: Int?

    public init(id: String, name: String, color: String, threads: Int? = nil, unread: Int? = nil) {
        self.id = id
        self.name = name
        self.color = color
        self.threads = threads
        self.unread = unread
    }
}

public struct ThreadSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let subject: String
    public let folder: String
    public let snippet: String
    public let from: MailAddress?
    public let toAddress: String?
    public let messageCount: Int
    public let unread: Bool
    public let hasAttachments: Bool
    public let lastAt: Int64
    public let starred: Bool
    public let hasDraft: Bool
    public let labels: [MailLabel]

    enum CodingKeys: String, CodingKey {
        case id, subject, folder, snippet, from, unread, starred, labels
        case toAddress = "to_address"
        case messageCount = "message_count"
        case hasAttachments = "has_attachments"
        case lastAt = "last_at"
        case hasDraft = "has_draft"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        folder = try c.decodeIfPresent(String.self, forKey: .folder) ?? "inbox"
        snippet = try c.decodeIfPresent(String.self, forKey: .snippet) ?? ""
        from = try c.decodeIfPresent(MailAddress.self, forKey: .from)
        toAddress = try c.decodeIfPresent(String.self, forKey: .toAddress)
        messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount) ?? 1
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread) ?? false
        hasAttachments = try c.decodeIfPresent(Bool.self, forKey: .hasAttachments) ?? false
        lastAt = try c.decodeIfPresent(Int64.self, forKey: .lastAt) ?? 0
        starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
        hasDraft = try c.decodeIfPresent(Bool.self, forKey: .hasDraft) ?? false
        labels = try c.decodeIfPresent([MailLabel].self, forKey: .labels) ?? []
    }

    public init(
        id: String,
        subject: String,
        folder: String,
        snippet: String = "",
        from: MailAddress? = nil,
        toAddress: String? = nil,
        messageCount: Int = 1,
        unread: Bool = false,
        hasAttachments: Bool = false,
        lastAt: Int64 = 0,
        starred: Bool = false,
        hasDraft: Bool = false,
        labels: [MailLabel] = []
    ) {
        self.id = id
        self.subject = subject
        self.folder = folder
        self.snippet = snippet
        self.from = from
        self.toAddress = toAddress
        self.messageCount = messageCount
        self.unread = unread
        self.hasAttachments = hasAttachments
        self.lastAt = lastAt
        self.starred = starred
        self.hasDraft = hasDraft
        self.labels = labels
    }

    public var displaySubject: String {
        let trimmed = subject.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "(No subject)" : trimmed
    }

    public var displaySender: String {
        from?.displayName ?? "Unknown"
    }

    public var lastDate: Date {
        Date(timeIntervalSince1970: TimeInterval(lastAt) / 1000.0)
    }
}

public struct MessageAttachment: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let filename: String
    public let mimeType: String
    public let size: Int64
    public let inline: Bool

    enum CodingKeys: String, CodingKey {
        case id, filename, size, inline
        case mimeType = "mime_type"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        filename = try c.decodeIfPresent(String.self, forKey: .filename) ?? "attachment"
        mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "application/octet-stream"
        size = try c.decodeIfPresent(Int64.self, forKey: .size) ?? 0
        inline = try c.decodeIfPresent(Bool.self, forKey: .inline) ?? false
    }

    public init(id: String, filename: String, mimeType: String, size: Int64, inline: Bool = false) {
        self.id = id
        self.filename = filename
        self.mimeType = mimeType
        self.size = size
        self.inline = inline
    }
}

public struct MessageAuth: Codable, Hashable, Sendable {
    public let dmarc: String?
    public let spf: String?
    public let dkim: String?
    public let spamScore: Double?
    public let verified: Bool?

    enum CodingKeys: String, CodingKey {
        case dmarc, spf, dkim, verified
        case spamScore = "spam_score"
    }

    public var isUnverified: Bool {
        if let verified {
            return !verified
        }
        if let dmarc = dmarc?.lowercased() {
            return dmarc != "pass" && dmarc != "none"
        }
        return false
    }
}

public struct MailMessage: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let threadId: String
    public let outgoing: Bool
    public let from: MailAddress
    public let to: [MailAddress]
    public let cc: [MailAddress]
    public let replyTo: [MailAddress]
    public let subject: String
    public let date: Int64
    public let text: String?
    public let html: String?
    public let messageId: String?
    public let attachments: [MessageAttachment]
    public let auth: MessageAuth?

    enum CodingKeys: String, CodingKey {
        case id, outgoing, from, to, cc, subject, date, text, html, attachments, auth
        case threadId = "thread_id"
        case replyTo = "reply_to"
        case messageId = "message_id"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? ""
        outgoing = try c.decodeIfPresent(Bool.self, forKey: .outgoing) ?? false
        from = try c.decodeIfPresent(MailAddress.self, forKey: .from) ?? MailAddress(email: "")
        to = try c.decodeIfPresent([MailAddress].self, forKey: .to) ?? []
        cc = try c.decodeIfPresent([MailAddress].self, forKey: .cc) ?? []
        replyTo = try c.decodeIfPresent([MailAddress].self, forKey: .replyTo) ?? []
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        date = try c.decodeIfPresent(Int64.self, forKey: .date) ?? 0
        text = try c.decodeIfPresent(String.self, forKey: .text)
        html = try c.decodeIfPresent(String.self, forKey: .html)
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        attachments = try c.decodeIfPresent([MessageAttachment].self, forKey: .attachments) ?? []
        auth = try c.decodeIfPresent(MessageAuth.self, forKey: .auth)
    }

    public var sentDate: Date {
        Date(timeIntervalSince1970: TimeInterval(date) / 1000.0)
    }

    public var nonInlineAttachments: [MessageAttachment] {
        attachments.filter { !$0.inline }
    }

    public var prefersHTML: Bool {
        guard let html = html?.trimmingCharacters(in: .whitespacesAndNewlines), !html.isEmpty else {
            return false
        }
        if outgoing {
            return false
        }
        let plain = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if plain.isEmpty {
            return true
        }
        return EmailHTMLRenderer.isDesignedHTML(html)
    }
}

public struct MailDraft: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let from: String
    public let to: [MailAddress]
    public let cc: [MailAddress]
    public let bcc: [MailAddress]
    public let subject: String
    public let text: String
    public let threadId: String?
    public let replyToMessageId: String?
    public let attachments: [MessageAttachment]
    public let updatedAt: Int64

    enum CodingKeys: String, CodingKey {
        case id, from, to, cc, bcc, subject, text, attachments
        case threadId = "thread_id"
        case replyToMessageId = "reply_to_message_id"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        from = try c.decodeIfPresent(String.self, forKey: .from) ?? ""
        to = try c.decodeIfPresent([MailAddress].self, forKey: .to) ?? []
        cc = try c.decodeIfPresent([MailAddress].self, forKey: .cc) ?? []
        bcc = try c.decodeIfPresent([MailAddress].self, forKey: .bcc) ?? []
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        replyToMessageId = try c.decodeIfPresent(String.self, forKey: .replyToMessageId)
        attachments = try c.decodeIfPresent([MessageAttachment].self, forKey: .attachments) ?? []
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }
}

public struct DraftSummary: Codable, Identifiable, Hashable, Sendable {
    public let id: String
    public let from: String
    public let to: [MailAddress]
    public let cc: [MailAddress]
    public let bcc: [MailAddress]
    public let subject: String
    public let snippet: String
    public let threadId: String?
    public let attachmentCount: Int
    public let updatedAt: Int64

    enum CodingKeys: String, CodingKey {
        case id, from, to, cc, bcc, subject, snippet
        case threadId = "thread_id"
        case attachmentCount = "attachment_count"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        from = try c.decodeIfPresent(String.self, forKey: .from) ?? ""
        to = try c.decodeIfPresent([MailAddress].self, forKey: .to) ?? []
        cc = try c.decodeIfPresent([MailAddress].self, forKey: .cc) ?? []
        bcc = try c.decodeIfPresent([MailAddress].self, forKey: .bcc) ?? []
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        snippet = try c.decodeIfPresent(String.self, forKey: .snippet) ?? ""
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        attachmentCount = try c.decodeIfPresent(Int.self, forKey: .attachmentCount) ?? 0
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    }

    public var recipientSummary: String {
        let all = to + cc + bcc
        guard let first = all.first else { return "(No recipients)" }
        if all.count == 1 { return first.displayName }
        return "\(first.displayName) +\(all.count - 1)"
    }

    public var updatedDate: Date {
        Date(timeIntervalSince1970: TimeInterval(updatedAt) / 1000.0)
    }
}

public struct ThreadDetail: Codable, Hashable, Sendable {
    public let thread: ThreadSummary
    public let messages: [MailMessage]
    public let drafts: [MailDraft]
    public let replyNotes: String

    enum CodingKeys: String, CodingKey {
        case thread, messages, drafts
        case replyNotes = "reply_notes"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        thread = try c.decode(ThreadSummary.self, forKey: .thread)
        messages = try c.decodeIfPresent([MailMessage].self, forKey: .messages) ?? []
        drafts = try c.decodeIfPresent([MailDraft].self, forKey: .drafts) ?? []
        replyNotes = try c.decodeIfPresent(String.self, forKey: .replyNotes) ?? ""
    }
}

public struct PendingSender: Codable, Identifiable, Hashable, Sendable {
    public var id: String { email }
    public let email: String
    public let name: String?
    public let threadCount: Int
    public let lastThreadId: String?
    public let lastSubject: String?
    public let lastAt: Int64

    enum CodingKeys: String, CodingKey {
        case email, name
        case threadCount = "thread_count"
        case lastThreadId = "last_thread_id"
        case lastSubject = "last_subject"
        case lastAt = "last_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        email = try c.decode(String.self, forKey: .email)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        threadCount = try c.decodeIfPresent(Int.self, forKey: .threadCount) ?? 1
        lastThreadId = try c.decodeIfPresent(String.self, forKey: .lastThreadId)
        lastSubject = try c.decodeIfPresent(String.self, forKey: .lastSubject)
        lastAt = try c.decodeIfPresent(Int64.self, forKey: .lastAt) ?? 0
    }

    public var displayName: String {
        if let n = name?.trimmingCharacters(in: .whitespacesAndNewlines), !n.isEmpty {
            return n
        }
        return email
    }

    public var lastDate: Date {
        Date(timeIntervalSince1970: TimeInterval(lastAt) / 1000.0)
    }
}

public struct MailCounts: Codable, Hashable, Sendable {
    public let screener: Int
    public let inbox: Int
    public let inboxUnread: Int
    public let drafts: Int?

    enum CodingKeys: String, CodingKey {
        case screener, inbox, drafts
        case inboxUnread = "inbox_unread"
    }

    public init(screener: Int = 0, inbox: Int = 0, inboxUnread: Int = 0, drafts: Int? = nil) {
        self.screener = screener
        self.inbox = inbox
        self.inboxUnread = inboxUnread
        self.drafts = drafts
    }
}

public struct MeUser: Codable, Hashable, Sendable {
    public let name: String
    public let role: String
}

public struct StatusInfo: Codable, Hashable, Sendable {
    public let apiUrl: String
    public let configPath: String
    public let healthy: Bool
    public let user: MeUser?
    public let counts: MailCounts
    public let mailboxes: Int
    public let forwardTo: String

    enum CodingKeys: String, CodingKey {
        case healthy, user, counts, mailboxes
        case apiUrl = "api_url"
        case configPath = "config_path"
        case forwardTo = "forward_to"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        apiUrl = try c.decodeIfPresent(String.self, forKey: .apiUrl) ?? ""
        configPath = try c.decodeIfPresent(String.self, forKey: .configPath) ?? ""
        healthy = try c.decodeIfPresent(Bool.self, forKey: .healthy) ?? false
        user = try c.decodeIfPresent(MeUser.self, forKey: .user)
        counts = try c.decodeIfPresent(MailCounts.self, forKey: .counts) ?? MailCounts()
        mailboxes = try c.decodeIfPresent(Int.self, forKey: .mailboxes) ?? 0
        forwardTo = try c.decodeIfPresent(String.self, forKey: .forwardTo) ?? ""
    }
}

public struct MailboxInfo: Codable, Identifiable, Hashable, Sendable {
    public var id: String { email }
    public let email: String
    public let name: String
    public let screen: Bool
    public let position: Int
    public let replyNotes: String

    enum CodingKeys: String, CodingKey {
        case email, name, screen, position
        case replyNotes = "reply_notes"
    }

    public init(email: String, name: String = "", screen: Bool = true, position: Int = 0, replyNotes: String = "") {
        self.email = email
        self.name = name
        self.screen = screen
        self.position = position
        self.replyNotes = replyNotes
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        email = try c.decode(String.self, forKey: .email)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        screen = try c.decodeIfPresent(Bool.self, forKey: .screen) ?? true
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        replyNotes = try c.decodeIfPresent(String.self, forKey: .replyNotes) ?? ""
    }

    public var isCatchAll: Bool {
        let e = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard e.hasPrefix("*@") else { return false }
        let domain = e.dropFirst(2)
        return domain.count >= 3 && domain.contains(".") && !domain.contains("*") && !domain.contains(" ")
            && !domain.hasPrefix(".") && !domain.hasSuffix(".")
    }

    public var formattedAddress: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? email : "\(trimmed) <\(email)>"
    }

    public static func defaultConcrete(in mailboxes: [MailboxInfo]) -> MailboxInfo? {
        mailboxes.first(where: { !$0.isCatchAll })
    }

    public static func matches(_ address: String, in mailboxes: [MailboxInfo]) -> Bool {
        let e = address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let at = e.lastIndex(of: "@"), !e.contains("*"), !e.contains(" "), at != e.startIndex else {
            return false
        }
        let domain = String(e[e.index(after: at)...])
        guard domain.contains(".") else { return false }
        if mailboxes.contains(where: { $0.email.lowercased() == e }) {
            return true
        }
        let wild = "*@\(domain)"
        return mailboxes.contains(where: { $0.email.lowercased() == wild })
    }
}

public struct ConfigInfo: Codable, Hashable, Sendable {
    public let path: String
    public let exists: Bool
    public let apiUrl: String?
    public let apiToken: String?
    public let apiTokenKeptIn: String?
    public let pollSeconds: Int?
    public let localCache: Bool?

    enum CodingKeys: String, CodingKey {
        case path, exists
        case apiUrl = "api_url"
        case apiToken = "api_token"
        case apiTokenKeptIn = "api_token_kept_in"
        case pollSeconds = "poll_seconds"
        case localCache = "local_cache"
    }
}

public struct SendResult: Codable, Hashable, Sendable {
    public let threadId: String?
    public let warning: String?

    enum CodingKeys: String, CodingKey {
        case threadId = "thread_id"
        case warning
    }
}

public struct ConnectResult: Codable, Hashable, Sendable {
    public let apiUrl: String
    public let user: MeUser

    enum CodingKeys: String, CodingKey {
        case apiUrl = "api_url"
        case user
    }
}

public struct BatchResult: Codable, Hashable, Sendable {
    public let done: [String]
}

public struct WatchEvent: Decodable, Sendable {
    public let event: String
    public let thread: ThreadSummary?
    public let id: String?
    public let folder: String?
}
