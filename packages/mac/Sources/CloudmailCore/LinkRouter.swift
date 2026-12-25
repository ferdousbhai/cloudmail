import Foundation

/// Parsed `mailto:` URL components (RFC 6068).
public struct MailtoPayload: Equatable, Hashable, Sendable {
    public let to: [String]
    public let cc: [String]
    public let bcc: [String]
    public let subject: String
    public let body: String

    public init(
        to: [String] = [],
        cc: [String] = [],
        bcc: [String] = [],
        subject: String = "",
        body: String = ""
    ) {
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.body = body
    }
}

/// Deep links accepted by `Cloudmail.app` (parity with `cloudmail_api::open::Link` + `mailto:`).
public enum CloudmailLink: Equatable, Hashable, Sendable {
    case screener
    case drafts
    case thread(String)
    case draft(String)
    case mailto(MailtoPayload)

    /// Parses `cloudmail:screener`, `cloudmail:drafts`, `cloudmail:thread/<id>`,
    /// `cloudmail:draft/<id>`, and `mailto:...` URLs. Rejects everything else.
    public static func parse(_ raw: String) -> CloudmailLink? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("mailto:") {
            return parseMailto(trimmed).map(CloudmailLink.mailto)
        }
        guard trimmed.lowercased().hasPrefix("cloudmail:") else {
            return nil
        }
        let afterColon = String(trimmed.dropFirst("cloudmail:".count))
        let rest = afterColon.drop(while: { $0 == "/" })
        let cleanEnd = rest.hasSuffix("/") ? String(rest.dropLast()) : String(rest)
        if cleanEnd == "screener" {
            return .screener
        }
        if cleanEnd == "drafts" {
            return .drafts
        }
        guard let slash = rest.firstIndex(of: "/") else {
            return nil
        }
        let kind = String(rest[..<slash])
        let rawId = String(rest[rest.index(after: slash)...])
        guard let id = rawId.removingPercentEncoding,
              !id.isEmpty,
              isPrintableId(id) else {
            return nil
        }
        switch kind {
        case "thread":
            return .thread(id)
        case "draft":
            return .draft(id)
        default:
            return nil
        }
    }

    public static func parse(_ url: URL) -> CloudmailLink? {
        parse(url.absoluteString)
    }

    private static func isPrintableId(_ id: String) -> Bool {
        id.unicodeScalars.allSatisfy { scalar in
            scalar.isASCII && scalar.value > 0x20 && scalar.value < 0x7F && scalar != "%" && scalar != "/"
        }
    }

    private static func parseMailto(_ raw: String) -> MailtoPayload? {
        guard raw.lowercased().hasPrefix("mailto:") else { return nil }
        let remainder = String(raw.dropFirst("mailto:".count))
        let parts = remainder.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathPart = String(parts[0])
        let queryPart = parts.count > 1 ? String(parts[1]) : ""

        var to = splitAddresses(percentDecode(pathPart))
        var cc: [String] = []
        var bcc: [String] = []
        var subject = ""
        var body = ""

        if !queryPart.isEmpty {
            for pair in queryPart.split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                let key = percentDecode(String(kv[0])).lowercased()
                let value = kv.count > 1 ? percentDecode(String(kv[1])) : ""
                switch key {
                case "to":
                    to.append(contentsOf: splitAddresses(value))
                case "cc":
                    cc.append(contentsOf: splitAddresses(value))
                case "bcc":
                    bcc.append(contentsOf: splitAddresses(value))
                case "subject":
                    if subject.isEmpty { subject = value }
                case "body":
                    if body.isEmpty { body = value }
                default:
                    break
                }
            }
        }
        return MailtoPayload(to: to, cc: cc, bcc: bcc, subject: subject, body: body)
    }

    private static func percentDecode(_ value: String) -> String {
        value.removingPercentEncoding ?? value
    }

    private static func splitAddresses(_ raw: String) -> [String] {
        raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }
}
