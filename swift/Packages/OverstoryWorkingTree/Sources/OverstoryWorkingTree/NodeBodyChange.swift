import Foundation
import Overstory
import OverstoryWorkspace

/// Editor ranges count bytes of the source file. Node operations count bytes of its body.
struct NodeBodyChange: Codable, Equatable, Sendable {
    struct Origin: Codable, Equatable, Sendable {
        var path: [String]
        var hash: String
        var index: Bool

        init(_ document: WorkspaceCopyDocument) throws {
            guard document.path.hasPrefix("/"), document.path.hasSuffix(".md") else {
                throw ProtocolValidationError.invalidValue("Expected a page source")
            }
            index = document.path.hasSuffix("/_index.md")
            let name = document.path.dropLast(index ? "/_index.md".count : 3)
            path = name.split(separator: "/").map(String.init)
            guard path.allSatisfy(ProtocolGraph.isPathComponent), name == (path.isEmpty ? "" : "/" + path.joined(separator: "/")) else {
                throw ProtocolValidationError.invalidValue("Invalid page source")
            }
            guard let page = ProtocolPage.parse(Data(document.source.utf8)) else {
                throw ProtocolValidationError.invalidValue("Invalid source page")
            }
            hash = ProtocolObjectCodec.hash(try page.encoded())
        }
    }

    struct Edit: Codable, Equatable, Sendable {
        var range: Range<Int>
        var text: String
        var destination: Range<Int>?
        var edge: WorkspaceSourceMove.Side?
        var copy: Bool?
        var origin: Origin?
        var lineage: [WorkspaceSourceLineage]?

        func apply(to bytes: inout Data, external: Data? = nil) throws {
            let invalid = ProtocolValidationError.invalidValue("Invalid body operation")
            func valid(_ span: Range<Int>, in bytes: Data) -> Bool {
                span.lowerBound >= 0 && span.upperBound <= bytes.count &&
                    [span.lowerBound, span.upperBound].allSatisfy {
                        $0 == bytes.count || bytes[bytes.startIndex + $0] & 0xc0 != 0x80
                    }
            }
            let input = external ?? bytes
            guard valid(range, in: input), external == nil || copy == true else { throw invalid }
            let source = (input.startIndex + range.lowerBound)..<(input.startIndex + range.upperBound)
            if let destination, let edge {
                guard valid(destination, in: bytes), !range.isEmpty,
                      copy == true || !destination.overlaps(range), text.isEmpty, lineage == nil else { throw invalid }
                let moved = input.subdata(in: source)
                var offset = edge == .before ? destination.lowerBound : destination.upperBound
                if copy != true {
                    if offset >= range.upperBound { offset -= range.count }
                    bytes.removeSubrange(source)
                }
                bytes.insert(contentsOf: moved, at: bytes.startIndex + offset)
            } else {
                guard destination == nil, edge == nil, copy == nil else { throw invalid }
                if let lineage {
                    let replacement = Data(text.utf8)
                    for part in lineage {
                        guard valid(part.source, in: bytes), part.replacement.lowerBound >= 0, part.replacement.upperBound <= replacement.count,
                              bytes.dropFirst(part.source.lowerBound).prefix(part.source.count) == replacement[part.replacement]
                        else { throw invalid }
                    }
                }
                bytes.replaceSubrange(source, with: text.utf8)
            }
        }
    }
    var path: [String]
    var edits: [Edit]

    // Keep a JSON null distinct from the absence of a value on remove.
    struct Field: Codable, Equatable, Sendable {
        var name: String
        var kind: String
        var value: ProtocolReadValue
    }
    var fields: [Field] = []

    // YAML comments and quoting belong to this replica. Never send the
    // spelling as object data or apply it to different logical properties.
    var frontMatter: Data?

    private enum CodingKeys: CodingKey { case path, edits, fields, frontMatter }

    init(from decoder: Decoder) throws {
        let record = try decoder.container(keyedBy: CodingKeys.self)
        path = try record.decode([String].self, forKey: .path)
        edits = try record.decode([Edit].self, forKey: .edits)
        frontMatter = try record.decodeIfPresent(Data.self, forKey: .frontMatter)
        fields = try record.decodeIfPresent([Field].self, forKey: .fields) ?? []
    }

    var operations: [ProtocolReadValue] { operations(legacyRootPaths: false) }

