#if os(macOS)
import AppKit
import Overstory
import OverstoryClient
import StoryKit
import SwiftUI
import UniformTypeIdentifiers

struct StoryMacLaunchView: View {
    let workspace: StoryWorkspaceState
    /// The request a window opened from another was made with.
    var windowRequest: UUID?
    @State private var ready: Bool
    @State private var joinAccount: String?
    @State private var joinCode: String?
    @State private var joinTree: String?
    @State private var showingJoin = false

    init(workspace: StoryWorkspaceState, windowRequest: UUID? = nil) {
        self.workspace = workspace
        self.windowRequest = windowRequest
        // A window opened beside one already showing a tree skips onboarding,
        // and so does launch with a placed tree: the window shows that tree's
        // folder at once instead of a welcome screen while Story Sync starts.
        _ready = State(initialValue: ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || workspace.launchPhase.showsTree
            || (try? NativePlacementStore.selected()) != nil)
    }

    var body: some View {
        Group {
            if ready {
                StoryRootView(workspace: workspace, windowRequest: windowRequest)
            } else {
                StoryMacOnboarding(workspace: workspace, resumeExisting: true, initialCommunity: joinAccount, initialCode: joinCode, initialTree: joinTree) { ready = true }
            }
        }
        // Story keeps one window: a link opened while it is up goes to that
        // window instead of making SwiftUI open a second one beside it.
        .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
        .onOpenURL { url in
            switch StoryIncomingLocator(url) {
            case let .join(account, code, tree):
                joinAccount = account
                joinCode = code
                joinTree = tree
                guard ready else { return }
                Task { await acceptInvitation(account: account, code: code, tree: tree) }
            case let .open(locator):
                // Before onboarding completes there is no workspace window to open it in.
                guard ready else { return }
                Task {
                    do { try await workspace.openRemoteLocator(locator) }
                    catch { workspace.errorMessage = error.localizedDescription }
                }
            case nil:
                break
            }
        }
        .sheet(isPresented: $showingJoin) {
            StoryMacOnboarding(workspace: workspace, addingAccount: true, initialCommunity: joinAccount, initialCode: joinCode, initialTree: joinTree) { showingJoin = false }
        }
    }

    /// An invite link opened once Story is set up joins that community with
    /// this Mac's profile, as a placement (accounts §1.4); Story keeps one
    /// identity. With no account yet, the link starts setup as before. A link
    /// to a workspace places and opens it (Sharing 005).
    private func acceptInvitation(account: String, code: String, tree: String?) async {
        do {
            guard let home = try await workspace.accountService.accounts().first,
                  workspace.accountService.capabilities.contains(.connectPlacement),
                  let link = buildInviteLocator(account: account, code: code) else {
                showingJoin = true
                return
            }
            try await workspace.ensureStorySync()
            try await workspace.accountService.connectPlacement(configurationTree: home.configurationTree, host: link)
            if let tree, let origin = StoryMacOnboarding.origin(of: account) {
                try await workspace.openJoinedWorkspace(origin: origin, path: tree)
            } else {
                // Show the new place: the invited address, now this profile's there.
                try await workspace.openRemoteLocator(account)
            }
        } catch {
            workspace.errorMessage = error.localizedDescription
        }
    }
}

