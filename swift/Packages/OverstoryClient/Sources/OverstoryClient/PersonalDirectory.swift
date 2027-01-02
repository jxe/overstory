import OverstoryWorkspace
import OverstoryObjectStore
import OverstoryWorkingTree
import Overstory
import Foundation

/// The directory (People 001): a private tree of the people and trees Story
/// has seen you with, mounted at `/~handle/directory` under your profile.
/// Story keeps it from code. A fact is a row keyed by the fact (a tie, a
/// tree) or a new row with a fresh id (a visit), so two devices writing with
/// nobody at the keyboard never set the same field to different values.
public enum PersonalDirectory {
    /// The name the profile's `mounts.yaml` gives it.
    public static let mountName = "directory"
    public static let people = "/people"
    public static let trees = "/trees"
    /// The seed this Story makes directories from; an older one is replaced.
    public static var seedVersion: Int { PersonalDirectorySeed.version }

    /// The tree's first snapshot: `_index.md` and the empty People and Trees
    /// collections, made by `tools/directory-seed.ts` because Story does not
    /// encode collection tables.
    public static func seed(nodes: Bool = false) throws -> ProtocolSnapshot {
        let objects = try (nodes ? NodeDirectorySeed.objects : PersonalDirectorySeed.objects).map { object in
            guard let bytes = Data(base64Encoded: object.base64) else {
                throw ProtocolValidationError.invalidValue("Directory seed object \(object.hash) is not base64")
            }
            return ProtocolObjectEnvelope(hash: object.hash, bytes: bytes)
        }
        let snapshot = ProtocolSnapshot(root: nodes ? NodeDirectorySeed.root : PersonalDirectorySeed.root, objects: objects)
        if nodes { return try NodeObjectCodec.verifyBundle(snapshot, path: nil) }
        _ = try ProtocolObjectGraph.validate(snapshot)
        return snapshot
    }

    fileprivate static func nodeEntries(_ client: ProtocolClient, tree: ProtocolTreeDescriptor) async throws -> [String: ProtocolEntry] {
        let root = try NodeObjectCodec.decodeRoot(try await client.object(tree: tree.id, hash: tree.root))
        guard root.schema == nil else { throw ProtocolValidationError.invalidValue("Expected an untyped directory") }
        guard let hash = root.children else { return [:] }
        return try NodeObjectCodec.decodeDirectory(try await client.object(tree: tree.id, hash: hash))
    }

    /// The schemas Story gave People and Trees before they had views. Their tables are the seed's.
    static let schemasWithoutViews: Set<String> = [
        "sha256:7bdab0cb0d6657eec799fb3f2a9ed5c068173b5dc621766212f5ee086cda3ed9",
        "sha256:c21c65b84a3b715e1b0fd49508bf147c5e2ace05f0d6fe58f30c02a5de0d0a4a",
        "sha256:5b93adb4789288383b59267892b809f00f02488a1853e162176729a5582676bf",
        "sha256:b367084291498aac1924d0bca9adb5c3fac6d6dfa138951d074d75daea4de2f4",
        "sha256:e312f48bb7b7dc2a165043f88f66623e8fdc4071aebda4f9959fd5f242821573",
        "sha256:e4a09e3d7964f76c78595308f9bb5f816922d50076b0703520a9601581a0b4c9",
    ]