    // The old spelling is only for matching a request frozen by a previous build.
    func operations(legacyRootPaths: Bool) -> [ProtocolReadValue] {
        func location(_ names: [String]) -> [String: ProtocolReadValue] {
            if names.isEmpty && !legacyRootPaths { return [:] }
            return ["path": .array(names.map(ProtocolReadValue.string))]
        }
        let properties: [ProtocolReadValue] = fields.map { field in
            var at = location(path)
            at["field"] = .string(field.name)
            var op: [String: ProtocolReadValue] = ["kind": .string(field.kind), "at": .object(at)]
            if field.kind != "remove" { op["value"] = field.value }
            return .object(op)
        }
        func address(_ range: Range<Int>, origin: Origin? = nil, edge: WorkspaceSourceMove.Side? = nil) -> ProtocolReadValue {
            var at = location(origin?.path ?? path)
            at["range"] = .array([.number(Double(range.lowerBound)), .number(Double(range.upperBound))])
            if let edge { at["edge"] = .string(edge.rawValue) }
            return .object(at)
        }
        return properties + edits.map { edit in
            if let destination = edit.destination {
                return .object(["kind": .string(edit.copy == true ? "copy" : "move"), "from": address(edit.range, origin: edit.origin),
                    "to": address(destination, edge: edit.edge)])
            }
            var op: [String: ProtocolReadValue] = ["kind": .string("replace"), "value": .string(edit.text), "at": address(edit.range, origin: edit.origin)]
            if let lineage = edit.lineage {
                op["lineage"] = .array(lineage.map { part in
                    .object(["from": address(part.source, origin: edit.origin), "range": .array([
                        .number(Double(part.replacement.lowerBound)), .number(Double(part.replacement.upperBound))])])
                })
            }
            return .object(op)
        }
    }

    // All copy sources refer to the generation before any paste. Insert from
    // right to left, then delete selections once every source has been read.
    private mutating func paste(_ patch: WorkspaceDocumentPatch, prefix: Int, body: inout Data) throws {
        let invalid = ProtocolValidationError.invalidValue("Invalid copy source or destination")
        guard patch.moves == nil else { throw invalid }
        var inserted: [(offset: Int, count: Int)] = []
        var limit = body.count + prefix
        for edit in patch.edits.reversed() {
            guard edit.utf8Range.lowerBound >= prefix, edit.utf8Range.upperBound <= limit,
                  edit.lineage?.isEmpty != false else { throw invalid }
            limit = edit.utf8Range.lowerBound
            let offset = limit - prefix
            let size = body.count
            try paste(edit, prefix: prefix, offset: offset, inserted: inserted, body: &body)
            inserted.append((offset, body.count - size))
        }
        var shift = -prefix
        for edit in patch.edits {
            shift += edit.replacement.utf8.count
            guard !edit.utf8Range.isEmpty else { continue }
            let start = edit.utf8Range.lowerBound + shift
            let step = Edit(range: start..<start + edit.utf8Range.count, text: "")
            try step.apply(to: &body)
            edits.append(step)
            shift -= edit.utf8Range.count
        }
    }

