import OverstoryWorkspace
import Overstory
import Foundation

// MARK: Accepted-choice review
/// Inspecting accepted choices and publishing a resolution. A resolution is an
/// ordinary local change carrying `resolves`: it is appended to the change log
/// and published by the machine like any other change. Drafts stay in the
/// review journal until the change that submitted them settles.
extension UpdateCoordinator {
    public func inspectChoices() async throws -> ConflictReviewSnapshot {
        try requireOpen()
        let tree = await workingTree.treeID().rawValue
        let current = try await transport.descriptor(tree: tree)
        var snapshot = ConflictReviewSnapshot(tree: tree, state: current.tree.update, root: current.tree.root, decisions: [])
        guard current.tree.conflicted else { return snapshot }
        var after: String?
        var cursors = Set<String>()
        var identities = Set<String>()
        repeat {
            let page = current.tree.usesNodeRoots
                ? try await transport.nodeConflicts(tree: tree, state: snapshot.state, root: snapshot.root, after: after)
                : try await transport.conflicts(tree: tree, state: snapshot.state, root: snapshot.root, after: after)
            try page.validateContext(tree: tree, state: snapshot.state, root: snapshot.root)
            guard case let .array(values) = page.fields["decisions"] else { throw ConflictReviewError.unavailable }
            for raw in values {
                var value = raw
                // In a node address an omitted path names the tree root.
                if current.tree.usesNodeRoots, case var .object(decision) = raw,
                   case let .array(affected) = decision["affected"] {
                    decision["affected"] = .array(affected.map { item in
                        guard case var .object(address) = item, address["path"] == nil else { return item }
                        address["path"] = .array([])
                        return .object(address)
                    })
                    value = .object(decision)
                }
                let decision = try JSONDecoder().decode(ConflictReviewDecision.self, from: JSONEncoder().encode(value))
                guard identities.insert(decision.id).inserted else { throw ConflictReviewError.unavailable }
                snapshot.decisions.append(decision)
            }
            if case let .string(next) = page.fields["next"] {
                guard cursors.insert(next).inserted else { throw ConflictReviewError.unavailable }
                after = next
            } else { after = nil }
        } while after != nil
        return snapshot
    }

    private func loadReview() throws -> ConflictReviewJournal {
        if let reviewJournal { return reviewJournal }
        let journal = try files.loadReview()
        reviewJournal = journal
        return journal
    }

    private func writeReview(_ journal: ConflictReviewJournal) throws {
        reviewJournal = nil
        try files.writeReview(journal)
        reviewJournal = journal
    }

    public func reviewDrafts() throws -> [ConflictReviewDraft] { try loadReview().drafts }

    /// Whether a submitted resolution is still unsettled in the change log.
    public func reviewSubmissionPending() async throws -> Bool {
        let submitted = try loadReview().submitted
        guard !submitted.isEmpty else { return false }
        return try await pendingLocalChanges().contains { submitted[$0.change] != nil }
    }

    public func retainReviewDraft(_ draft: ConflictReviewDraft) async throws {
        guard draft.snapshot.tree.utf8.elementsEqual((await workingTree.treeID().rawValue).utf8) else { throw ConflictReviewError.unavailable }
        var journal = try loadReview()
        journal.drafts.removeAll { $0.id == draft.id }
        journal.drafts.append(draft)
        try writeReview(journal)
    }

    public func discardReviewDraft(_ id: String) async throws {
        var journal = try loadReview()
        if let draft = journal.drafts.first(where: { $0.id == id }) {
            let fingerprint = try draft.fingerprint()
            let pending = Set(try await pendingLocalChanges().map(\.change))
            guard !journal.submitted.contains(where: { $0.value == fingerprint && pending.contains($0.key) }) else {
                throw ConflictReviewError.publicationPending
            }
        }
        journal.drafts.removeAll { $0.id == id }
        try writeReview(journal)
    }

    public func reviewContent(_ alternative: ConflictReviewAlternative) async throws -> Data? {
        if let text = alternative.value.text { return Data(text.utf8) }
        if let json = alternative.value.value {
            return Data((json == .null ? "" : ProtocolPage.valueText(try PageValue(json: json))).utf8)
        }
        guard let hash = alternative.value.file ?? alternative.value.page else { return nil }
        let bytes = try await transport.object(tree: workingTree.treeID().rawValue, hash: hash)
        guard ProtocolObjectCodec.hash(bytes) == hash else { throw UpdateError.returnedSnapshotMismatch }
        // A page shows as the file it is written as.
        if alternative.value.page != nil { return try ProtocolPage.decode(bytes).canonicalFile }
        return bytes
    }

