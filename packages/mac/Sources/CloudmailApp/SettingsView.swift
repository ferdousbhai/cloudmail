import CloudmailCore
import SwiftUI

struct SettingsView: View {
    @ObservedObject var store: AppStore

    @State private var inviteURL: String = ""
    @State private var forceConnect: Bool = false
    @State private var manualURL: String = ""
    @State private var manualToken: String = ""
    @State private var isWorking: Bool = false
    @State private var feedback: String?
    @State private var isError: Bool = false

    var body: some View {
        Form {
            Section("Account Status") {
                LabeledContent("Status") {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(store.status?.healthy == true ? Color.green : Color.orange)
                            .frame(width: 8, height: 8)
                        Text(store.status?.healthy == true ? "Connected" : "Not configured")
                    }
                }
                if let user = store.status?.user {
                    LabeledContent("User", value: "\(user.name) (\(user.role))")
                }
                if let url = store.status?.apiUrl ?? store.localConfig?.apiUrl, !url.isEmpty {
                    LabeledContent("Worker URL", value: url)
                }
                if !store.mailboxes.isEmpty {
                    LabeledContent("Mailboxes", value: store.mailboxes.map(\.email).joined(separator: ", "))
                }
                LabeledContent("Token storage", value: "macOS Keychain (Security.framework)")
                LabeledContent("CLI helper", value: store.client.cliPath ?? "Not found")
            }

            Section("Connect with Invite Link") {
                TextField("https://cloudmail.<name>.workers.dev/invite/inv_…", text: $inviteURL)
                Toggle("Replace existing connection (--force)", isOn: $forceConnect)
                HStack {
                    Button("Connect") {
                        Task { await connectInvite() }
                    }
                    .disabled(isWorking || inviteURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Spacer()
                }
            }

            Section("Manual Worker Configuration") {
                TextField("Worker URL (https://…)", text: $manualURL)
                SecureField("API Token (stored in macOS Keychain via stdin)", text: $manualToken)
                HStack {
                    Button("Save Configuration") {
                        Task { await saveManualConfig() }
                    }
                    .disabled(isWorking || manualURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Spacer()

                    Button("Refresh Status") {
                        Task { await store.refreshAll() }
                    }
                    .disabled(isWorking)
                }
            }

            if let feedback {
                Section {
                    Label(feedback, systemImage: isError ? "exclamationmark.triangle" : "checkmark.circle")
                        .foregroundStyle(isError ? .red : .green)
                }
            }
        }
        .formStyle(.grouped)
        .onAppear {
            if manualURL.isEmpty {
                manualURL = store.status?.apiUrl ?? store.localConfig?.apiUrl ?? ""
            }
        }
    }

    private func connectInvite() async {
        isWorking = true
        feedback = nil
        isError = false
        defer { isWorking = false }

        do {
            let res = try await store.client.connect(inviteURL: inviteURL, force: forceConnect)
            inviteURL = ""
            feedback = "Connected to \(res.apiUrl) as \(res.user.name)."
            await store.refreshAll()
            store.startWatchProcess()
        } catch {
            isError = true
            feedback = error.localizedDescription
        }
    }

    private func saveManualConfig() async {
        isWorking = true
        feedback = nil
        isError = false
        defer { isWorking = false }

        do {
            try await store.client.setApiURL(manualURL)
            let token = manualToken.trimmingCharacters(in: .whitespacesAndNewlines)
            if !token.isEmpty {
                try await store.client.setApiToken(token)
                manualToken = ""
            }
            feedback = "Saved worker configuration."
            await store.refreshAll()
            store.startWatchProcess()
        } catch {
            isError = true
            feedback = error.localizedDescription
        }
    }
}