/// Setting up Story on a Mac: join a host by invitation link, then straight
/// into the workspace it names, or one the person picks (Sharing 005). A
/// photo, a backup and their own synced trees come later, from the Finish
/// setting up card in the sidebar. The data home owns the Mac's identity and claims,
/// through the workspace's `accountService`; the view holds presentation and
/// the Mac's file panels.
struct StoryMacOnboarding: View {
    let workspace: StoryWorkspaceState
    var resumeExisting = false
    var addingAccount = false
    var initialCommunity: String?
    var initialCode: String?
    var initialTree: String?
    let complete: () -> Void
    @State private var state: HostAccountState?
    @State private var connected = false
    @State private var busy = false
    @State private var message: String?
    @State private var link = ""
    /// An invitation pasted into the link field; an account URL alone has no code.
    @State private var pasted: (account: String, code: String?, tree: String?)?
    @State private var displayName = ""
    @State private var pairingCode = ""
    @State private var returning = false
    /// Whether the invitation's host was founded by code and is waiting for
    /// its founder, so claiming it makes this person its administrator.
    @State private var founding = false
    // After the join.
    @State private var joinedAccount: HostAccount?
    @State private var joinedURL: String?
    @State private var treeChoices: [ProtocolTreeDescriptor] = []

    /// The account and code of the invitation this form was opened with, or was given by paste.
    private var invited: (account: String, code: String?, tree: String?)? {
        if let initialCommunity, let initialCode { return (initialCommunity, initialCode, initialTree) }
        return pasted
    }

    /// The scheme, host and port of an account URL.
    static func origin(of account: String) -> URL? {
        guard let url = URL(string: account), let scheme = url.scheme, let host = url.host() else { return nil }
        return URL(string: "\(scheme)://\(host)\(url.port.map { ":\($0)" } ?? "")")
    }

    /// What a person calls the workspace at `path`: its last name, without `~`.
    static func workspaceName(_ path: String) -> String {
        StoryWorkspaceState.workspaceFolderName(path)
    }

    /// Where a person with no invitation learns to start their own community:
    /// the deploy guide, which leads with the Railway template (Sharing 004).
    static let startYourOwnCommunity = URL(string: "https://github.com/jxe/arbor/blob/main/packages/overstoryd/deploy/README.md#start-your-own-community")!

    /// Whether the host of `account` says it is founding (accounts §1.2): its
    /// health check answers `"founding": true` until the founder claims it.
    private static func isFounding(_ account: String) async -> Bool {
        guard let url = URL(string: account), let scheme = url.scheme, let host = url.host(),
              let health = URL(string: "\(scheme)://\(host)\(url.port.map { ":\($0)" } ?? "")/.overstory/health") else { return false }
        struct Health: Decodable { var founding: Bool? }
        guard let (data, _) = try? await URLSession.shared.data(from: health),
              let decoded = try? JSONDecoder().decode(Health.self, from: data) else { return false }
        return decoded.founding == true
    }

