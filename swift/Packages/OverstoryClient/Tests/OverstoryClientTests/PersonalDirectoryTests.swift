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

    @Test("A tree leaves the list with its visits and placements, and can be put back as it was")
    func removal() async throws {
        try await withSeedTree { provider, tree in
            let trees = try await provider.collectionRows(WorkspaceReference(tree: tree, path: PersonalDirectory.trees))
            let at = Date(timeIntervalSince1970: 1_800_000_000)
            let notes = DirectoryTree(id: "tr_notes", title: "Notes", host: "arb.example"), child = DirectoryTree(id: "tr_child", title: "Child")
            let rows = try applyRowEdits(trees.schema, trees.rows, [
                .directory(notes, parent: nil, at: at), .directory(child, parent: "tr_notes", at: at),
                .directory(DirectoryVisit(tree: notes, path: "/", at: at), device: "Mac"), .directory(DirectoryVisit(tree: notes, path: "/a", at: at), device: "iPhone"),
                .directory(DirectoryVisit(tree: child, path: "/", at: at), device: "Mac"),
                .directoryPlacement(tree: "tr_notes", device: "Mac", at: at)
            ])
            let edits = PersonalDirectory.removal(of: "tr_notes", from: rows, at: at)
            let after = try applyRowEdits(trees.schema, rows, edits.remove)
            #expect(after["Tree"]?.map { $0["id"] } == [.string("tr_child")] && after["Tree"]?.first?["parent"] == nil)
            #expect(after["Visit"]?.map { $0["tree"] } == [.string("tr_child")] && after["Placement"]?.isEmpty == true)
            // No step leaves a row naming a tree that isn't there.
            var step = rows
            for edit in edits.remove {
                step = try applyRowEdits(trees.schema, step, [edit])
                let ids = Set(step["Tree"]?.compactMap { $0["id"]?.stringValue } ?? [])
                let named = (step["Visit"] ?? []).map { $0["tree"] } + (step["Placement"] ?? []).map { $0["tree"] } + (step["Tree"] ?? []).compactMap { $0["parent"] }
                let names = named.compactMap { $0?.stringValue }
                #expect(names.count == named.count && ids.isSuperset(of: names))
            }
            let back = try applyRowEdits(trees.schema, after, edits.restore)
            for model in ["Tree", "Visit", "Placement"] {
                let set = { (rows: [String: [SchemaRow]]) in Set((rows[model] ?? []).map(JSONValue.object)) }
                #expect(set(back) == set(rows))
            }
            #expect(PersonalDirectory.removal(of: "tr_other", from: rows).remove.isEmpty)
            #expect(PersonalDirectory.placedElsewhere(rows["Placement"] ?? [], than: "iPhone") == ["tr_notes"])
            #expect(PersonalDirectory.placedElsewhere(rows["Placement"] ?? [], than: "Mac").isEmpty)
        }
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

    @Test("A Trees row opens its tree, and a People row the person's profile")
    func rowTargets() async throws {
        try await withSeedTree { provider, tree in
            func target(_ path: String, _ model: String, _ row: SchemaRow) async throws -> CollectionRowTarget? {
                let schema = try await provider.collectionRows(WorkspaceReference(tree: tree, path: path)).schema
                let table = try #require(try schemaLayout(schema, store: .files).first { $0.ends == nil && $0.stores == model })
                return CollectionRowTarget(row, in: table, fields: try #require(schema.models.first { $0.name == model }).fields)
            }
            let t1 = try await target(PersonalDirectory.trees, "Tree", ["id": .string("tr_notes"), "owner": .string("tr_ada")])
            #expect(t1 == .tree("tr_notes"))
            let t2 = try await target(PersonalDirectory.people, "Tie", ["id": .string("Group-tr_ada-tr_club"), "person": .string("tr_ada"), "group": .string("tr_club")])
            #expect(t2 == .profile("tr_ada"))
            let t3 = try await target(PersonalDirectory.people, "Contact", ["id": .string("c1"), "name": .string("Ada"), "profile": .string("tr_ada")])
            #expect(t3 == .profile("tr_ada"))
            let t4 = try await target(PersonalDirectory.people, "Contact", ["id": .string("c1"), "name": .string("Grace")])
            #expect(t4 == nil)
            let t5 = try await target(PersonalDirectory.people, "Tie", ["id": .string("Invited-contact:c1"), "person": .string("contact:c1")])
            #expect(t5 == nil)
        }
    }
}
