import OverstoryObjectStore
import Foundation
import Testing
import Overstory
import OverstoryWorkspace
@testable import OverstoryWorkingTree

@Test("A complete node snapshot survives installation and restart without pairing page names")
func nodeSnapshotRoundTrip() async throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    var objects: [String: Data] = [:]
    func put(_ bytes: Data) -> String {
        let hash = ProtocolObjectCodec.hash(bytes)
        objects[hash] = bytes
        return hash
    }
    let meta = NodeMeta(created: 100, modified: 200)
    let source = ProtocolPage(body: Data("Hello\n".utf8))
    let properties = put(try #require(try source.encodedNodeProperties()))
    let file = put(Data([1, 2, 3]))
    let hidden = put(try #require(try ProtocolPage(body: Data("Nested".utf8)).encodedNodeProperties()))
    let nested = put(try NodeObjectCodec.encodeDirectory([
        "code.beetle": .file(file, meta), "note": .node(ProtocolNode(meta: meta, properties: hidden))
    ]))
    let schema = put(Data("main table Game:\n  name: Text\n".utf8))
    let directory = put(try NodeObjectCodec.encodeDirectory([
        "page": .node(ProtocolNode(meta: meta, id: "x7", properties: properties, children: nested)),
        "index": .node(ProtocolNode(meta: NodeMeta(created: 10, modified: 70, indexFile: true), properties: properties)),
        "blank": .node(ProtocolNode(meta: meta)),
        "folder": .node(ProtocolNode(meta: meta, children: nested)),
        "games": .node(ProtocolNode(meta: meta, schema: schema)),
        "mounted": .mount("tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    ]))
    let hash = put(try NodeObjectCodec.encodeRoot(ProtocolNode(meta: meta, children: directory)))
    let overlay = InMemoryObjectOverlay()
    try overlay.store(objects)
    #expect(try overlay.reachableHashes(from: [hash]) == Set(objects.keys))
    let snapshot = ProtocolSnapshot(root: hash, objects: objects.map { .init(hash: $0.key, bytes: $0.value) })
    let tree = TreeID(rawValue: "tr_bbbbbbbbbbbbbbbbbbbbbbbbbb")
    // No directory or file bytes are available for either of the two identical subtrees.
    let browse = try await WorkingTree.inMemory(tree: tree)
    await browse.loadDirectoriesLazily()
    try await browse.hold(objects.filter { $0.key != nested && $0.key != file })
    let partial = try await browse.browseNodeGraph(root: hash)
    #expect(throws: ProtocolValidationError.self) { try NodeObjectCodec.verifyBundle(partial, path: nil) }
    try await browse.initializeFromSystem(SnapshotBridge.replacement(snapshot: partial, tree: tree,
        update: "7", mode: .lazyDirectories))
    #expect(await browse.hasUnloadedDirectories())
    #expect(try await browse.currentSnapshot().root == hash)
    try await browse.hold([nested: try #require(objects[nested])])
    // A cached directory alone cannot expand the edit basis without its pages.
    let localBasis = try await browse.localSnapshot()
    _ = try NodeObjectCodec.verifyLazyDirectories(localBasis)
    #expect(!localBasis.objects.contains { $0.hash == nested })
    try await browse.hold([hidden: try #require(objects[hidden])])
    try await browse.ensureLoaded("/page/code.beetle")
    #expect(!(await browse.hasUnloadedDirectories()))
    #expect(try await browse.currentSnapshot().root == hash)
    #expect(try await browse.currentSnapshot().objects.contains { $0.hash == file && $0.bytes == nil })
    await browse.close()

    let replacement = try SnapshotBridge.replacement(snapshot: snapshot, tree: tree, update: "7")
    let paths = replacement.nodes.map(\.path)
    #expect(paths.contains("/page/code.beetle"))
    #expect(!paths.contains("/page.md"))
    #expect(replacement.nodes.first { $0.path == "/page" }?.pageID == "x7")
    #expect(replacement.nodes.first { $0.path == "/folder" }?.times?.modified == 200)
    let replica = try await WorkingTree.open(at: home, tree: tree)
    try await replica.initializeFromSystem(replacement)
    #expect(try await replica.currentSnapshot().root == hash)
    await replica.close()
    let reopened = try await WorkingTree.open(at: home, tree: tree)
    let saved = try await reopened.localSnapshot()
    #expect(saved.root == hash)
    #expect(try NodeObjectCodec.verifyBundle(saved, path: nil).objects.count == objects.count)
    let provider = WorkingTreeProvider(workingTree: reopened)
    // The old path may be occupied by a different page after a peer edit.
    let stale = WorkspaceReference(tree: tree, path: "/page", stableKey: markdownStableKey("deleted"))
    await #expect(throws: WorkingTreeError.self) { try await provider.openDocument(stale) }
    let moved = WorkspaceReference(tree: tree, path: "/blank", stableKey: markdownStableKey("x7"))
    #expect(try await provider.resolve(moved).reference.path == "/page")
    let session = try await provider.openDocument(.init(tree: tree, path: "/page"))
    let base = try await session.snapshot()
    _ = try await session.admit(source: base.source + "Changed", baseContentRevision: base.contentRevision)
    await session.close()
    let edited = try await reopened.localSnapshot()
    #expect(edited.root != hash)
    _ = try NodeObjectCodec.verifyBundle(edited, path: nil)
    let unused = Data("unreachable".utf8)
    let unusedHash = ProtocolObjectCodec.hash(unused)
    try overlay.store([unusedHash: unused])
    try overlay.store(Dictionary(uniqueKeysWithValues: edited.objects.map { ($0.hash, $0.bytes) }))
    try overlay.retain(reachableFrom: [hash, edited.root])
    #expect(try overlay.storedBytes(unusedHash) == nil)
    for object in edited.objects + snapshot.objects {
        #expect(try overlay.storedBytes(object.hash) == object.bytes)
    }
    let projected = try SnapshotBridge.replacement(snapshot: edited, tree: tree, update: "8")
    #expect(projected.nodes.first { $0.path == "/page" }?.pageID == "x7")
    #expect(projected.nodes.first { $0.path == "/folder" }?.times?.modified == 200)
    await reopened.close()
    let again = try await WorkingTree.open(at: home, tree: tree)
    #expect(try await again.currentSnapshot().root == edited.root)
    let basis = try await again.acceptedGraph(root: hash)
    #expect(Set(basis.objects.map(\.hash)) == Set(objects.keys))
    await again.close()
}

@Test("Edit a page alongside a converted typed node and publish after reopening")
func convertedReplicaEdit() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let address = env["STORY_REPLICA_URL"] else { return }
    let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = try #require(env["STORY_REPLICA_TREE"])
    let tree = TreeID(rawValue: id)
    let client = ProtocolClient(origin: try #require(URL(string: address)), credential: try #require(env["STORY_REPLICA_TOKEN"]))
    let head = try await client.descriptor(tree: id).tree
    let snapshot = try await client.snapshot(tree: id, root: head.root)
    let replacement = try SnapshotBridge.replacement(snapshot: snapshot, tree: tree, update: head.update)
    let replica = try await WorkingTree.open(at: home, tree: tree)
    try await replica.initializeFromSystem(replacement)
    let provider = WorkingTreeProvider(workingTree: replica)
    let session = try await provider.openDocument(.init(tree: tree, path: "/Today"))
    let base = try await session.snapshot()
    _ = try await session.admit(source: base.source + "\nNative edit\n", baseContentRevision: base.contentRevision)
    await session.close()
    await replica.close()
    let reopened = try await WorkingTree.open(at: home, tree: tree)
    let accepted = try await reopened.acceptedGraph(root: head.root)
    #expect(Set(accepted.objects.map(\.hash)) == Set(snapshot.objects.map(\.hash)))
    let proposal = try await reopened.localSnapshot()
    let frozen = try #require(try await reopened.prepareNodePublication(origin: client.origin))
    let lost = try await client.submitNodeSnapshot(tree: id, snapshot: proposal, base: head.update, authoredAt: frozen.authoredAt)
    #expect(lost.head.root == proposal.root)
    let second = try await WorkingTreeProvider(workingTree: reopened).openDocument(.init(tree: tree, path: "/Today"))
    let next = try await second.snapshot()
    _ = try await second.admit(source: next.source + "Native successor\n", baseContentRevision: next.contentRevision)
    await second.close()
    let successor = try await reopened.localSnapshot()
    await reopened.close()
    let peer = try await client.submitNodeUpdates(tree: id, base: lost.head.commitId, updates: [[
        "authoredAt": .string(Date().ISO8601Format(.init(includingFractionalSeconds: true))),
        "operations": .array([.object([
            "kind": .string("create"), "at": .object(["field": .string("peer")]), "value": .string("concurrent")
        ])])
    ]])
    let recovered = try await WorkingTree.open(at: home, tree: tree)
    let retry = try #require(try await recovered.publishNodeSnapshot(using: client))
    #expect(retry.commit == lost.head)
    #expect(retry.changeId == lost.results.first?.changeId)
    #expect(try await recovered.heads().pendingRoot == successor.root)
    let result = try #require(try await recovered.publishNodeSnapshot(using: client))
    #expect(result.commit.previous?.commitId == peer.head.commitId)
    #expect(result.commit.root != successor.root)
    #expect(try await recovered.currentSnapshot().root == result.commit.root)
    #expect(try await recovered.heads().acceptedUpdate == result.commit.commitId)
    #expect(try await recovered.publishNodeSnapshot(using: client) == nil)
    // This time the peer wins the race before the first operation reaches
    // the host. The next local edit still sees the first authored graph.
    let providerAgain = WorkingTreeProvider(workingTree: recovered)
    let third = try await providerAgain.openDocument(.init(tree: tree, path: "/Today"))
    let old = try await third.snapshot()
    _ = try await third.admit(source: old.source + "Earlier\n", baseContentRevision: old.contentRevision)
    let attempt = try #require(try await recovered.prepareNodePublication(origin: client.origin))
    let later = try await third.snapshot()
    _ = try await third.admit(source: later.source + "Later\n", baseContentRevision: later.contentRevision)
    await third.close()
    await recovered.close()
    let other = try await client.submitNodeUpdates(tree: id, base: attempt.base, updates: [[
        "authoredAt": .string(Date().ISO8601Format(.init(includingFractionalSeconds: true))),
        "operations": .array([.object([
            "kind": .string("create"), "at": .object(["field": .string("peerAgain")]), "value": .string("still here")
        ])])
    ]])
    let final = try await WorkingTree.open(at: home, tree: tree)
    let last = try #require(try await final.publishNodeSnapshot(using: client))
    #expect(last.commit.previous?.commitId != other.head.commitId)
    #expect(!last.commit.conflicted)
    #expect(try await final.heads().pendingRoot == nil)
    #expect(try await final.currentSnapshot().root == last.commit.root)
    await final.close()
}

@Test("Root edits omit path and a rejected empty-path chain rebuilds from the same local records")
func rootEditAddresses() throws {
    let tree = "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa"
    let source = "# Home\n"
    let properties = try #require(try ProtocolPage(body: Data(source.utf8)).encodedNodeProperties())
    let hash = ProtocolObjectCodec.hash(properties)
    let root = try NodeObjectCodec.encodeRoot(ProtocolNode(
        meta: NodeMeta(created: 100, modified: 200), properties: hash))
    let graph = ProtocolSnapshot(root: ProtocolObjectCodec.hash(root), objects: [
        .init(hash: hash, bytes: properties), .init(hash: ProtocolObjectCodec.hash(root), bytes: root)
    ])
    let base = ProtocolUpdateBase(root: graph.root, update: "7")
    func insert(_ text: String, after source: String, parent: LocalChange?) throws -> LocalChange {
        let basis = WorkspaceDocumentSnapshot(reference: .init(tree: TreeID(rawValue: tree), path: "/"),
                                              source: source, contentRevision: "r1")
        let end = source.utf8.count
        let patch = WorkspaceDocumentPatch(baseContentRevision: "r1", edits: [.init(utf8Range: end..<end, replacement: text)])
        return try LocalChange(tree: tree, basis: parent.map { .authored(change: $0.change) } ?? .accepted(base),
                               graph: parent?.candidate ?? graph, sourcePath: "/_index.md",
                               intent: WorkspaceDocumentIntent(basis: basis, patch: patch, source: source + text))
    }
    let first = try insert("- ", after: source, parent: nil)
    let second = try insert("Example", after: source + "- ", parent: first)
    let records = [first, second]
    let old = try UpdateAttempt.nodeChain(tree: tree, base: base, records: records, legacyRootPaths: true)
    let current = try old.checkedNodeAttempt(tree: tree, retained: records)
    try current.verifyNodeChain(tip: second.change)
    #expect(current.candidate == old.candidate)
    #expect(current.nodeChanges == old.nodeChanges)
    #expect(zip(old.allRequestDigests, current.allRequestDigests).allSatisfy { $0 != $1 })
    #expect(!String(decoding: current.body, as: UTF8.self).contains("\"path\""))
    #expect(try current.checkedNodeAttempt(tree: tree, retained: records) == current)
    #expect(throws: (any Error).self) { try old.checkedNodeAttempt(tree: tree, retained: [first]) }
}

@Test("Front matter and body edits use their respective byte offsets")
func nodeMixedPageEdits() throws {
    let header = "---\nscore: 1\n---\n"
    let changed = "---\nscore: 20\n---\n"
    let end = header.utf8.count
    func check(_ source: String, _ edits: [WorkspaceSourceEdit], _ expected: String) throws {
        let basis = WorkspaceDocumentSnapshot(reference: .init(tree: TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa"), path: "/"),
                                              source: source, contentRevision: "r1")
        let patch = WorkspaceDocumentPatch(baseContentRevision: "r1", edits: edits)
        let target = try patch.applying(to: source)
        let intent = try WorkspaceDocumentIntent(basis: basis, patch: patch, source: target)
        let body = try NodeBodyChange(intent: intent, generations: [.init(patch: patch, source: target)])
        #expect(body.fields.count == 1)
        #expect(body.edits.count == 1)
        #expect(body.edits.first?.text == expected)
        #expect(body.edits.first?.range.lowerBound == 0)
    }
    try check(header + "Hello", [.init(utf8Range: 11..<12, replacement: "20"),
        .init(utf8Range: end..<end, replacement: "🌱")], "🌱")
    try check("Hello", [.init(utf8Range: 0..<0, replacement: changed + "Hi ")], "Hi ")
    try check(header + "Hello", [.init(utf8Range: 0..<(end + 1), replacement: "h")], "h")
}

@Test("Editing a newly opened folder while an offline root edit is queued survives restart")
func nodeSparseOffline() async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let meta = NodeMeta(created: 1, modified: 2)
    var objects: [String: Data] = [:]
    func put(_ bytes: Data) -> String {
        let hash = ProtocolObjectCodec.hash(bytes)
        objects[hash] = bytes
        return hash
    }
    let props = put(try #require(try ProtocolPage(body: Data("Note".utf8)).encodedNodeProperties()))
    let nested = put(try NodeObjectCodec.encodeDirectory(["Note": .node(.init(meta: meta, properties: props))]))
    let listing = put(try NodeObjectCodec.encodeDirectory(["Folder": .node(.init(meta: meta, children: nested))]))
    let root = put(try NodeObjectCodec.encodeRoot(.init(meta: meta, properties: props, children: listing)))
    let tree = try await WorkingTree.inMemory(tree: id)
    await tree.loadDirectoriesLazily()
    try await tree.hold(objects)
    let graph = try await tree.browseNodeGraph(root: root)
    try await tree.initializeFromSystem(SnapshotBridge.replacement(snapshot: graph, tree: id, update: "7", mode: .lazyDirectories))
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    for path in ["/", "/Folder/Note"] {
        let doc = try await provider.openDocument(.init(tree: id, path: path))
        let before = try await doc.snapshot()
        _ = try await doc.admit(source: before.source + path, baseContentRevision: before.contentRevision)
        await doc.close()
    }
    await queue.close()
    await tree.close()
    let fresh = try await WorkingTree.inMemory(tree: id)
    await fresh.loadDirectoriesLazily()
    try await fresh.hold(objects)
    try await fresh.initializeFromSystem(SnapshotBridge.replacement(snapshot: graph, tree: id, update: "7", mode: .lazyDirectories))
    let reopened = try UpdateCoordinator(workingTree: fresh, transport: transport, stateRoot: home, transportAvailable: false)
    let records = try await reopened.changeLog().retained()
    #expect(records.count == 2)
    let request = try UpdateAttempt.nodeChain(tree: id.rawValue, base: .init(root: root, update: "7"), records: records)
    try request.verifyNodeChain(tip: records.last?.change)
    for path in ["/", "/Folder/Note"] {
        let snapshot = try await reopened.sourceSnapshot(.init(tree: id, path: path))
        #expect(snapshot.source == "Note" + path)
    }
    await reopened.close()
    await fresh.close()
}

@Test("Node sidebar creation, renaming and typing form one offline chain")
func nodeSparseSidebar() async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let bytes = try NodeObjectCodec.encodeRoot(.init(meta: .init(created: 1, modified: 2)))
    let root = ProtocolObjectCodec.hash(bytes)
    let graph = ProtocolSnapshot(root: root, objects: [.init(hash: root, bytes: bytes)])
    let tree = try await WorkingTree.inMemory(tree: id)
    try await tree.initializeFromSystem(SnapshotBridge.replacement(snapshot: graph, tree: id, update: "7"))
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let parent = WorkspaceReference(tree: id, path: "/")
    let page = try #require(try await provider.perform(.createMarkdown(parent: parent, name: "Draft", source: "First")))
    let renamed = try #require(try await provider.perform(.rename(reference: page.reference, name: "Second")))
    let doc = try await provider.openDocument(renamed.reference)
    let before = try await doc.snapshot()
    _ = try await doc.admit(source: before.source + "!", baseContentRevision: before.contentRevision)
    let records = try await queue.changeLog().retained()
    #expect(records.count == 3)
    let request = try UpdateAttempt.nodeChain(tree: id.rawValue, base: .init(root: root, update: "7"), records: records)
    try request.verifyNodeChain(tip: records.last?.change)
    #expect(try await doc.snapshot().source.hasSuffix("First!"))
    let folder = try #require(try await provider.perform(.createDirectory(parent: parent, name: "Folder")))
    let copy = try #require(try await provider.perform(.copy(reference: renamed.reference, destination: folder.reference)))
    #expect(copy.reference.stableKey != renamed.reference.stableKey)
    let trashed = try #require(try await provider.perform(.trash(reference: copy.reference)))
    let restored = try #require(try await provider.perform(.restore(reference: trashed.reference)))
    #expect(restored.reference.path == "/Folder/Second")
    let restoredDoc = try await provider.openDocument(restored.reference)
    #expect(try await restoredDoc.snapshot().source.hasSuffix("First!"))
    await restoredDoc.close()
    await doc.close()
    await queue.close()
    await tree.close()
}

private func editingTree(_ id: TreeID) async throws -> WorkingTree {
    let meta = NodeMeta(created: 1, modified: 2)
    let bytes = try #require(try ProtocolPage(body: Data("Today\n".utf8)).encodedNodeProperties())
    let props = ProtocolObjectCodec.hash(bytes)
    let note = ProtocolNode(meta: meta, id: "note", properties: props)
    let nested = try NodeObjectCodec.encodeDirectory(["Note": .node(note)])
    let listing = try NodeObjectCodec.encodeDirectory(["Folder": .node(.init(meta: meta, children: ProtocolObjectCodec.hash(nested)))])
    let root = try NodeObjectCodec.encodeRoot(.init(meta: meta, properties: props, children: ProtocolObjectCodec.hash(listing)))
    let graph = ProtocolSnapshot(root: ProtocolObjectCodec.hash(root), objects: [root, listing, nested, bytes].map {
        .init(hash: ProtocolObjectCodec.hash($0), bytes: $0)
    })
    let tree = try await WorkingTree.inMemory(tree: id)
    await tree.loadDirectoriesLazily()
    try await tree.hold(Dictionary(uniqueKeysWithValues: graph.objects.map { ($0.hash, $0.bytes) }))
    let initial = try await tree.browseNodeGraph(root: graph.root)
    try await tree.initializeFromSystem(SnapshotBridge.replacement(snapshot: initial, tree: id, update: "7", mode: .lazyDirectories))
    return tree
}

@Test("An open editor keeps typing across sidebar changes", arguments: ["/", "/Folder/Note"])
func nodeEditingAcrossSidebar(path: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let tree = try await editingTree(id)
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let doc = try await provider.openDocument(.init(tree: id, path: path))
    var current = try await doc.snapshot()
    let original = current.source
    for (index, text) in ["- ", "Caf", "é", " 🌱", "\n"].enumerated() {
        if index == 1 {
            _ = try await provider.perform(.createMarkdown(parent: .init(tree: id, path: "/"), name: "Other", source: "Unrelated"))
        }
        if index == 2 && path != "/" {
            _ = try await provider.perform(.rename(reference: current.reference, name: "Renamed"))
        }
        let end = current.source.utf8.count
        current = try await doc.admit(patch: .init(baseContentRevision: current.contentRevision,
            edits: [.init(utf8Range: end..<end, replacement: text)]))
    }
    let changes = try await queue.changeLog().retained()
    let reference = WorkspaceReference(tree: id, path: path, stableKey: path == "/" ? nil : markdownStableKey("note"))
    for change in changes {
        #expect(try change.leaves(reference, at: path) == (change.document == nil))
    }
    if path != "/" {
        let rename = changes[3]
        #expect(try !rename.leaves(.init(tree: id, path: path), at: path))
        #expect(try !rename.leaves(.init(tree: id, path: path, stableKey: markdownStableKey("gone")), at: path))
    }
    let expected = original + "- Café 🌱\n"
    #expect(try await doc.snapshot().source == expected)
    await doc.close()
    await queue.close()
    let restarted = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let recovered = try await restarted.sourceSnapshot(.init(tree: id, path: path == "/" ? "/" : "/Folder/Renamed"))
    #expect(recovered.source == expected)
    #expect(try await restarted.sourceSnapshot(.init(tree: id, path: "/Other")).source.hasSuffix("Unrelated"))
    await restarted.close()
    await tree.close()
}

@Test("Move text between open pages before and after sidebar changes",
      arguments: [false, true], ["accepted", "pending", "renamed"])
func nodeEditingTransfer(fromRoot: Bool, state: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let tree = try await editingTree(id)
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let root = try await provider.openDocument(.init(tree: id, path: "/"))
    var first = try await root.snapshot()
    if state == "pending" {
        first = try await root.admit(source: first.source + "Tomorrow", baseContentRevision: first.contentRevision)
    }
    let note = try await provider.openDocument(.init(tree: id, path: "/Folder/Note"))
    let second = try await note.snapshot()
    if state == "renamed" {
        _ = try await provider.perform(.rename(reference: second.reference, name: "Renamed"))
    }
    let (origin, destination) = fromRoot ? (first, second) : (second, first)
    let start = fromRoot ? 0 : origin.source.utf8.count - "Today\n".utf8.count
    let end = destination.source.utf8.count
    let transfer = try WorkspaceDocumentTransfer(origin: origin, destination: destination, moves: [
        .init(source: start..<(start + 5), anchor: .init(document: .destination, range: (end - 1)..<end), side: .after)
    ], edits: [], originSource: origin.source.replacingOccurrences(of: "Today", with: ""),
       destinationSource: destination.source + "Today")
    let result = try await queue.appendSourceTransfer(transfer)
    #expect(result.origin.source == transfer.originSource)
    #expect(result.destination.source == transfer.destinationSource)
    #expect(try await root.snapshot().source == (fromRoot ? transfer.originSource : transfer.destinationSource))
    #expect(try await note.snapshot().source == (fromRoot ? transfer.destinationSource : transfer.originSource))
    let retained = try await queue.changeLog().retained()
    let retry = try await queue.appendSourceTransfer(transfer)
    #expect(retry.destination == result.destination)
    #expect(try await queue.changeLog().retained() == retained)
    let last = try #require(retained.last)
    let expanded = try ProtocolGraph.expanding(last.graph, with: [last.candidate, last.graph])
    #expect(expanded == last.graph)
    await root.close()
    await note.close()
    await queue.close()
    await tree.close()
}

@Test("Pasting from a later opened page uses the same revision in either direction",
      arguments: [false, true], ["accepted", "beforeCopy", "afterCopy"])
func nodeEditingPaste(fromRoot: Bool, typing: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let tree = try await editingTree(id)
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let destination = try await provider.openDocument(.init(tree: id, path: fromRoot ? "/Folder/Note" : "/"))
    var basis = try await destination.snapshot()
    if typing == "beforeCopy" {
        basis = try await destination.admit(source: basis.source + "- ", baseContentRevision: basis.contentRevision)
    }
    let source = try await provider.openDocument(.init(tree: id, path: fromRoot ? "/" : "/Folder/Note"))
    let copy = try #require(try await source.copyDocument())
    if typing == "afterCopy" {
        basis = try await destination.admit(source: basis.source + "- ", baseContentRevision: basis.contentRevision)
    }
    let start = copy.source.utf8.count - "Today\n".utf8.count
    let end = basis.source.utf8.count
    func paste(_ document: WorkspaceCopyDocument) -> WorkspaceDocumentPatch {
        .init(baseContentRevision: basis.contentRevision, edits: [
            .init(utf8Range: end..<end, replacement: "Today",
                  copies: [.init(source: start..<(start + 5), replacement: 0..<5, document: document)])
        ])
    }
    var stale = copy
    stale.source += "obsolete"
    do {
        _ = try await destination.admit(patch: paste(stale))
        Issue.record("A stale clipboard origin was accepted")
    } catch is ProtocolValidationError {}
    let result = try await destination.admit(patch: paste(copy))
    #expect(result.source == basis.source + "Today")
    #expect(try await source.snapshot().source == copy.source)
    await source.close()
    await destination.close()
    await queue.close()
    await tree.close()
}

@Test("A local YAML comment follows its page independently of queued body edits",
      arguments: ["same", "different", "new"])
func nodeEditingSpelling(pending: String) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let tree = try await editingTree(id)
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let root = WorkspaceReference(tree: id, path: "/")
    var reference = WorkspaceReference(tree: id, path: "/Folder/Note")
    if pending == "new" {
        reference = try #require(try await provider.perform(.createMarkdown(parent: root, name: "New", source: "Today\n"))).reference
    } else {
        let other = try await provider.openDocument(pending == "same" ? reference : root)
        let before = try await other.snapshot()
        _ = try await other.admit(source: before.source + "!", baseContentRevision: before.contentRevision)
        await other.close()
    }
    let doc = try await provider.openDocument(reference)
    let basis = try await doc.snapshot()
    try #require(basis.source.hasPrefix("---\n"))
    let source = "---\n# private note\n" + basis.source.dropFirst(4)
    let prior = try await queue.changeLog().retained()
    let revised = try await doc.admit(source: source, baseContentRevision: basis.contentRevision)
    #expect(revised.source == source)
    #expect(try await queue.changeLog().retained().map(\.update) == prior.map(\.update))
    await doc.close()
    await queue.close()
    let recovered = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    #expect(try await recovered.sourceSnapshot(revised.reference).source == source)
    await recovered.close()
    await tree.close()
}

@Test("A graph checked from the one before it gives the same answer as one checked whole")
func nodeCheckedGraph() throws {
    let meta = NodeMeta(created: 1, modified: 2)
    func graph(_ bodies: [String: String]) throws -> ProtocolSnapshot {
        var objects: [String: Data] = [:]
        func put(_ bytes: Data) -> String {
            let hash = ProtocolObjectCodec.hash(bytes)
            objects[hash] = bytes
            return hash
        }
        var entries: [String: ProtocolEntry] = [:]
        for (name, body) in bodies {
            let properties = put(try #require(try ProtocolPage(id: name, body: Data(body.utf8)).encodedNodeProperties()))
            entries[name] = .node(.init(meta: meta, id: name, properties: properties))
        }
        let listing = put(try NodeObjectCodec.encodeDirectory(entries))
        let root = put(try NodeObjectCodec.encodeRoot(.init(meta: meta, children: listing)))
        return ProtocolSnapshot(root: root, objects: objects.map { .init(hash: $0.key, bytes: $0.value) }).inHashOrder
    }
    let before = try NodeObjectCodec.verifyLazyDirectories(graph(["a": "One", "b": "Two", "c": "Two"]))
    #expect(before.isChecked && before.inHashOrder.isChecked)
    let after = try graph(["a": "One", "b": "Three", "c": "Two"])
    #expect(!after.isChecked)
    #expect(try NodeObjectCodec.verifyLazyDirectories(after, checked: before) == NodeObjectCodec.verifyLazyDirectories(after))
    // What the edit left behind is dropped; a page another page shares is kept.
    let both = ProtocolSnapshot(root: after.root, objects: after.objects + before.objects.filter { old in
        !after.objects.contains { $0.hash == old.hash }
    })
    #expect(throws: (any Error).self) { try NodeObjectCodec.verifyLazyDirectories(both, checked: before) }
    let replaced = try NodeObjectCodec.verifyLazyDirectories(both, replacing: Set(before.objects.map(\.hash)), checked: before)
    #expect(replaced.inHashOrder == after)
    // A change to a checked graph takes its proof away, and other bytes under a known hash are refused.
    var changed = before
    changed.objects[0].bytes = Data("other".utf8)
    #expect(!changed.isChecked)
    #expect(throws: (any Error).self) { try NodeObjectCodec.verifyLazyDirectories(changed, checked: before) }
    var missing = after
    missing.objects.removeAll { $0.hash != after.root && before.objects.contains($0) }
    #expect(throws: (any Error).self) { try NodeObjectCodec.verifyLazyDirectories(missing, checked: before) }
}