    /// The host and handle of an account URL such as `https://host/~handle`.
    private static func place(_ account: String?) -> (host: String, handle: String)? {
        guard let account, let url = URL(string: account), let host = url.host(), url.path.hasPrefix("/~") else { return nil }
        return (url.port.map { "\(host):\($0)" } ?? host, String(url.path.dropFirst(2)))
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 22) {
                header
                if let state {
                    if let joinedURL, let joined = Self.place(joinedURL) {
                        workspaceChoice(host: joined.host, handle: joined.handle, account: joinedURL)
                    } else if let pending = state.pendingClaim {
                        pendingCard(pending)
                    } else if let invited, let invitation = Self.place(invited.account) {
                        joinCard(state, host: invitation.host, handle: invitation.handle)
                    } else {
                        linkCard
                    }
                    if joinedURL == nil {
                        if let pendingOrigin = state.pendingPairingOrigin {
                            card {
                                Text("Adding this Mac to your account on \(pendingOrigin) did not finish.")
                                Button("Finish") {
                                    run { service in
                                        try await service.resumePairing()
                                        try await reload()
                                        complete()
                                    }
                                }
                            }
                        } else {
                            Button("I’ve used Story before…") { returning = true }
                                .buttonStyle(.link)
                        }
                    }
                }
                if busy { ProgressView() }
                if let message {
                    Text(message).foregroundStyle(.red).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if state == nil { Button("Try Again") { Task { await load() } } }
                }
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 32)
            .padding(.vertical, 36)
            .frame(maxWidth: .infinity)
        }
        .frame(minWidth: 540, minHeight: 540)
        .disabled(busy)
        .task { await load() }
        .task(id: invited?.account) {
            founding = false
            if let account = invited?.account, invited?.code != nil { founding = await Self.isFounding(account) }
        }
        .onChange(of: link) { _, value in
            let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
            // A code is 22 characters; a shorter one is a link still being typed.
            if case let .join(account, code, tree)? = StoryIncomingLocator.pastedJoinLink(text), code.count == 22 {
                pasted = (account, code, tree)
            } else if state?.identity != nil, Self.place(text) != nil, text.hasPrefix("http"), !text.contains("#") {
                // An account reserved for the identity already on this Mac needs no code.
                pasted = (text, nil, nil)
            }
        }
        .sheet(isPresented: $returning) { returningSheet }
    }

    private var header: some View {
        VStack(spacing: 10) {
            if addingAccount {
                HStack {
                    Spacer()
                    Button("Done", action: complete)
                }
            } else {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 84, height: 84)
            }
            Text(addingAccount ? "Add an Account" : joinedURL == nil ? "Welcome to Story" : "You’re in")
                .font(.largeTitle.weight(.semibold))
        }
    }

    /// A rounded panel: the one kind of block on these screens.
    private func card(@ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 12, content: content)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 14))
    }

    // MARK: Joining

    private var linkCard: some View {
        VStack(spacing: 14) {
            Text("Story is joined by invitation. Paste the link you were sent.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            TextField("Invitation link", text: $link, prompt: Text(verbatim: "https://host.example/~you#overstory-invite=…"))
                .labelsHidden()
                .textFieldStyle(.roundedBorder)
                .controlSize(.large)
            Text("Or open the link in your browser and choose Open in Story.")
                .font(.caption).foregroundStyle(.secondary)
            Divider().padding(.vertical, 4)
            VStack(spacing: 4) {
                Text("No invitation? Ask someone who uses Story for one, or run your own community host.")
                    .font(.callout).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                Link("Start your own community", destination: Self.startYourOwnCommunity)
                    .font(.callout)
            }
        }
    }

    @ViewBuilder
    private func joinCard(_ state: HostAccountState, host: String, handle: String) -> some View {
        Group {
            if founding {
                Text("Your community on **\(host)** is ready. You’ll be **~\(handle)**, its administrator.")
            } else if let tree = invited?.tree {
                Text("You’ve been invited to **\(Self.workspaceName(tree))** on **\(host)**. You’ll be **~\(handle)** there.")
            } else {
                Text("You’ve been invited to **\(host)** as **~\(handle)**.")
            }
        }
        .multilineTextAlignment(.center)
        card {
            if let identity = state.identity {
                if identity.keyAvailable {
                    Text("You’ll join with the identity already on this Mac.").foregroundStyle(.secondary)
                    joinButton(invited?.tree.map(Self.workspaceName) ?? host, enabled: true)
                } else {
                    Text("The identity on this Mac has lost its key. Recover it from its backup to join.")
                    Button("Recover Identity…") { recover() }
                }
            } else {
                Text("What should people call you?").foregroundStyle(.secondary)
                TextField("Your name", text: $displayName, prompt: Text("Your name"))
                    .labelsHidden()
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.large)
                    .onSubmit { if !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { join() } }
                joinButton(invited?.tree.map(Self.workspaceName) ?? host, enabled: !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        if pasted != nil {
            Button("Use a different link") { pasted = nil; link = "" }.buttonStyle(.link)
        }
    }

    private func joinButton(_ place: String, enabled: Bool) -> some View {
        Button { join() } label: { Text("Join \(place)").frame(maxWidth: .infinity) }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(!enabled)
    }

    private func pendingCard(_ pending: PendingHostAccountClaim) -> some View {
        card {
            Text("Joining \(Self.place(pending.account)?.host ?? pending.account)").font(.headline)
            Text(pending.canCancel
                ? "This did not finish. Try it again, or cancel it to use another link."
                : "This may already have reached the host. Finish it to continue safely.")
                .foregroundStyle(.secondary)
            HStack {
                Button("Finish Joining") { join(resuming: pending.account) }.buttonStyle(.borderedProminent)
                if pending.canCancel {
                    Button("Cancel") { run { service in try await service.cancelPendingClaim(); try await reload() } }
                }
            }
        }
    }

    /// For someone who has used Story before: add this Mac to an account, or bring an identity back.
    private var returningSheet: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("Used Story before?").font(.title2.weight(.semibold))
            card {
                Text("Add this Mac to your account").font(.headline)
                Text("On a device that already uses the account, choose Sync & Accounts, then Pair another device, and paste its code here. With no such device, ask the host’s administrator for a recovery code.")
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                TextField("Pairing code", text: $pairingCode, prompt: Text("Pairing or recovery code"))
                    .labelsHidden()
                    .textFieldStyle(.roundedBorder)
                Button("Add This Mac") {
                    returning = false
                    run { service in
                        _ = try await service.claimPairing(Data(pairingCode.utf8), deviceLabel: Self.deviceLabel)
                        pairingCode = ""
                        try await reload()
                        complete()
                    }
                }
                .disabled(pairingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if state?.identity == nil {
                card {
                    Text("Join somewhere new as the same person").font(.headline)
                    Text("Recover your identity from its backup file, then join with an invitation as usual.")
                        .font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Recover Identity…") { returning = false; recover() }
                }
            }
            HStack {
                Spacer()
                Button("Cancel") { returning = false }.keyboardShortcut(.cancelAction)
            }
        }
        .padding(24)
        .frame(width: 460)
    }

    /// Create the identity if this Mac has none, then claim the invited account.
    private func join(resuming pendingAccount: String? = nil) {
        guard let account = pendingAccount ?? invited?.account else { return }
        let code = pendingAccount == nil ? invited?.code : nil
        let tree = pendingAccount == nil ? invited?.tree : nil
        let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let hadIdentity = state?.identity != nil
        let known = Set(state?.accounts.filter(\.credentialAvailable).map(\.configurationTree) ?? [])
        run { service in
            if !hadIdentity { try await service.createIdentity() }
            try await service.claimAccount(account, deviceLabel: Self.deviceLabel, inviteCode: code, displayName: name.isEmpty ? nil : name)
            try await reload()
            // The photo, backup and own trees are asked for later, in the sidebar.
            StoryFinishSetup.begin()
            if let tree, let origin = Self.origin(of: account) {
                await workspace.restoreLocalWorkspaceIfAvailable()
                try await workspace.openJoinedWorkspace(origin: origin, path: tree)
                complete()
                return
            }
            joinedURL = account
            if let joined = self.state?.accounts.first(where: { !known.contains($0.configurationTree) && $0.credentialAvailable }) {
                joinedAccount = joined
                try await chooseTrees(joined)
            }
        }
    }

    // MARK: Choosing a workspace

    /// After joining by a link that names no workspace: the trees the person
    /// can now read on the host, to open one; or straight in to their page there.
    @ViewBuilder
    private func workspaceChoice(host: String, handle: String, account: String) -> some View {
        let shared = treeChoices.filter(isShared)
        Text(shared.isEmpty
             ? "You joined **\(host)** as **~\(handle)**."
             : "You joined **\(host)** as **~\(handle)**. Open a workspace to start.")
            .multilineTextAlignment(.center)
        if !shared.isEmpty {
            card {
                ForEach(Array(shared.enumerated()), id: \.element.id) { index, tree in
                    if index > 0 { Divider() }
                    HStack(spacing: 12) {
                        Image(systemName: "folder").font(.title2).foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(Self.treeName(tree)).fontWeight(.medium)
                            Text(tree.canonicalPath ?? "").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 12)
                        Button("Open") { openWorkspace(tree, account: account) }
                    }
                }
            }
        }
        let finish = Button { openAccount(account) } label: { Text(shared.isEmpty ? "Start Using Story" : "Not Now").frame(maxWidth: .infinity) }
        Group {
            if shared.isEmpty { finish.buttonStyle(.borderedProminent) } else { finish.buttonStyle(.bordered) }
        }
        .controlSize(.large)
    }

    /// A tree worth offering: not the host's home and no person's profile. A
    /// group's own tree, `/~crew`, is a workspace.
    private func isShared(_ tree: ProtocolTreeDescriptor) -> Bool {
        guard let path = tree.canonicalPath, path != "/" else { return false }
        let segments = path.split(separator: "/")
        if segments.count == 1, segments[0].hasPrefix("~"), !groupHandles.contains(String(segments[0].dropFirst())) { return false }
        return true
    }

    /// The handles of the groups Story knows, whose own trees are workspaces.
    private var groupHandles: Set<String> {
        Set(workspace.directory.filter { $0.entry.kind == "group" }.compactMap(\.entry.handle))
    }

    /// What a person calls a tree: the last name in its address.
    static func treeName(_ tree: ProtocolTreeDescriptor) -> String {
        tree.canonicalPath.map(workspaceName) ?? tree.id
    }

    private func openWorkspace(_ tree: ProtocolTreeDescriptor, account: String) {
        guard let path = tree.canonicalPath, let origin = Self.origin(of: account) else { return }
        run { _ in
            await workspace.restoreLocalWorkspaceIfAvailable()
            try await workspace.openJoinedWorkspace(origin: origin, path: path)
            complete()
        }
    }

    private func openAccount(_ account: String) {
        run { _ in
            await workspace.restoreLocalWorkspaceIfAvailable()
            try await workspace.openRemoteLocator(account)
            complete()
        }
    }

    // MARK: State

    private func load() async {
        busy = true
        defer { busy = false }
        do {
            try await workspace.ensureStorySync()
            connected = true
            try await reload()
            if resumeExisting, state?.pendingClaim == nil, state?.pendingPairingOrigin == nil,
               state?.identity != nil,
               (state?.accounts.contains(where: { $0.credentialAvailable }) == true || FileManager.default.fileExists(atPath: StorySupportDirectories.nativePlacement.path)) {
                complete()
            }
        } catch {
            message = error.localizedDescription
            // Opening an existing replica does not require the profile signing key
            // or a reachable daemon. The workspace restores its offline preview.
            if resumeExisting, (try? NativePlacementStore.selected()) != nil { complete() }
        }
    }

    private func reload() async throws {
        guard connected else { return }
        state = try await workspace.accountService.state()
        message = nil
    }

    private func run(_ action: @escaping (any HostAccountService) async throws -> Void) {
        guard connected else { return }
        let service = workspace.accountService
        Task {
            busy = true
            message = nil
            defer { busy = false }
            do { try await action(service) }
            catch {
                var failure = error.localizedDescription
                try? await reload()
                // An account can be claimed once; a second device joins it by pairing.
                if failure.localizedCaseInsensitiveContains("already claimed") {
                    failure += "\n\nIf this is your account, choose I’ve used Story before to add this Mac to it."
                }
                message = failure
            }
        }
    }

    private func recover() {
        guard let (backup, passphrase) = StoryIdentityBackupPrompt.chooseBackup() else { return }
        run { service in
            try await service.restoreIdentity(backup: backup, passphrase: passphrase)
            try await reload()
        }
    }

    private func chooseTrees(_ account: HostAccount) async throws {
        guard connected else { return }
        let wire = try await workspace.accountService.client(for: account)
        treeChoices = try await wire.trees().trees.filter { $0.id != account.configurationTree }
    }

    /// The data home names this Mac's device itself and ignores the label.
    private static let deviceLabel = "Mac"
}
/// What is left of setting up after joining (Sharing 005): a photo, a backup
/// of the identity, and the person's own synced trees. Joining asks for none
/// of them first; the sidebar's Finish setting up card offers them after.
enum StoryFinishSetup {
    static let pendingKey = "finishSetup.pending"
    static let photoKey = "finishSetup.photo"
    static let backupKey = "finishSetup.backup"
    static let treesKey = "finishSetup.trees"

    /// Show the card: called once, when this Mac joins as a new person.
    static func begin() {
        let defaults = UserDefaults.standard
        defaults.set(true, forKey: pendingKey)
        for key in [photoKey, backupKey, treesKey] { defaults.removeObject(forKey: key) }
    }
}

/// The Finish setting up card at the foot of the Mac sidebar. Each step goes
/// once it is done; a photo and own trees can be put off with Not Now, a
/// backup can't. Someone who set Story up before this card existed never sees it.
struct StoryFinishSetupCard: View {
    let workspace: StoryWorkspaceState
    @AppStorage(StoryFinishSetup.pendingKey) private var pending = false
    @AppStorage(StoryFinishSetup.photoKey) private var photoDone = false
    @AppStorage(StoryFinishSetup.backupKey) private var backupDone = false
    @AppStorage(StoryFinishSetup.treesKey) private var treesDone = false
    @State private var busy = false
    @State private var message: String?

    var body: some View {
        if pending, !(photoDone && backupDone && treesDone) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Finish setting up").font(.headline)
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                }
                if !backupDone {
                    step("Back up your identity", "It’s a key kept on this Mac. The backup is the only way to get it back.") {
                        Button("Back Up…") { backup() }
                    }
                }
                if !photoDone {
                    step("Add a photo", "So people recognize you.") {
                        Button("Choose…") { choosePhoto() }
                        Button("Not Now") { photoDone = true }.buttonStyle(.link)
                    }
                }
                if !treesDone {
                    step("Keep your own notes in sync", "A private folder of yours, kept on this Mac and your host.") {
                        Button("Choose Folder…") { chooseFolder() }
                        Button("Not Now") { treesDone = true }.buttonStyle(.link)
                    }
                }
                if let message {
                    Text(message).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                }
            }
            .controlSize(.small)
            .disabled(busy)
            .padding(12)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
            .padding(10)
            .onChange(of: photoDone && backupDone && treesDone) { _, done in if done { pending = false } }
        }
    }

    private func step(_ title: String, _ detail: String, @ViewBuilder actions: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).fontWeight(.medium)
            Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) { actions() }
        }
    }

    private func run(_ action: @escaping (any HostAccountService) async throws -> Void) {
        let service = workspace.accountService
        Task {
            busy = true
            message = nil
            defer { busy = false }
            do { try await action(service) } catch { message = error.localizedDescription }
        }
    }

    private func backup() {
        guard let (url, passphrase) = StoryIdentityBackupPrompt.chooseDestination() else { return }
        run { service in
            try await service.backupIdentity(to: url, passphrase: passphrase)
            backupDone = true
        }
    }

    /// Put a photo in the profile folder and name it in the profile page; Story Sync publishes both.
    private func choosePhoto() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        run { service in
            guard let profileFolder = try await service.profileFolder() else {
                throw ProtocolValidationError.invalidValue("This Mac keeps no profile folder to put a photo in")
            }
            let asset = try StoryProfilePhotoImport.load(from: url)
            let index = profileFolder.appending(path: "_index.md")
            let source = try String(contentsOf: index, encoding: .utf8)
            let profile = StoryProfileDocument.parse(source)
            let updated = try StoryProfileDocument.updatingPerson(
                source, displayName: profile?.displayName ?? "", description: profile?.description ?? "", avatarPath: asset.name
            )
            try asset.bytes.write(to: profileFolder.appending(path: asset.name), options: .atomic)
            try updated.write(to: index, atomically: true, encoding: .utf8)
            photoDone = true
        }
    }

    /// Make a folder from this Mac a private tree under the person's home account, named after the folder, and open it.
    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.message = "Choose a folder to keep in sync, or make a new one. Everything in it is sent to your host, private until you share it."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let home = FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path
        let path = url.standardizedFileURL.path
        guard path != home, !["Documents", "Desktop", "Downloads", "Library"].map({ home + "/" + $0 }).contains(path) else {
            message = "Choose a folder inside \(url.lastPathComponent), not the whole of it."
            return
        }
        let slug = StoryGroupSlug.make(from: url.lastPathComponent)
        guard StoryGroupSlug.isValid(slug) else {
            message = "Give the folder a name with letters or numbers, so it can have an address."
            return
        }
        run { service in
            guard let account = try await service.accounts().first(where: { $0.credentialAvailable }), let origin = account.origin else {
                throw ProtocolValidationError.invalidValue("This Mac has no account to keep the folder under")
            }
            let owner = StoryShareAccount(
                configurationTree: account.configurationTree,
                origin: origin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
                handle: account.handle
            )
            let canonical = owner.accountURL + "/" + slug
            try await workspace.promoteLocalFolder(path: path, account: owner, canonical: canonical, publicAccess: .noAccess)
            treesDone = true
            try await workspace.openRemoteLocator(canonical)
        }
    }
}