    public func reviewDirectory(_ alternative: ConflictReviewAlternative) async throws -> [ProtocolDirectoryEntry]? {
        guard let hash = alternative.value.directory else { return nil }
        let bytes = try await transport.object(tree: workingTree.treeID().rawValue, hash: hash)
        guard ProtocolObjectCodec.hash(bytes) == hash,
              case let .directory(entries, _) = try ProtocolObjectCodec.decode(bytes, kind: .directory) else {
            throw UpdateError.returnedSnapshotMismatch
        }
        return entries
    }

    /// The text at `path` in `root` as it is written (a page as its file), or
    /// nil when no file or page is there.
    public func reviewCurrentText(at path: String, root: String, bodyOnly: Bool = false) async throws -> Data? {
        let tree = await workingTree.treeID().rawValue
        func load(_ hash: String) async throws -> Data {
            let bytes = try await transport.object(tree: tree, hash: hash)
            guard ProtocolObjectCodec.hash(bytes) == hash else { throw UpdateError.returnedSnapshotMismatch }
            return bytes
        }
        let names = path.split(separator: "/").map(String.init)
        let rootBytes = try await load(root)
        if try NodeObjectCodec.hasNodeRoot(rootBytes) {
            var node = try NodeObjectCodec.decodeRoot(rootBytes)
            for (index, name) in names.enumerated() {
                guard node.schema == nil, let children = node.children else { return nil }
                switch try NodeObjectCodec.decodeDirectory(await load(children))[name] {
                case let .node(child): node = child
                case let .file(hash, _) where index == names.count - 1: return try await load(hash)
                default: return nil
                }
            }
            guard let properties = node.properties else { return bodyOnly ? Data() : nil }
            let page = try ProtocolPage.decodeNodeProperties(await load(properties), id: node.id)
            return bodyOnly ? page.body : page.canonicalFile
        }
        var directory = root
        for (index, name) in names.enumerated() {
            let bytes = index == 0 ? rootBytes : try await load(directory)
            guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(bytes, kind: .directory) else {
                throw UpdateError.returnedSnapshotMismatch
            }
            guard let entry = entries.first(where: { $0.name == name }) else { return nil }
            if index < names.count - 1 {
                guard let next = entry.directory else { return nil }
                directory = next
            } else if let file = entry.file {
                return try await load(file)
            } else if let page = entry.page {
                return try ProtocolPage.decode(await load(page)).canonicalFile
            }
        }
        return nil
    }

    /// Inspect changed descendants instead of presenting two indistinguishable
    /// directory listings. Equal subtrees are skipped; linked trees stay opaque.
    public func reviewDirectoryDifferences(_ alternative: ConflictReviewAlternative,
                                           comparedTo other: ConflictReviewAlternative) async throws -> [ConflictReviewEntryDifference] {
        guard let root = alternative.value.directory, let baseline = other.value.directory else { return [] }
        let tree = await workingTree.treeID().rawValue
        var cache: [String: Data] = [:]
        func load(_ hash: String) async throws -> Data {
            if let bytes = cache[hash] { return bytes }
            let bytes = try await transport.object(tree: tree, hash: hash)
            guard ProtocolObjectCodec.hash(bytes) == hash else { throw UpdateError.returnedSnapshotMismatch }
            cache[hash] = bytes
            return bytes
        }
        func entries(_ hash: String?) async throws -> [ProtocolDirectoryEntry] {
            guard let hash else { return [] }
            guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(await load(hash), kind: .directory) else {
                throw UpdateError.returnedSnapshotMismatch
            }
            return entries
        }
        var result: [ConflictReviewEntryDifference] = []
        func compare(_ ours: String?, _ theirs: String?, path: String) async throws {
            guard ours != theirs else { return }
            let a = try await entries(ours), b = try await entries(theirs)
            let left = Dictionary(uniqueKeysWithValues: a.map { ($0.name, $0) })
            let right = Dictionary(uniqueKeysWithValues: b.map { ($0.name, $0) })
            for name in Set(left.keys).union(right.keys).sorted() {
                let entry = left[name], other = right[name]
                // Content, not times: an entry that differs only in its times is the same here.
                guard entry?.untimed != other?.untimed else { continue }
                let child = path.isEmpty ? name : path + "/" + name
                if (entry == nil || entry?.directory != nil), (other == nil || other?.directory != nil) {
                    try await compare(entry?.directory, other?.directory, path: child)
                    // Empty folders still need a visible addition/removal.
                    if entry?.directory == nil || other?.directory == nil {
                        result.append(.init(path: child, entry: entry, other: other, content: nil, otherContent: nil))
                    }
                } else {
                    // A page shows as the file it is written as.
                    func markdown(_ entry: ProtocolDirectoryEntry?) async throws -> Data? {
                        guard name.hasSuffix(".md"), let entry else { return nil }
                        if let hash = entry.file { return try await load(hash) }
                        if let hash = entry.page { return try ProtocolPage.decode(await load(hash)).canonicalFile }
                        return nil
                    }
                    let content = try await markdown(entry), otherContent = try await markdown(other)
                    result.append(.init(path: child, entry: entry, other: other, content: content, otherContent: otherContent))
                }
            }
        }
        try await compare(root, baseline, path: "")
        return result
    }

