import CloudmailCore
import SwiftUI

struct ThreadDetailView: View {
    @ObservedObject var store: AppStore
    let detail: ThreadDetail
    @State private var confirmDelete = false

    private var remoteImagesAllowed: Bool {
        store.allowRemoteImagesForThreads.contains(detail.thread.id)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                headerSection

                if detail.thread.folder == "screener", let sender = detail.thread.from {
                    screenerBanner(sender: sender)
                }

                if !detail.drafts.isEmpty {
                    pendingDraftsSection
                }

                ForEach(Array(detail.messages.enumerated()), id: \.element.id) { index, message in
                    MessageCardView(
                        message: message,
                        initiallyExpanded: index == detail.messages.count - 1,
                        allowRemoteImages: remoteImagesAllowed,
                        onAllowRemoteImages: {
                            store.allowRemoteImagesForThreads.insert(detail.thread.id)
                        },
                        onSaveAttachment: { attachment in
                            Task { await store.saveAttachment(attachment) }
                        },
                        onOpenMailto: { payload in
                            store.composer = .new(payload)
                        }
                    )
                }
            }
            .padding(20)
        }
        .background(Color(nsColor: .textBackgroundColor))
        .toolbar {
            ToolbarItemGroup(placement: .automatic) {
                Button {
                    store.composer = .reply(detail, all: false)
                } label: {
                    Label("Reply", systemImage: "arrowshape.turn.up.left")
                }
                .help("Reply")

                Button {
                    store.composer = .reply(detail, all: true)
                } label: {
                    Label("Reply All", systemImage: "arrowshape.turn.up.left.2")
                }
                .help("Reply All")

                Button {
                    Task { await store.startForward(detail: detail, all: false) }
                } label: {
                    Label("Forward", systemImage: "arrowshape.turn.up.right")
                }
                .help("Forward")

                Divider()

                Button {
                    Task { await store.toggleStar(thread: detail.thread) }
                } label: {
                    Label(
                        detail.thread.starred ? "Unstar" : "Star",
                        systemImage: detail.thread.starred ? "star.fill" : "star"
                    )
                }
                .help(detail.thread.starred ? "Remove Star" : "Star")

                Menu {
                    if store.labels.isEmpty {
                        Text("No labels yet")
                    } else {
                        ForEach(store.labels) { label in
                            let applied = detail.thread.labels.contains(where: { $0.id == label.id })
                            Button {
                                Task { await store.toggleLabel(label, on: detail) }
                            } label: {
                                Label(label.name, systemImage: applied ? "checkmark" : "tag")
                            }
                        }
                    }
                    Divider()
                    Button("New Label…") {
                        store.showCreateLabelSheet = true
                    }
                } label: {
                    Label("Labels", systemImage: "tag")
                }
                .help("Labels")

                if detail.thread.folder == "archive" {
                    Button {
                        Task { await store.unarchive(threadID: detail.thread.id) }
                    } label: {
                        Label("Move to Inbox", systemImage: "tray")
                    }
                    .help("Move to Inbox")
                } else {
                    Button {
                        Task { await store.archive(threadID: detail.thread.id) }
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    .help("Archive (⌘E)")
                }

                Button {
                    Task { await store.toggleUnread(thread: detail.thread) }
                } label: {
                    Label(
                        detail.thread.unread ? "Mark Read" : "Mark Unread",
                        systemImage: detail.thread.unread ? "envelope.open" : "envelope.badge"
                    )
                }
                .help(detail.thread.unread ? "Mark Read" : "Mark Unread")

                Button(role: .destructive) {
                    confirmDelete = true
                } label: {
                    Label("Delete", systemImage: "trash")
                }
                .help("Delete permanently")
            }
        }
        .confirmationDialog(
            "Delete this conversation permanently?",
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                Task { await store.delete(threadID: detail.thread.id) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("All messages and attachments in this thread will be removed from your Worker.")
        }
    }

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(detail.thread.displaySubject)
                    .font(.title2.bold())
                    .textSelection(.enabled)
                if detail.thread.starred {
                    Image(systemName: "star.fill")
                        .foregroundStyle(.yellow)
                }
            }

            if !detail.thread.labels.isEmpty {
                HStack(spacing: 6) {
                    ForEach(detail.thread.labels) { label in
                        HStack(spacing: 4) {
                            Circle()
                                .fill(Color(hex: label.color))
                                .frame(width: 7, height: 7)
                            Text(label.name)
                                .font(.caption)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.secondary.opacity(0.14), in: Capsule())
                    }
                }
            }
        }
    }

    private func screenerBanner(sender: MailAddress) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "person.crop.circle.badge.questionmark")
                .font(.title3)
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("First time hearing from \(sender.displayName)")
                    .font(.subheadline.weight(.semibold))
                Text("Let \(sender.email) into your Inbox?")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("Yes, Approve") {
                Task { await store.approve(senderEmail: sender.email) }
            }
            .buttonStyle(.borderedProminent)
            .tint(.green)

            Button("No, Block") {
                Task { await store.block(senderEmail: sender.email) }
            }
            .buttonStyle(.bordered)
            .tint(.red)
        }
        .padding(12)
        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.orange.opacity(0.3))
        )
    }

    private var pendingDraftsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(detail.drafts) { draft in
                HStack {
                    Label("Draft reply waiting", systemImage: "doc.text")
                        .font(.callout.weight(.medium))
                    Spacer()
                    Button("Edit Draft") {
                        store.composer = .draft(draft)
                    }
                    .buttonStyle(.bordered)
                    Button("Discard", role: .destructive) {
                        Task { await store.deleteDraft(id: draft.id) }
                    }
                    .buttonStyle(.borderless)
                }
                .padding(10)
                .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }
}