/// The panels around an identity backup. A backup is encrypted under a
/// passphrase, because the profile key it holds can reset every device of the
/// profile; an older backup without one still restores.
enum StoryIdentityBackupPrompt {
    static let minimumPassphraseLength = 4

    /// A new backup file and its passphrase, entered twice; nil when cancelled.
    @MainActor static func chooseDestination() -> (URL, String)? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "Story Identity.json"
        panel.message = "This backup contains your private identity key. Keep it somewhere safe, away from this Mac."
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        var message = "A passphrase is optional. With one, the backup is encrypted and cannot be restored without it. Without one, anyone who gets the file can act as you."
        while true {
            guard let entered = passphrase(title: "Protect the backup?", message: message, confirm: true) else { return nil }
            if entered.0.isEmpty, entered.1.isEmpty { return (url, "") }
            if entered.0.count < minimumPassphraseLength { message = "A passphrase needs at least \(minimumPassphraseLength) characters. Leave both fields empty for none." }
            else if entered.0 != entered.1 { message = "The two passphrases differ. Enter them again." }
            else { return (url, entered.0) }
        }
    }

    /// A backup file's contents, and its passphrase when it is encrypted; nil when cancelled.
    @MainActor static func chooseBackup() -> (Data, String?)? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.message = "Choose your Story identity backup."
        guard panel.runModal() == .OK, let url = panel.url, let data = try? Data(contentsOf: url) else { return nil }
        let version = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["version"] as? Int
        guard version == 2 else { return (data, nil) }
        guard let entered = passphrase(title: "Open the backup", message: "Enter the passphrase this backup was encrypted with.", confirm: false) else { return nil }
        return (data, entered.0)
    }

    @MainActor private static func passphrase(title: String, message: String, confirm: Bool) -> (String, String)? {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let first = NSSecureTextField(frame: NSRect(x: 0, y: confirm ? 30 : 0, width: 260, height: 24))
        first.placeholderString = "Passphrase (optional)"
        let second = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        second.placeholderString = "Repeat the passphrase"
        let stack = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: confirm ? 54 : 24))
        stack.addSubview(first)
        if confirm { stack.addSubview(second) }
        alert.accessoryView = stack
        alert.window.initialFirstResponder = first
        guard alert.runModal() == .alertFirstButtonReturn else { return nil }
        return (first.stringValue, confirm ? second.stringValue : first.stringValue)
    }
}
#endif