    /// Append one explicit guarded resolution as a local change. Editor changes
    /// continue against their captured bases; review never installs its draft
    /// as the live document or invents a merge over pending editor work.
    public func applyReviewDraft(_ draft: ConflictReviewDraft) async throws {
        try requireOpen()
        try await retainReviewDraft(draft)
        guard !(try await hasLocalChanges()), control.attempt == nil else { throw ConflictReviewError.publicationPending }
        let fresh = try await inspectChoices()
        guard draft.isCurrent(in: fresh) else { throw ConflictReviewError.changed }
        // The resolution's basis is the installed accepted spine; catch up first if the host moved.
        let heads = try await workingTree.heads()
        if heads.acceptedRoot != fresh.root || heads.acceptedUpdate != fresh.state { _ = try await syncOnce() }
        let accepted = try await workingTree.captureAcceptedGraph()
        guard accepted.graph.root == fresh.root, accepted.base.update == fresh.state else { throw ConflictReviewError.changed }
        // The resolution's time: it stamps the entries it chooses.
        let at = ProtocolEntryTime.now()
        let (base, preview) = try await prepareReviewPreview(draft, current: fresh, at: ProtocolEntryTime.milliseconds(at)!)
        // New editor changes can arrive while material loads.
        guard !(try await hasLocalChanges()), control.attempt == nil else { throw ConflictReviewError.publicationPending }
        let known = Set(base.objects.map(\.hash))
        let nodeRoot = try base.hasNodeRoot
        let candidate = try nodeRoot ? accepted.graph :
            Self.spine(of: preview.candidate, keeping: Set(preview.candidate.objects.map(\.hash)).subtracting(known))
        let basis = Set(accepted.graph.objects.map(\.hash))
        let change = UUID().uuidString
        let chosen = preview.operations ?? []
        let declarations = draft.decisions.map {
            ProtocolResolutionDeclaration(state: draft.snapshot.state, conflict: $0.id, alternatives: $0.alternatives.map(\.id))
        }
        let update = ProtocolCandidateUpdate(candidate: candidate.root, change: change, at: at,
            trace: chosen.isEmpty ? nil : [ProtocolTraceFrame(before: fresh.root, after: candidate.root, operations: chosen)],
            resolves: nodeRoot ? [] : declarations,
            ifCurrent: nodeRoot || draft.keepCurrent == true ? draft.snapshot.state : nil,
            objects: candidate.objects.filter { !basis.contains($0.hash) })
        let record = try LocalChange(change: change, tree: fresh.tree, basis: .accepted(accepted.base), graph: accepted.graph,
            candidate: candidate, update: update, sourcePath: nil, document: nil, entryTransfer: nil, entryActions: nil,
            creation: nil, localTrash: nil, nodeResolutions: nodeRoot ? declarations : nil, resolutionOperations: preview.nodeOperations)
        var journal = try loadReview()
        journal.submitted[change] = try draft.fingerprint()
        try writeReview(journal)
        try await changeLog().retain(record, settled: Set(control.settled))
        await publishTip()
        _ = try await syncOnce()
        if case let .held(_, _, request, _) = syncState.phase, request.tip == change {
            // A stale guard: the draft is kept, so the refused resolution itself carries nothing to keep.
            try await discardHeldChanges()
            throw ConflictReviewError.changed
        }
    }

