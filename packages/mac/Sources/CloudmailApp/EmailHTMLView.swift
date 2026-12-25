import AppKit
import CloudmailCore
import SwiftUI
import WebKit

/// Strictly isolated `WKWebView` used ONLY for rendering designed HTML email bodies.
/// JavaScript is disabled, storage is non-persistent, remote images are CSP-blocked unless
/// explicitly allowed by the user, and external links open outside the web view.
struct EmailHTMLView: NSViewRepresentable {
    let rawHTML: String
    let allowRemoteImages: Bool
    let onOpenMailto: (MailtoPayload) -> Void

    @Environment(\.colorScheme) private var colorScheme

    func makeCoordinator() -> Coordinator {
        Coordinator(onOpenMailto: onOpenMailto)
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.setValue(false, forKey: "drawsBackground")
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.onOpenMailto = onOpenMailto
        let isDark = colorScheme == .dark
        let key = RenderKey(rawHTML: rawHTML, allowRemoteImages: allowRemoteImages, isDark: isDark)
        guard context.coordinator.lastRendered != key else { return }
        context.coordinator.lastRendered = key

        let rendered = EmailHTMLRenderer.buildDocument(
            rawHTML: rawHTML,
            allowRemoteImages: allowRemoteImages,
            isDarkAppearance: isDark
        )
        webView.loadHTMLString(rendered.document, baseURL: nil)
    }

    struct RenderKey: Equatable {
        let rawHTML: String
        let allowRemoteImages: Bool
        let isDark: Bool
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastRendered: RenderKey?
        var onOpenMailto: (MailtoPayload) -> Void

        init(onOpenMailto: @escaping (MailtoPayload) -> Void) {
            self.onOpenMailto = onOpenMailto
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.navigationType == .other,
               let url = navigationAction.request.url,
               url.scheme == nil || url.absoluteString == "about:blank" {
                decisionHandler(.allow)
                return
            }

            if navigationAction.navigationType == .linkActivated,
               let url = navigationAction.request.url {
                if let link = CloudmailLink.parse(url), case .mailto(let payload) = link {
                    let callback = onOpenMailto
                    DispatchQueue.main.async {
                        callback(payload)
                    }
                } else if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                    NSWorkspace.shared.open(url)
                }
                decisionHandler(.cancel)
                return
            }

            decisionHandler(.cancel)
        }
    }
}
