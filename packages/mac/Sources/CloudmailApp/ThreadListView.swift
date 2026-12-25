import CloudmailCore
import SwiftUI

struct ThreadListView: View {
    @ObservedObject var store: AppStore
    let title: String

    private var selectionBinding: Binding<String?> {
        Binding(
            get: { store.selectedThreadID },
            set: { newID in
                guard let newID else { return }
                Task { await store.openThread(id: newID, markRead: true) }
            }
        )
    }

    var body: some View {
        Group {
            if store.isLoadingList && store.threads.isEmpty {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.threads.isEmpty {
                ContentUnavailableView(
                    store.activeSearchQuery.isEmpty ? "No Messages" : "No Matching Messages",
                    systemImage: store.activeSearchQuery.isEmpty ? "tray" : "magnifyingglass",
                    description: Text(
                        store.activeSearchQuery.isEmpty
                            ? "\(title) is empty."
                            : "No conversations matched \"\(store.activeSearchQuery)\"."
                    )
                )
            } else {
                List(store.threads, selection: selectionBinding) { thread in
                    ThreadRowView(thread: thread, onToggleStar: {
                        Task { await store.toggleStar(thread: thread) }
                    })
                    .tag(thread.id)
                    .contextMenu {
                        if thread.folder == "archive" {
                            Button("Move to Inbox") {
                                Task { await store.unarchive(threadID: thread.id) }
                            }
                        } else {
                            Button("Archive") {
                                Task { await store.archive(threadID: thread.id) }
                            }
                        }
                        Button(thread.unread ? "Mark as Read" : "Mark as Unread") {
                            Task { await store.toggleUnread(thread: thread) }
                        }
                        Button(thread.starred ? "Remove Star" : "Add Star") {
                            Task { await store.toggleStar(thread: thread) }
                        }
                        Divider()
                        Button("Delete", role: .destructive) {
                            Task { await store.delete(threadID: thread.id) }
                        }
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button(role: .destructive) {
                            Task { await store.delete(threadID: thread.id) }
                        } label: {
                            Label("Delete", systemImage: "trash")
                        }

                        if thread.folder == "archive" {
                            Button {
                                Task { await store.unarchive(threadID: thread.id) }
                            } label: {
                                Label("Inbox", systemImage: "tray")
                            }
                            .tint(.blue)
                        } else {
                            Button {
                                Task { await store.archive(threadID: thread.id) }
                            } label: {
                                Label("Archive", systemImage: "archivebox")
                            }
                            .tint(.indigo)
                        }
                    }
                }
                .listStyle(.inset)
            }
        }
        .navigationTitle(title)
    }
}

private struct ThreadRowView: View {
    let thread: ThreadSummary
    let onToggleStar: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Circle()
                .fill(thread.unread ? Color.accentColor : Color.clear)
                .frame(width: 8, height: 8)
                .padding(.top, 5)

            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(thread.displaySender)
                        .font(.subheadline.weight(thread.unread ? .semibold : .regular))
                        .lineLimit(1)

                    if thread.messageCount > 1 {
                        Text("\(thread.messageCount)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 4)

                    if thread.hasAttachments {
                        Image(systemName: "paperclip")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }

                    Text(Self.compactDate(thread.lastDate))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                HStack(spacing: 6) {
                    Text(thread.displaySubject)
                        .font(.callout.weight(thread.unread ? .medium : .regular))
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if thread.hasDraft {
                        Text("Draft")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.orange.opacity(0.18), in: Capsule())
                            .foregroundStyle(.orange)
                    }

                    Button(action: onToggleStar) {
                        Image(systemName: thread.starred ? "star.fill" : "star")
                            .font(.caption)
                            .foregroundStyle(thread.starred ? Color.yellow : Color.secondary.opacity(0.4))
                    }
                    .buttonStyle(.plain)
                }

                if !thread.snippet.isEmpty {
                    Text(thread.snippet)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }

                if !thread.labels.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(thread.labels.prefix(3)) { label in
                            HStack(spacing: 3) {
                                Circle()
                                    .fill(Color(hex: label.color))
                                    .frame(width: 6, height: 6)
                                Text(label.name)
                                    .font(.caption2)
                            }
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.secondary.opacity(0.12), in: Capsule())
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
        .padding(.vertical, 4)
    }

    private static func compactDate(_ date: Date) -> String {
        if Calendar.current.isDateInToday(date) {
            return date.formatted(date: .omitted, time: .shortened)
        }
        if Calendar.current.isDate(date, equalTo: Date(), toGranularity: .year) {
            return date.formatted(.dateTime.month(.abbreviated).day())
        }
        return date.formatted(date: .numeric, time: .omitted)
    }
}

struct ScreenerListView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        Group {
            if store.isLoadingList && store.screener.isEmpty {
                ProgressView("Checking Screener…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.screener.isEmpty {
                ContentUnavailableView(
                    "Screener Clear",
                    systemImage: "checkmark.shield",
                    description: Text("No new senders are waiting for approval.")
                )
            } else {
                List(store.screener, selection: Binding(
                    get: { store.selectedScreenerEmail },
                    set: { email in
                        store.selectedScreenerEmail = email
                        if let sender = store.screener.first(where: { $0.email == email }),
                           let tid = sender.lastThreadId {
                            Task { await store.openThread(id: tid, markRead: false) }
                        }
                    }
                )) { sender in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(sender.displayName)
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                Text(sender.email)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Text("\(sender.threadCount)")
                                .font(.caption2.monospacedDigit())
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.secondary.opacity(0.15), in: Capsule())
                        }

                        if let subject = sender.lastSubject, !subject.isEmpty {
                            Text(subject)
                                .font(.callout)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }

                        HStack(spacing: 8) {
                            Button {
                                Task { await store.approve(senderEmail: sender.email) }
                            } label: {
                                Label("Yes", systemImage: "checkmark")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.green)
                            .controlSize(.small)

                            Button {
                                Task { await store.block(senderEmail: sender.email) }
                            } label: {
                                Label("No", systemImage: "xmark")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .tint(.red)
                            .controlSize(.small)
                        }
                        .padding(.top, 2)
                    }
                    .padding(.vertical, 6)
                    .tag(sender.email)
                }
                .listStyle(.inset)
            }
        }
        .navigationTitle("Screener")
    }
}

struct DraftsListView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        Group {
            if store.isLoadingList && store.drafts.isEmpty {
                ProgressView("Loading Drafts…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.drafts.isEmpty {
                ContentUnavailableView(
                    "No Drafts",
                    systemImage: "doc.text",
                    description: Text("Saved drafts appear here and sync with your Worker.")
                )
            } else {
                List(store.drafts) { draft in
                    Button {
                        Task { await store.openDraft(id: draft.id) }
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(draft.recipientSummary)
                                    .font(.subheadline.weight(.medium))
                                    .lineLimit(1)
                                Spacer()
                                if draft.attachmentCount > 0 {
                                    Image(systemName: "paperclip")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Text(draft.updatedDate.formatted(date: .abbreviated, time: .shortened))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Text(draft.subject.isEmpty ? "(No subject)" : draft.subject)
                                .font(.callout)
                                .lineLimit(1)
                            if !draft.snippet.isEmpty {
                                Text(draft.snippet)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        Button("Open Draft") {
                            Task { await store.openDraft(id: draft.id) }
                        }
                        Divider()
                        Button("Discard Draft", role: .destructive) {
                            Task { await store.deleteDraft(id: draft.id) }
                        }
                    }
                }
                .listStyle(.inset)
            }
        }
        .navigationTitle("Drafts")
    }
}
