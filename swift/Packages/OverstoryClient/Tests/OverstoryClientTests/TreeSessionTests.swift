import Foundation
import Overstory
import OverstoryObjectStore
@testable import OverstoryWorkingTree
import OverstoryWorkspace
import Testing
@testable import OverstoryClient

private struct FixedStore: ObjectStore {
    var objects: [String: Data]
    func bytes(_ hash: String) async throws -> Data {
        guard let bytes = objects[hash] else { throw ObjectStoreError.missing(hash) }
        return bytes
    }
}

@Suite("Tree sessions")
struct TreeSessionTests {
    private struct Fixture {
        let markdown: ProtocolObjectEnvelope
        let image: ProtocolObjectEnvelope
        let nested: ProtocolObjectEnvelope
        let root: ProtocolObjectEnvelope
        var complete: ProtocolSnapshot { ProtocolSnapshot(root: root.hash, objects: [root, nested, markdown, image]) }
        var tree: ProtocolTreeDescriptor {
            ProtocolTreeDescriptor(id: "tr_visit", kind: "ordinary", root: root.hash, access: "read", canonical: nil, update: "up_visit")
        }
    }

    private func fixture() throws -> Fixture {
        let markdown = try markdownPage("# Note\n")
        let image = try ProtocolObjectCodec.object(.file(Data([0x89, 0x50, 0x4E, 0x47])))
        let nested = try ProtocolObjectCodec.object(.directory([
            ProtocolDirectoryEntry(name: "photo.png", file: image.hash, created: 0, modified: 0),
        ]))
        let root = try ProtocolObjectCodec.object(.directory([
            ProtocolDirectoryEntry(name: "assets", directory: nested.hash),
            ProtocolDirectoryEntry(name: "cover.png", file: image.hash, created: 0, modified: 0),
            ProtocolDirectoryEntry(name: "note.md", page: markdown.hash, created: 0, modified: 0),
        ]))
        return Fixture(markdown: markdown, image: image, nested: nested, root: root)
    }

    private func browse(_ f: Fixture, store: FixedStore) async throws -> TreeSession {
        var settings = TreeSessionSettings.browse()
        settings.sources = [.store(store)]
        // The origin is never asked: the opening and the sources hold everything.
        return try await TreeSession.open(
            f.tree,
            client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!),
            settings: settings,
            opening: TreeOpening(current: ProtocolCurrentTree(tree: f.tree))
        )
    }

    private func everything(_ f: Fixture) -> FixedStore {
        FixedStore(objects: Dictionary(uniqueKeysWithValues: f.complete.objects.map { ($0.hash, $0.bytes) }))
    }

    @Test("Browse opens read-only with only the root loaded, and loads a directory on first use")
    func browse() async throws {
        let f = try fixture()
        let session = try await browse(f, store: everything(f))
        #expect(session.coordinator == nil)
        #expect(session.settings.readOnly)
        // The watch resumes after the tree's accepted update.
        #expect(session.observedThrough == f.tree.update)
        #expect(try await session.workingTree.heads().materializedRoot == f.root.hash)
        #expect(await session.workingTree.hasUnloadedDirectories())
        let note = try await session.provider.resolve(WorkspaceReference(tree: "tr_visit", path: "/note"))
        #expect(note.reference.path == "/note")
        let photo = try await session.provider.resolve(WorkspaceReference(tree: "tr_visit", path: "/assets/photo.png"))
        #expect(photo.reference.path == "/assets/photo.png")
        #expect(!(await session.workingTree.hasUnloadedDirectories()))
        // Loading changes nothing hashed.
        #expect(try await session.workingTree.heads().materializedRoot == f.root.hash)
        #expect(try await session.objects.bytes(f.image.hash) == f.image.bytes)
    }

    @Test("A path read fills the directories down to a page in one request")
    func pathReadFillsPath() async throws {
        let f = try fixture()
        // The sources serve only the root and its bodies; the nested directory
        // can come only from the path read.
        let tree = try await WorkingTree.inMemory(tree: "tr_visit", platform: FixedStore(objects: [
            f.root.hash: f.root.bytes, f.markdown.hash: f.markdown.bytes,
        ]))
        await tree.loadDirectoriesLazily()
        try await tree.initializeFromSystem(SnapshotBridge.replacement(
            snapshot: try await tree.acceptedGraph(root: f.root.hash), tree: "tr_visit", update: "up_visit", mode: .lazyDirectories))
        let nested = f.nested, rootHash = f.root.hash
        await tree.readPaths { root, path in
            #expect(root == rootHash)
            #expect(path == "/assets/photo.png")
            return [nested.hash: nested.bytes]
        }
        try await tree.ensureLoaded("/assets/photo.png")
        #expect(!(await tree.hasUnloadedDirectories()))
    }

    @Test("A fork loading everything takes bodies from the folder and its parent, not the sources")
    func forkLoadsThroughParent() async throws {
        let body = Data("# Plan\n".utf8)
        let plan = try markdownPage("# Plan\n")
        let march = try ProtocolObjectCodec.object(.directory([ProtocolDirectoryEntry(name: "plan.md", page: plan.hash, created: 0, modified: 0)]))
        let root = try ProtocolObjectCodec.object(.directory([ProtocolDirectoryEntry(name: "march", directory: march.hash)]))
        let folder = FileManager.default.temporaryDirectory.appending(path: "fork-folder-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder.appending(path: "march"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try body.write(to: folder.appending(path: "march/plan.md"))
        // The sources never serve the body: only the folder can.
        let tree = try await WorkingTree.inMemory(tree: "tr_fork", platform: FixedStore(objects: [
            root.hash: root.bytes, march.hash: march.bytes,
        ]))
        await tree.loadDirectoriesLazily()
        await tree.readPages(from: folder)
        try await tree.initializeFromSystem(SnapshotBridge.replacement(
            snapshot: try await tree.acceptedGraph(root: root.hash), tree: "tr_fork", update: "up_fork", mode: .lazyDirectories))
        let fork = try await tree.fork()
        try await fork.loadEverything()
        #expect(!(await fork.hasUnloadedDirectories()))
        #expect(!(await tree.hasUnloadedDirectories()))
        #expect(try await fork.heads().materializedRoot == root.hash)
    }

    @Test("A directory that arrives without its pages' bodies is held unloaded, not refused")
    func directoryWithoutBodies() throws {
        let inner = try markdownPage("# Plan\n")
        let folder = try ProtocolObjectCodec.object(.directory([ProtocolDirectoryEntry(name: "plan.md", page: inner.hash, created: 0, modified: 0)]))
        let note = try markdownPage("# Note\n")
        let root = try ProtocolObjectCodec.object(.directory([
            ProtocolDirectoryEntry(name: "march", directory: folder.hash),
            ProtocolDirectoryEntry(name: "note.md", page: note.hash, created: 0, modified: 0),
        ]))
        // An own update's projection can hold the directory but not plan.md.
        let projection = ProtocolSnapshot(root: root.hash, objects: [root, folder, note])
        #expect(throws: (any Error).self) {
            _ = try SnapshotBridge.replacement(snapshot: projection, tree: "tr_visit", update: "up_2", mode: .sparseFiles)
        }
        let replacement = try SnapshotBridge.replacement(snapshot: projection, tree: "tr_visit", update: "up_2", mode: .lazyDirectories)
        #expect(replacement.nodes.first { $0.path == "/march" }?.unloadedDirectory == folder.hash)
        #expect(!replacement.nodes.contains { $0.path == "/march/plan" })
    }

    @Test("A directory whose bytes do not match its hash never loads")
    func tamperedDirectory() async throws {
        let f = try fixture()
        var store = everything(f)
        store.objects[f.nested.hash] = try ProtocolObjectCodec.object(.directory([])).bytes
        let session = try await browse(f, store: store)
        await #expect(throws: (any Error).self) {
            _ = try await session.provider.resolve(WorkspaceReference(tree: "tr_visit", path: "/assets/photo.png"))
        }
        #expect(await session.workingTree.hasUnloadedDirectories())
    }

    @Test("An edit beside an unloaded directory keeps its accepted hash")
    func editBesideUnloaded() async throws {
        let f = try fixture()
        let tree = try await WorkingTree.inMemory(tree: "tr_visit", platform: everything(f))
        await tree.loadDirectoriesLazily()
        try await tree.initializeFromSystem(SnapshotBridge.replacement(
            snapshot: try await tree.acceptedGraph(root: f.root.hash), tree: "tr_visit", update: "up_visit", mode: .lazyDirectories))
        let provider = WorkingTreeProvider(workingTree: tree)
        _ = try await provider.perform(.createMarkdown(parent: WorkspaceReference(tree: "tr_visit", path: "/"), name: "fresh", source: "# Fresh\n"))
        #expect(await tree.hasUnloadedDirectories())
        let graph = try await tree.localSnapshot()
        let objects = try ProtocolObjectGraph.validate(graph, mode: .lazyDirectories)
        guard case let .directory(entries, _)? = objects[graph.root] else { Issue.record("The root is held"); return }
        #expect(entries.first { $0.name == "assets" }?.directory == f.nested.hash)
        #expect(entries.contains { $0.name == "fresh.md" })
    }

    @Test("Alongside Story Sync keeps a change log and the folder, and reads only its loopback")
    func alongside() throws {
        let folder = URL(filePath: "/tmp/tree", directoryHint: .isDirectory)
        let log = URL(filePath: "/tmp/log", directoryHint: .isDirectory)
        let settings = TreeSessionSettings.alongsideStorySync(
            reads: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!),
            tree: "tr_visit",
            folder: folder,
            changeLog: log
        )
        #expect(!settings.readOnly)
        #expect(settings.folder == folder)
        #expect(settings.changeLog == log)
        #expect(settings.sources.count == 1)
        if case .host = settings.sources[0] { Issue.record("Alongside Story Sync never reads the host directly") }
        guard case .memory = settings.index else { Issue.record("Alongside Story Sync keeps its index in memory"); return }
    }
}

