import AppKit
import CloudmailCore
import SwiftUI

struct ComposerSheet: View {
    @ObservedObject var store: AppStore
    let mode: ComposerMode
    @Environment(\.dismiss) private var dismiss

    @State private var fromAddress: String = ""
    @State private var toField: String = ""
    @State private var ccField: String = ""
    @State private var bccField: String = ""
    @State private var subject: String = ""
    @State private var bodyText: String = ""
    @State private var attachments: [URL] = []
    @State private var existingDraftID: String?
    @State private var replyThreadID: String?
    @State private var replyAll: Bool = false
    @State private var isBusy: Bool = false
    @State private var localError: String?

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            fieldsSection
            Divider()
            TextEditor(text: $bodyText)
                .font(.body)
                .padding(10)
                .frame(minHeight: 240)

            if !attachments.isEmpty {
                Divider()
                attachmentsBar
            }

            if let localError {
                Divider()
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    Text(localError)
                        .font(.caption)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
            }

            Divider()
            footerBar
        }
        .frame(minWidth: 620, minHeight: 500)
        .onAppear(perform: populateInitialState)
    }

    private var headerBar: some View {
        HStack {
            Text(windowTitle)
                .font(.headline)
            Spacer()
            Button("Close") {
                dismiss()
            }
            .keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var fieldsSection: some View {
        VStack(spacing: 8) {
            if !store.mailboxes.isEmpty {
                let concrete = store.mailboxes.filter { !$0.isCatchAll }
                let catchAll = store.mailboxes.first(where: \.isCatchAll)
                HStack {
                    Text("From:")
                        .frame(width: 60, alignment: .trailing)
                        .foregroundStyle(.secondary)
                    if let catchAll {
                        let domain = String(catchAll.email.trimmingCharacters(in: .whitespacesAndNewlines).dropFirst(2))
                        TextField("any@\(domain)", text: $fromAddress)
                            .textFieldStyle(.plain)
                        if !concrete.isEmpty {
                            Menu {
                                ForEach(concrete) { mb in
                                    Button(mb.formattedAddress) {
                                        fromAddress = mb.email
                                    }
                                }
                            } label: {
                                Image(systemName: "chevron.down.circle")
                                    .foregroundStyle(.secondary)
                            }
                            .menuStyle(.borderlessButton)
                            .fixedSize()
                        }
                    } else {
                        Picker("", selection: $fromAddress) {
                            ForEach(concrete) { mb in
                                Text(mb.formattedAddress).tag(mb.email)
                            }
                        }
                        .labelsHidden()
                    }
                    Spacer()
                }
            }

            if replyThreadID == nil || existingDraftID != nil {
                fieldRow(label: "To:", text: $toField, placeholder: "recipient@example.com")
                fieldRow(label: "Cc:", text: $ccField, placeholder: "Optional")
                fieldRow(label: "Bcc:", text: $bccField, placeholder: "Optional")
                fieldRow(label: "Subject:", text: $subject, placeholder: "Subject")
            } else {
                HStack {
                    Text("Reply:")
                        .frame(width: 60, alignment: .trailing)
                        .foregroundStyle(.secondary)
                    Text(subject)
                        .font(.callout.weight(.medium))
                    Spacer()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func fieldRow(label: String, text: Binding<String>, placeholder: String) -> some View {
        HStack {
            Text(label)
                .frame(width: 60, alignment: .trailing)
                .foregroundStyle(.secondary)
            TextField(placeholder, text: text)
                .textFieldStyle(.plain)
        }
    }

    private var attachmentsBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments, id: \.self) { url in
                    HStack(spacing: 4) {
                        Image(systemName: "paperclip")
                        Text(url.lastPathComponent)
                            .lineLimit(1)
                        Button {
                            attachments.removeAll { $0 == url }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .font(.caption)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color.secondary.opacity(0.14), in: Capsule())
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    private var footerBar: some View {
        HStack(spacing: 10) {
            Button {
                pickAttachments()
            } label: {
                Label("Attach…", systemImage: "paperclip")
            }
            .disabled(isBusy)

            if let draftID = existingDraftID {
                Button("Discard Draft", role: .destructive) {
                    Task {
                        isBusy = true
                        await store.deleteDraft(id: draftID)
                        isBusy = false
                        dismiss()
                    }
                }
                .disabled(isBusy)
            }

            Spacer()

            Button("Save Draft") {
                Task { await saveDraft() }
            }
            .keyboardShortcut("s", modifiers: .command)
            .disabled(isBusy)

            Button("Send") {
                Task { await sendNow() }
            }
            .keyboardShortcut(.return, modifiers: .command)
            .buttonStyle(.borderedProminent)
            .disabled(isBusy || !canSend)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var windowTitle: String {
        switch mode {
        case .new: return "New Message"
        case .reply(_, let all): return all ? "Reply All" : "Reply"
        case .draft: return "Edit Draft"
        }
    }

    private var canSend: Bool {
        if replyThreadID != nil && existingDraftID == nil {
            return !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return !parseList(toField).isEmpty && !subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func populateInitialState() {
        fromAddress = MailboxInfo.defaultConcrete(in: store.mailboxes)?.email ?? ""
        switch mode {
        case .new(let payload):
            if let payload {
                toField = payload.to.joined(separator: ", ")
                ccField = payload.cc.joined(separator: ", ")
                bccField = payload.bcc.joined(separator: ", ")
                subject = payload.subject
                bodyText = payload.body
            }
        case .reply(let detail, let all):
            replyThreadID = detail.thread.id
            replyAll = all
            subject = detail.thread.displaySubject
            let candidates = [detail.thread.toAddress].compactMap { $0 }
                + (detail.messages.last.map { ($0.to + $0.cc).map(\.email) } ?? [])
            if let matched = candidates.first(where: { MailboxInfo.matches($0, in: store.mailboxes) }) {
                fromAddress = matched
            }
        case .draft(let draft):
            existingDraftID = draft.id
            replyThreadID = draft.threadId
            if !draft.from.isEmpty {
                fromAddress = draft.from
            }
            toField = draft.to.map(\.formatted).joined(separator: ", ")
            ccField = draft.cc.map(\.formatted).joined(separator: ", ")
            bccField = draft.bcc.map(\.formatted).joined(separator: ", ")
            subject = draft.subject
            bodyText = draft.text
        }
    }

    private func pickAttachments() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        if panel.runModal() == .OK {
            for url in panel.urls where !attachments.contains(url) {
                attachments.append(url)
            }
        }
    }

    private var normalizedFrom: String? {
        let trimmed = fromAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func saveDraft() async {
        isBusy = true
        localError = nil
        defer { isBusy = false }

        do {
            if let draftID = existingDraftID {
                _ = try await store.client.editDraft(
                    id: draftID,
                    from: normalizedFrom,
                    to: parseList(toField),
                    cc: parseList(ccField),
                    bcc: parseList(bccField),
                    subject: subject,
                    body: bodyText,
                    attachments: attachments
                )
            } else {
                let created = try await store.client.createDraft(
                    from: normalizedFrom,
                    to: parseList(toField),
                    cc: parseList(ccField),
                    bcc: parseList(bccField),
                    subject: subject,
                    body: bodyText,
                    attachments: attachments,
                    replyToThreadID: replyThreadID,
                    replyAll: replyAll
                )
                existingDraftID = created.id
            }
            store.showToast("Draft saved")
            await store.refreshAll()
            dismiss()
        } catch {
            localError = error.localizedDescription
        }
    }

    private func sendNow() async {
        isBusy = true
        localError = nil
        defer { isBusy = false }

        do {
            if let draftID = existingDraftID {
                _ = try await store.client.editDraft(
                    id: draftID,
                    from: normalizedFrom,
                    to: parseList(toField),
                    cc: parseList(ccField),
                    bcc: parseList(bccField),
                    subject: subject,
                    body: bodyText,
                    attachments: attachments
                )
                _ = try await store.client.sendDraft(id: draftID)
            } else if let tid = replyThreadID {
                _ = try await store.client.reply(
                    threadID: tid,
                    all: replyAll,
                    from: normalizedFrom,
                    body: bodyText,
                    attachments: attachments
                )
            } else {
                _ = try await store.client.compose(
                    from: normalizedFrom,
                    to: parseList(toField),
                    cc: parseList(ccField),
                    bcc: parseList(bccField),
                    subject: subject,
                    body: bodyText,
                    attachments: attachments
                )
            }
            store.showToast("Message sent")
            await store.refreshAll()
            dismiss()
        } catch {
            localError = error.localizedDescription
        }
    }

    private func parseList(_ raw: String) -> [String] {
        raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }
}