private struct MessageCardView: View {
    let message: MailMessage
    let allowRemoteImages: Bool
    let onAllowRemoteImages: () -> Void
    let onSaveAttachment: (MessageAttachment) -> Void
    let onOpenMailto: (MailtoPayload) -> Void

    @State private var expanded: Bool

    init(
        message: MailMessage,
        initiallyExpanded: Bool,
        allowRemoteImages: Bool,
        onAllowRemoteImages: @escaping () -> Void,
        onSaveAttachment: @escaping (MessageAttachment) -> Void,
        onOpenMailto: @escaping (MailtoPayload) -> Void
    ) {
        self.message = message
        self.allowRemoteImages = allowRemoteImages
        self.onAllowRemoteImages = onAllowRemoteImages
        self.onSaveAttachment = onSaveAttachment
        self.onOpenMailto = onOpenMailto
        _expanded = State(initialValue: initiallyExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    expanded.toggle()
                }
            } label: {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(message.from.displayName)
                                .font(.headline)
                            Text(message.from.email)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            if message.auth?.isUnverified == true {
                                Label("Unverified sender", systemImage: "exclamationmark.shield")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Color.red.opacity(0.15), in: Capsule())
                                    .foregroundStyle(.red)
                            }
                        }
                        if !message.to.isEmpty {
                            Text("To: \(message.to.map(\.formatted).joined(separator: ", "))")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(expanded ? 3 : 1)
                        }
                        if expanded && !message.cc.isEmpty {
                            Text("Cc: \(message.cc.map(\.formatted).joined(separator: ", "))")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                    }
                    Spacer()
                    Text(message.sentDate.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                Divider()

                if message.prefersHTML, let rawHTML = message.html {
                    if !allowRemoteImages && EmailHTMLRenderer.containsRemoteImages(rawHTML) {
                        HStack {
                            Label("Remote images are blocked to protect your privacy.", systemImage: "eye.slash")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("Load Images", action: onAllowRemoteImages)
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                        .padding(8)
                        .background(Color.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
                    }

                    EmailHTMLView(
                        rawHTML: rawHTML,
                        allowRemoteImages: allowRemoteImages,
                        onOpenMailto: onOpenMailto
                    )
                    .frame(minHeight: 420)
                } else {
                    Text(plainBody)
                        .font(.body)
                        .lineSpacing(4)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                if !message.nonInlineAttachments.isEmpty {
                    Divider()
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Attachments")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        FlowAttachmentsRow(
                            attachments: message.nonInlineAttachments,
                            onSave: onSaveAttachment
                        )
                    }
                }
            }
        }
        .padding(14)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.secondary.opacity(0.2))
        )
    }

    private var plainBody: String {
        if let text = message.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            return message.text ?? text
        }
        if let html = message.html {
            return html.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
        }
        return "(Empty message)"
    }
}

private struct FlowAttachmentsRow: View {
    let attachments: [MessageAttachment]
    let onSave: (MessageAttachment) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { file in
                    Button {
                        onSave(file)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.down.doc")
                            Text(file.filename)
                                .lineLimit(1)
                            Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                                .foregroundStyle(.secondary)
                        }
                        .font(.caption)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}
