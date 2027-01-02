import OverstoryWorkspace
import Overstory
import Foundation

/// Edits to one collection's rows, as Story made them, waiting for the host.
struct PendingRowEdits: Codable, Equatable, Sendable {
    var id: String
    /// The collection folder's path in the tree.
    var collection: String
    /// Each edit as `RowEdit.json` spells it.
    var edits: [JSONValue]
    /// Someone's writing, which is held rather than left out when it can't be stored.
    var isWriting: Bool?
}

/// Writing that isn't stored, by its collection.
struct HeldWriting: Codable, Equatable, Sendable {
    var collection: String
    var edit: HeldRowEdit
}

/// A single update carrying the queued batches in order.
/// Its body is fixed, so every retry is the same request.
struct RowSubmission: Codable, Equatable, Sendable {
    var tree: String
    var batches: [String]
    var base: ProtocolUpdateBase
    var body: Data
    var contentType: String?
    var requestDigests: [String]
    /// Set once the host accepted it: its update, the head the response
    /// reported, and the tree's accepted update then. The batches stay shown
    /// until the tree installs the result or anything after it.
    var accepted: Accepted?
    var usesNodeRoots: Bool?

    struct Accepted: Codable, Equatable, Sendable {
        var update: String
        var head: String
        var installed: String?
    }

    var prepared: PreparedProtocolUpdate {
        var request = PreparedProtocolUpdate(tree: tree, body: body, requestDigests: requestDigests, contentType: contentType)
        request.usesNodeRoots = usesNodeRoots == true
        return request
    }
}

/// The durable row queue (Schema language 007): edits wait here, shown over
/// the rows last received, until the tree installs the host's result. Story
/// never encodes a collection's tables; the host derives them.
struct RowQueueState: Codable, Equatable, Sendable {
    var pending: [PendingRowEdits] = []
    var submission: RowSubmission?
    /// Why the last batches were dropped, for presentation.
    var refused: String?
    var held: [HeldWriting]?

    /// Keeps `edit` for whoever wrote it, over anything held for the same field.
    mutating func hold(_ edit: RowEdit, collection: String, refusal: String? = nil) {
        guard let kept = HeldRowEdit(edit, refusal: refusal) else { return }
        held = (held ?? []).filter { $0.collection != collection || !$0.edit.isOf(edit) } + [HeldWriting(collection: collection, edit: kept)]
    }

    /// `edit`, and what was held for its field no more. Writing that goes on from held text was
    /// written from what that text was.
    mutating func takeUp(_ edit: RowEdit, collection: String) -> RowEdit {
        guard let index = held?.firstIndex(where: { $0.collection == collection && $0.edit.isOf(edit) }),
              let old = held?.remove(at: index).edit, case let .set(table, row, field, before, value, at) = edit, before == old.value else { return edit }
        return .set(table: table, row: row, field: field, before: old.before, value: value, at: at)
    }
}

extension UpdateCoordinator {
    var rowQueueURL: URL { files.directory.appending(path: "row-changes.json") }

    func rowQueue() throws -> RowQueueState {
        if let rowState { return rowState }
        let state = FileManager.default.fileExists(atPath: rowQueueURL.path)
            ? try JSONDecoder().decode(RowQueueState.self, from: Data(contentsOf: rowQueueURL))
            : RowQueueState()
        rowState = state
        return state
    }

    func writeRowQueue(_ state: RowQueueState) throws {
        try DurableFile.atomicWrite(try sortedKeysJSON(state), to: rowQueueURL)
        rowState = state
    }

    /// Queue `edits` to the collection folder at `collection` and send them
    /// when the host can be reached. They show at once over the rows last
    /// received (`pendingRowEdits`).
    public func appendRows(collection: String, _ edits: [RowEdit], isWriting: Bool = false) async throws {
        try requireOpen()
        guard !edits.isEmpty else { return }
        var state = try rowQueue()
        let edits = isWriting ? edits.map { state.takeUp($0, collection: collection) } : edits
        state.pending.append(PendingRowEdits(id: "rows-\(UUID().uuidString)", collection: collection, edits: edits.map(\.json), isWriting: isWriting ? true : nil))
        state.refused = nil
        try writeRowQueue(state)
        await workingTree.invalidateDocumentViews()
        startRowPump()
    }

