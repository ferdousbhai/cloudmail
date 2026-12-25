import Foundation

/// Builds isolated, strictly sandboxed HTML documents for rendering untrusted HTML email bodies
/// inside a JS-disabled `WKWebView`. Remote images stay blocked via CSP until the user explicitly
/// allows them for the current thread.
public enum EmailHTMLRenderer {
    public struct RenderedBody: Equatable, Sendable {
        public let document: String
        public let hasRemoteImages: Bool
    }

    /// Heuristic matching `cloudmail-gtk`'s `is_designed`: treat markup with tables, images,
    /// styles, or rich layout tags as designed HTML; simple `<p>`/`<div>` wrappers render natively.
    public static func isDesignedHTML(_ html: String) -> Bool {
        let lower = html.lowercased()
        let markers = ["<table", "<img", "<style", "style=", "<a ", "<h1", "<h2", "<h3", "<ul", "<ol", "<blockquote", "<hr"]
        return markers.contains(where: { lower.contains($0) })
    }

    /// Detects whether HTML references external `http://` or `https://` image/media resources.
    public static func containsRemoteImages(_ html: String) -> Bool {
        let patterns = [
            #"(?i)\b(?:src|poster|background)\s*=\s*["']?\s*https?://"#,
            #"(?i)\bsrcset\s*=\s*["'][^"']*https?://"#,
            #"(?i)url\(\s*["']?\s*https?://"#
        ]
        let range = NSRange(html.startIndex..., in: html)
        for pattern in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern),
               regex.firstMatch(in: html, range: range) != nil {
                return true
            }
        }
        return false
    }

    /// Strips active/dangerous tags, inline JS event handlers, and `javascript:`/`vbscript:` URLs.
    public static func sanitize(_ rawHTML: String) -> String {
        var html = rawHTML

        // Remove paired dangerous elements completely.
        let pairedDangerous = [
            "script", "iframe", "frame", "frameset", "object", "embed",
            "applet", "noscript", "form", "textarea", "select", "button",
            "svg", "math", "canvas", "audio", "video", "template"
        ]
        for tag in pairedDangerous {
            html = replacing(html, pattern: #"(?is)<\s*\#(tag)\b[^>]*>.*?</\s*\#(tag)\s*>"#, with: "")
            html = replacing(html, pattern: #"(?is)<\s*\#(tag)\b[^>]*/>"#, with: "")
            html = replacing(html, pattern: #"(?is)</?\s*\#(tag)\b[^>]*>"#, with: "")
        }

        // Strip standalone dangerous tags (<meta>, <base>, <link>, <input>).
        for tag in ["meta", "base", "link", "input"] {
            html = replacing(html, pattern: "(?is)<\\s*\(tag)\\b[^>]*>", with: "")
        }

        // Strip inline event handlers: onclick="...", onload='...', onerror=foo.
        html = replacing(html, pattern: #"(?is)\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#, with: "")

        // Neutralize javascript:, vbscript:, and data:text/html schemes in href/src/action attributes.
        html = replacing(
            html,
            pattern: #"(?is)\b(href|src|action|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text/html)\s*:[^"']*\2"#,
            with: #"$1=$2#$2"#
        )
        html = replacing(
            html,
            pattern: #"(?is)\b(href|src|action)\s*=\s*(?:javascript|vbscript)\s*:[^\s>]*"#,
            with: "$1=\"#\""
        )

        return html
    }

    /// Produces a complete isolated HTML5 document with a strict Content-Security-Policy header.
    public static func buildDocument(
        rawHTML: String,
        allowRemoteImages: Bool,
        isDarkAppearance: Bool
    ) -> RenderedBody {
        let hasRemote = containsRemoteImages(rawHTML)
        let sanitized = sanitize(rawHTML)
        let imgPolicy = allowRemoteImages ? "https: data:" : "data:"
        let csp = "default-src 'none'; img-src \(imgPolicy); style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none';"
        let outerBg = isDarkAppearance ? "#1e1e1e" : "#ffffff"
        let cardBorder = isDarkAppearance ? "#3a3a3c" : "#e5e5ea"

        // Designed marketing/transactional emails often assume a white paper canvas.
        // Keeping a crisp white card with paint containment mirrors cloudmail-gtk's `.frame/.paper`.
        let document = """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="\(csp)">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          html, body {
            margin: 0;
            padding: 0;
            background: \(outerBg);
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
            font-size: 14px;
            line-height: 1.5;
            -webkit-font-smoothing: antialiased;
          }
          .cloudmail-paper {
            background: #ffffff;
            color: #1d1d1f;
            border: 1px solid \(cardBorder);
            border-radius: 10px;
            padding: 16px 18px;
            overflow-x: auto;
            contain: paint;
            isolation: isolate;
          }
          .cloudmail-paper img {
            max-width: 100%;
            height: auto;
          }
          .cloudmail-paper a {
            color: #0066cc;
          }
          .cloudmail-paper pre, .cloudmail-paper code {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 12.5px;
          }
        </style>
        </head>
        <body>
          <div class="cloudmail-paper">\(sanitized)</div>
        </body>
        </html>
        """
        return RenderedBody(document: document, hasRemoteImages: hasRemote)
    }

    private static func replacing(_ input: String, pattern: String, with replacement: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return input }
        let range = NSRange(input.startIndex..., in: input)
        return regex.stringByReplacingMatches(in: input, range: range, withTemplate: replacement)
    }
}
