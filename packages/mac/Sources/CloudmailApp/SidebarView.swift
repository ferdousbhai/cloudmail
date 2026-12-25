import CloudmailCore
import SwiftUI

struct SidebarView: View {
    @ObservedObject var store: AppStore

    private var selectionBinding: Binding<NavSection?> {
        Binding(
            get: { store.selection },
            set: { newValue in
                guard let newValue else { return }
                Task { await store.selectSection(newValue) }
            }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            List(selection: selectionBinding) {
                Section("Mailboxes") {
                    sidebarRow(.screener, icon: "tray.and.arrow.down", badge: store.status?.counts.screener ?? 0, prominent: true)
                    sidebarRow(.inbox, icon: "tray", badge: store.status?.counts.inboxUnread ?? 0, prominent: false)
                    sidebarRow(.archive, icon: "archivebox", badge: 0, prominent: false)
                    sidebarRow(.sent, icon: "paperplane", badge: 0, prominent: false)
                    sidebarRow(.drafts, icon: "doc.text", badge: store.status?.counts.drafts ?? 0, prominent: false)
                    sidebarRow(.starred, icon: "star", badge: 0, prominent: false)
                }

                Section {
                    ForEach(store.labels) { label in
                        HStack {
                            Circle()
                                .fill(Color(hex: label.color))
                                .frame(width: 9, height: 9)
                            Text(label.name)
                                .lineLimit(1)
                            Spacer()
                            if let unread = label.unread, unread > 0 {
                                Text("\(unread)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .tag(NavSection.label(label.name))
                    }
                } header: {
                    HStack {
                        Text("Labels")
                        Spacer()
                        Button {
                            store.showCreateLabelSheet = true
                        } label: {
                            Image(systemName: "plus")
                                .font(.caption)
                        }
                        .buttonStyle(.plain)
                        .help("Create Label")
                        .disabled(store.needsSetup)
                    }
                }
            }
            .listStyle(.sidebar)

            Divider()

            HStack(spacing: 8) {
                Circle()
                    .fill(store.status?.healthy == true ? Color.green : Color.orange)
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                    Text(store.status?.user?.name ?? (store.needsSetup ? "Not connected" : "Cloudmail"))
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                    if let host = workerHost {
                        Text(host)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Button {
                    store.showSetupSheet = true
                } label: {
                    Image(systemName: "gearshape")
                }
                .buttonStyle(.borderless)
                .help("Account & Settings")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
        }
    }

    private var workerHost: String? {
        let raw = store.status?.apiUrl ?? store.localConfig?.apiUrl ?? ""
        return URL(string: raw)?.host ?? (raw.isEmpty ? nil : raw)
    }

    @ViewBuilder
    private func sidebarRow(_ section: NavSection, icon: String, badge: Int, prominent: Bool) -> some View {
        HStack {
            Label(section.title, systemImage: icon)
            Spacer()
            if badge > 0 {
                Text("\(badge)")
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(
                        prominent ? Color.accentColor.opacity(0.2) : Color.secondary.opacity(0.16),
                        in: Capsule()
                    )
                    .foregroundStyle(prominent ? Color.accentColor : Color.secondary)
            }
        }
        .tag(section)
    }
}

extension Color {
    init(hex: String) {
        let clean = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var value: UInt64 = 0
        Scanner(string: clean).scanHexInt64(&value)
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        if clean.count == 6 {
            self.init(red: r, green: g, blue: b)
        } else {
            self = .accentColor
        }
    }
}
