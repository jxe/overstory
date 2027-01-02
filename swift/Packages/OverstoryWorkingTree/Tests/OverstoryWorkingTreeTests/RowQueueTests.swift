import OverstoryWorkspace
import StoryKit
import OverstoryObjectStore
@testable import OverstoryWorkingTree
@testable import Overstory
import Foundation
import Testing

/// Answers row requests: offline for the first `offline` calls, then with
/// `answer`, recording every request it was sent.
private actor RowTransport: UpdateTransport {
    let snapshot: ProtocolSnapshot
    let offline: Int
    let answer: @Sendable (PreparedProtocolUpdate) throws -> ProtocolUpdateResponse
    private(set) var requests: [PreparedProtocolUpdate] = []

    init(snapshot: ProtocolSnapshot, offline: Int, answer: @escaping @Sendable (PreparedProtocolUpdate) throws -> ProtocolUpdateResponse) {
        self.snapshot = snapshot; self.offline = offline; self.answer = answer
    }
    func submit(_ prepared: PreparedProtocolUpdate) async throws -> ProtocolUpdateResponse {
        requests.append(prepared)
        if requests.count <= offline { throw URLError(.notConnectedToInternet) }
        return try answer(prepared)
    }
    func descriptor(tree: String) async throws -> ProtocolCurrentTree {
        ProtocolCurrentTree(tree: ProtocolTreeDescriptor(id: tree, kind: "ordinary", root: snapshot.root, access: "write",
            canonical: ProtocolCanonicalDescriptor(path: "/~owner/\(tree)", endpoint: "https://overstory.example"), update: "up_initial"))
    }
    func snapshot(tree _: String, root _: String) async throws -> ProtocolSnapshot { snapshot }
}

@Suite("Row queue (Schema language 007)")
struct RowQueueTests {
    static let tree = TreeID(rawValue: "tr_rows")
    static let chess = #"[["id","chess"]]"#

    /// A tree whose `/games` folder is a collection of two games.
    private func gamesTree() throws -> (snapshot: ProtocolSnapshot, games: String) {
        let log = try GamesCollection.firstEntryLog()
        let schema = try ProtocolObjectCodec.object(.file(Data(GamesCollection.source.utf8)))
        let games = try ProtocolObjectCodec.object(.directory([.init(name: "schema.beetle", file: schema.hash, created: 0, modified: 0)],
            collection: ProtocolCollectionReference(modelFingerprint: GamesCollection.fingerprint, log: log.head)))
        let root = try ProtocolObjectCodec.object(.directory([.init(name: "games", directory: games.hash)]))
        return (ProtocolSnapshot(root: root.hash, objects: ([root, games, schema] + log.objects).sorted { $0.hash < $1.hash }), games.hash)
    }

    private func open(_ snapshot: ProtocolSnapshot, at root: URL, transport: RowTransport) async throws -> (UpdateCoordinator, WorkingTreeProvider) {
        let workingTree = try await WorkingTree.open(at: root.appending(path: "tree"), tree: Self.tree)
        try await workingTree.initializeFromSystem(try SnapshotBridge.replacement(snapshot: snapshot, tree: Self.tree, update: "up_initial", cursor: "up_initial"))
        let coordinator = try UpdateCoordinator(workingTree: workingTree, transport: transport, stateRoot: root.appending(path: "state"))
        return (coordinator, WorkingTreeProvider(workingTree: workingTree, coordinator: coordinator))
    }

    private func status(_ provider: WorkingTreeProvider) async throws -> JSONValue? {
        try await provider.collectionRows(WorkspaceReference(tree: Self.tree, path: "/games")).rows["Game"]?.first?["status"]
    }