    public func previewReviewDraft(_ draft: ConflictReviewDraft) async throws -> ConflictReviewPreview {
        try requireOpen()
        let current = try await inspectChoices()
        guard draft.isCurrent(in: current) else { throw ConflictReviewError.changed }
        return try await prepareReviewPreview(draft, current: current, at: ProtocolEntryTime.milliseconds(Date())).preview
    }

    private func prepareReviewPreview(_ draft: ConflictReviewDraft, current: ConflictReviewSnapshot, at: Int) async throws -> (base: ProtocolSnapshot, preview: ConflictReviewPreview) {
        let base = try await transport.snapshot(tree: current.tree, root: current.root)
        // Keeping current contents installs no version, so no version material loads.
        if draft.keepCurrent == true {
            return (base, try ConflictReviewCompiler.compile(draft, base: base, material: [:], allDecisions: current.decisions, at: at))
        }
        guard draft.obligations.isEmpty else { throw ConflictReviewProposalError(draft.obligations.joined(separator: "\n")) }
        if try base.hasNodeRoot {
            var files: [String: Data] = [:]
            for choice in draft.decisions where choice.kind == "file" {
                guard let selection = draft.selection(for: choice.id), selection.alternative != choice.selected,
                      let selected = choice.alternatives.first(where: { $0.id == selection.alternative }),
                      let hash = selected.value.file else { continue }
                files[hash] = try await reviewContent(selected)
            }
            return (base, try draft.nodePreview(base, files: files))
        }
        var material: [String: Data] = [:]
        let known = Dictionary(uniqueKeysWithValues: base.objects.map { ($0.hash, $0.bytes) })
        for decision in draft.decisions {
            guard let selection = draft.selection(for: decision.id), let alternative = decision.alternatives.first(where: { $0.id == selection.alternative }) else {
                throw ConflictReviewError.unsupported
            }
            var pending: [(hash: String, kind: ProtocolObjectKind)] = []
            if let file = alternative.value.file { pending.append((file, .file)) }
            if let page = alternative.value.page { pending.append((page, .page)) }
            if let directory = alternative.value.directory { pending.append((directory, .directory)) }
            var visited = Set<String>()
            while let (hash, kind) = pending.popLast() {
                guard visited.insert(hash).inserted else { continue }
                let bytes: Data
                if let retained = material[hash] ?? known[hash] { bytes = retained }
                else {
                    bytes = try await transport.object(tree: current.tree, hash: hash)
                }
                guard ProtocolObjectCodec.hash(bytes) == hash else { throw UpdateError.returnedSnapshotMismatch }
                material[hash] = bytes
                pending += try ProtocolObjectCodec.references(bytes, kind: kind)
            }
        }
        return (base, try ConflictReviewCompiler.compile(draft, base: base, material: material, allDecisions: current.decisions, at: at))
    }

    /// The directories and Markdown of `snapshot`, plus the `keeping` objects
    /// it introduces: the sparse form every change-log record carries.
    static func spine(of snapshot: ProtocolSnapshot, keeping extra: Set<String>) throws -> ProtocolSnapshot {
        let objects = Dictionary(uniqueKeysWithValues: snapshot.objects.map { ($0.hash, $0) })
        var kept: [ProtocolObjectEnvelope] = [], pending: [(hash: String, kind: ProtocolObjectKind)] = [(snapshot.root, .directory)], seen = Set<String>()
        while let (hash, kind) = pending.popLast() {
            guard seen.insert(hash).inserted, let object = objects[hash] else { continue }
            kept.append(object)
            // A collection's log entries and snapshot file are structure, kept like directories.
            guard kind == .directory, case let .directory(entries, collection) = try ProtocolObjectCodec.decode(object.bytes, kind: kind) else {
                for child in try ProtocolObjectCodec.references(object.bytes, kind: kind) { pending.append(child) }
                continue
            }
            if let collection { pending.append((collection.log, .log)) }
            for entry in entries {
                if let directory = entry.directory { pending.append((directory, .directory)); continue }
                guard let file = entry.hash, seen.insert(file).inserted, let object = objects[file] else { continue }
                if entry.name.hasSuffix(".md") || extra.contains(file) { kept.append(object) }
            }
        }
        let spine = ProtocolSnapshot(root: snapshot.root, objects: kept.sorted { $0.hash < $1.hash })
        _ = try ProtocolObjectGraph.validate(spine, mode: .lazyDirectories)
        return spine
    }