    private mutating func paste(_ edit: WorkspaceSourceEdit, prefix: Int, offset: Int,
                                inserted: [(offset: Int, count: Int)], body: inout Data) throws {
        let invalid = ProtocolValidationError.invalidValue("Invalid copy span")
        let here = offset..<offset
        let originalSize = body.count
        let copies = edit.copies ?? []
        let bytes = Data(edit.replacement.utf8)
        func literal(_ span: Range<Int>) throws -> Edit? {
            guard !span.isEmpty else { return nil }
            guard let text = String(data: bytes[span], encoding: .utf8) else { throw invalid }
            return Edit(range: here, text: text)
        }
        var end = bytes.count
        for part in copies.reversed() {
            if let step = try literal(part.replacement.upperBound..<end) {
                try step.apply(to: &body)
                edits.append(step)
            }
            end = part.replacement.lowerBound
            let origin = try part.document.map(Origin.init)
            let shift: Int
            let external: Data?
            if let document = part.document {
                guard origin?.path != path, let page = ProtocolPage.parse(Data(document.source.utf8)) else { throw invalid }
                shift = document.source.utf8.count - page.body.count
                external = page.body
            } else {
                shift = prefix
                external = nil
            }
            guard part.source.lowerBound >= shift else { throw invalid }
            let start = part.source.lowerBound - shift, stop = part.source.upperBound - shift
            // Split the original range wherever a paste interrupted it.
            // Emit rightmost pieces first, tracking shifts on the right.
            var spans = [start..<stop]
            if external == nil {
                for gap in inserted + [(offset: offset, count: body.count - originalSize)] where gap.count > 0 {
                    spans = spans.flatMap { span -> [Range<Int>] in
                        if span.upperBound <= gap.offset { return [span] }
                        let right = (max(span.lowerBound, gap.offset) + gap.count)..<(span.upperBound + gap.count)
                        return span.lowerBound < gap.offset ? [span.lowerBound..<gap.offset, right] : [right]
                    }
                }
            }
            let priorSize = body.count
            for original in spans.reversed() {
                let shift = external == nil && original.lowerBound >= offset ? body.count - priorSize : 0
                let span = (original.lowerBound + shift)..<(original.upperBound + shift)
                let step = Edit(range: span, text: "", destination: here, edge: .before, copy: true, origin: origin)
                try step.apply(to: &body, external: external)
                edits.append(step)
            }
        }
        if let step = try literal(0..<end) {
            try step.apply(to: &body)
            edits.append(step)
        }
    }

    // Track byte positions, never search for the text. Identical strings can
    // have different histories. A later move may anchor to an earlier one.
    private mutating func arrange(_ patch: WorkspaceDocumentPatch, prefix: Int, body: inout Data) throws {
        if patch.edits.contains(where: { $0.copies?.isEmpty == false }) {
            try paste(patch, prefix: prefix, body: &body)
            return
        }
        let length = body.count
        var cuts: [(source: Range<Int>, landing: Int)] = []
        func translated(_ span: Range<Int>) throws -> Range<Int> {
            let invalid = ProtocolValidationError.invalidValue("Cannot map span through moves")
            guard span.lowerBound >= prefix, span.upperBound <= prefix + length else { throw invalid }
            var start = span.lowerBound - prefix
            for (source, landing) in cuts {
                let end = start + span.count
                if start >= source.lowerBound && end <= source.upperBound {
                    start = landing + start - source.lowerBound
                } else {
                    guard !source.overlaps(start..<end) else { throw invalid }
                    if start >= source.upperBound { start -= source.count }
                    if start >= landing { start += source.count }
                    else if start + span.count > landing { throw invalid }
                }
            }
            return start..<(start + span.count)
        }
        for move in patch.moves ?? [] {
            let source = try translated(move.source), anchor = try translated(move.anchor)
            let step = Edit(range: source, text: "", destination: anchor, edge: move.side)
            try step.apply(to: &body)
            edits.append(step)
            var landing = move.side == .before ? anchor.lowerBound : anchor.upperBound
            if landing >= source.upperBound { landing -= source.count }
            cuts.append((source, landing))
        }
        let replacements = try patch.edits.map { edit -> Edit in
            let lineage = try edit.lineage?.map { part in
                WorkspaceSourceLineage(source: try translated(part.source), replacement: part.replacement)
            }
            return Edit(range: try translated(edit.utf8Range), text: edit.replacement, lineage: lineage)
        }
        for step in replacements.sorted(by: { $0.range.lowerBound < $1.range.lowerBound }).reversed() {
            try step.apply(to: &body)
            edits.append(step)
        }
    }