    /// The directory with the seed's schemas in place of its own, keeping its rows, and the objects
    /// that are new. Nil when it has none of `schemasWithoutViews`, such as one the person has changed.
    static func withViews(_ root: ProtocolNode, children: [String: ProtocolEntry], at: Date) throws -> ProtocolSnapshot? {
        let seed = try seed(nodes: true)
        let bytes = Dictionary(uniqueKeysWithValues: seed.objects.map { ($0.hash, $0.bytes) })
        guard let hash = try bytes[seed.root].map(NodeObjectCodec.decodeRoot)?.children, let directory = bytes[hash] else { return nil }
        let current = try NodeObjectCodec.decodeDirectory(directory), time = Int(at.timeIntervalSince1970 * 1000)
        var root = root, children = children, objects: [ProtocolObjectEnvelope] = []
        func put(_ data: Data) -> String {
            let hash = ProtocolObjectCodec.hash(data)
            objects.append(.init(hash: hash, bytes: data))
            return hash
        }
        for (name, entry) in current {
            guard case let .node(new) = entry, let schema = new.schema, let text = bytes[schema],
                  case var .node(node)? = children[name], let old = node.schema, schemasWithoutViews.contains(old) else { continue }
            node.schema = put(text)
            node.meta.modified = time
            children[name] = .node(node)
        }
        guard !objects.isEmpty else { return nil }
        root.children = put(try NodeObjectCodec.encodeDirectory(children))
        return ProtocolSnapshot(root: put(try NodeObjectCodec.encodeRoot(root)), objects: objects)
    }

    /// The update that puts `snapshot` in place of a tree whose head is still `head`.
    fileprivate static func replacement(_ snapshot: ProtocolSnapshot, head: String) -> [String: ProtocolReadValue] {
        let supply = snapshot.objects.map { ProtocolReadValue.object(["bytes": .string($0.bytes.base64EncodedString())]) }
        return ["authoredAt": .string(ProtocolEntryTime.now()), "onlyIfHeadIs": .string(head),
                "operations": .array([.object(["kind": .string("replace"), "at": .object([:]),
                    "value": .object(["node": .string(snapshot.root), "supply": .array(supply)])])])]
    }

    /// The directory under the profile at `/~handle`, or nil when there is
    /// none and `create` is false. Creating declares a tree only its profile
    /// administers, mounts it, and activates it with `seed()`; a device that
    /// may not administer the profile fails and leaves it to one that can.
    public static func locate(client: ProtocolClient, handle: String, create: Bool) async throws -> ProtocolTreeDescriptor? {
        let profilePath = "/~\(handle)"
        // Both are asked at once, and the mount's answer carries the directory's descriptor.
        async let mounted = client.resolve(path: "\(profilePath)/\(mountName)")
        let resolution = try await client.resolve(path: profilePath)
        let profile = resolution.ref.tree
        let nodes = resolution.enclosingTree.usesNodeRoots
        do {
            let resolved = try await mounted
            // A page named `directory` in the profile is not the directory.
            if resolved.ref.path == "/", resolved.ref.tree != profile {
                return resolved.enclosingTree
            }
            // Resolving answers for a path that names nothing too, inside the
            // tree that would hold it; only an entry there is in the way.
            var taken = resolved.ref.tree != profile
            if !taken && nodes {
                let entries = try await nodeEntries(client, tree: resolved.enclosingTree)
                taken = entries[mountName] != nil || entries["\(mountName).md"] != nil
            } else if !taken {
                guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(
                    try await client.object(tree: profile, hash: resolved.enclosingTree.root), kind: .directory)
                else { throw ProtocolValidationError.invalidValue("\(profilePath) has no root directory") }
                taken = entries.contains { $0.name == mountName || $0.name == "\(mountName).md" }
            }
            if taken {
                guard create else { return nil }
                throw ProtocolValidationError.invalidValue("\(profilePath)/\(mountName) is already a page in your profile")
            }
            guard create else { return nil }
        } catch let error as ProtocolHTTPError where error.status == 404 {
            guard create else { return nil }
        }
        let tree = try generateOverstoryID(prefix: "tr")
        do {
            try await TreeConfigurationClient(wire: client).declareAndMount(tree: tree, rules: [], parent: profile, name: mountName)
        } catch {
            // Another device made it first.
            if let made = try? await locate(client: client, handle: handle, create: false) { return made }
            throw error
        }
        if nodes {
            _ = try await client.initializeNodeTree(tree: tree, snapshot: seed(nodes: true), authoredAt: ProtocolEntryTime.now())
        } else {
            _ = try await client.activateTree(tree, snapshot: try seed())
        }
        return try await client.descriptor(tree: tree).tree
    }
}

