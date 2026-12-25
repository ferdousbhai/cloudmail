import AppKit
import CloudmailCore
import Foundation
import SwiftUI
import UserNotifications

public enum NavSection: Hashable {
    case screener
    case inbox
    case archive
    case sent
    case drafts
    case starred
    case label(String)

    public var title: String {
        switch self {
        case .screener: return "Screener"
        case .inbox: return "Inbox"
        case .archive: return "Archive"
        case .sent: return "Sent"
        case .drafts: return "Drafts"
        case .starred: return "Starred"
        case .label(let name): return name
        }
    }

    public var folderKey: String? {
        switch self {
        case .inbox: return "inbox"
        case .archive: return "archive"
        case .sent: return "sent"
        case .starred: return "starred"
        case .screener, .drafts, .label: return nil
        }
    }
}

public enum ComposerMode: Identifiable {
    case new(MailtoPayload?)
    case reply(ThreadDetail, all: Bool)
    case draft(MailDraft)

    public var id: String {
        switch self {
        case .new: return "new"
        case .reply(let detail, let all): return "reply-\(detail.thread.id)-\(all)"
        case .draft(let draft): return "draft-\(draft.id)"
        }
    }
}

@MainActor
public final class AppStore: ObservableObject {
    public let client: CloudmailClient

    @Published public var selection: NavSection = .inbox
    @Published public var status: StatusInfo?
    @Published public var config: ConfigInfo?
    @Published public var localConfig: LocalFileConfig?
    @Published public var mailboxes: [MailboxInfo] = []
    @Published public var labels: [MailLabel] = []

    @Published public var threads: [ThreadSummary] = []
    @Published public var screener: [PendingSender] = []
    @Published public var drafts: [DraftSummary] = []

    @Published public var selectedThreadID: String?
    @Published public var selectedThread: ThreadDetail?
    @Published public var selectedScreenerEmail: String?

    @Published public var searchText: String = ""
    @Published public var activeSearchQuery: String = ""

    @Published public var isLoadingList: Bool = false
    @Published public var isLoadingThread: Bool = false
    @Published public var needsSetup: Bool = false
    @Published public var showSetupSheet: Bool = false
    @Published public var showCreateLabelSheet: Bool = false

    @Published public var composer: ComposerMode?
    @Published public var allowRemoteImagesForThreads: Set<String> = []

    @Published public var errorMessage: String?
    @Published public var toastMessage: String?
    public var undoHandler: (() -> Void)?

    private var watchProcess: Process?
    private var toastTask: Task<Void, Never>?
    private var bootstrapped = false

    public init(client: CloudmailClient = CloudmailClient()) {
        self.client = client
        self.localConfig = LocalFileConfig.load()
    }

    public func bootstrapIfNeeded() async {
        guard !bootstrapped else { return }
        bootstrapped = true
        await refreshAll()
        startWatchProcess()
    }