    private func withRoot(_ body: (URL) async throws -> Void) async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "story-rows-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try await body(root)
    }

    private func waitUntil(_ condition: @Sendable () async throws -> Bool) async throws {
        for _ in 0..<500 where !(try await condition()) { try await Task.sleep(for: .milliseconds(10)) }
        #expect(try await condition())
    }

    private let edit = RowEdit.set(table: "Game", row: RowQueueTests.chess, field: "status", before: .string("Draft"), value: .string("Polished"), at: "2026-10-25T09:00:00.000Z")

    @Test("A collection read before reads as it would from the start after its log grows")
    func grownLog() async throws {
        let first = try gamesTree()
        let log = try GamesCollection.firstEntryLog()
        let next = try ProtocolObjectCodec.object(.log(ProtocolLog(previous: log.head, rows: 2, rowsHash: GamesCollection.rowsHash, body: .changes([
            GamesCollection.set(GamesCollection.game("baduk", "Baduk", "Draft")),
            GamesCollection.set(GamesCollection.game("chess", "Chess", "Polished")),
            GamesCollection.remove("go"),
        ]))))
        let schema = try ProtocolObjectCodec.object(.file(Data(GamesCollection.source.utf8)))
        let games = try ProtocolObjectCodec.object(.directory([.init(name: "schema.beetle", file: schema.hash, created: 0, modified: 0)],
            collection: ProtocolCollectionReference(modelFingerprint: GamesCollection.fingerprint, log: next.hash)))
        let root = try ProtocolObjectCodec.object(.directory([.init(name: "games", directory: games.hash)]))
        let grown = ProtocolSnapshot(root: root.hash, objects: ([root, games, schema, next] + log.objects).sorted { $0.hash < $1.hash })
        let folder = WorkspaceReference(tree: Self.tree, path: "/games")
        func open(_ snapshot: ProtocolSnapshot) async throws -> WorkingTree {
            let tree = try await WorkingTree.inMemory(tree: Self.tree)
            try await tree.initializeFromSystem(try SnapshotBridge.replacement(snapshot: snapshot, tree: Self.tree, update: "up_1"))
            return tree
        }
        let tree = try await open(first.snapshot), provider = WorkingTreeProvider(workingTree: tree)
        let before = try await provider.collectionRows(folder)
        #expect(try await provider.collectionRows(folder).revision == before.revision && before.revision != nil)
        try await tree.replaceFromSystem(try SnapshotBridge.replacement(snapshot: grown, tree: Self.tree, update: "up_2"))
        let after = try await provider.collectionRows(folder)
        let fresh = try await WorkingTreeProvider(workingTree: open(grown)).collectionRows(folder)
        #expect(after.rows == fresh.rows && after.revision == fresh.revision)
        #expect(after.revision != before.revision)
        #expect(after.rows["Game"]?.map { $0["id"] } == [.string("baduk"), .string("chess")])
        // Going back reads the earlier rows.
        try await tree.replaceFromSystem(try SnapshotBridge.replacement(snapshot: first.snapshot, tree: Self.tree, update: "up_3"))
        #expect(try await provider.collectionRows(folder).rows == before.rows)
    }

    @Test("A row has a page of its own, by its name and by its key")
    func rowPage() async throws {
        try await withRoot { root in
            let workingTree = try await WorkingTree.open(at: root.appending(path: "tree"), tree: Self.tree)
            try await workingTree.initializeFromSystem(try SnapshotBridge.replacement(snapshot: try gamesTree().snapshot, tree: Self.tree, update: "up_initial", cursor: "up_initial"))
            let provider = WorkingTreeProvider(workingTree: workingTree)
            for path in ["/games/chess", "/games/@(id:chess)"] {
                let page = try await provider.resolve(WorkspaceReference(tree: Self.tree, path: path))
                #expect(page.title == "Chess" && page.reference.path == "/games/@(id:chess)" && !page.isWritable)
                guard case let .row(row) = page.surface else { Issue.record("\(path) is no row"); continue }
                #expect(row.collection == "/games" && row.table == "Game" && row.key == Self.chess && row.fields["status"] == .string("Draft"))
                #expect(page.listing == .reference(WorkspaceReference(tree: Self.tree, path: "/games")))
            }
            // Everyone has a page there too, with no row and no folder of people.
            let ali = "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa"
            for name in [ali, "@(id:\(ali))"] {
                let page = try await provider.resolve(.reference(WorkspaceReference(tree: Self.tree, path: "/games/Person/\(name)", query: "tab=1")))
                guard case let .row(row) = page.surface else { Issue.record("\(name) has no page"); continue }
                #expect(row.person == ali && row.fields.isEmpty && !page.isWritable)
                #expect(page.reference.path == "/games/Person/@(id:\(ali))" && page.reference.query == "tab=1")
            }
            for path in ["/games/Person", "/games/Person/joe", "/Person/\(ali)", "/games/draughts", "/games/@(id:draughts)", "/games/Game/chess", "/games/chess/more", "/chess"] {
                await #expect(throws: WorkingTreeError.self) { try await provider.resolve(WorkspaceReference(tree: Self.tree, path: path)) }
            }
        }
    }

    @Test("A queued edit shows at once, survives being offline and goes to the host as a derived candidate")
    func queuedAndSent() async throws {
        try await withRoot { root in
            let (snapshot, games) = try gamesTree()
            let transport = RowTransport(snapshot: snapshot, offline: 1) { prepared in
                let update = ProtocolAcceptedUpdate(id: "up_rows", tree: Self.tree.rawValue, root: snapshot.root,
                    previous: .init(id: "up_initial", root: snapshot.root), acceptedAt: 1_800_000_000_000)
                return ProtocolUpdateResponse(results: [.init(result: .accepted(update), requestDigest: prepared.requestDigests[0], candidate: snapshot.root)],
                    head: .init(update: "up_rows", root: snapshot.root, conflicted: false))
            }
            let (coordinator, provider) = try await open(snapshot, at: root, transport: transport)
            #expect(try await status(provider) == .string("Draft"))
            try await provider.appendRowEdits([edit], to: WorkspaceReference(tree: Self.tree, path: "/games"))
            #expect(try await status(provider) == .string("Polished"))

            // Offline first; the retry is the same request.
            try await waitUntil { await transport.requests.count >= 2 }
            let requests = await transport.requests
            #expect(requests[0].body == requests[1].body)
            let request = try ProtocolWireEncoding.cbor.decode(ProtocolAuthoredUpdateRequest.self, from: requests[1].body)
            #expect(request.base == "up_initial")
            let element = try #require(request.updates.first?.intentFields)
            #expect(element["candidate"] == .null)
            let frame = try #require(element["trace"]?.items?.first?.fields)
            #expect(frame["before"] == nil && frame["after"] == nil)
            let operation = try #require(frame["operations"]?.items?.first?.fields)
            #expect(operation["kind"] == .string("set") && operation["model"] == .string("Game") && operation["row"] == .string(Self.chess))
            // On the wire the reference is told apart by its keys.
            #expect(operation["collection"]?.fields?["object"] == .string(games))
            #expect(operation["collection"]?.fields?["path"] == .string("/games"))

            // Accepted, but shown until the tree installs the result.
            try await waitUntil { (try? await coordinator.rowQueue().submission?.accepted) != nil }
            #expect(try await status(provider) == .string("Polished"))
            await coordinator.close()
        }
    }

    @Test("Edits the host refuses are dropped and say why")
    func refused() async throws {
        try await withRoot { root in
            let (snapshot, _) = try gamesTree()
            let transport = RowTransport(snapshot: snapshot, offline: 0) { _ in
                throw ProtocolHTTPError(status: 400, code: "invalid-request", message: "Invalid row operation: status does not have the value seen", retryable: false)
            }
            let (coordinator, provider) = try await open(snapshot, at: root, transport: transport)
            try await provider.appendRowEdits([edit], to: WorkspaceReference(tree: Self.tree, path: "/games"))
            try await waitUntil { await coordinator.refusedRowEdits() != nil }
            #expect(try await status(provider) == .string("Draft"))
            #expect(await coordinator.pendingRowEdits(collection: "/games").isEmpty)
            await coordinator.close()
        }
    }

    private func about(_ before: String?, _ value: String) -> RowEdit {
        .set(table: "Game", row: Self.chess, field: "about", before: before.map { .string($0) } ?? .null, value: .string(value), at: nil)
    }

    private func chessRow(_ provider: WorkingTreeProvider) async throws -> WorkspaceRow {
        guard case let .row(row) = try await provider.resolve(WorkspaceReference(tree: Self.tree, path: "/games/@(id:chess)")).surface else { throw CocoaError(.fileNoSuchFile) }
        return row
    }

    @Test("Writing in a field that has changed since is merged by lines, or held and shown until it is settled")
    func writing() async throws {
        try await withRoot { root in
            let (snapshot, _) = try gamesTree()
            let (_, provider) = try await open(snapshot, at: root, transport: RowTransport(snapshot: snapshot, offline: .max) { _ in throw CancellationError() })
            let games = WorkspaceReference(tree: Self.tree, path: "/games")
            // What someone else wrote, which the reader's page hadn't shown.
            try await provider.appendRowEdits([about(nil, "one\ntwo\nthree\nTHEIRS")], to: games)
            try await provider.appendRowWriting([about("one\ntwo\nthree\n", "ONE\ntwo\nthree\n")], to: games)
            var row = try await chessRow(provider)
            #expect(row.fields["about"] == .string("ONE\ntwo\nthree\nTHEIRS") && row.held.isEmpty)

            // The same line, written from before that.
            try await provider.appendRowWriting([about("one\ntwo\nthree\n", "uno\ntwo\nthree\n")], to: games)
            row = try await chessRow(provider)
            #expect(row.fields["about"] == .string("ONE\ntwo\nthree\nTHEIRS"))
            #expect(row.held.map(\.value) == [.string("uno\ntwo\nthree\n")] && row.held.first?.refusal == nil)

            // Going on writing keeps one held edit, and a reader can keep it over theirs.
            try await provider.appendRowWriting([about("uno\ntwo\nthree\n", "uno\ntwo\nthree!\n")], to: games)
            row = try await chessRow(provider)
            #expect(row.held.map(\.value) == [.string("uno\ntwo\nthree!\n")] && row.held.first?.before == .string("one\ntwo\nthree\n"))
            try await provider.appendRowWriting([about("ONE\ntwo\nthree\nTHEIRS", "uno\ntwo\nthree!\n")], to: games)
            row = try await chessRow(provider)
            #expect(row.fields["about"] == .string("uno\ntwo\nthree!\n") && row.held.isEmpty)
        }
    }

    @Test("Writing the host refuses is held with its reason, and dropped only when asked")
    func refusedWriting() async throws {
        try await withRoot { root in
            let (snapshot, _) = try gamesTree()
            let transport = RowTransport(snapshot: snapshot, offline: 0) { _ in throw ProtocolHTTPError(status: 403 + 19, code: "invalid", message: "Too long", retryable: false) }
            let (coordinator, provider) = try await open(snapshot, at: root, transport: transport)
            let games = WorkspaceReference(tree: Self.tree, path: "/games")
            try await provider.appendRowWriting([about(nil, "mine")], to: games)
            try await waitUntil { await coordinator.refusedRowEdits() != nil }
            let held = try #require(try await chessRow(provider).held.first)
            #expect(held.refusal == "Too long" && held.value == .string("mine"))
            #expect(try await chessRow(provider).fields["about"] == nil)
            try await provider.dropHeldRowEdit(held, in: games)
            #expect(try await chessRow(provider).held.isEmpty)
            await coordinator.close()
        }
    }
}
