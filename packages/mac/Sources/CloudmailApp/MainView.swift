import CloudmailCore
import SwiftUI

struct MainView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        ZStack(alignment: .bottom) {
            NavigationSplitView {
                SidebarView(store: store)
                    .navigationSplitViewColumnWidth(min: 190, ideal: 220, max: 280)
            } content: {
                contentColumn
                    .navigationSplitViewColumnWidth(min: 280, ideal: 340, max: 460)
            } detail: {
                detailColumn
            }
            .searchable(text: $store.searchText, placement: .toolbar, prompt: "Search mail")
            .onSubmit(of: .search) {
                Task { await store.submitSearch() }
            }
            .onChange(of: store.searchText) { _, newValue in
                if newValue.isEmpty {
                    Task { await store.clearSearch() }
                }
            }
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button {
                        store.composer = .new(nil)
                    } label: {
                        Label("Compose", systemImage: "square.and.pencil")
                    }
                    .help("New Message (⌘N)")
                    .disabled(store.needsSetup)

                    Button {
                        Task { await store.refreshAll() }
                    } label: {
                        Label("Refresh", systemImage: "arrow.clockwise")
                    }
                    .help("Refresh (⌘R)")
                }
            }

            statusOverlay
        }
        .task {
            await store.bootstrapIfNeeded()
        }
        .sheet(item: $store.composer) { mode in
            ComposerSheet(store: store, mode: mode)
        }
        .sheet(isPresented: $store.showSetupSheet) {
            VStack(spacing: 0) {
                SettingsView(store: store)
                Divider()
                HStack {
                    Spacer()
                    Button("Done") {
                        store.showSetupSheet = false
                    }
                    .keyboardShortcut(.defaultAction)
                }
                .padding()
            }
            .frame(minWidth: 540, minHeight: 460)
        }
        .sheet(isPresented: $store.showCreateLabelSheet) {
            CreateLabelSheet(store: store)
        }
    }

    @ViewBuilder
    private var contentColumn: some View {
        if store.needsSetup {
            SetupRequiredPane(store: store)
        } else if !store.activeSearchQuery.isEmpty {
            ThreadListView(store: store, title: "Search: \(store.activeSearchQuery)")
        } else {
            switch store.selection {
            case .screener:
                ScreenerListView(store: store)
            case .drafts:
                DraftsListView(store: store)
            default:
                ThreadListView(store: store, title: store.selection.title)
            }
        }
    }

    @ViewBuilder
    private var detailColumn: some View {
        if store.needsSetup {
            SetupRequiredDetailView(store: store)
        } else if store.isLoadingThread && store.selectedThread == nil {
            ProgressView("Loading conversation…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let detail = store.selectedThread {
            ThreadDetailView(store: store, detail: detail)
        } else {
            ContentUnavailableView(
                "No Conversation Selected",
                systemImage: "envelope.open",
                description: Text("Select a message from the list or press ⌘N to write a new one.")
            )
        }
    }

    @ViewBuilder
    private var statusOverlay: some View {
        VStack(spacing: 8) {
            if let error = store.errorMessage {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.yellow)
                    Text(error)
                        .font(.callout)
                        .lineLimit(3)
                    Spacer(minLength: 8)
                    Button("Dismiss") {
                        store.errorMessage = nil
                    }
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
                .overlay(
                    RoundedRectangle(cornerRadius: 10)
                        .strokeBorder(Color.secondary.opacity(0.25))
                )
                .shadow(radius: 4, y: 2)
                .padding(.horizontal, 20)
            }

            if let toast = store.toastMessage {
                HStack(spacing: 12) {
                    Text(toast)
                        .font(.callout.weight(.medium))
                    if let undo = store.undoHandler {
                        Button("Undo") {
                            store.toastMessage = nil
                            store.undoHandler = nil
                            undo()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.ultraThickMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(Color.secondary.opacity(0.2)))
                .shadow(radius: 4, y: 2)
            }
        }
        .padding(.bottom, 14)
    }
}

private struct SetupRequiredPane: View {
    @ObservedObject var store: AppStore

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "key.horizontal")
                .font(.system(size: 32))
                .foregroundStyle(.secondary)
            Text("Account Setup")
                .font(.headline)
            Text("Connect Cloudmail with an invite link or worker URL.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Configure Account…") {
                store.showSetupSheet = true
            }
            .buttonStyle(.borderedProminent)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct SetupRequiredDetailView: View {
    @ObservedObject var store: AppStore

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(systemName: "envelope.badge.shield.half.filled")
                    .font(.system(size: 36))
                    .foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Welcome to Cloudmail")
                        .font(.title2.bold())
                    Text("Private custom-domain email on your Cloudflare Worker.")
                        .foregroundStyle(.secondary)
                }
            }

            if let url = store.localConfig?.apiUrl, !url.isEmpty {
                Label("Detected worker URL: \(url)", systemImage: "checkmark.circle")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("Get started:")
                    .font(.headline)
                Text("1. Invited by someone? Click Configure Account and paste your invite link.")
                Text("2. Already running a Worker? Enter your Worker URL and API token (stored in macOS Keychain).")
                Text("3. Setting up your own domain? Run `cloudmail setup you@yourdomain.com` in Terminal, then click Refresh.")
            }
            .font(.callout)
            .foregroundStyle(.secondary)

            HStack {
                Button("Configure Account…") {
                    store.showSetupSheet = true
                }
                .buttonStyle(.borderedProminent)

                Button("Refresh") {
                    Task { await store.refreshAll() }
                }
            }
        }
        .padding(32)
        .frame(maxWidth: 560, alignment: .leading)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct CreateLabelSheet: View {
    @ObservedObject var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var name: String = ""
    @State private var colorHex: String = "#1d76db"

    private let palette = ["#1d76db", "#0e8a16", "#d93f0b", "#6f42c1", "#b60205", "#fbca04", "#006b75"]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New Label")
                .font(.headline)

            TextField("Label name", text: $name)
                .textFieldStyle(.roundedBorder)

            HStack(spacing: 10) {
                Text("Color:")
                    .foregroundStyle(.secondary)
                ForEach(palette, id: \.self) { hex in
                    Circle()
                        .fill(Color(hex: hex))
                        .frame(width: 20, height: 20)
                        .overlay(
                            Circle()
                                .strokeBorder(Color.primary, lineWidth: colorHex == hex ? 2 : 0)
                                .padding(-3)
                        )
                        .onTapGesture {
                            colorHex = hex
                        }
                }
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button("Create") {
                    Task {
                        await store.createLabel(name: name, color: colorHex)
                        dismiss()
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 340)
    }
}