/// How Story knows someone: a `TieKind` in the People collection.
public enum DirectoryTieKind: String, Sendable, CaseIterable {
    /// You are in a host community together; `group` is its profile.
    case community = "Community"
    /// You are in a group together; `group` is the group.
    case group = "Group"
    /// You shared a tree with them.
    case shared = "Shared"
    case sharedWithYou = "SharedWithYou"
    /// You invited them.
    case invited = "Invited"
    case invitedYou = "InvitedYou"
    /// You opened their profile.
    case opened = "Opened"
}

/// One fact about knowing someone: a `Tie` row, keyed by the fact itself so
/// that two devices seeing it make one row.
public struct DirectoryTie: Sendable, Equatable {
    /// A profile id, or `contact:<key>` for a placeholder.
    public var person: String
    public var kind: DirectoryTieKind
    /// The group or community, for those kinds.
    public var group: String?
    /// The card as seen then.
    public var name: String?
    public var handle: String?
    public var host: String?

    public init(person: String, kind: DirectoryTieKind, group: String? = nil, name: String? = nil, handle: String? = nil, host: String? = nil) {
        self.person = person; self.kind = kind; self.group = group; self.name = name; self.handle = handle; self.host = host
    }

    /// The row's id: the fact.
    public var id: String { [kind.rawValue, person, group].compactMap { $0 }.joined(separator: "-") }
}

/// How you came to a tree: an `Arrival` in the Trees collection.
public enum DirectoryArrival: String, Sendable, CaseIterable {
    case opened = "Opened"
    case placed = "Placed"
    case sharedWithYou = "SharedWithYou"
    case followed = "Followed"
}

/// What a tree is, for its `TreeKind`.
public enum DirectoryTreeKind: String, Sendable, CaseIterable {
    case profile = "Profile"
    case group = "Group"
    case community = "Community"
    case settings = "Settings"
    case tree = "Tree"
}

/// A tree's `Tree` row, keyed by its TreeID: what it is, whose, and where.
public struct DirectoryTree: Sendable, Equatable {
    public var id: String
    public var title: String?
    /// Its canonical path on its host.
    public var path: String?
    public var host: String?
    /// The profile or group it lives under; a profile owns itself.
    public var owner: String?
    /// The tree it is mounted in.
    public var parent: String?
    public var kind: DirectoryTreeKind
    /// Whether `title` is the tree's own name (its root page's title, a
    /// person's name), which replaces one made up from its path.
    public var named: Bool
    /// Whether its root page was read and has no title. A row still titled "Home", as such a
    /// tree once was, then takes `title`.
    public var isUntitled = false

    /// Whether `title` replaces the one a row has: a tree's own name does, and the name of an
    /// untitled tree's place replaces only "Home".
    func renames(_ before: JSONValue) -> Bool {
        before != .string(title ?? "") && (named || isUntitled && before == .string("Home"))
    }

    public init(id: String, title: String? = nil, path: String? = nil, host: String? = nil, owner: String? = nil,
                parent: String? = nil, kind: DirectoryTreeKind = .tree, named: Bool = false) {
        self.id = id; self.title = title; self.path = path; self.host = host; self.owner = owner; self.parent = parent; self.kind = kind
        self.named = named
    }
}

/// One arrival at a page: a `Visit` row, after the tree's `Tree` row.
public struct DirectoryVisit: Sendable, Equatable {
    public var tree: DirectoryTree
    public var path: String
    public var title: String?
    public var arrival: DirectoryArrival
    public var at: Date

    public init(tree: DirectoryTree, path: String, title: String? = nil, arrival: DirectoryArrival = .opened, at: Date = .now) {
        self.tree = tree; self.path = path; self.title = title; self.arrival = arrival; self.at = at
    }
}