    /// The edits still waiting for the tree to install their result, in order.
    public func pendingRowEdits(collection: String) -> [RowEdit] {
        guard let state = try? rowQueue() else { return [] }
        return state.pending.filter { $0.collection == collection }.flatMap { $0.edits.compactMap { try? RowEdit(json: $0) } }
    }

    /// The pending edits as `collection`'s rows now take them, and the writing held. Pending
    /// writing that they can't take is held from here on, unless the host has it already.
    func settleRowWriting(collection path: String, in collection: WorkspaceCollectionRows) -> (edits: [RowEdit], held: [HeldRowEdit]) {
        guard var state = try? rowQueue() else { return ([], []) }
        var rows = collection.rows, edits: [RowEdit] = []
        let sent = Set(state.submission?.batches ?? []), before = state
        for index in state.pending.indices where state.pending[index].collection == path {
            let batch = state.pending[index]
            state.pending[index].edits = batch.edits.filter { json in
                guard let edit = try? RowEdit(json: json) else { return true }
                var next = edit
                if batch.isWriting == true {
                    switch rebaseRowEdit(edit, collection.schema, rows) {
                    case let .edit(rebased): next = rebased
                    case .done: return true
                    case .conflict:
                        if sent.contains(batch.id) { return true }
                        state.hold(edit, collection: path)
                        return false
                    }
                }
                edits.append(next)
                if let applied = try? applyRowEdits(collection.schema, rows, [next]) { rows = applied }
                return true
            }
        }
        state.pending.removeAll(where: \.edits.isEmpty)
        if state != before { try? writeRowQueue(state) }
        return (edits, (state.held ?? []).filter { $0.collection == path }.map(\.edit))
    }

    /// Lets go of writing that isn't stored.
    func dropHeld(_ held: HeldRowEdit, collection: String) async throws {
        var state = try rowQueue()
        state.held?.removeAll { $0.collection == collection && $0.edit == held }
        try writeRowQueue(state)
        await workingTree.invalidateDocumentViews()
    }

    /// Why the host refused the last row edits, if it did.
    public func refusedRowEdits() -> String? { (try? rowQueue())?.refused }

    func startRowPump() {
        guard canPublishRows, rowPump == nil, (try? requireOpen()) != nil else { return }
        rowPump = Task { [weak self] in
            await self?.pumpRows()
            await self?.rowPumpEnded()
        }
    }

    private func rowPumpEnded() {
        rowPump = nil
        // An append that arrived as the pump finished starts it again.
        if let state = try? rowQueue(), !state.pending.isEmpty { startRowPump() }
    }

