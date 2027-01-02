import OverstoryWorkspace
import OverstoryWorkingTree
@testable import OverstoryClient
import Overstory
import Foundation
import Testing

@Suite("Personal directory (People 001)")
struct PersonalDirectoryTests {
    private func withSeedTree(_ body: (WorkingTreeProvider, TreeID) async throws -> Void) async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: "story-directory-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let tree = TreeID(rawValue: "tr_directory")
        let workingTree = try await WorkingTree.open(at: root, tree: tree)
        try await workingTree.initializeFromSystem(try SnapshotBridge.replacement(snapshot: try PersonalDirectory.seed(), tree: tree, update: "up_seed", cursor: "up_seed"))
        try await body(WorkingTreeProvider(workingTree: workingTree), tree)
    }

    @Test("Node configurations read shared file bytes and guard create and replace by commit")
    func configuration() throws {
        let snapshot = try TreeConfigurationClient.nodeConfiguration(files: ["devices.yaml": "{}", "access.yaml": "{}"], at: 1)
        _ = try NodeObjectCodec.verifyBundle(snapshot, path: nil)
        #expect(try snapshot.rootFile(named: "devices.yaml") == Data("{}".utf8))
        for (file, kind) in [("access.yaml", "replace"), ("apps.yaml", "create")] {
            let update = try TreeConfigurationClient.fileUpdate(snapshot, file: file, bytes: Data("new".utf8), head: "head", at: ProtocolEntryTime.now())
            #expect(update["onlyIfHeadIs"] == .string("head"))
            guard case let .array(operations)? = update["operations"], case let .object(op)? = operations.first else {
                Issue.record("Missing file operation")
                return
            }
            #expect(op["kind"] == .string(kind))
            #expect(op["at"] == .object(["path": .array([.string(file)])]))
        }
    }

    @Test("A tree is called by its address, else its folder, else its host, and only an untitled one corrects Home")
    func placeNames() throws {
        func tree(_ path: String?) -> ProtocolTreeDescriptor {
            ProtocolTreeDescriptor(id: "tr_x", kind: "ordinary", root: "sha256:\(String(repeating: "a", count: 64))", access: "write",
                canonical: path.map { ProtocolCanonicalDescriptor(path: $0, endpoint: "https://arb.example/.well-known/overstory") }, update: "up")
        }
        let folder = URL(filePath: "/Users/ada/games")
        #expect(tree("/~ada/play").placeName(folder: folder) == "play")
        #expect(tree(nil).placeName(folder: folder) == "games")
        #expect(tree("/").placeName(folder: folder) == "games")
        #expect(tree("/").placeName() == "arb.example")
        #expect(tree(nil).placeName() == nil)

        var directory = DirectoryTree(id: "tr_x", title: "play", path: "/~ada/play", host: "arb.example")
        directory.named = false
        #expect(!directory.renames(.string("Home")))
        directory.isUntitled = true
        #expect(directory.renames(.string("Home")))
        #expect(!directory.renames(.string("My games")) && !directory.renames(.string("play")))
        directory.named = true
        #expect(directory.renames(.string("My games")))
    }

    @Test("An untitled root takes the tree's name when read and searched, and a titled one keeps its own")
    func rootNames() async throws {
        try await withSeedTree { provider, tree in
            let root = WorkspaceReference(tree: tree, path: "/")
            let titled = try await provider.resolve(root)
            let named = try await WorkingTreeProvider(workingTree: provider.workingTree, rootName: "play").resolve(root)
            #expect(titled.isUntitled == named.isUntitled)
            #expect(named.title == (named.isUntitled ? "play" : titled.title))
            let people = try await WorkingTreeProvider(workingTree: provider.workingTree, rootName: "play")
                .resolve(WorkspaceReference(tree: tree, path: PersonalDirectory.people))
            #expect(people.title != "play")
        }
    }

    @Test("The seed is a valid tree with empty People and Trees collections")
    func seed() async throws {
        try await withSeedTree { provider, tree in
            let people = try await provider.collectionRows(WorkspaceReference(tree: tree, path: PersonalDirectory.people))
            #expect(people.rows.values.allSatisfy { $0.isEmpty })
            let trees = try await provider.collectionRows(WorkspaceReference(tree: tree, path: PersonalDirectory.trees))
            #expect(trees.rows.values.allSatisfy { $0.isEmpty })
        }
    }

    @Test("Ties are keyed by the fact, visits are new rows, and the schemas accept them")
    func rows() async throws {
        try await withSeedTree { provider, tree in
            let at = Date(timeIntervalSince1970: 1_800_000_000)
            let people = try await provider.collectionRows(WorkspaceReference(tree: tree, path: PersonalDirectory.people))
            let tie = DirectoryTie(person: "tr_ada", kind: .group, group: "tr_club", name: "Ada", handle: "ada", host: "arb.example")
            #expect(tie.id == "Group-tr_ada-tr_club")
            let placeholder = DirectoryTie(person: "contact:grace", kind: .invited)
            let rows = try applyRowEdits(people.schema, people.rows, [.directory(tie, at: at), .directory(placeholder, at: at)])
            let ties = try #require(rows["Tie"])
            #expect(ties.count == 2)
            let ada = try #require(ties.first { $0["person"] == .string("tr_ada") })
            #expect(ada["kind"] == .string("Group") && ada["group"] == .string("tr_club") && ada["id"] == .string(tie.id))
            // The same fact again is the same row, which the rows refuse to make twice.
            #expect(throws: (any Error).self) { try applyRowEdits(people.schema, rows, [.directory(tie, at: at)]) }

            let trees = try await provider.collectionRows(WorkspaceReference(tree: tree, path: PersonalDirectory.trees))
            let tree = DirectoryTree(id: "tr_notes", title: "Notes", path: "/~ada/notes", host: "arb.example", owner: "tr_ada")
            let visit = DirectoryVisit(tree: tree, path: "/ideas", title: "Ideas", at: at)
            let applied = try applyRowEdits(trees.schema, trees.rows, [.directory(tree, parent: nil, at: at), .directory(visit, device: "iPhone"),
                                                                      .directoryPlacement(tree: "tr_notes", device: "iPhone", at: at)])
            let row = try #require(applied["Tree"]?.first)
            #expect(row["id"] == .string("tr_notes") && row["owner"] == .string("tr_ada") && row["kind"] == .string("Tree"))
            #expect(applied["Placement"]?.first?["id"] == .string("tr_notes-iPhone"))
            let visits = try #require(applied["Visit"])
            #expect(visits.first?["how"] == .string("Opened") && visits.first?["path"] == .string("/ideas") && visits.first?["tree"] == .string("tr_notes"))
            #expect(visits.first?["at"] == .string("2027-01-15T08:00:00.000Z"))
        }
    }

    @Test("A directory made before its schemas had views gets them, with its rows kept, and one changed by hand doesn't")
    func views() throws {
        let seed = try PersonalDirectory.seed(nodes: true), bytes = Dictionary(uniqueKeysWithValues: seed.objects.map { ($0.hash, $0.bytes) })
        func read(_ hash: String?) throws -> Data { try #require(hash.flatMap { bytes[$0] }) }
        let root = try NodeObjectCodec.decodeRoot(read(seed.root)), current = try NodeObjectCodec.decodeDirectory(read(root.children))
        let rows = ProtocolObjectCodec.hash(Data("rows".utf8))
        func directory(_ edit: (String) -> String) throws -> [String: ProtocolEntry] {
            try current.mapValues { entry in
                guard case var .node(node) = entry else { return entry }
                node.schema = ProtocolObjectCodec.hash(Data(edit(String(decoding: try read(node.schema), as: UTF8.self)).utf8))
                node.children = rows
                return .node(node)
            }
        }
        /// The schema as it was: its tables alone.
        func tables(_ text: String) -> String {
            let end = ["\n// What you call", "\n// Takes a tree off"].compactMap { text.range(of: $0)?.lowerBound }.first ?? text.endIndex
            return String(text[..<end])
        }
        let old = try directory(tables)
        let given = try #require(try PersonalDirectory.withViews(root, children: old, at: .now))
        let supplied = Dictionary(given.objects.map { ($0.hash, $0.bytes) }, uniquingKeysWith: { first, _ in first })
        let newRoot = try NodeObjectCodec.decodeRoot(try #require(supplied[given.root]))
        let listing = try #require(newRoot.children)
        let children = try NodeObjectCodec.decodeDirectory(try #require(supplied[listing]))
        for name in ["people", "trees"] {
            guard case let .node(node)? = children[name], case let .node(seeded)? = current[name] else { Issue.record("No \(name)"); continue }
            #expect(node.schema == seeded.schema && node.children == rows)
        }
        #expect(children["_version"] == old["_version"] && children.count == old.count)
        #expect(try PersonalDirectory.withViews(root, children: children, at: .now) == nil)
        #expect(try PersonalDirectory.withViews(root, children: directory { tables($0) + "// Mine\n" }, at: .now) == nil)
    }

    @Test("Only a host's own 404 says a tree is gone, and it is asked again after a day")
    func treeChecks() {
        func answer(_ status: Int, _ code: String) -> DirectoryTreeChecks.Answer {
            .init(ProtocolHTTPError(status: status, code: code, message: nil, retryable: false))
        }
        #expect(answer(404, "not-found") == .missing)
        for other in [answer(404, "http-error"), answer(401, "unauthenticated"), answer(403, "permission-denied"), answer(503, "internal-error"), .init(URLError(.timedOut))] {
            #expect(other == .unknown)
        }
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        var checks = DirectoryTreeChecks()
        #expect(checks.isDue("tr_a", at: at) && !checks.isMissing("tr_a"))
        checks.note("tr_a", .missing, at: at)
        #expect(checks.isMissing("tr_a") && !checks.isDue("tr_a", at: at + 86_000) && checks.isDue("tr_a", at: at + 86_400))
        // Being offline doesn't bring it back; the host having it does.
        checks.note("tr_a", .unknown, at: at + 86_400)
        #expect(checks.isMissing("tr_a") && checks.isDue("tr_a", at: at + 90_000))
        checks.note("tr_a", .here, at: at + 90_000)
        #expect(!checks.isMissing("tr_a"))
    }
}