    init(transfer: WorkspaceDocumentTransfer, originPath: String) throws {
        let invalid = ProtocolValidationError.invalidValue("Expected moves between page bodies")
        guard !transfer.moves.isEmpty else { throw invalid }
        let origin = try Origin(.init(path: originPath, source: transfer.origin.source))
        path = transfer.destination.reference.path.split(separator: "/").map(String.init)
        guard origin.path != path, origin.path == transfer.origin.reference.path.split(separator: "/").map(String.init) else { throw invalid }
        func bodyRange(_ range: Range<Int>, _ source: String, _ result: String) throws -> Range<Int> {
            guard let page = ProtocolPage.parse(Data(source.utf8)), let after = ProtocolPage.parse(Data(result.utf8)),
                  page.id == after.id, page.properties == after.properties,
                  source.utf8.dropLast(page.body.count).elementsEqual(result.utf8.dropLast(after.body.count)) else { throw invalid }
            let prefix = source.utf8.count - page.body.count
            guard range.lowerBound >= prefix else { throw invalid }
            return (range.lowerBound - prefix)..<(range.upperBound - prefix)
        }
        // Group chained moves by their stationary landing. Keep each
        // group's final order even when the source cuts run right to left.
        edits = []
        var groups: [Int: [Range<Int>]] = [:]
        var landing: [Range<Int>: Int] = [:]
        for move in transfer.moves {
            let source = try bodyRange(move.source, transfer.origin.source, transfer.originSource)
            switch move.anchor.document {
            case .destination:
                let anchor = try bodyRange(move.anchor.range, transfer.destination.source, transfer.destinationSource)
                let position = move.side == .before ? anchor.lowerBound : anchor.upperBound
                guard groups[position] == nil else { throw invalid }
                groups[position] = [source]
                landing[source] = position
            case .origin:
                let anchor = try bodyRange(move.anchor.range, transfer.origin.source, transfer.originSource)
                guard let position = landing[anchor], let index = groups[position]?.firstIndex(of: anchor) else { throw invalid }
                groups[position]?.insert(source, at: index + (move.side == .before ? 0 : 1))
                landing[source] = position
            }
        }
        var order: [Range<Int>: Int] = [:]
        for position in groups.keys.sorted() {
            for source in groups[position] ?? [] { order[source] = order.count }
        }
        for source in landing.keys.sorted(by: { $0.lowerBound > $1.lowerBound }) {
            guard var offset = landing[source], let index = order[source] else { throw invalid }
            for previous in edits {
                guard let prior = order[previous.range] else { throw invalid }
                if prior < index { offset += previous.range.count }
            }
            edits.append(Edit(range: source, text: "", destination: offset..<offset, edge: .before, copy: false, origin: origin))
        }
        // A replacement inside moved text follows the text. All other
        // replacements stay in their original document, shifted by the cuts.
        func locate(_ span: Range<Int>, in document: WorkspaceDocumentTransfer.Document) throws -> (Origin?, Range<Int>) {
            var start: Int
            let original: Range<Int>
            var retained: Origin?
            if document == .destination {
                original = try bodyRange(span, transfer.destination.source, transfer.destinationSource)
                start = original.lowerBound
                for (source, position) in landing where position <= original.lowerBound { start += source.count }
            } else {
                original = try bodyRange(span, transfer.origin.source, transfer.originSource)
                if let owner = landing.keys.first(where: { $0.lowerBound <= original.lowerBound && original.upperBound <= $0.upperBound }),
                   let position = landing[owner], let index = order[owner] {
                    start = position + original.lowerBound - owner.lowerBound
                    for (source, rank) in order where rank < index { start += source.count }
                } else {
                    retained = origin
                    start = original.lowerBound
                    for source in landing.keys where source.upperBound <= original.lowerBound { start -= source.count }
                }
            }
            return (retained, start..<start + original.count)
        }
        let replacements = try transfer.edits.map { item -> Edit in
            let (target, range) = try locate(item.edit.utf8Range, in: item.document)
            let lineage = try item.edit.lineage?.map { part in
                let (owner, span) = try locate(part.source, in: item.document)
                guard owner == target else { throw invalid }
                return WorkspaceSourceLineage(source: span, replacement: part.replacement)
            }
            return Edit(range: range, text: item.edit.replacement, origin: target, lineage: lineage)
        }
        edits += replacements.sorted { $0.range.lowerBound < $1.range.lowerBound }.reversed()

        // Compare both rendered bodies before the journal can acknowledge
        // the transfer. A valid range can still point at the wrong occurrence.
        guard var left = ProtocolPage.parse(Data(transfer.origin.source.utf8))?.body,
              var right = ProtocolPage.parse(Data(transfer.destination.source.utf8))?.body else { throw invalid }
        for edit in edits {
            if edit.destination != nil {
                var copy = edit
                copy.copy = true
                try copy.apply(to: &right, external: left)
                try Edit(range: edit.range, text: "").apply(to: &left)
            } else if edit.origin != nil {
                try edit.apply(to: &left)
            } else {
                try edit.apply(to: &right)
            }
        }
        guard left == ProtocolPage.parse(Data(transfer.originSource.utf8))?.body,
              right == ProtocolPage.parse(Data(transfer.destinationSource.utf8))?.body else { throw invalid }
    }