    /// Send pending row edits one request at a time, wait for the tree to
    /// install each result, then drop the batches it carried.
    private func pumpRows() async {
        var delay: Duration = .seconds(1)
        var waits = 0
        while canPublishRows {
            do {
                var state = try rowQueue()
                if let submission = state.submission {
                    if let accepted = submission.accepted {
                        let heads = try await workingTree.heads()
                        // Update ids are opaque: the tree has the result once it
                        // installs it, the reported head, or any later state.
                        if heads.acceptedUpdate == accepted.update || heads.acceptedUpdate == accepted.head || heads.acceptedUpdate != accepted.installed {
                            // Appends may have landed while this awaited; write over the latest.
                            state = try rowQueue()
                            state.pending.removeAll { submission.batches.contains($0.id) }
                            state.submission = nil
                            try writeRowQueue(state)
                            waits = 0
                            await workingTree.invalidateDocumentViews()
                            continue
                        }
                        // The watch brings the result; ask for it if it's slow.
                        waits += 1
                        if waits % 20 == 1 { nudgeFreshness() }
                        try? await Task.sleep(for: .milliseconds(250))
                        continue
                    }
                    do {
                        guard canPublishRows else { return }
                        let response = try await transport.submit(submission.prepared)
                        guard response.results.map(\.requestDigest) == submission.requestDigests, let last = response.results.last else {
                            throw UpdateError.returnedRequestDigestMismatch
                        }
                        let update: ProtocolAcceptedUpdate
                        switch last.result { case let .accepted(value), let .unchanged(value): update = value }
                        let installed = try await workingTree.heads().acceptedUpdate
                        state = try rowQueue()
                        state.submission?.accepted = .init(update: update.id, head: response.head.update, installed: installed)
                        try writeRowQueue(state)
                        delay = .seconds(1)
                        nudgeFreshness()
                    } catch let http as ProtocolHTTPError where http.code == "base-not-retained" {
                        // Rebuild on the tree's current accepted state.
                        state = try rowQueue()
                        state.submission = nil
                        try writeRowQueue(state)
                    } catch let http as ProtocolHTTPError where (400..<500).contains(http.status) && ![401, 403, 408, 429].contains(http.status) && http.code != "http-error" && !http.retryable {
                        // The host refused these edits; repeating them can't change that.
                        state = try rowQueue()
                        for batch in state.pending where batch.isWriting == true && submission.batches.contains(batch.id) {
                            for edit in batch.edits { state.hold(try RowEdit(json: edit), collection: batch.collection, refusal: http.message ?? http.code) }
                        }
                        state.pending.removeAll { submission.batches.contains($0.id) }
                        state.submission = nil
                        state.refused = http.message ?? http.code
                        try writeRowQueue(state)
                        await workingTree.invalidateDocumentViews()
                    } catch {
                        await Self.pause(&delay)
                    }
                    continue
                }
                guard !state.pending.isEmpty else { return }
                let heads = try await workingTree.heads()
                guard let root = heads.acceptedRoot, let update = heads.acceptedUpdate else { await Self.pause(&delay); continue }
                let base = ProtocolUpdateBase(root: root, update: update)
                let converted = try await NodeObjectCodec.hasNodeRoot(workingTree.objectBytes(hash: root))
                var nodeOperations: [ProtocolReadValue] = []
                var operations: [ProtocolSourceOperation] = []
                var objects: [String: String] = [:]
                var current: [String: WorkspaceCollectionRows] = [:]
                var conflicts: [(edit: RowEdit, collection: String, json: JSONValue, batch: String)] = []
                let treeID = await workingTree.treeID()
                for batch in state.pending {
                    if objects[batch.collection] == nil {
                        objects[batch.collection] = converted ? root : try await directoryObject(at: batch.collection, in: root)
                        current[batch.collection] = try? await workingTree.collectionRows(
                            for: try await workingTree.resolve(WorkspaceReference(tree: treeID, path: batch.collection)))
                    }
                    for edit in batch.edits {
                        var rowEdit = try RowEdit(json: edit)
                        if batch.isWriting == true, let collection = current[batch.collection] {
                            switch rebaseRowEdit(rowEdit, collection.schema, collection.rows) {
                            case let .edit(rebased): rowEdit = rebased
                            case .done: continue
                            case .conflict: conflicts.append((rowEdit, batch.collection, edit, batch.id)); continue
                            }
                        }
                        // An edit the rows no longer allow, such as making a row
                        // another device made meanwhile, is left out, as the view
                        // leaves it out, rather than have the host refuse the rest.
                        if var collection = current[batch.collection] {
                            guard let rows = try? applyRowEdits(collection.schema, collection.rows, [rowEdit]) else { continue }
                            collection.rows = rows
                            current[batch.collection] = collection
                        }
                        if converted {
                            guard current[batch.collection] != nil else { throw WorkspaceCollectionError.notCollection }
                            nodeOperations.append(try Self.nodeRowOperation(rowEdit, collection: batch.collection))
                            continue
                        }
                        operations.append(try Self.rowOperation(rowEdit, key: "op-\(operations.count)",
                            collection: batch.collection, object: objects[batch.collection]!))
                    }
                }
                if !conflicts.isEmpty {
                    state = try rowQueue()
                    for conflict in conflicts {
                        state.hold(conflict.edit, collection: conflict.collection)
                        if let index = state.pending.firstIndex(where: { $0.id == conflict.batch }) { state.pending[index].edits.removeAll { $0 == conflict.json } }
                    }
                    state.pending.removeAll(where: \.edits.isEmpty)
                    try writeRowQueue(state)
                    await workingTree.invalidateDocumentViews()
                    continue
                }
                guard !operations.isEmpty || !nodeOperations.isEmpty else {
                    // The rows allow none of these edits now; drop their batches, keeping any appended meanwhile.
                    let batches = Set(state.pending.map(\.id))
                    var latest = try rowQueue()
                    latest.pending.removeAll { batches.contains($0.id) }
                    try writeRowQueue(latest)
                    await workingTree.invalidateDocumentViews()
                    return
                }
                if converted {
                    guard try await workingTree.heads().acceptedUpdate == update else { continue }
                    let tree = treeID.rawValue
                    var element: [String: ProtocolReadValue] = [
                        "authoredAt": .string(ProtocolEntryTime.now()), "operations": .array(nodeOperations)
                    ]
                    let ids = try NodeChange.ids(tree: tree, base: update, updates: [element])
                    element["changeId"] = .string(ids[0])
                    let body = try sortedKeysJSON(NodeRequestBody(base: update, updates: [element]))
                    let batches = state.pending.map(\.id)
                    state = try rowQueue()
                    state.submission = RowSubmission(tree: tree, batches: batches, base: base, body: body,
                        contentType: nil, requestDigests: ids, usesNodeRoots: true)
                    try writeRowQueue(state)
                    continue
                }
                // Sent now: no earlier than any edit's own `at`, which each operation keeps.
                let element = try ProtocolDerivedUpdate(change: "rows-\(UUID().uuidString)", at: ProtocolEntryTime.now(), frames: [operations])
                let tree = await workingTree.treeID().rawValue
                let encoding = ProtocolWireEncoding.cbor
                let batches = state.pending.map(\.id)
                state = try rowQueue()
                state.submission = RowSubmission(
                    tree: tree, batches: batches, base: base,
                    body: try encoding.encode(ProtocolDerivedUpdateRequest(base: update, updates: [element])),
                    contentType: encoding.storedContentType,
                    requestDigests: derivedUpdateRequestDigests(tree: tree, base: update, updates: [element]))
                try writeRowQueue(state)
            } catch {
                Self.syncLog.error("row edits not sent: \(String(describing: error), privacy: .public)")
                await Self.pause(&delay)
            }
        }
    }