private struct LoseNodeReply: UpdateFaultInjector {
    struct Lost: Error {}
    func reached(_ point: UpdateFailurePoint) throws {
        if point == .afterServerAcceptance { throw Lost() }
    }
}

private func exerciseSharing(client: ProtocolClient, account: ProtocolAccountDescriptor) async throws {
    let sharing = TreeConfigurationClient(wire: client)
    let profile = try #require(account.profileTree)
    #expect(try await sharing.access(tree: profile).tree == profile)
    let directoryRoot = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directoryRoot) }
    let keeper = PersonalDirectoryKeeper(client: client, handle: try #require(account.handle),
                                         stateRoot: directoryRoot, device: "Test", mayCreate: true)
    let directory = try #require(try await keeper.open())
    #expect(directory.usesNodeRoots)
    await keeper.close()
    let originalAccess = try await sharing.access(tree: directory.id)
    let shared = try await sharing.setAccess(tree: directory.id, target: .everyone, access: "read")
    #expect(shared.entries != originalAccess.entries)
    let restored = try await sharing.setAccess(tree: directory.id, target: .everyone, access: "none")
    #expect(restored.entries == originalAccess.entries)
}

@Test("Browse and publish offline edits through the converted replica coordinator")
func convertedBrowseSession() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let address = env["STORY_REPLICA_URL"] else { return }
    let id = try #require(env["STORY_REPLICA_TREE"])
    let client = ProtocolClient(origin: try #require(URL(string: address)), credential: try #require(env["STORY_REPLICA_TOKEN"]))
    let account = try await client.account().account
    #expect(account.configuration.usesNodeRoots)
    try await exerciseSharing(client: client, account: account)
    #expect(account.community.id == id)
    #expect(account.community.usesNodeRoots)
    let located = try await client.resolve(path: "/Today")
    #expect(located.enclosingTree.usesNodeRoots)
    #expect(located.ref.stableKey == #"[["id","today"]]"#)
    let tree = try await client.descriptor(tree: id).tree
    #expect(tree.usesNodeRoots)
    let saved = try JSONEncoder().encode(tree)
    #expect(try JSONDecoder().decode(ProtocolTreeDescriptor.self, from: saved) == tree)
    let session = try await TreeSession.open(tree, client: client, settings: .browse())
    #expect(await session.workingTree.hasUnloadedDirectories())
    #expect(try await session.workingTree.currentSnapshot().root == tree.root)
    let nested = try await session.provider.openDocument(WorkspaceReference(tree: TreeID(rawValue: id), path: "/Archive/Note"))
    #expect(try await nested.snapshot().source.contains("Nested note"))
    #expect(try await session.workingTree.currentSnapshot().root == tree.root)
    await nested.close()
    let reference = WorkspaceReference(tree: TreeID(rawValue: id), path: "/Today")
    let document = try await session.provider.openDocument(reference)
    #expect(try await document.snapshot().source.contains("Native successor"))
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let storage = TreeReplicaStorage(root: home.appending(path: "tree"), format: "6",
        recoveryArchive: { home.appending(path: "archive") }, recoveryName: "Tree", changeLogRecoveryName: "Sync")
    let settings = TreeSessionSettings.replica(storage, changeLog: home.appending(path: "log"))
    let replica = try await TreeSession.open(tree, client: client, settings: settings)
    let coordinator = try #require(replica.coordinator)
    let runner = HostWatchRunner(client: client, tree: id, coordinator: coordinator).start()
    defer { runner.cancel() }
    let follow = session.follow(after: nil)
    defer { follow.cancel() }
    let response = try await client.submitNodeUpdates(tree: id, base: tree.update, updates: [[
        "authoredAt": .string(Date().ISO8601Format(.init(includingFractionalSeconds: true))),
        "operations": .array([.object([
            "kind": .string("replace"),
            "at": .object(["path": .array([.string("Today")]), "range": .array([.number(0), .number(0)])]),
            "value": .string("Followed in Browse\n")
        ])])
    ]])
    for _ in 0..<100 {
        if try await session.workingTree.heads().acceptedUpdate == response.head.commitId { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(try await session.workingTree.heads().acceptedUpdate == response.head.commitId)
    #expect(try await document.snapshot().source.contains("Followed in Browse"))
    for _ in 0..<100 {
        if try await coordinator.watchCursor() == response.head.commitId { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    runner.cancel()
    await runner.value
    #expect(try await coordinator.watchCursor() == response.head.commitId)
    await coordinator.close()
    await replica.workingTree.close()
    // A tree placed before its host moved to node roots is placed again from what the host has now.
    let old = ProtocolTreeDescriptor(id: id, kind: "ordinary", root: tree.root, access: tree.access, canonical: tree.canonical, update: "up_before")
    let late = TreeReplicaStorage(root: home.appending(path: "late/tree"), format: "6",
        recoveryArchive: { home.appending(path: "late/archive") }, recoveryName: "Tree", changeLogRecoveryName: "Sync")
    let again = try await TreeSession.open(old, client: client, settings: .replica(late, changeLog: home.appending(path: "late/log")))
    #expect(again.tree.usesNodeRoots)
    #expect(try await again.workingTree.heads().acceptedUpdate == response.head.commitId)
    await again.coordinator?.close()
    await again.workingTree.close()
    // One that still opens as it was saved is left alone, since it may hold edits to send.
    let marker = home.appending(path: "late/tree/wire-format")
    #expect(try String(contentsOf: marker, encoding: .utf8) == "6-nodes")
    try "6".write(to: marker, atomically: true, encoding: .utf8)
    let kept = try await TreeSession.open(old, client: client, settings: .replica(late, changeLog: home.appending(path: "late/log")))
    #expect(!kept.tree.usesNodeRoots)
    #expect(try String(contentsOf: marker, encoding: .utf8) == "6")
    #expect(!FileManager.default.fileExists(atPath: home.appending(path: "late/archive").path))
    await kept.coordinator?.close()
    await kept.workingTree.close()
    let offline = ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!)
    var disconnected = settings
    disconnected.transportAvailable = false
    let reopened = try await TreeSession.open(tree, client: offline, settings: disconnected)
    #expect(try await reopened.workingTree.heads().acceptedRoot == response.head.root)
    let persisted = try await reopened.provider.openDocument(reference)
    #expect(try await persisted.snapshot().source.contains("Followed in Browse"))
    let games = WorkspaceReference(tree: TreeID(rawValue: id), path: "/games")
    let offlineGames = try await reopened.provider.collectionRows(games)
    let gameNode = try await reopened.provider.resolve(games)
    guard case let .collection(_, count) = gameNode.surface else {
        Issue.record("Typed node presented as an ordinary folder")
        return
    }
    #expect(count == offlineGames.rows.values.reduce(0) { $0 + $1.count })
    #expect(offlineGames.rows.values.flatMap { $0 }.contains { $0["name"] == .string("Shogi") })
    let original = try await persisted.snapshot()
    let at = try #require(original.source.range(of: "Followed in Browse"))
    let offset = original.source[..<at.lowerBound].utf8.count
    let edited = try await persisted.admit(patch: .init(baseContentRevision: original.contentRevision, edits: [
        .init(utf8Range: offset..<offset + 8, replacement: "Café", expected: "Followed"),
        .init(utf8Range: (offset + 12)..<(offset + 18), replacement: "Berlin", expected: "Browse")
    ]))
    #expect(edited.source.contains("Café in Berlin"))
    let second = try await persisted.admit(source: edited.source + "After restart\n", baseContentRevision: edited.contentRevision)
    var page = try #require(ProtocolPage.parse(Data(second.source.utf8)))
    page = page.setting("score", to: .integer(1)).setting("temporary", to: .string("draft")).setting("category", to: .string("game"))
    let third = try await persisted.admit(source: String(decoding: page.canonicalFile, as: UTF8.self), baseContentRevision: second.contentRevision)
    page = page.setting("score", to: .integer(2)).setting("temporary", to: nil)
    page = page.setting("score", to: nil).setting("score", to: .integer(2))
    let authored = String(decoding: page.canonicalFile, as: UTF8.self).replacingOccurrences(of: "score: 2", with: "score: 2 # local comment")
    let fourth = try await persisted.admit(source: authored, baseContentRevision: third.contentRevision)
    #expect(fourth.source.contains("# local comment"))
    let phrase = try #require(fourth.source.range(of: "After restart"))
    let start = fourth.source[..<phrase.lowerBound].utf8.count
    let fifth = try await persisted.admit(patch: .init(baseContentRevision: fourth.contentRevision,
        edits: [.init(utf8Range: start..<start + 5, replacement: "after", expected: "After")],
        moves: [.init(source: start..<start + 5, anchor: start + 6..<start + 13, side: .after),
                .init(source: start + 5..<start + 6, anchor: start..<start + 5, side: .before)]))
    #expect(fifth.source.contains("restart after"))
    let end = fifth.source.utf8.count
    let sixth = try await persisted.admit(patch: .init(baseContentRevision: fifth.contentRevision, edits: [
        .init(utf8Range: end..<end, replacement: "restart", copies: [.init(source: start..<start + 7, replacement: 0..<7)])
    ]))
    let seventh = try await persisted.admit(patch: .init(baseContentRevision: sixth.contentRevision, edits: [
        .init(utf8Range: end..<end + 7, replacement: "restart again", lineage: [.init(source: end..<end + 7, replacement: 0..<7)])
    ]))
    #expect(seventh.source.hasSuffix("restart again"))
    let other = try await reopened.provider.openDocument(WorkspaceReference(tree: TreeID(rawValue: id), path: "/Archive/Note"))
    let copy = try await #require(reopened.coordinator).copyDocument(other.snapshot())
    let copied = try #require(copy.source.range(of: "Nested note"))
    let begin = copy.source[..<copied.lowerBound].utf8.count
    let insertion = seventh.source.utf8.count
    func paste(_ source: WorkspaceCopyDocument) -> WorkspaceDocumentPatch {
        .init(baseContentRevision: seventh.contentRevision, edits: [
            .init(utf8Range: insertion..<insertion, replacement: "Nested note",
                  copies: [.init(source: begin..<begin + 11, replacement: 0..<11, document: source)])
        ])
    }
    var stale = copy
    stale.source += " changed elsewhere"
    do {
        _ = try await persisted.admit(patch: paste(stale))
        Issue.record("Stale source was accepted")
    } catch is ProtocolValidationError { }
    #expect(try await persisted.snapshot().source == seventh.source)
    let eighth = try await persisted.admit(patch: paste(copy))
    #expect(eighth.source.hasSuffix("restart againNested note"))
    let origin = try await other.snapshot()
    let move = try WorkspaceDocumentTransfer(origin: origin, destination: eighth,
        moves: [
            .init(source: begin..<begin + 7, anchor: .init(document: .destination, range: insertion..<insertion + 6), side: .before),
            .init(source: begin + 7..<begin + 11, anchor: .init(document: .origin, range: begin..<begin + 7), side: .after)
        ],
        edits: [.init(document: .origin, edit: .init(utf8Range: begin..<begin + 6, replacement: "Moved!",
            lineage: [.init(source: begin + 4..<begin + 6, replacement: 3..<5)])),
                .init(document: .destination, edit: .init(utf8Range: insertion..<insertion + 6, replacement: "Second"))],
        originSource: origin.source.replacingOccurrences(of: "Nested note", with: ""),
        destinationSource: seventh.source + "Moved! noteSecond note")
    let moved = try #require(try await other.admit(transfer: move))
    #expect(moved.origin.source == move.originSource)
    let transferred = moved.destination
    let empty = moved.origin.source.utf8.count
    let back = try WorkspaceDocumentTransfer(origin: transferred, destination: moved.origin,
        moves: [.init(source: insertion + 18..<insertion + 22,
                      anchor: .init(document: .destination, range: empty..<empty), side: .before)],
        edits: [.init(document: .origin, edit: .init(utf8Range: insertion..<insertion + 6, replacement: "First!"))],
        originSource: String(transferred.source.dropLast(4)).replacingOccurrences(of: "Moved!", with: "First!"), destinationSource: moved.origin.source + "note")
    let returned = try #require(try await persisted.admit(transfer: back))
    #expect(returned.destination.source == moved.origin.source + "note")
    let copiedBack = try await #require(reopened.coordinator).copyDocument(returned.destination)
    let restoreAt = returned.origin.source.utf8.count
    _ = try await persisted.admit(patch: .init(baseContentRevision: returned.origin.contentRevision, edits: [
        .init(utf8Range: restoreAt..<restoreAt, replacement: "note",
              copies: [.init(source: empty..<empty + 4, replacement: 0..<4, document: copiedBack)])
    ]))
    let current = try await persisted.snapshot()
    #expect(current.source == transferred.source.replacingOccurrences(of: "Moved!", with: "First!"))
    let anchor = current.source.utf8.count
    let mixed = try await persisted.admit(patch: .init(baseContentRevision: current.contentRevision, edits: [
        .init(utf8Range: anchor..<anchor, replacement: " (restart — note)", copies: [
            .init(source: start..<start + 7, replacement: 2..<9),
            .init(source: empty..<empty + 4, replacement: 14..<18, document: copiedBack)
        ])
    ]))
    await other.close()
    #expect(mixed.source.hasSuffix("restart againFirst! noteSecond note (restart — note)"))
    let middle = anchor + 5
    let split = try await persisted.admit(patch: .init(baseContentRevision: mixed.contentRevision, edits: [
        .init(utf8Range: middle..<middle, replacement: "restart!", copies: [
            .init(source: anchor + 2..<anchor + 9, replacement: 0..<7)
        ])
    ]))
    #expect(split.source.hasSuffix("(resrestart!tart — note)"))
    let res = anchor + 2
    let note = split.source.utf8.count - 5
    let final = try await persisted.admit(patch: .init(baseContentRevision: split.contentRevision, edits: [
        .init(utf8Range: res..<res + 3, replacement: "note", copies: [
            .init(source: note..<note + 4, replacement: 0..<4)
        ]),
        .init(utf8Range: note..<note + 4, replacement: "res", copies: [
            .init(source: res..<res + 3, replacement: 0..<3)
        ])
    ]))
    #expect(final.source.hasSuffix("(noterestart!tart — res)"))
    let amended = final.source.replacingOccurrences(of: "# local comment", with: "# pending comment")
    let pending = try await persisted.admit(source: amended, baseContentRevision: final.contentRevision)
    #expect(pending.contentRevision != final.contentRevision)
    #expect(pending.source.contains("# pending comment"))
    await persisted.close()
    let journal = try await #require(reopened.coordinator).changeLog().retained()
    try #require(journal.count == 14)
    #expect(throws: (any Error).self) { try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: home.appending(path: "log")) }
    let last = try #require(journal.last)
    #expect(journal[11].nodeBody?.operations.count == 5)
    #expect(journal[12].nodeBody?.operations.count == 3)
    #expect(last.nodeBody?.operations.count == 4)
    #expect(journal[8].nodeBody?.operations.count == 4)
    #expect(journal[8].nodeBody?.transferOrigin == ["Archive", "Note"])
    await reopened.coordinator?.close()
    let interrupted = try UpdateCoordinator(workingTree: reopened.workingTree,
        transport: ProtocolReplicaTransport(client: client), stateRoot: home.appending(path: "log"),
        platformObjectStore: reopened.workingTree, faultInjector: LoseNodeReply())
    _ = try await interrupted.syncOnce()
    let accepted = try await client.descriptor(tree: id).tree
    #expect(accepted.update != response.head.commitId)
    #expect(accepted.root == last.candidate.root)
    #expect(try await reopened.workingTree.heads().acceptedUpdate == response.head.commitId)
    await interrupted.close()
    #expect(throws: (any Error).self) { try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: home.appending(path: "log")) }
    await reopened.workingTree.close()
    let resumed = try await TreeSession.open(tree, client: client, settings: settings)
    let publisher = try #require(resumed.coordinator)
    let retained = try await resumed.provider.openDocument(reference)
    #expect(try await retained.snapshot().source == amended)
    let result = try await publisher.syncOnce()
    try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: home.appending(path: "log"))
    #expect(try await client.descriptor(tree: id).tree.update == accepted.update)
    #expect(try await resumed.workingTree.heads().acceptedUpdate == accepted.update, "\(result)")
    #expect(try await retained.snapshot().source == amended)
    await publisher.setTransportAvailable(false)
    let installed = try await retained.snapshot()
    let spelling = installed.source.replacingOccurrences(of: "# pending comment", with: "# revised locally")
    let recordsBefore = try await publisher.changeLog().retained().map(\.change)
    let respelled = try await retained.admit(source: spelling, baseContentRevision: installed.contentRevision)
    #expect(respelled.source.contains("# revised locally"))
    let recordsAfter = try await publisher.changeLog().retained().map(\.change)
    #expect(recordsAfter == recordsBefore)
    #expect(respelled.contentRevision != installed.contentRevision)
    #expect(try await resumed.workingTree.heads().acceptedRoot == accepted.root)
    try await resumed.provider.appendRowEdits([
        .set(table: "Game", row: #"[["id","g"]]"#, field: "name", before: .string("Shogi"), value: .string("Chess"), at: nil)
    ], to: games)
    #expect(try await resumed.provider.collectionRows(games).rows.values.flatMap { $0 }.contains { $0["name"] == .string("Chess") })
    #expect(await publisher.pendingRowEdits(collection: "/games").count == 1)
    await retained.close()
    await publisher.close()
    await resumed.workingTree.close()
    let queued = try await TreeSession.open(tree, client: client, settings: disconnected)
    let rows = try #require(queued.coordinator)
    #expect(try await rows.sourceSnapshot(reference).source == spelling)
    #expect(await rows.pendingRowEdits(collection: "/games").count == 1)
    #expect(try await client.descriptor(tree: id).tree.update == accepted.update)
    let sparse = try await TreeSession.open(accepted, client: client, settings: .browse())
    let beforeRows = try await sparse.provider.collectionRows(games)
    #expect(beforeRows.rows.values.flatMap { $0 }.contains { $0["name"] == .string("Shogi") })
    #expect(await sparse.workingTree.hasUnloadedDirectories())
    let watchRows = HostWatchRunner(client: client, tree: id, coordinator: rows).start()
    defer { watchRows.cancel() }
    await rows.setTransportAvailable(true)
    for _ in 0..<100 {
        if await rows.pendingRowEdits(collection: "/games").isEmpty { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    #expect(await rows.pendingRowEdits(collection: "/games").isEmpty)
    #expect(await rows.refusedRowEdits() == nil)
    let changed = try await queued.provider.collectionRows(games)
    #expect(changed.rows.values.flatMap { $0 }.contains { $0["name"] == .string("Chess") })
    // Reconnect after missing a typed edit. Do not fetch Archive until search.
    let afterRow = try await client.descriptor(tree: id).tree
    let reconnect = sparse.follow(after: accepted.update)
    for _ in 0..<100 {
        if try await sparse.workingTree.heads().acceptedUpdate == afterRow.update { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    reconnect.cancel()
    await reconnect.value
    #expect(try await sparse.workingTree.heads().acceptedUpdate == afterRow.update)
    #expect(await sparse.workingTree.hasUnloadedDirectories())
    let received = try await sparse.provider.collectionRows(games)
    #expect(received.rows == changed.rows)
    let sidebar = try await sparse.provider.search("", in: TreeID(rawValue: id))
    let folder = try #require(sidebar.first { $0.reference.path == "/Archive" })
    #expect(folder.modifiedAt != nil)
    #expect(sidebar.filter { $0.reference.path == "/Archive/Note" }.count == 1)
    await sparse.workingTree.close()
    let race = try await client.submitNodeUpdates(tree: id, base: accepted.update, updates: [[
        "authoredAt": .string(ProtocolEntryTime.now()),
        "operations": .array([.object([
            "kind": .string("replace"),
            "at": .object(["path": .array([.string("games")]), "field": .string("name"),
                           "row": .object(["table": .string("Game"), "key": .string(#"[["id","g"]]"#)])]),
            "value": .string("Go")
        ])])
    ]])
    #expect(race.head.conflicted)
    for _ in 0..<100 {
        if try await queued.workingTree.heads().acceptedUpdate == race.head.commitId { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    let inspection = try await rows.inspectChoices()
    let choice = try #require(inspection.decisions.first)
    #expect(choice.path == "/games")
    #expect(choice.child?.field == "name")
    #expect(choice.child?.table == "Game")
    #expect(choice.alternatives.count == 2)
    let otherVersion = try #require(choice.alternatives.first { $0.id != choice.selected })
    let draft = ConflictReviewDraft(snapshot: inspection, decision: choice, alternative: otherVersion.id)
    #expect(try await rows.previewReviewDraft(draft).changes.count == 1)
    try await rows.applyReviewDraft(draft)
    let resolved = try await client.descriptor(tree: id).tree
    #expect(!resolved.conflicted)
    #expect(resolved.root != inspection.root)
    #expect(resolved.update != inspection.state)
    #expect(try await rows.inspectChoices().decisions.isEmpty)
    #expect(try await rows.reviewDrafts().isEmpty)
    func rewriteNote(_ text: String) async throws {
        _ = try await client.submitNodeUpdates(tree: id, base: resolved.update, updates: [[
            "authoredAt": .string(ProtocolEntryTime.now()),
            "operations": .array([.object([
                "kind": .string("replace"), "value": .string(text),
                "at": .object(["path": .array([.string("Archive"), .string("Note")]),
                               "range": .array([.number(0), .number(4)])])
            ])])
        ]])
    }
    try await rewriteNote("first")
    try await rewriteNote("second")
    let conflict = try await client.descriptor(tree: id).tree
    try #require(conflict.conflicted)
    for _ in 0..<100 {
        if try await queued.workingTree.heads().acceptedUpdate == conflict.update { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    let texts = try await rows.inspectChoices()
    let noteChoice = try #require(texts.decisions.first)
    #expect(noteChoice.kind == "text")
    let visible = try #require(try await rows.reviewCurrentText(at: "/Archive/Note", root: texts.root))
    #expect(String(decoding: visible, as: UTF8.self).hasSuffix("first"))
    let alternate = try #require(noteChoice.alternatives.first { $0.id != noteChoice.selected })
    let editedDraft = ConflictReviewDraft(snapshot: texts, decision: noteChoice, alternative: alternate.id, source: "first and second")
    try await rows.applyReviewDraft(editedDraft)
    #expect(try await rows.inspectChoices().decisions.isEmpty)
    #expect(try await rows.reviewDrafts().isEmpty)
    try await exerciseRowChoices(client: client, id: id, rows: rows, queued: queued, games: games)
    try await exerciseMembership(session: queued, rows: rows, games: games)
    try await resolvePageAndFile(client: client, id: id, rows: rows, tree: queued.workingTree)
    watchRows.cancel()
    await watchRows.value
    try await exerciseSidebar(session: queued, rows: rows, client: client, id: id, settings: disconnected)
    try await exerciseLostBurst(client: client, id: id)
    try await exerciseTwoReplicas(client: client, id: id)
    await document.close()
    follow.cancel()
    await follow.value
    await session.workingTree.close()
}

private func exerciseRowChoices(client: ProtocolClient, id: String, rows: UpdateCoordinator, queued: TreeSession,
                                games: WorkspaceReference) async throws {
    // The fixture's second game gives its key up to the one made below.
    try await queued.provider.appendRowEdits([.delete(table: "Game", row: #"[["id","h"]]"#)], to: games)
    for _ in 0..<100 {
        if await rows.pendingRowEdits(collection: "/games").isEmpty { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    try #require(await rows.pendingRowEdits(collection: "/games").isEmpty)
    for _ in 0..<100 {
        if try await queued.workingTree.heads().acceptedUpdate == client.descriptor(tree: id).tree.update { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    let gameBase = try await client.descriptor(tree: id).tree.update
    try await queued.provider.appendRowEdits([.delete(table: "Game", row: #"[["id","g"]]"#)], to: games)
    for _ in 0..<100 {
        if await rows.pendingRowEdits(collection: "/games").isEmpty { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    try #require(await rows.pendingRowEdits(collection: "/games").isEmpty)
    let againstDeletion = try await client.submitNodeUpdates(tree: id, base: gameBase, updates: [[
        "authoredAt": .string(ProtocolEntryTime.now()),
        "operations": .array([.object([
            "kind": .string("replace"),
            "at": .object(["path": .array([.string("games")]), "field": .string("name"),
                           "row": .object(["table": .string("Game"), "key": .string(#"[["id","g"]]"#)])]),
            "value": .string("Baduk")
        ])])
    ]])
    try #require(againstDeletion.head.conflicted)
    for _ in 0..<100 {
        if try await queued.workingTree.heads().acceptedUpdate == againstDeletion.head.commitId { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    let deleted = try await rows.inspectChoices()
    let rowChoice = try #require(deleted.decisions.first)
    #expect(rowChoice.child?.table == "Game")
    #expect(rowChoice.child?.field == nil)
    let restore = try #require(rowChoice.alternatives.first { $0.id != rowChoice.selected })
    try await rows.applyReviewDraft(.init(snapshot: deleted, decision: rowChoice, alternative: restore.id))
    #expect(try await rows.inspectChoices().decisions.isEmpty)
    #expect(try await queued.provider.collectionRows(games).rows.values.flatMap { $0 }.contains { $0["name"] == .string("Baduk") })
    try await queued.provider.appendRowEdits([
        .create(table: "Game", row: #"[["id","h"]]"#, values: ["id": .string("h"), "name": .string("Chess")], at: nil)
    ], to: games)
    for _ in 0..<100 {
        if await rows.pendingRowEdits(collection: "/games").isEmpty { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    try #require(await rows.pendingRowEdits(collection: "/games").isEmpty)
    let uniqueBase = try await client.descriptor(tree: id).tree.update
    for key in ["h", "g"] {
        _ = try await client.submitNodeUpdates(tree: id, base: uniqueBase, updates: [[
            "authoredAt": .string(ProtocolEntryTime.now()),
            "operations": .array([.object([
                "kind": .string("replace"),
                "at": .object(["path": .array([.string("games")]), "field": .string("name"),
                               "row": .object(["table": .string("Game"), "key": .string(#"[["id","\#(key)"]]"#)])]),
                "value": .string("Go")
            ])])
        ]])
    }
    let constraint = try await client.descriptor(tree: id).tree
    try #require(constraint.conflicted)
    for _ in 0..<100 {
        if try await queued.workingTree.heads().acceptedUpdate == constraint.update { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    let options = try await rows.inspectChoices()
    let unique = try #require(options.decisions.first)
    #expect(unique.kind == "typed-node")
    let otherState = try #require(unique.alternatives.first { $0.id != unique.selected })
    let repair = ConflictReviewDraft(snapshot: options, decision: unique, alternative: otherState.id)
    #expect(try await rows.previewReviewDraft(repair).changes.count == 2)
    try await rows.applyReviewDraft(repair)
    #expect(try await rows.inspectChoices().decisions.isEmpty)
}

private func exerciseMembership(session: TreeSession, rows: UpdateCoordinator, games: WorkspaceReference) async throws {
    let list = #"[["id","f"]]"#
    func publish(_ edits: [RowEdit]) async throws -> SchemaRow {
        try await session.provider.appendRowEdits(edits, to: games)
        for _ in 0..<100 {
            if await rows.pendingRowEdits(collection: "/games").isEmpty { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        try #require(await rows.pendingRowEdits(collection: "/games").isEmpty)
        #expect(await rows.refusedRowEdits() == nil)
        let collection = try await session.provider.collectionRows(games)
        return try #require(collection.rows["List"]?.first)
    }
    // Only the host checks this uniqueness constraint. A refusal must
    // retire the rejected overlay and allow the next batch through.
    try await session.provider.appendRowEdits([
        .set(table: "Game", row: #"[["id","h"]]"#, field: "name", before: .string("Chess"), value: .string("Go"), at: nil)
    ], to: games)
    for _ in 0..<100 {
        if await rows.refusedRowEdits() != nil { break }
        try await Task.sleep(for: .milliseconds(50))
    }
    try #require(await rows.refusedRowEdits() != nil)
    #expect(await rows.pendingRowEdits(collection: "/games").isEmpty)
    #expect(try await session.provider.collectionRows(games).rows["Game"]?.contains { $0["name"] == .string("Chess") } == true)
    let ordered = try await publish([
        .connect(table: "List", row: list, field: "games", member: .string("g"), at: nil),
        .connect(table: "List", row: list, field: "games", member: .string("h"), at: nil),
        .move(table: "List", row: list, field: "games", member: .string("h"), after: nil, at: nil)
    ])
    #expect(ordered["games"] == .array([.string("h"), .string("g")]), "\(ordered)")
    let empty = try await publish([
        .disconnect(table: "List", row: list, field: "games", member: .string("g"), at: nil),
        .disconnect(table: "List", row: list, field: "games", member: .string("h"), at: nil)
    ])
    #expect(empty["games"] == nil)
    // Its name, which a mutation set before this began, is untouched.
    #expect(empty["name"] == .string("Best"))
}

private func resolvePageAndFile(client: ProtocolClient, id: String, rows: UpdateCoordinator, tree: WorkingTree) async throws {
    for kind in ["property", "file"] {
        let base = try await client.descriptor(tree: id).tree.update
        for version in [3, 4] {
            var operation: [String: ProtocolReadValue] = ["kind": .string("replace")]
            if kind == "property" {
                operation["at"] = .object(["path": .array([.string("Today")]), "field": .string("score")])
                operation["value"] = .number(Double(version))
            } else {
                let bytes = Data([0, UInt8(version), 255])
                operation["at"] = .object(["path": .array([.string("sample.bin")])])
                operation["value"] = .object(["file": .string(ProtocolObjectCodec.hash(bytes)),
                    "supply": .array([.object(["bytes": .string(bytes.base64EncodedString())])])])
            }
            _ = try await client.submitNodeUpdates(tree: id, base: base, updates: [[
                "authoredAt": .string(ProtocolEntryTime.now()), "operations": .array([.object(operation)])
            ]])
        }
        let head = try await client.descriptor(tree: id).tree
        try #require(head.conflicted)
        for _ in 0..<100 {
            if try await tree.heads().acceptedUpdate == head.update { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let snapshot = try await rows.inspectChoices()
        let choice = try #require(snapshot.decisions.first)
        #expect(choice.kind == kind)
        let version = try #require(choice.alternatives.first { $0.id != choice.selected })
        try await rows.applyReviewDraft(.init(snapshot: snapshot, decision: choice, alternative: version.id))
        #expect(try await rows.inspectChoices().decisions.isEmpty)
        let current = try await client.descriptor(tree: id).tree
        #expect(!current.conflicted)
        if kind == "file" {
            #expect(try await rows.reviewCurrentText(at: "/sample.bin", root: current.root) == Data([0, 4, 255]))
        }
    }
}

@Test("Alongside opens a converted accepted page with only Story Sync available")
func convertedAlongsideSession() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let address = env["STORY_LOOPBACK_URL"] else { return }
    let id = try #require(env["STORY_LOOPBACK_TREE"])
    let reads = ProtocolClient(origin: try #require(URL(string: address)), credential: try #require(env["STORY_LOOPBACK_TOKEN"]))
    let descriptor = try await reads.descriptor(tree: id).tree
    #expect(descriptor.usesNodeRoots)
    let host = ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!)
    let log = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: log) }
    let settings = TreeSessionSettings.alongsideStorySync(reads: reads, tree: id, folder: nil,
        changeLog: log, transportAvailable: false)
    let session = try await TreeSession.open(descriptor, client: host, settings: settings)
    #expect(try await session.workingTree.heads().acceptedRoot == env["STORY_LOOPBACK_ROOT"])
    let doc = try await session.provider.openDocument(WorkspaceReference(tree: TreeID(rawValue: id), path: "/local"))
    #expect(try await doc.snapshot().source.contains("First"))
    await doc.close()
    await session.coordinator?.close()
    await session.workingTree.close()
}

@Test("A failed archive cannot relabel a pending log for reset history")
func convertedLogRecovery() throws {
    let base = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: base) }
    let root = base.appending(path: "current")
    let archive = base.appending(path: "archive")
    let marker = root.appending(path: "wire-format")
    let pending = root.appending(path: "pending")
    let manager = FileManager.default
    try manager.createDirectory(at: root, withIntermediateDirectories: true)
    try Data("6".utf8).write(to: marker)
    try Data("recover me".utf8).write(to: pending)
    let storage = TreeReplicaStorage(root: root, format: "6", recoveryArchive: { archive },
        recoveryName: "Sync", changeLogRecoveryName: "Sync")
    let json = """
    {"id":"tr_bbbbbbbbbbbbbbbbbbbbbbbbbb","access":"write","flags":[],"canonical":null,
     "root":"sha256:\(String(repeating: "a", count: 64))","commitId":"1","conflicted":false}
    """
    let descriptor = try JSONDecoder().decode(ProtocolTreeDescriptor.self, from: Data(json.utf8))
    let sync = root.appending(path: "sync")
    try manager.createDirectory(at: sync, withIntermediateDirectories: true)
    let rows = sync.appending(path: "row-changes.json")
    try Data(#"{"pending":[{"id":"local","collection":"/games","edits":[]}]}"#.utf8).write(to: rows)
    #expect(throws: (any Error).self) { try storage.prepareChangeLog(for: descriptor) }
    #expect(manager.fileExists(atPath: rows.path))
    #expect(!manager.fileExists(atPath: archive.path))
    try manager.removeItem(at: rows)
    let control = sync.appending(path: "update-control.json")
    try Data(#"{"schema":5,"attemptTip":"uncertain","settled":[]}"#.utf8).write(to: control)
    #expect(throws: (any Error).self) { try storage.prepareChangeLog(for: descriptor) }
    #expect(!manager.fileExists(atPath: archive.path))
    try manager.removeItem(at: control)
    try Data("occupied".utf8).write(to: archive)
    #expect(throws: (any Error).self) { try storage.prepareChangeLog(for: descriptor) }
    #expect(try String(contentsOf: marker, encoding: .utf8) == "6")
    #expect(try String(contentsOf: pending, encoding: .utf8) == "recover me")
    try manager.removeItem(at: archive)
    _ = try storage.prepareChangeLog(for: descriptor)
    #expect(try String(contentsOf: archive.appending(path: "Sync/pending"), encoding: .utf8) == "recover me")
    #expect(try String(contentsOf: marker, encoding: .utf8) == "6-nodes")
    try Data("new edit".utf8).write(to: pending)
    _ = try storage.prepareChangeLog(for: descriptor)
    #expect(try String(contentsOf: pending, encoding: .utf8) == "new edit")
}

private func exerciseSidebar(session: TreeSession, rows: UpdateCoordinator, client: ProtocolClient, id: String,
                             settings: TreeSessionSettings) async throws {
    await rows.setTransportAvailable(false)
    let base = try await client.descriptor(tree: id).tree
    let root = WorkspaceReference(tree: TreeID(rawValue: id), path: "/")
    let first = try #require(try await session.provider.perform(.createMarkdown(parent: root, name: "Draft", source: "Hello")))
    let second = try #require(try await session.provider.perform(.rename(reference: first.reference, name: "Published")))
    let doc = try await session.provider.openDocument(second.reference)
    let before = try await doc.snapshot()
    _ = try await doc.admit(source: before.source + " 🌱", baseContentRevision: before.contentRevision)
    await doc.close()
    await rows.close()
    await session.workingTree.close()
    let restarted = try await TreeSession.open(base, client: client, settings: settings)
    let publisher = try #require(restarted.coordinator)
    #expect(try await publisher.sourceSnapshot(second.reference).source.hasSuffix("Hello 🌱"))
    // Another device changes the root page while this client is offline.
    _ = try await client.submitNodeUpdates(tree: id, base: base.update, updates: [[
        "authoredAt": .string(ProtocolEntryTime.now()), "operations": .array([.object([
            "kind": .string("replace"), "at": .object(["range": .array([.number(0), .number(0)])]),
            "value": .string("Peer edit\n")
        ])])
    ]])
    await publisher.setTransportAvailable(true)
    let result = try await publisher.syncOnce()
    let head = try await client.descriptor(tree: id).tree
    #expect(!head.conflicted)
    #expect(try await restarted.workingTree.heads().acceptedRoot == head.root, "\(result)")
    let peer = try #require(try await publisher.reviewCurrentText(at: "/", root: head.root))
    #expect(String(decoding: peer, as: UTF8.self).contains("Peer edit"))
    let created = try #require(try await publisher.reviewCurrentText(at: "/Published", root: head.root))
    #expect(String(decoding: created, as: UTF8.self).contains("Hello 🌱"))
    #expect(try await publisher.reviewCurrentText(at: "/Draft", root: head.root) == nil)
    await publisher.close()
    await restarted.workingTree.close()
}

private struct LoseAcceptedResponse: UpdateFaultInjector {
    func reached(_ point: UpdateFailurePoint) throws {
        if point == .afterServerAcceptance { throw URLError(.networkConnectionLost) }
    }
}

private func exerciseLostBurst(client: ProtocolClient, id: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let treeID = TreeID(rawValue: id)
    let base = try await client.descriptor(tree: id).tree
    let snapshot = try await client.snapshot(tree: id, root: base.root)
    let storage = home.appending(path: "tree")
    let log = home.appending(path: "queue")
    let tree = try await WorkingTree.open(at: storage, tree: treeID)
    try await tree.initializeFromSystem(SnapshotBridge.replacement(snapshot: snapshot, tree: treeID, update: base.update))
    let transport = ProtocolReplicaTransport(client: client)
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: log,
        faultInjector: LoseAcceptedResponse(), publicationDelay: .seconds(3600), publicationMaxDelay: .seconds(3600))
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let page = WorkspaceReference(tree: treeID, path: "/")
    let doc = try await provider.openDocument(page)
    var current = try await doc.snapshot()
    let start = current.source
    let parts = ["\n- ", "Tea", " ☕", "\n- ", "Train", "\n"]
    for part in parts {
        let end = current.source.utf8.count
        current = try await doc.admit(patch: .init(baseContentRevision: current.contentRevision,
            edits: [.init(utf8Range: end..<end, replacement: part)]))
    }
    _ = try await queue.syncOnce()
    let committed = try await client.descriptor(tree: id).tree
    try #require(committed.update != base.update)
    #expect(try await tree.heads().acceptedUpdate == base.update)
    await doc.close()
    await queue.close()
    await tree.close()

    let fresh = try await WorkingTree.open(at: storage, tree: treeID)
    let recovered = try UpdateCoordinator(workingTree: fresh, transport: transport, stateRoot: log)
    let expected = start + parts.joined()
    #expect(try await recovered.sourceSnapshot(page).source == expected)
    let result = try await recovered.syncOnce()
    #expect(try await fresh.heads().acceptedUpdate == committed.update, "\(result)")
    #expect(try await client.descriptor(tree: id).tree.update == committed.update)
    #expect(try await recovered.sourceSnapshot(page).source == expected)
    let remote = try #require(try await recovered.reviewCurrentText(at: "/", root: committed.root))
    #expect(remote == Data(expected.utf8))
    try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: log)
    await recovered.close()
    await fresh.close()
}

private func exerciseTwoReplicas(client: ProtocolClient, id: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let initial = try await client.descriptor(tree: id).tree
    func open(_ name: String, offline: Bool = false) async throws -> TreeSession {
        let dir = home.appending(path: name)
        let storage = TreeReplicaStorage(root: dir.appending(path: "tree"), format: "6",
            recoveryArchive: { dir.appending(path: "archive") }, recoveryName: "Tree", changeLogRecoveryName: "Sync")
        var settings = TreeSessionSettings.replica(storage, changeLog: dir.appending(path: "log"))
        settings.transportAvailable = !offline
        return try await TreeSession.open(initial, client: offline ? ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!) : client, settings: settings)
    }
    func close(_ session: TreeSession) async {
        await session.coordinator?.close()
        await session.workingTree.close()
    }
    let page = WorkspaceReference(tree: TreeID(rawValue: id), path: "/")
    let mac = try await open("mac")
    let online = try #require(mac.coordinator)
    let desktop = try await mac.provider.openDocument(page)
    let base = try await desktop.snapshot()
    await close(try await open("phone"))
    let disconnected = try await open("phone", offline: true)
    let mobile = try await disconnected.provider.openDocument(page)
    var local = try await mobile.snapshot()
    for text in ["- ", "Offline", " 🚆\n"] {
        let end = local.source.utf8.count
        local = try await mobile.admit(patch: .init(baseContentRevision: local.contentRevision,
            edits: [.init(utf8Range: end..<end, replacement: text)]))
    }
    let prefix = "Morning\n"
    let pageBody = try #require(ProtocolPage.parse(Data(base.source.utf8)))
    let start = base.source.utf8.count - pageBody.body.count
    _ = try await desktop.admit(patch: .init(baseContentRevision: base.contentRevision,
        edits: [.init(utf8Range: start..<start, replacement: prefix)]))
    _ = try await online.syncOnce()
    #expect(try await mobile.snapshot().source == base.source + "- Offline 🚆\n")
    await mobile.close()
    await close(disconnected)
    let phone = try await open("phone")
    let reconnected = try #require(phone.coordinator)
    _ = try await reconnected.syncOnce()
    _ = try await online.recoverWatchGap()
    let head = try await client.descriptor(tree: id).tree
    let expected = String(decoding: base.source.utf8.prefix(start), as: UTF8.self) + prefix +
        String(decoding: pageBody.body, as: UTF8.self) + "- Offline 🚆\n"
    #expect(!head.conflicted)
    #expect(try await desktop.snapshot().source == expected)
    #expect(try await reconnected.sourceSnapshot(page).source == expected)
    #expect(try await online.reviewCurrentText(at: "/", root: head.root) == Data(expected.utf8))
    for session in [mac, phone] {
        #expect(try await session.workingTree.heads().acceptedUpdate == head.update)
        #expect(try await session.workingTree.heads().acceptedRoot == head.root)
    }
    for name in ["mac", "phone"] {
        try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: home.appending(path: name).appending(path: "log"))
    }
    await desktop.close()
    await close(phone)

    // Both writers replace the same word. Review should offer the complete
    // offline draft once, even when it was retained over several keystrokes.
    let note = WorkspaceReference(tree: page.tree, path: "/Published")
    let away = try await open("phone", offline: true)
    let draft = try await away.provider.openDocument(note)
    let live = try await mac.provider.openDocument(note)
    let original = try await live.snapshot()
    try #require(original.source.hasSuffix("Hello 🌱"))
    let offset = original.source.utf8.count - "Hello 🌱".utf8.count
    var edited = try await draft.snapshot()
    for word in ["Good", "Hi", "Good evening", "Good evening!"] {
        let limit = edited.source.utf8.count - " 🌱".utf8.count
        edited = try await draft.admit(patch: .init(baseContentRevision: edited.contentRevision,
            edits: [.init(utf8Range: offset..<limit, replacement: word)]))
    }
    await draft.close()
    await close(away)
    _ = try await live.admit(patch: .init(baseContentRevision: original.contentRevision,
        edits: [.init(utf8Range: offset..<(offset + 5), replacement: "Hi")]))
    _ = try await online.syncOnce()
    let back = try await open("phone")
    let reviewer = try #require(back.coordinator)
    _ = try await reviewer.syncOnce()
    #expect(try await reviewer.sourceSnapshot(note).source.hasSuffix("Hi 🌱"))
    _ = try await online.recoverWatchGap()
    let conflicted = try await client.descriptor(tree: id).tree
    let visible = try await live.snapshot()
    let end = visible.source.utf8.count
    _ = try await live.admit(patch: .init(baseContentRevision: visible.contentRevision,
        edits: [.init(utf8Range: end..<end, replacement: "!")]))
    _ = try await online.syncOnce()
    let continued = try await client.descriptor(tree: id).tree
    try #require(continued.conflicted && continued.update != conflicted.update)
    _ = try await reviewer.recoverWatchGap()
    #expect(try await reviewer.sourceSnapshot(note).source == visible.source + "!")
    let snapshot = try await reviewer.inspectChoices()
    try #require(snapshot.decisions.count == 1)
    let choice = try #require(snapshot.decisions.first)
    let version = try #require(choice.alternatives.first { $0.id != choice.selected })
    let body = try #require(ProtocolPage.parse(Data(visible.source.utf8))).body
    let wordStart = body.count - "Hi 🌱".utf8.count
    #expect(choice.sourceRange == wordStart..<(wordStart + 2))
    #expect(version.value.text == "Good evening!")
    try await reviewer.applyReviewDraft(.init(snapshot: snapshot, decision: choice, alternative: version.id))
    _ = try await online.recoverWatchGap()
    #expect(try await live.snapshot().source == edited.source + "!")
    #expect(try await reviewer.sourceSnapshot(note).source == edited.source + "!")
    #expect(try await reviewer.inspectChoices().decisions.isEmpty)
    await live.close()
    await close(back)
    await close(mac)

    // Identical starting bytes and offline scripts, opposite delivery orders.
    let header = String(decoding: edited.source.utf8.prefix(offset), as: UTF8.self)
    enum Scenario: CaseIterable {
        case independent, overlapping, move, deleteBlock, deleteAll, repeated, moveTwin, copy, transfer, transferAfterMerge, copyAcross, separateMoves, competingMoves, matchingMoves, copyTwin
    }
    struct Selection: Decodable {
        let source: [Int]
        let expected: String
        let anchor: [Int]?
        let side, replacement: String?
        let copy: Bool?
    }
    struct MoveCase: Decodable {
        let seed: String
        let mac, phone: Selection
        let merged: String?
    }
    let fixturePath = try #require(ProcessInfo.processInfo.environment["STORY_EDITOR_FIXTURES"])
    let fixtures = try JSONDecoder().decode([String: MoveCase].self, from: Data(contentsOf: URL(fileURLWithPath: fixturePath)))
    func rehearse(_ order: [String], _ scenario: Scenario) async throws {
        let block = "- Tea\n- Train\n"
        let last = scenario == .repeated ? block : "- Home\n"
        let moving = scenario == .transfer || scenario == .transferAfterMerge
        let across = moving || scenario == .copyAcross
        let extra = across ? block : ""
        let bullets = "- Start\n" + block + extra + "- Work\n" + last
        let seed: String
        let macEdits: [(String, String)]
        let phoneEdits: [(String, String)]
        let macBody: String
        let phoneBody: String
        switch scenario {
        case .separateMoves, .competingMoves, .matchingMoves, .copyTwin, .moveTwin:
            let fixture = try #require(fixtures[String(describing: scenario)])
            seed = fixture.seed
            macEdits = []
            phoneEdits = []
            macBody = fixture.mac.expected
            phoneBody = fixture.phone.expected
        case .independent, .overlapping:
            seed = "Top\nMiddle\nBottom\n"
            macEdits = scenario == .overlapping ? [("Middle", "Middle 🍵"), ("🍵", "🍵 green"), ("green", "green tea")]
                : [("Top", "Top A"), ("Bottom", "Bottom B"), ("Top A", "Top ABC")]
            phoneEdits = [("Middle", "Middle ☕"), ("Middle ☕", "Middle ☕ tea"), ("tea", "coffee")]
            macBody = scenario == .overlapping ? "Top\nMiddle 🍵 green tea\nBottom\n" : "Top ABC\nMiddle\nBottom B\n"
            phoneBody = "Top\nMiddle ☕ coffee\nBottom\n"
        case .move, .deleteBlock, .deleteAll, .repeated, .copy, .transfer, .transferAfterMerge, .copyAcross:
            seed = bullets
            if scenario == .copy {
                phoneEdits = [("- Tea", "- Tea ☕"), ("Train", "Train 🚆"), ("🚆", "🚆 home")]
                phoneBody = "- Start\n- Tea ☕\n- Train 🚆 home\n" + extra + "- Work\n" + last
            } else {
                phoneEdits = [("Tea", "Tea ☕"), ("Train", "Train 🚆"), ("🚆", "🚆 home")]
                phoneBody = "- Start\n- Tea ☕\n- Train 🚆 home\n" + extra + "- Work\n" + last
            }
            if scenario == .move {
                macEdits = []
                macBody = "- Start\n" + extra + "- Work\n" + last + block
            } else if scenario == .copy {
                macEdits = []
                macBody = "- Start\n" + block + block + "- Work\n" + last
            } else if across {
                macEdits = []
                macBody = moving ? "- Start\n" + extra + "- Work\n" + last : seed
            } else if scenario == .deleteAll {
                macEdits = [(seed, "")]
                macBody = ""
            } else {
                macEdits = [(block, "")]
                macBody = "- Start\n- Work\n" + last
            }
        }
        func draft(_ name: String) -> String { header + (name == "mac" ? macBody : phoneBody) }
        let writer = try await open("mac")
        let coordinator = try #require(writer.coordinator)
        _ = try await coordinator.recoverWatchGap()
        let document = try await writer.provider.openDocument(note)
        let old = try await document.snapshot()
        _ = try await document.admit(patch: .init(baseContentRevision: old.contentRevision,
            edits: [.init(utf8Range: offset..<old.source.utf8.count, replacement: seed)]))
        _ = try await coordinator.syncOnce()
        await document.close()
        await close(writer)
        let reader = try await open("phone")
        _ = try await reader.coordinator?.recoverWatchGap()
        await close(reader)

        var targetSource = ""
        for name in ["mac", "phone"] {
            let session = try await open(name, offline: true)
            let doc = try await session.provider.openDocument(note)
            var state = try await doc.snapshot()
            try #require(state.source == header + seed)
            if [.separateMoves, .competingMoves, .matchingMoves, .copyTwin, .moveTwin].contains(scenario) {
                let fixture = try #require(fixtures[String(describing: scenario)])
                let move = name == "mac" ? fixture.mac : fixture.phone
                func span(_ pair: [Int]) -> Range<Int> { (offset + pair[0])..<(offset + pair[1]) }
                let range = span(move.source)
                if let replacement = move.replacement {
                    state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision,
                        edits: [.init(utf8Range: range, replacement: replacement)]))
                } else {
                    let anchor = span(try #require(move.anchor))
                    if move.copy == true {
                        let text = String(decoding: state.source.utf8.dropFirst(range.lowerBound).prefix(range.count), as: UTF8.self)
                        state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision, edits: [
                            .init(utf8Range: anchor, replacement: text, copies: [.init(source: range, replacement: 0..<range.count)])
                        ]))
                    } else {
                        state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision, edits: [],
                            moves: [.init(source: range, anchor: anchor, side: move.side == "after" ? .after : .before)]))
                    }
                }
            }
            if name == "mac" && across {
                let target = try await session.provider.openDocument(page)
                let targetState = try await target.snapshot()
                let start = offset + "- Start\n".utf8.count
                let range = start..<(start + block.utf8.count)
                let end = targetState.source.utf8.count
                targetSource = targetState.source
                if moving {
                    let transfer = try WorkspaceDocumentTransfer(origin: state, destination: targetState,
                        moves: [.init(source: range, anchor: .init(document: .destination, range: end..<end), side: .before)],
                        edits: [], originSource: draft(name), destinationSource: targetSource + block)
                    let admitted = try #require(try await doc.admit(transfer: transfer))
                    state = admitted.origin
                } else {
                    let copy = try await #require(session.coordinator).copyDocument(state)
                    _ = try await target.admit(patch: .init(baseContentRevision: targetState.contentRevision, edits: [
                        .init(utf8Range: end..<end, replacement: block, copies: [
                            .init(source: range, replacement: 0..<block.utf8.count, document: copy)
                        ])
                    ]))
                }
                await target.close()
            }
            if name == "mac" && (scenario == .move) {
                let start = offset + "- Start\n".utf8.count
                let end = state.source.utf8.count
                state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision, edits: [],
                    moves: [.init(source: start..<(start + block.utf8.count), anchor: (end - last.utf8.count)..<end, side: .after)]))
            }
            if name == "mac" && scenario == .copy {
                let start = offset + "- Start\n".utf8.count
                state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision, edits: [
                    .init(utf8Range: start..<start, replacement: block, copies: [
                        .init(source: start..<(start + block.utf8.count), replacement: 0..<block.utf8.count)
                    ])
                ]))
            }
            for (find, replacement) in (name == "mac" ? macEdits : phoneEdits) {
                let range = try #require(state.source.range(of: find, range: header.endIndex..<state.source.endIndex))
                let start = state.source[..<range.lowerBound].utf8.count
                state = try await doc.admit(patch: .init(baseContentRevision: state.contentRevision,
                    edits: [.init(utf8Range: start..<(start + find.utf8.count), replacement: replacement)]))
            }
            try #require(state.source == draft(name))
            await doc.close()
            await close(session)
        }
        let peerPrefix = scenario == .transferAfterMerge ? "Earlier\n" : ""
        if !peerPrefix.isEmpty {
            let basis = try await client.descriptor(tree: id).tree
            let decoded = try #require(ProtocolPage.parse(Data((header + seed).utf8)))
            let start = Double(decoded.body.count - seed.utf8.count)
            _ = try await client.submitNodeUpdates(tree: id, base: basis.update, updates: [[
                "authoredAt": .string(ProtocolEntryTime.now()), "operations": .array([.object([
                    "kind": .string("replace"), "at": .object(["path": .array([.string("Published")]),
                        "range": .array([.number(start), .number(start)])]), "value": .string(peerPrefix)
                ])])
            ]])
        }
        let first = try await open(order[0])
        _ = try await first.coordinator?.syncOnce()
        let second = try await open(order[1])
        _ = try await second.coordinator?.syncOnce()
        _ = try await first.coordinator?.recoverWatchGap()
        var expectedText = header + "Top ABC\nMiddle ☕ coffee\nBottom B\n"
        switch scenario {
        case .independent: break
        case .separateMoves, .matchingMoves, .copyTwin, .moveTwin:
            expectedText = header + (try #require(fixtures[String(describing: scenario)]?.merged))
        case .transfer, .transferAfterMerge: expectedText = header + peerPrefix + macBody
        case .copyAcross: expectedText = header + phoneBody
        case .move: expectedText = header + "- Start\n- Work\n- Home\n- Tea ☕\n- Train 🚆 home\n"
        case .copy: expectedText = header + "- Start\n" + block + "- Tea ☕\n- Train 🚆 home\n" + extra + "- Work\n" + last
        case .deleteBlock, .deleteAll, .repeated, .overlapping, .competingMoves:
            let reviewing = try #require(first.coordinator)
            let choices = try await reviewing.inspectChoices()
            try #require(choices.decisions.count == 1, "\(scenario), first writer \(order[0])")
            let decision = try #require(choices.decisions.first)
            let peerChoices = try await second.coordinator?.inspectChoices()
            #expect(peerChoices?.decisions.map(\.id) == [decision.id])
            #expect(try await second.coordinator?.sourceSnapshot(note).source == draft(order[0]))
            try #require(decision.alternatives.count == 2)
            #expect(try await reviewing.sourceSnapshot(note).source == draft(order[0]))
            let other = try #require(decision.alternatives.first { $0.id != decision.selected })
            try await reviewing.applyReviewDraft(.init(snapshot: choices, decision: decision, alternative: other.id))
            _ = try await second.coordinator?.recoverWatchGap()
            expectedText = draft(order[1])
        }
        let final = try await client.descriptor(tree: id).tree
        try #require(!final.conflicted, "\(scenario), first writer \(order[0])")
        let persisted = try await first.coordinator?.reviewCurrentText(at: "/Published", root: final.root)
        #expect(persisted == Data(expectedText.utf8))
        let targetText = targetSource + (moving ? "- Tea ☕\n- Train 🚆 home\n" : block)
        if across {
            let remote = try await first.coordinator?.reviewCurrentText(at: "/", root: final.root)
            #expect(remote == Data(targetText.utf8), "\(scenario), first writer \(order[0])")
        }
        for replica in [first, second] {
            if across {
                #expect(try await replica.coordinator?.sourceSnapshot(page).source == targetText)
            }
            #expect(try await replica.coordinator?.sourceSnapshot(note).source == expectedText)
            #expect(try await replica.workingTree.heads().acceptedUpdate == final.update)
            #expect(try await replica.workingTree.heads().acceptedRoot == final.root)
            await close(replica)
        }
        for name in order {
            try ChangeLog.requireSettledBeforeReset(tree: id, stateRoot: home.appending(path: name).appending(path: "log"))
        }
    }
    for scenario in Scenario.allCases {
        try await rehearse(["phone", "mac"], scenario)
        try await rehearse(["mac", "phone"], scenario)
    }
}
