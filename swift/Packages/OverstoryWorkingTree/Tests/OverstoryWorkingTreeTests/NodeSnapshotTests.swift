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
    let nested = put(try NodeObjectCodec.encodeDirectory(["code.beetle": .file(file, meta)]))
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