    /// Drafts whose resolution settled are done; a later edited draft is never
    /// retired by an earlier submission.
    func retireSubmittedReviews(_ settled: Set<String>) throws {
        var journal = try loadReview()
        let done = journal.submitted.filter { settled.contains($0.key) }
        guard !done.isEmpty else { return }
        let fingerprints = Set(done.values)
        journal.drafts = try journal.drafts.filter { !fingerprints.contains(try $0.fingerprint()) }
        for change in done.keys { journal.submitted[change] = nil }
        try writeReview(journal)
    }

    /// Discarded resolutions keep their drafts.
    func forgetSubmittedReviews(_ discarded: Set<String>) throws {
        var journal = try loadReview()
        guard journal.submitted.keys.contains(where: discarded.contains) else { return }
        for change in discarded { journal.submitted[change] = nil }
        try writeReview(journal)
    }
}

extension ConflictReviewDraft {
    private static func rowValue(_ decoded: ProtocolReadValue, key: ProtocolReadValue) throws -> ProtocolReadValue {
        guard case let .object(row) = decoded, row["key"] == key, case let .array(parts) = key,
              case var .object(fields) = row["fields"] else { throw ConflictReviewError.unsupported }
        for part in parts {
            guard case let .array(pair) = part, pair.count == 2, case let .string(name) = pair[0],
                  fields[name] == nil else { throw ConflictReviewError.unsupported }
            fields[name] = pair[1]
        }
        return .object(fields)
    }

    private typealias Tables = [String: [String: ProtocolReadValue]]