    var transferOrigin: [String]? {
        edits.first(where: { $0.copy == false })?.origin?.path
    }

    init(intent: WorkspaceDocumentIntent, generations: [WorkspaceDocumentGeneration]) throws {
        path = intent.basis.reference.path.split(separator: "/").map(String.init)
        edits = []
        var original = Data(intent.basis.source.utf8)
        for generation in generations {
            let target = Data(generation.source.utf8)
            guard let before = ProtocolPage.parse(original), let after = ProtocolPage.parse(target),
                  before.id == after.id,
                  original.suffix(before.body.count) == before.body, target.suffix(after.body.count) == after.body else {
                throw ProtocolValidationError.invalidValue("Cannot change page identity in a plain edit")
            }
            let prefix = original.count - before.body.count
            let header = target.dropLast(after.body.count)
            frontMatter = after.canonicalFile == target ? nil : Data(header)
            if original.prefix(prefix) != header {
                guard before.properties != after.properties || before.body != after.body else {
                    throw ProtocolValidationError.invalidValue("A spelling-only change has no tree operation")
                }
                // Replacing a field preserves its position. Keep the longest
                // prefix of the new order already in sequence and append the rest.
                var keep = Set<String>()
                for item in before.properties where keep.count < after.properties.count {
                    if after.properties[keep.count].name == item.name { keep.insert(item.name) }
                }
                for item in before.properties where !keep.contains(item.name) {
                    fields.append(Field(name: item.name, kind: "remove", value: .null))
                }
                for item in after.properties where !keep.contains(item.name) || before[item.name] != item.value {
                    let value = try JSONDecoder().decode(ProtocolReadValue.self, from: JSONEncoder().encode(item.value.json))
                    fields.append(Field(name: item.name, kind: keep.contains(item.name) ? "replace" : "create", value: value))
                }
            }
            var body = before.body
            if generation.patch.moves != nil || generation.patch.edits.contains(where: { $0.lineage?.isEmpty == false || $0.copies?.isEmpty == false }) {
                try arrange(generation.patch, prefix: prefix, body: &body)
                guard body == after.body else { throw ProtocolValidationError.invalidValue("Translated edit differs from source") }
                original = target
                continue
            }
            // Disjoint ranges in one editor generation all refer to the same source.
            // Applying them right to left leaves earlier offsets intact.
            var delta = target.count - original.count
            for edit in generation.patch.edits.reversed() {
                let range = edit.utf8Range
                let replacement = Data(edit.replacement.utf8)
                delta -= replacement.count - range.count
                // The old and new headers may have different lengths. Clip each
                // side independently, including a paste spanning the delimiter.
                let start = max(0, range.lowerBound - prefix)
                let end = max(0, range.upperBound - prefix)
                let skip = max(0, header.count - (range.lowerBound + delta))
                guard let text = String(data: replacement.dropFirst(skip), encoding: .utf8) else {
                    throw ProtocolValidationError.invalidValue("Invalid body boundary")
                }
                if start == end && text.isEmpty { continue }
                if before.body == after.body && generation.patch.edits.count == 1 { continue }
                let step = Edit(range: start..<end, text: text)
                try step.apply(to: &body)
                edits.append(step)
            }
            guard body == after.body else { throw ProtocolValidationError.invalidValue("Body edit differs from source") }
            original = target
        }
    }

