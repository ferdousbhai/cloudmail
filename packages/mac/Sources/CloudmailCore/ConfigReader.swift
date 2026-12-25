import Foundation

/// Parsed non-secret fields from `~/.config/cloudmail/config.toml` (or `$XDG_CONFIG_HOME/cloudmail/config.toml`).
/// Mirrors `crates/cloudmail-api/src/config.rs` so `Cloudmail.app` can read the configured worker
/// URL immediately at launch without blocking on Keychain or network calls.
public struct LocalFileConfig: Equatable, Sendable {
    public let apiUrl: String?
    public let pollSeconds: Int?
    public let localCache: Bool?

    public init(apiUrl: String? = nil, pollSeconds: Int? = nil, localCache: Bool? = nil) {
        self.apiUrl = apiUrl
        self.pollSeconds = pollSeconds
        self.localCache = localCache
    }

    public static func defaultConfigURL(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        if let xdg = environment["XDG_CONFIG_HOME"], !xdg.isEmpty, xdg.hasPrefix("/") {
            return URL(fileURLWithPath: xdg)
                .appendingPathComponent("cloudmail", isDirectory: true)
                .appendingPathComponent("config.toml")
        }
        return homeDirectory
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("cloudmail", isDirectory: true)
            .appendingPathComponent("config.toml")
    }

    public static func load(from url: URL = defaultConfigURL()) -> LocalFileConfig? {
        guard let data = try? Data(contentsOf: url),
              let text = String(data: data, encoding: .utf8) else {
            return nil
        }
        return parse(toml: text)
    }

    public static func parse(toml text: String) -> LocalFileConfig {
        var apiUrl: String?
        var pollSeconds: Int?
        var localCache: Bool?
        var inRoot = true

        let cleaned = text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
        for rawLine in cleaned.split(whereSeparator: \.isNewline) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            if line.hasPrefix("[") {
                inRoot = false
                continue
            }
            guard inRoot, let eq = line.firstIndex(of: "=") else { continue }
            let key = line[..<eq].trimmingCharacters(in: .whitespaces)
            let val = line[line.index(after: eq)...].trimmingCharacters(in: .whitespaces)

            switch key {
            case "api_url":
                apiUrl = parseTOMLString(val)
            case "poll_seconds":
                let bare = val.split(separator: "#", maxSplits: 1).first?
                    .trimmingCharacters(in: .whitespaces)
                    .replacingOccurrences(of: "_", with: "") ?? ""
                pollSeconds = Int(bare)
            case "local_cache":
                let bare = val.split(separator: "#", maxSplits: 1).first?
                    .trimmingCharacters(in: .whitespaces) ?? ""
                if bare == "true" { localCache = true }
                else if bare == "false" { localCache = false }
            default:
                break
            }
        }
        return LocalFileConfig(apiUrl: apiUrl, pollSeconds: pollSeconds, localCache: localCache)
    }

    private static func parseTOMLString(_ raw: String) -> String? {
        if raw.hasPrefix("'") {
            let rest = raw.dropFirst()
            guard let end = rest.firstIndex(of: "'") else { return nil }
            return String(rest[..<end])
        }
        guard raw.hasPrefix("\"") else { return nil }
        var out = ""
        var i = raw.index(after: raw.startIndex)
        while i < raw.endIndex {
            let ch = raw[i]
            if ch == "\"" {
                return out
            }
            if ch == "\\" {
                let next = raw.index(after: i)
                guard next < raw.endIndex else { return nil }
                switch raw[next] {
                case "\"": out.append("\"")
                case "\\": out.append("\\")
                case "n": out.append("\n")
                case "r": out.append("\r")
                case "t": out.append("\t")
                default: out.append(raw[next])
                }
                i = raw.index(after: next)
            } else {
                out.append(ch)
                i = raw.index(after: i)
            }
        }
        return nil
    }
}