    private static func tables(_ alternative: ConflictReviewAlternative) throws -> Tables {
        guard let json = alternative.value.value,
              case let .object(tables) = try JSONDecoder().decode(ProtocolReadValue.self, from: JSONEncoder().encode(json))
        else { throw ConflictReviewError.unsupported }
        var result: Tables = [:]
        for (name, contents) in tables {
            guard case let .array(rows) = contents else { throw ConflictReviewError.unsupported }
            var indexed: [String: ProtocolReadValue] = [:]
            for row in rows {
                guard case let .object(record) = row, let key = record["key"] else { throw ConflictReviewError.unsupported }
                guard case let .array(parts) = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(key))
                else { throw ConflictReviewError.unsupported }
                let id = try schemaKeyText(parts.map { part in
                    guard case let .array(pair) = part, pair.count == 2, case let .string(name) = pair[0]
                    else { throw ConflictReviewError.unsupported }
                    return SchemaKeyPart(name: name, value: pair[1])
                })
                guard indexed[id] == nil else { throw ConflictReviewError.unsupported }
                indexed[id] = try rowValue(row, key: key)
            }
            result[name] = indexed
        }
        return result
    }

    /// The host derives the new graph, including the typed log. Retain the
    /// inspected basis until the guarded operations have been accepted.
    func nodePreview(_ base: ProtocolSnapshot, files: [String: Data]) throws -> ConflictReviewPreview {
        guard base.root == snapshot.root else { throw ConflictReviewError.changed }
        _ = try NodeObjectCodec.verifyBundle(base, path: nil)
        let objects = Dictionary(uniqueKeysWithValues: base.objects.map { ($0.hash, $0.bytes) })
        func read(_ hash: String) throws -> Data {
            guard let bytes = objects[hash] else { throw ConflictReviewError.unavailable }
            return bytes
        }
        func body(at path: String) throws -> Data {
            var node = try NodeObjectCodec.decodeRoot(read(base.root))
            for component in path.split(separator: "/") {
                guard node.schema == nil, let directory = node.children,
                      case let .node(child) = try NodeObjectCodec.decodeDirectory(read(directory))[String(component)]
                else { throw ConflictReviewError.changed }
                node = child
            }
            guard let properties = node.properties else { return Data() }
            return try ProtocolPage.decodeNodeProperties(read(properties), id: node.id).body
        }
        var operations: [ProtocolReadValue] = []
        var changes: [ConflictReviewChange] = []
        for choice in decisions {
            guard let selection = selection(for: choice.id), let path = choice.path,
                  let selected = choice.alternatives.first(where: { $0.id == selection.alternative }),
                  let visible = choice.alternatives.first(where: { $0.id == choice.selected }),
                  selection.destination == nil, selection.remove != true || choice.kind == "text" else { throw ConflictReviewError.unsupported }
            if selected.id == visible.id && selection.source == nil && selection.remove != true { continue }
            var address: [String: ProtocolReadValue] = [:]
            if path != "/" { address["path"] = .array(path.split(separator: "/").map { .string(String($0)) }) }
            let absent = selected.value.absent == true
            var kind = absent ? "remove" : visible.value.absent == true ? "create" : "replace"
            var value: ProtocolReadValue?
            guard choice.kind == "text" || selection.source == nil else { throw ConflictReviewError.unsupported }
            switch choice.kind {
            case "typed-node":
                // A constraint can involve several rows. Submit their differences
                // together so the host checks the final state in one update.
                let before = try Self.tables(visible), after = try Self.tables(selected)
                guard before.keys == after.keys else { throw ConflictReviewError.unsupported }
                for table in before.keys.sorted() {
                    guard let old = before[table], let new = after[table] else { throw ConflictReviewError.unsupported }
                    for key in Set(old.keys).union(new.keys).sorted() where old[key] != new[key] {
                        address["row"] = .object(["table": .string(table), "key": .string(key)])
                        kind = new[key] == nil ? "remove" : old[key] == nil ? "create" : "replace"
                        var operation: [String: ProtocolReadValue] = ["kind": .string(kind), "at": .object(address)]
                        operation["value"] = new[key]
                        operations.append(.object(operation))
                        changes.append(.init(path: path, before: nil, after: nil, beforeMetadata: nil, afterMetadata: nil,
                                             nodeSummary: kind.capitalized + " " + table + " " + key))
                    }
                }
                continue
            case "text":
                guard let range = choice.sourceRange, let current = visible.value.text,
                      let replacement = selection.source ?? selected.value.text else { throw ConflictReviewError.unsupported }
                let bytes = try body(at: path)
                guard range.upperBound <= bytes.count, bytes[range].elementsEqual(current.utf8),
                      String(data: bytes.prefix(range.lowerBound), encoding: .utf8) != nil
                else { throw ConflictReviewError.changed }
                address["range"] = .array([.number(Double(range.lowerBound)), .number(Double(range.upperBound))])
                kind = "replace"
                value = .string(selection.remove == true ? "" : replacement)
            case "property", "field":
                if let child = choice.child {
                    address["row"] = .object(["table": .string(child.table), "key": .string(child.key)])
                    if let field = child.field { address["field"] = .string(field) }
                } else if let property = choice.property {
                    address["field"] = .string(property)
                } else { throw ConflictReviewError.unsupported }
                if !absent {
                    guard let json = selected.value.value else { throw ConflictReviewError.unsupported }
                    let decoded = try JSONDecoder().decode(ProtocolReadValue.self, from: JSONEncoder().encode(json))
                    if let child = choice.child, child.field == nil {
                        // History carries the logical row and its timestamps.
                        // A write takes just the key columns and stored fields.
                        let key = try JSONDecoder().decode(ProtocolReadValue.self, from: Data(child.key.utf8))
                        value = try Self.rowValue(decoded, key: key)
                    } else { value = decoded }
                }
            case "file":
                if !absent {
                    guard let hash = selected.value.file else { throw ConflictReviewError.unsupported }
                    guard let bytes = files[hash] else { throw ConflictReviewError.unavailable }
                    value = .object(["file": .string(hash), "supply": .array([.object(["bytes": .string(bytes.base64EncodedString())])])])
                }
            default: throw ConflictReviewError.unsupported
            }
            var op: [String: ProtocolReadValue] = ["kind": .string(kind), "at": .object(address)]
            op["value"] = value
            operations.append(.object(op))
            changes.append(.init(path: path, before: nil, after: nil, beforeMetadata: nil, afterMetadata: nil,
                                 nodeSummary: kind.capitalized + " " + choice.kind))
        }
        return .init(fingerprint: try fingerprint(), changes: changes, candidate: base, nodeOperations: operations)
    }
}