    public func refreshAll() async {
        isLoadingList = true
        errorMessage = nil
        localConfig = LocalFileConfig.load()

        do {
            let st = try await client.status()
            status = st
            needsSetup = !st.healthy
            async let mbTask = client.mailboxes()
            async let lblTask = client.listLabels()
            mailboxes = (try? await mbTask) ?? []
            labels = (try? await lblTask) ?? []
            config = try? await client.configShow()
            await loadCurrentSection()
        } catch let err as CloudmailError {
            if err.isUnconfigured {
                needsSetup = true
                status = nil
                threads = []
                screener = []
                drafts = []
            } else {
                errorMessage = err.localizedDescription
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoadingList = false
    }

    public func loadCurrentSection() async {
        guard !needsSetup else { return }
        isLoadingList = true
        errorMessage = nil
        defer { isLoadingList = false }

        do {
            if !activeSearchQuery.isEmpty {
                threads = try await client.search(query: activeSearchQuery)
                return
            }

            switch selection {
            case .screener:
                screener = try await client.listScreener()
                if let first = screener.first,
                   selectedScreenerEmail == nil || !screener.contains(where: { $0.email == selectedScreenerEmail }) {
                    selectedScreenerEmail = first.email
                    if let tid = first.lastThreadId {
                        await openThread(id: tid, markRead: false)
                    } else {
                        selectedThread = nil
                    }
                } else if screener.isEmpty {
                    selectedScreenerEmail = nil
                    selectedThread = nil
                }
            case .drafts:
                drafts = try await client.listDrafts()
            case .label(let name):
                threads = try await client.listLabelThreads(label: name)
            case .inbox, .archive, .sent, .starred:
                if let key = selection.folderKey {
                    threads = try await client.listThreads(folder: key)
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func selectSection(_ section: NavSection) async {
        activeSearchQuery = ""
        searchText = ""
        selection = section
        selectedThreadID = nil
        selectedThread = nil
        await loadCurrentSection()
    }

    public func submitSearch() async {
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        activeSearchQuery = trimmed
        selectedThreadID = nil
        selectedThread = nil
        await loadCurrentSection()
    }

    public func clearSearch() async {
        searchText = ""
        if !activeSearchQuery.isEmpty {
            activeSearchQuery = ""
            await loadCurrentSection()
        }
    }

    public func openThread(id: String, markRead: Bool = true) async {
        selectedThreadID = id
        isLoadingThread = true
        errorMessage = nil
        defer { isLoadingThread = false }

        do {
            let detail = try await client.readThread(id: id, markRead: markRead)
            selectedThread = detail
            if markRead, let idx = threads.firstIndex(where: { $0.id == id }), threads[idx].unread {
                let t = threads[idx]
                threads[idx] = ThreadSummary(
                    id: t.id,
                    subject: t.subject,
                    folder: t.folder,
                    snippet: t.snippet,
                    from: t.from,
                    toAddress: t.toAddress,
                    messageCount: t.messageCount,
                    unread: false,
                    hasAttachments: t.hasAttachments,
                    lastAt: t.lastAt,
                    starred: t.starred,
                    hasDraft: t.hasDraft,
                    labels: t.labels
                )
                await refreshStatusCounts()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func openDraft(id: String) async {
        errorMessage = nil
        do {
            let draft = try await client.showDraft(id: id)
            composer = .draft(draft)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Thread & Screener Actions

    public func archive(threadID: String) async {
        do {
            try await client.archiveThread(id: threadID)
            removeFromVisibleList(threadID: threadID)
            showToast("Archived", undo: { [weak self] in
                Task { await self?.unarchive(threadID: threadID) }
            })
            await refreshStatusCounts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func unarchive(threadID: String) async {
        do {
            try await client.unarchiveThread(id: threadID)
            showToast("Moved to Inbox")
            await loadCurrentSection()
            await refreshStatusCounts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func toggleUnread(thread: ThreadSummary) async {
        do {
            if thread.unread {
                try await client.markRead(id: thread.id)
                showToast("Marked as read")
            } else {
                try await client.markUnread(id: thread.id)
                showToast("Marked as unread")
            }
            await loadCurrentSection()
            if selectedThreadID == thread.id {
                await openThread(id: thread.id, markRead: false)
            }
            await refreshStatusCounts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func toggleStar(thread: ThreadSummary) async {
        do {
            if thread.starred {
                try await client.unstarThread(id: thread.id)
            } else {
                try await client.starThread(id: thread.id)
            }
            await loadCurrentSection()
            if selectedThreadID == thread.id {
                await openThread(id: thread.id, markRead: false)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func toggleLabel(_ label: MailLabel, on detail: ThreadDetail) async {
        let hasLabel = detail.thread.labels.contains(where: { $0.id == label.id })
        do {
            if hasLabel {
                try await client.removeLabel(label.name, from: detail.thread.id)
            } else {
                try await client.applyLabel(label.name, to: detail.thread.id)
            }
            await openThread(id: detail.thread.id, markRead: false)
            await loadCurrentSection()
            labels = (try? await client.listLabels()) ?? labels
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func createLabel(name: String, color: String?) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            _ = try await client.createLabel(name: trimmed, color: color)
            labels = (try? await client.listLabels()) ?? labels
            showToast("Created label \(trimmed)")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func delete(threadID: String) async {
        do {
            try await client.deleteThread(id: threadID)
            removeFromVisibleList(threadID: threadID)
            showToast("Deleted conversation")
            await refreshStatusCounts()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func approve(senderEmail: String) async {
        do {
            try await client.approveSender(senderEmail)
            screener.removeAll { $0.email == senderEmail }
            if selectedScreenerEmail == senderEmail {
                selectedScreenerEmail = screener.first?.email
                selectedThread = nil
            }
            showToast("Approved \(senderEmail)", undo: { [weak self] in
                Task { await self?.block(senderEmail: senderEmail) }
            })
            await refreshStatusCounts()
            if selection == .screener {
                await loadCurrentSection()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func block(senderEmail: String) async {
        do {
            try await client.blockSender(senderEmail)
            screener.removeAll { $0.email == senderEmail }
            if selectedScreenerEmail == senderEmail {
                selectedScreenerEmail = screener.first?.email
                selectedThread = nil
            }
            showToast("Blocked \(senderEmail)", undo: { [weak self] in
                Task { await self?.approve(senderEmail: senderEmail) }
            })
            await refreshStatusCounts()
            if selection == .screener {
                await loadCurrentSection()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func startForward(detail: ThreadDetail, all: Bool) async {
        do {
            let draft = try await client.forwardAsDraft(threadID: detail.thread.id, all: all)
            composer = .draft(draft)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func deleteDraft(id: String) async {
        do {
            try await client.deleteDraft(id: id)
            drafts.removeAll { $0.id == id }
            if let tid = selectedThread?.thread.id {
                await openThread(id: tid, markRead: false)
            }
            await refreshStatusCounts()
            showToast("Discarded draft")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func saveAttachment(_ attachment: MessageAttachment) async {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = attachment.filename
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        do {
            try await client.saveAttachment(id: attachment.id, to: dest)
            showToast("Saved \(attachment.filename)")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Deep Links (cloudmail: & mailto:)

    public func handleIncomingURL(_ url: URL) {
        guard let link = CloudmailLink.parse(url) else { return }
        Task {
            switch link {
            case .screener:
                await selectSection(.screener)
            case .drafts:
                await selectSection(.drafts)
            case .thread(let id):
                await openThread(id: id, markRead: true)
            case .draft(let id):
                await openDraft(id: id)
            case .mailto(let payload):
                composer = .new(payload)
            }
        }
    }

    // MARK: - Helpers

    public func showToast(_ text: String, undo: (() -> Void)? = nil) {
        toastTask?.cancel()
        toastMessage = text
        undoHandler = undo
        toastTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
            self?.undoHandler = nil
        }
    }

    private func removeFromVisibleList(threadID: String) {
        threads.removeAll { $0.id == threadID }
        if selectedThreadID == threadID {
            selectedThreadID = nil
            selectedThread = nil
        }
    }

    private func refreshStatusCounts() async {
        if let st = try? await client.status() {
            status = st
        }
    }

    // MARK: - Live Push Watcher (`cloudmail watch`)

    public func startWatchProcess() {
        stopWatchProcess()
        guard let binary = client.cliPath else { return }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: binary)
        proc.arguments = ["watch", "--folder=all", "--json"]
        let outPipe = Pipe()
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice

        let lineBuffer = JSONLineBuffer()
        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            let lines: [Data]
            if data.isEmpty {
                handle.readabilityHandler = nil
                lines = lineBuffer.finish()
            } else {
                lines = lineBuffer.append(data)
            }
            for lineData in lines {
                guard let ev = try? JSONDecoder().decode(WatchEvent.self, from: lineData) else { continue }
                Task { @MainActor [weak self] in
                    await self?.handleWatchEvent(ev)
                }
            }
        }

        do {
            try proc.run()
            watchProcess = proc
        } catch {
            watchProcess = nil
        }
    }

    public func stopWatchProcess() {
        if let proc = watchProcess {
            if let pipe = proc.standardOutput as? Pipe {
                pipe.fileHandleForReading.readabilityHandler = nil
            }
            if proc.isRunning {
                proc.terminate()
            }
            watchProcess = nil
        }
    }

    private func handleWatchEvent(_ event: WatchEvent) async {
        await refreshStatusCounts()
        await loadCurrentSection()
        if event.event == "thread", let thread = event.thread, thread.unread {
            postNotification(for: thread)
        }
    }

    private func postNotification(for thread: ThreadSummary) {
        // Only post macOS notifications when launched as a proper .app bundle.
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = thread.displaySender
            content.subtitle = thread.displaySubject
            content.body = thread.snippet
            content.sound = .default
            let request = UNNotificationRequest(
                identifier: "cloudmail-\(thread.id)-\(thread.lastAt)",
                content: content,
                trigger: nil
            )
            center.add(request)
        }
    }
}