extension RowEdit {
    /// A new row of `model` keyed by `id`, with the non-nil `values`.
    static func directoryRow(_ model: String, id: String, _ values: [String: String?], at: Date) -> RowEdit {
        var row: SchemaRow = ["id": .string(id)]
        for case let (name, value?) in values { row[name] = .string(value) }
        return .create(table: model, row: rowKey(id), values: row, at: ProtocolSourceOperation.rowTime(at))
    }

    /// A row's canonical stable key when it is keyed by `id`.
    static func rowKey(_ id: String) -> String {
        let data = try! JSONSerialization.data(withJSONObject: [["id", id]])
        return String(decoding: data, as: UTF8.self)
    }

    public static func directory(_ tie: DirectoryTie, at: Date = .now) -> RowEdit {
        directoryRow("Tie", id: tie.id, ["person": tie.person, "group": tie.group, "kind": tie.kind.rawValue,
            "name": tie.name, "handle": tie.handle, "host": tie.host], at: at)
    }

    /// A visit, a new row with a fresh id.
    public static func directory(_ visit: DirectoryVisit, device: String?) -> RowEdit {
        let time = ProtocolSourceOperation.rowTime(visit.at)
        return directoryRow("Visit", id: UUID().uuidString.lowercased(), ["tree": visit.tree.id, "path": visit.path, "title": visit.title,
            "how": visit.arrival.rawValue, "device": device, "at": time], at: visit.at)
    }

    /// The tree's row, keyed by its TreeID. `parent` only when its row exists.
    public static func directory(_ tree: DirectoryTree, parent: String?, at: Date = .now) -> RowEdit {
        directoryRow("Tree", id: tree.id, ["title": tree.title, "path": tree.path, "host": tree.host, "owner": tree.owner,
            "parent": parent, "kind": tree.kind.rawValue], at: at)
    }

    /// The tree is placed on `device`, keyed by both.
    public static func directoryPlacement(tree: String, device: String, at: Date = .now) -> RowEdit {
        directoryRow("Placement", id: "\(tree)-\(device)", ["tree": tree, "device": device], at: at)
    }
}

/// Which trees their own host says it doesn't have, asked at most once a day.
public struct DirectoryTreeChecks: Codable, Sendable, Equatable {
    public enum Answer: Sendable, Equatable {
        case here
        /// The host has no such tree, or none you may read: it answers both alike.
        case missing
        /// Anything else: offline, signed out, refused, or a failing host.
        case unknown

        public init(_ error: any Error) {
            // A 404 from something in front of the host has no code of the protocol's.
            self = (error as? ProtocolHTTPError).map { $0.status == 404 && $0.code == "not-found" } == true ? .missing : .unknown
        }
    }

    private struct Check: Codable, Sendable, Equatable {
        var isMissing: Bool
        var next: Date
    }
    private var checks: [String: Check] = [:]

    public init() {}

    public func isMissing(_ tree: String) -> Bool { checks[tree]?.isMissing == true }
    public func isDue(_ tree: String, at: Date = .now) -> Bool { checks[tree].map { $0.next <= at } ?? true }

    /// An answer that says nothing leaves what was known, and is asked for again in an hour.
    public mutating func note(_ tree: String, _ answer: Answer, at: Date = .now) {
        let isMissing = answer == .unknown ? isMissing(tree) : answer == .missing
        checks[tree] = Check(isMissing: isMissing, next: at + (answer == .unknown ? 3600 : 86400))
    }
}