    func applying(to graph: ProtocolSnapshot, at time: Int, expected: ProtocolPage? = nil) throws -> ProtocolSnapshot {
        // Project both halves locally. Only the original move goes on the wire.
        if let from = transferOrigin {
            let moves = edits.prefix { $0.copy == false }
            let replacements = edits.dropFirst(moves.count)
            guard !moves.isEmpty, fields.isEmpty, from != path, moves.allSatisfy({ $0.origin?.path == from }),
                  replacements.allSatisfy({ $0.destination == nil && ($0.origin == nil || $0.origin?.path == from) }) else {
                throw ProtocolValidationError.invalidValue("Invalid document transfer")
            }
            var insertion = self
            insertion.edits = moves.map { var copy = $0; copy.copy = true; return copy }
            insertion.edits += replacements.filter { $0.origin == nil }
            let inserted = try insertion.applying(to: graph, at: time, expected: expected)
            var deletion = self
            deletion.path = from
            deletion.edits = moves.map { Edit(range: $0.range, text: "") }
            for var replacement in replacements where replacement.origin != nil {
                replacement.origin = nil
                deletion.edits.append(replacement)
            }
            return try deletion.applying(to: inserted, at: time)
        }
        let graph = try NodeObjectCodec.verifyLazyDirectories(graph)
        var objects = Dictionary(uniqueKeysWithValues: graph.objects.map { ($0.hash, $0.bytes) })
        let invalid = ProtocolValidationError.invalidValue("Invalid node edit basis")
        func read(_ hash: String) throws -> Data {
            guard let bytes = objects[hash] else { throw invalid }
            return bytes
        }
        func put(_ data: Data) -> String {
            let hash = ProtocolObjectCodec.hash(data)
            objects[hash] = data
            return hash
        }
        func copyBody(_ origin: Origin) throws -> Data {
            var node = try NodeObjectCodec.decodeRoot(read(graph.root))
            for name in origin.path {
                guard node.schema == nil, let children = node.children,
                      case let .node(child)? = try NodeObjectCodec.decodeDirectory(read(children))[name] else { throw invalid }
                node = child
            }
            guard (origin.path.isEmpty || node.meta.indexFile) == origin.index, let properties = node.properties else { throw invalid }
            let page = try ProtocolPage.decodeNodeProperties(read(properties), id: node.id)
            guard try ProtocolObjectCodec.hash(page.encoded()) == origin.hash else { throw invalid }
            return page.body
        }
        func replace(_ node: ProtocolNode, _ depth: Int) throws -> ProtocolNode {
            var result = node
            if depth < path.count {
                guard node.schema == nil, let hash = node.children else { throw invalid }
                var entries = try NodeObjectCodec.decodeDirectory(read(hash))
                let name = path[depth]
                guard case let .node(child)? = entries[name] else { throw invalid }
                entries[name] = .node(try replace(child, depth + 1))
                result.children = put(try NodeObjectCodec.encodeDirectory(entries))
            } else {
                var page = try node.properties.map { try ProtocolPage.decodeNodeProperties(read($0), id: node.id) }
                    ?? ProtocolPage(id: node.id, body: Data())
                guard expected == nil || page == expected, !edits.isEmpty || !fields.isEmpty else { throw invalid }
                for field in fields {
                    guard !field.name.isEmpty, field.name != "id", ["create", "replace", "remove"].contains(field.kind),
                          (page[field.name] == nil) == (field.kind == "create") else { throw invalid }
                    let json = try JSONDecoder().decode(ProtocolSemanticValue.self, from: JSONEncoder().encode(field.value))
                    page = try page.setting(field.name, to: field.kind == "remove" ? nil : PageValue(json: json))
                }
                for edit in edits { try edit.apply(to: &page.body, external: edit.origin.map(copyBody)) }
                result.properties = try page.encodedNodeProperties().map(put)
                result.meta.modified = time
            }
            return result
        }
        let root = try put(NodeObjectCodec.encodeRoot(replace(NodeObjectCodec.decodeRoot(read(graph.root)), 0)))
        let projected = ProtocolSnapshot(root: root, objects: objects.map { .init(hash: $0.key, bytes: $0.value) })
        return try NodeObjectCodec.verifyLazyDirectories(projected, replacing: Set(graph.objects.map(\.hash)), checked: graph)
    }
}

/// Journal identities stay local. The wire identifies each element on the final chain.
struct NodeRequestBody: Codable {
    var base: String
    var updates: [[String: ProtocolReadValue]]
}

