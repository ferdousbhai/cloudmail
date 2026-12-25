import AppKit
import CloudmailCore
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    weak var store: AppStore?
    private var pendingURLs: [URL] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        drainPendingURLs()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        if let store {
            for url in urls {
                Task { @MainActor in
                    store.handleIncomingURL(url)
                }
            }
        } else {
            pendingURLs.append(contentsOf: urls)
        }
    }

    func attach(store: AppStore) {
        self.store = store
        drainPendingURLs()
    }

    func applicationWillTerminate(_ notification: Notification) {
        MainActor.assumeIsolated {
            self.store?.stopWatchProcess()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    private func drainPendingURLs() {
        guard let store, !pendingURLs.isEmpty else { return }
        let urls = pendingURLs
        pendingURLs.removeAll()
        for url in urls {
            Task { @MainActor in
                store.handleIncomingURL(url)
            }
        }
    }
}

@main
struct CloudmailMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var store = AppStore()

    var body: some Scene {
        WindowGroup("Cloudmail") {
            MainView(store: store)
                .frame(minWidth: 920, minHeight: 580)
                .onAppear {
                    appDelegate.attach(store: store)
                }
                .onOpenURL { url in
                    store.handleIncomingURL(url)
                }
        }
        .defaultSize(width: 1180, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Message") {
                    store.composer = .new(nil)
                }
                .keyboardShortcut("n", modifiers: .command)
            }

            CommandMenu("Mailbox") {
                Button("Refresh") {
                    Task { await store.refreshAll() }
                }
                .keyboardShortcut("r", modifiers: .command)

                Divider()

                Button("Screener") { Task { await store.selectSection(.screener) } }
                    .keyboardShortcut("1", modifiers: .command)
                Button("Inbox") { Task { await store.selectSection(.inbox) } }
                    .keyboardShortcut("2", modifiers: .command)
                Button("Archive") { Task { await store.selectSection(.archive) } }
                    .keyboardShortcut("3", modifiers: .command)
                Button("Sent") { Task { await store.selectSection(.sent) } }
                    .keyboardShortcut("4", modifiers: .command)
                Button("Drafts") { Task { await store.selectSection(.drafts) } }
                    .keyboardShortcut("5", modifiers: .command)
                Button("Starred") { Task { await store.selectSection(.starred) } }
                    .keyboardShortcut("6", modifiers: .command)
            }

            CommandMenu("Message") {
                Button("Reply") {
                    if let detail = store.selectedThread {
                        store.composer = .reply(detail, all: false)
                    }
                }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(store.selectedThread == nil)

                Button("Archive") {
                    if let tid = store.selectedThread?.thread.id {
                        Task { await store.archive(threadID: tid) }
                    }
                }
                .keyboardShortcut("e", modifiers: .command)
                .disabled(store.selectedThread == nil)

                Button("Toggle Star") {
                    if let thread = store.selectedThread?.thread {
                        Task { await store.toggleStar(thread: thread) }
                    }
                }
                .keyboardShortcut("l", modifiers: [.command, .shift])
                .disabled(store.selectedThread == nil)
            }
        }

        Settings {
            SettingsView(store: store)
                .frame(minWidth: 520, minHeight: 420)
        }
    }
}