/// Keeps the directory open in the background and adds rows to it, while
/// the person works in other trees. It holds its own replica of the tree, so
/// opening the directory in a window never shares a working tree with it.
/// Rows recorded before it opens wait in memory and go once it has.
public actor PersonalDirectoryKeeper {
    private let client: ProtocolClient
    private let handle: String
    private let stateRoot: URL
    private let device: String?
    private let mayCreate: Bool
    private let givesViews: Bool
    private var opened: (tree: ProtocolTreeDescriptor, coordinator: UpdateCoordinator, provider: WorkingTreeProvider)?
    private var watch: Task<Void, Never>?
    private var waiting: [(collection: String, edit: RowEdit)] = []
    /// When this device last recorded each page, so a page read all morning is one visit an hour.
    private var lastVisit: [String: Date] = [:]
    public static let visitSpacing: TimeInterval = 3600

    /// `stateRoot` holds the replica and its sync state. `device` is this
    /// device's label for the rows it writes. `givesViews` has an existing directory, made before its
    /// schemas had views, get them on opening.
    public init(client: ProtocolClient, handle: String, stateRoot: URL, device: String?, mayCreate: Bool, givesViews: Bool = false) {
        self.client = client; self.handle = handle; self.stateRoot = stateRoot; self.device = device; self.mayCreate = mayCreate; self.givesViews = givesViews
    }

    public var tree: ProtocolTreeDescriptor? { opened?.tree }

    /// Find or make the directory, open its replica, and send what waited.
    /// Returns nil when there is none and this device may not make it.
    @discardableResult
    public func open() async throws -> ProtocolTreeDescriptor? {
        if let opened { return opened.tree }
        guard var tree = try await PersonalDirectory.locate(client: client, handle: handle, create: mayCreate) else { return nil }
        if try await seedVersion(of: tree) < PersonalDirectorySeed.version, mayCreate {
            tree = try await replaceWithSeed(tree)
        }
        // Its views can wait for the next time it opens; its rows are read either way.
        if givesViews, mayCreate { tree = (try? await giveViews(tree)) ?? tree }
        // A Replica keyed by the directory and its seed: a new directory,
        // another one than before, or one replaced from a newer seed starts
        // afresh, setting aside rows queued for the old one.
        let replica = stateRoot.appending(path: "WorkingTree", directoryHint: .isDirectory)
        // "p003": a replica placed before entry times starts afresh.
        let placed = "\(tree.id) \(PersonalDirectorySeed.version) p003"
        let formatMarker = replica.appending(path: "wire-format")
        if !FileManager.default.fileExists(atPath: formatMarker.path),
           FileManager.default.fileExists(atPath: replica.appending(path: "materialized/tree.json").path),
           (try? String(contentsOf: stateRoot.appending(path: "tree"), encoding: .utf8)) == placed {
            // Placed before sessions: the same directory, so keep its queue.
            try placed.write(to: formatMarker, atomically: true, encoding: .utf8)
        }
        let storage = TreeReplicaStorage(
            root: replica,
            format: placed,
            recoveryArchive: { FileManager.default.temporaryDirectory.appending(path: "personal-directory-\(UUID().uuidString)", directoryHint: .isDirectory) },
            recoveryName: "WorkingTree",
            changeLogRecoveryName: "Sync"
        )
        var settings = TreeSessionSettings.replica(storage, changeLog: stateRoot.appending(path: "Sync", directoryHint: .isDirectory))
        settings.pollInterval = .seconds(60)
        let session = try await TreeSession.open(tree, client: client, settings: settings)
        guard let coordinator = session.coordinator else { throw UpdateError.replicaIsNotPlaced }
        let provider = session.provider
        opened = (tree, coordinator, provider)
        _ = try? await coordinator.syncOnce()
        // The host says when another device adds rows; the poll above only
        // covers a broken stream, rather than asking every minute all day.
        watch = HostWatchRunner(client: client, tree: tree.id, coordinator: coordinator, maximumReconnectDelay: .seconds(60)).start()
        await flush()
        return tree
    }

    /// The `_version` of the seed the directory was made from; 1 before seeds had one.
    private func seedVersion(of tree: ProtocolTreeDescriptor) async throws -> Int {
        let file: String
        if tree.usesNodeRoots {
            let entries = try await PersonalDirectory.nodeEntries(client, tree: tree)
            guard case let .file(hash, _)? = entries["_version"] else {
                throw ProtocolValidationError.invalidValue("Missing personal directory version")
            }
            file = hash
        } else {
            guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(try await client.object(tree: tree.id, hash: tree.root), kind: .directory),
                  let hash = entries.first(where: { $0.name == "_version" })?.file else { return 1 }
            file = hash
        }
        let text = String(decoding: try await client.object(tree: tree.id, hash: file), as: UTF8.self)
        guard let version = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)), version > 0 else {
            throw ProtocolValidationError.invalidValue("Invalid personal directory version")
        }
        return version
    }

    /// Until the directory has migrations, one made from an older seed is
    /// replaced by the current seed. Story rewrites what it recorded: ties
    /// on the next refresh, visits as pages are opened.
    private func replaceWithSeed(_ tree: ProtocolTreeDescriptor) async throws -> ProtocolTreeDescriptor {
        if tree.usesNodeRoots {
            let seed = try PersonalDirectory.seed(nodes: true)
            _ = try await client.submitNodeUpdates(tree: tree.id, base: tree.update, updates: [PersonalDirectory.replacement(seed, head: tree.update)])
            return try await client.descriptor(tree: tree.id).tree
        }
        let prepared = try await client.prepareUpdate(tree: tree.id, base: ProtocolUpdateBase(root: tree.root, update: tree.update),
            // The seed's entries keep their own (earlier) times; a snapshot update may.
            snapshot: try PersonalDirectory.seed(), at: ProtocolEntryTime.now(), ifCurrent: tree.update)
        _ = try await client.submitUpdate(prepared)
        return try await client.descriptor(tree: tree.id).tree
    }

    /// Give a directory whose schemas have no views the seed's, leaving every row as it is.
    private func giveViews(_ tree: ProtocolTreeDescriptor) async throws -> ProtocolTreeDescriptor {
        guard tree.usesNodeRoots, tree.access == "write" else { return tree }
        let root = try NodeObjectCodec.decodeRoot(try await client.object(tree: tree.id, hash: tree.root))
        guard let snapshot = try PersonalDirectory.withViews(root, children: try await PersonalDirectory.nodeEntries(client, tree: tree), at: .now) else { return tree }
        _ = try await client.submitNodeUpdates(tree: tree.id, base: tree.update, updates: [PersonalDirectory.replacement(snapshot, head: tree.update)])
        return try await client.descriptor(tree: tree.id).tree
    }

    /// Record ties with people. One already in the directory is skipped.
    public func record(_ ties: [DirectoryTie]) async {
        var seen = Set(await rows(PersonalDirectory.people, model: "Tie").compactMap { $0["id"]?.stringValue })
        seen.formUnion(waitingIDs("Tie"))
        for tie in ties where seen.insert(tie.id).inserted {
            waiting.append((PersonalDirectory.people, .directory(tie)))
        }
        await flush()
    }

    /// Record arriving at pages; each page opened at most once an hour on this device.
    public func record(_ visits: [DirectoryVisit]) async {
        // A tree taken off the list starts over: opening it lists it again.
        let listed = Set(await rows(PersonalDirectory.trees, model: "Tree").compactMap { $0["id"]?.stringValue }).union(waitingIDs("Tree"))
        await note(visits.map(\.tree), at: .now)
        for visit in visits {
            let key = visit.tree.id + "\0" + visit.path
            if visit.arrival == .opened, listed.contains(visit.tree.id), let last = lastVisit[key], abs(visit.at.timeIntervalSince(last)) < Self.visitSpacing { continue }
            lastVisit[key] = visit.at
            waiting.append((PersonalDirectory.trees, .directory(visit, device: device)))
        }
        await flush()
    }

    /// Record trees without arriving anywhere, such as your profile and the
    /// groups you run: their `Tree` rows only.
    public func record(trees: [DirectoryTree]) async {
        await note(trees, at: .now)
        await flush()
    }

    /// Record that `trees` are placed on this device: a `Placement` row each.
    public func record(placed trees: [DirectoryTree]) async {
        guard let device else { return }
        await note(trees, at: .now)
        var seen = Set(await rows(PersonalDirectory.trees, model: "Placement").compactMap { $0["id"]?.stringValue })
        seen.formUnion(waitingIDs("Placement"))
        for tree in trees where seen.insert("\(tree.id)-\(device)").inserted {
            waiting.append((PersonalDirectory.trees, .directoryPlacement(tree: tree.id, device: device)))
        }
        await flush()
    }

    /// Queue a `Tree` row for each tree not yet in the directory, and fill
    /// the fields a known row lacks. A parent is named only once its own row
    /// is there or queued ahead, since a connection to a missing row is refused.
    private func note(_ trees: [DirectoryTree], at: Date) async {
        var known = Dictionary(await rows(PersonalDirectory.trees, model: "Tree").compactMap { row in
            row["id"]?.stringValue.map { ($0, row) }
        }, uniquingKeysWith: { first, _ in first })
        let written = Set(known.keys)
        for id in waitingIDs("Tree") where known[id] == nil { known[id] = [:] }
        for tree in trees {
            if let row = known[tree.id] {
                // Queued, not yet in the rows: nothing to fill in for it.
                guard written.contains(tree.id) else { continue }
                let parent = tree.parent.flatMap { known[$0] != nil ? $0 : nil }
                var filled = row
                for (field, value) in [("title", tree.title), ("path", tree.path), ("host", tree.host), ("owner", tree.owner), ("parent", parent)] {
                    let before = row[field] ?? .null
                    let renames = field == "title" && tree.renames(before)
                    guard let value, !value.isEmpty, before == .null || before == .string("") || renames else { continue }
                    waiting.append((PersonalDirectory.trees, .set(table: "Tree", row: RowEdit.rowKey(tree.id), field: field,
                        before: before, value: .string(value), at: ProtocolSourceOperation.rowTime(at))))
                    filled[field] = .string(value)
                }
                known[tree.id] = filled
            } else {
                waiting.append((PersonalDirectory.trees, .directory(tree, parent: tree.parent.flatMap { known[$0] != nil ? $0 : nil }, at: at)))
                known[tree.id] = [:]
            }
        }
    }

    /// Rows already written: from the replica and the queue.
    public func rows(_ collection: String, model: String) async -> [SchemaRow] {
        guard let opened else { return [] }
        let reference = WorkspaceReference(tree: TreeID(rawValue: opened.tree.id), path: collection)
        return (try? await opened.provider.collectionRows(reference).rows[model]) ?? []
    }

    /// Why the host refused the last rows, if it did.
    public func refused() async -> String? {
        await opened?.coordinator.refusedRowEdits()
    }

    public func close() async {
        watch?.cancel()
        watch = nil
        await opened?.coordinator.close()
        opened = nil
    }

    private func waitingIDs(_ model: String) -> [String] {
        waiting.compactMap { pending in
            guard case let .create(table, _, values, _) = pending.edit, table == model else { return nil }
            return values["id"]?.stringValue
        }
    }

    private func flush() async {
        guard let opened, !waiting.isEmpty else { return }
        let batch = waiting
        waiting = []
        let reference = { (path: String) in WorkspaceReference(tree: TreeID(rawValue: opened.tree.id), path: path) }
        for collection in [PersonalDirectory.people, PersonalDirectory.trees] {
            let edits = batch.filter { $0.collection == collection }.map(\.edit)
            guard !edits.isEmpty else { continue }
            do { try await opened.provider.appendRowEdits(edits, to: reference(collection)) }
            catch { waiting += batch.filter { $0.collection == collection } }
        }
    }
}