extension UpdateAttempt {
    static func nodeChain(tree: String, base: ProtocolUpdateBase, records: [LocalChange], legacyRootPaths: Bool = false) throws -> UpdateAttempt {
        guard let last = records.last else { throw UpdateError.requestEmpty }
        var expected = LocalChangeBasis.accepted(base)
        let elements = try records.map { record -> [String: ProtocolReadValue] in
            guard record.tree == tree, record.basis == expected else { throw ProtocolValidationError.invalidValue("Mixed history") }
            expected = .authored(change: record.change)
            if let resolutions = record.nodeResolutions {
                let declarations = resolutions.map { item in
                    ProtocolReadValue.object(["commitId": .string(item.state), "conflict": .string(item.conflict),
                        "alternatives": .array(item.alternatives.map(ProtocolReadValue.string))])
                }
                return ["authoredAt": .string(record.update.at), "operations": .array(record.resolutionOperations ?? []),
                        "resolves": .array(declarations), "onlyIfHeadIs": .string(base.update)]
            }
            guard let body = record.nodeBody else {
                guard record.isNodeChange else { throw UpdateError.requestEmpty }
                let supply = record.update.objects.map { ProtocolReadValue.object(["bytes": .string($0.bytes.base64EncodedString())]) }
                return ["authoredAt": .string(record.update.at), "operations": .array([.object([
                    "kind": .string("replace"), "at": .object([:]),
                    "value": .object(["node": .string(record.candidate.root), "supply": .array(supply)])
                ])])]
            }
            return ["authoredAt": .string(record.update.at), "operations": .array(body.operations(legacyRootPaths: legacyRootPaths))]
        }
        var updates = elements
        let ids = try NodeChange.ids(tree: tree, base: base.update, updates: elements)
        for index in updates.indices { updates[index]["changeId"] = .string(ids[index]) }
        let data = try sortedKeysJSON(NodeRequestBody(base: base.update, updates: updates))
        return UpdateAttempt(tree: tree, base: base, candidate: last.candidate.root, generation: 0,
            body: data, requestDigests: ids, digest: ids.last!, nodeChanges: records.map(\.change))
    }

    /// Rebuild only from the original local records. A retained request must
    /// match them byte for byte in either the current or previous spelling.
    func checkedNodeAttempt(tree: String, retained: [LocalChange]) throws -> UpdateAttempt {
        guard let nodeChanges else { throw UpdateError.requestEmpty }
        let byID = Dictionary(uniqueKeysWithValues: retained.map { ($0.change, $0) })
        let chain = try nodeChanges.map { id in
            guard let record = byID[id] else { throw UpdateError.requestEmpty }
            return record
        }
        let current = try Self.nodeChain(tree: tree, base: base, records: chain)
        if current != self {
            let previous = try Self.nodeChain(tree: tree, base: base, records: chain, legacyRootPaths: true)
            guard previous == self else { throw UpdateError.returnedRequestDigestMismatch }
        }
        return current
    }

    func verifyNodeChain(tip: String?) throws {
        let request = try JSONDecoder().decode(NodeRequestBody.self, from: body)
        let ids = try NodeChange.ids(tree: tree, base: request.base, updates: request.updates)
        guard let nodeChanges, nodeChanges.count == ids.count, nodeChanges.last == tip,
              Set(nodeChanges).count == ids.count, base.update == request.base,
              ids == allRequestDigests, ids.last == digest, contentType == nil,
              zip(request.updates, ids).allSatisfy({ $0["changeId"] == .string($1) }) else {
            throw ProtocolValidationError.invalidValue("Durable node request differs from its change IDs")
        }
    }
}

/// Read local presentation in journal order. A later authoring can return
/// to canonical spelling. Neither spelling affects a change ID or its replay.
struct LocalPageSpellings {
    private var headers: [WorkspaceIdentity: Data] = [:]

    init(_ changes: some Sequence<LocalChange>) {
        for change in changes {
            if let body = change.nodeBody, body.transferOrigin == nil, let document = change.document {
                headers[document.reference.identity] = body.frontMatter
            }
            if let local = change.localHeaders { headers.merge(local) { _, latest in latest } }
        }
    }

    func source(_ source: String, for reference: WorkspaceReference) -> String {
        guard let header = headers[reference.identity], let page = ProtocolPage.parse(Data(source.utf8)) else { return source }
        let bytes = header + page.body
        return page.isHeld(by: bytes) ? String(decoding: bytes, as: UTF8.self) : source
    }
}

extension WorkingTreeSystemReplacement {
    mutating func retainSpelling(from changes: [LocalChange]) {
        guard let tree = changes.last?.tree else { return }
        let spelling = LocalPageSpellings(changes)
        for index in nodes.indices {
            let ref = WorkspaceReference(tree: TreeID(rawValue: tree), path: nodes[index].path,
                                         stableKey: nodes[index].pageID.map(markdownStableKey))
            switch nodes[index].content {
            case .directory(let source?): nodes[index].content = .directory(source: spelling.source(source, for: ref))
            case .markdown(let source): nodes[index].content = .markdown(source: spelling.source(source, for: ref))
            default: break
            }
        }
    }
}
