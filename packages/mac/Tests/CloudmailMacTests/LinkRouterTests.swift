import CloudmailCore
import Foundation
import XCTest

final class LinkRouterTests: XCTestCase {
    func testParsesCloudmailDeepLinks() {
        XCTAssertEqual(CloudmailLink.parse("cloudmail:screener"), .screener)
        XCTAssertEqual(CloudmailLink.parse("cloudmail:///screener/"), .screener)
        XCTAssertEqual(CloudmailLink.parse("cloudmail:drafts"), .drafts)
        XCTAssertEqual(CloudmailLink.parse("cloudmail:///drafts"), .drafts)
        XCTAssertEqual(CloudmailLink.parse("cloudmail:thread/t_4f0c2a9b"), .thread("t_4f0c2a9b"))
        XCTAssertEqual(CloudmailLink.parse("cloudmail:///thread/t_1"), .thread("t_1"))
        XCTAssertEqual(CloudmailLink.parse("cloudmail:draft/d_9a8b7c"), .draft("d_9a8b7c"))
        XCTAssertEqual(CloudmailLink.parse("cloudmail:thread/t%5Fabc"), .thread("t_abc"))
    }

    func testRejectsUnknownOrMalformedCloudmailLinks() {
        for invalid in [
            "",
            "inbox",
            "cloudmail:",
            "cloudmail:inbox",
            "cloudmail:thread/",
            "cloudmail:thread/a b",
            "cloudmail:message/m_1",
            "https://example.com/",
            "file:///etc/passwd",
        ] {
            XCTAssertNil(CloudmailLink.parse(invalid), "Expected nil for \(invalid)")
        }
    }

    func testParsesMailtoLinksWithHeaders() {
        let link = CloudmailLink.parse(
            "mailto:alice@example.com,bob@example.com?cc=ops@example.com&bcc=audit@example.com&subject=Lake%20Photos&body=Hi%20there%0Aline%20two"
        )
        XCTAssertEqual(
            link,
            .mailto(MailtoPayload(
                to: ["alice@example.com", "bob@example.com"],
                cc: ["ops@example.com"],
                bcc: ["audit@example.com"],
                subject: "Lake Photos",
                body: "Hi there\nline two"
            ))
        )
    }

    func testParsesBareMailto() {
        let link = CloudmailLink.parse("mailto:sam@example.org")
        XCTAssertEqual(link, .mailto(MailtoPayload(to: ["sam@example.org"])))
    }
}