    /// Wait out `delay`, then double it, up to a minute.
    private static func pause(_ delay: inout Duration) async {
        try? await Task.sleep(for: delay)
        delay = min(delay * 2, .seconds(60))
    }

    static func nodeRowOperation(_ edit: RowEdit, collection: String) throws -> ProtocolReadValue {
        guard case let .object(fields) = try JSONDecoder().decode(ProtocolReadValue.self, from: JSONEncoder().encode(edit.json)),
              let table = fields["table"], let key = fields["row"] else { throw UpdateError.requestEmpty }
        var at: [String: ProtocolReadValue] = [
            "row": .object(["table": table, "key": key])
        ]
        let path = collection.split(separator: "/")
        if !path.isEmpty { at["path"] = .array(path.map { .string(String($0)) }) }
        at["field"] = fields["field"]
        at["member"] = fields["member"]
        var operation: [String: ProtocolReadValue] = ["at": .object(at)]
        operation["authoredAt"] = fields["at"]
        let kind: String
        switch edit {
        case .create:
            kind = "create"
            operation["value"] = fields["values"]
        case .delete, .disconnect: kind = "remove"
        case .set(_, _, _, let before, let value, _):
            kind = value == .null ? "remove" : before == .null ? "create" : "replace"
            if kind != "remove" { operation["value"] = fields["value"] }
        case .connect: kind = "create"
        case .move:
            kind = "reorder"
            operation["after"] = fields["after"]
        }
        operation["kind"] = .string(kind)
        return .object(operation)
    }

    /// The directory object at `path` below the accepted `root`.
    private func directoryObject(at path: String, in root: String) async throws -> String {
        var object = root
        for name in path.split(separator: "/").map(String.init) {
            guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(try await workingTree.objectBytes(hash: object), kind: .directory),
                  let next = entries.first(where: { $0.name == name })?.directory else {
                throw WorkspaceCollectionError.notCollection
            }
            object = next
        }
        return object
    }

    /// `edit` as a row operation on the collection at `collection`, whose
    /// directory object in the request's basis is `object`.
    static func rowOperation(_ edit: RowEdit, key: String, collection: String, object: String) throws -> ProtocolSourceOperation {
        guard case var .object(fields) = semantic(edit.json) else { throw UpdateError.requestEmpty }
        fields["model"] = fields.removeValue(forKey: "table")
        fields["key"] = .string(key)
        fields["collection"] = .object(["material": .object(["kind": .string("basis"), "path": .string(collection), "object": .string(object)])])
        return try ProtocolSourceOperation(fields)
    }

    static func semantic(_ value: JSONValue) -> ProtocolSemanticValue {
        switch value {
        case .null: .null
        case .bool(let b): .bool(b)
        case .number(let n): n.rounded() == n && abs(n) <= 9_007_199_254_740_991 ? .integer(Int(n)) : .number(n)
        case .string(let s): .string(s)
        case .array(let items): .array(items.map(semantic))
        case .object(let members): .object(members.mapValues(semantic))
        }
    }
}
