import Foundation
import Overstory
import OverstoryWorkspace

/// Editor ranges count bytes of the source file. Node operations count bytes of its body.
struct NodeBodyChange: Codable, Equatable, Sendable {
    struct Edit: Codable, Equatable, Sendable {
        var range: Range<Int>
        var text: String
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

    private enum CodingKeys: CodingKey { case path, edits, fields }

    init(from decoder: Decoder) throws {
        let record = try decoder.container(keyedBy: CodingKeys.self)
        path = try record.decode([String].self, forKey: .path)
        edits = try record.decode([Edit].self, forKey: .edits)
        fields = try record.decodeIfPresent([Field].self, forKey: .fields) ?? []
    }

    var operations: [ProtocolReadValue] {
        let properties: [ProtocolReadValue] = fields.map { field in
            var op: [String: ProtocolReadValue] = ["kind": .string(field.kind),
                "at": .object(["path": .array(path.map(ProtocolReadValue.string)), "field": .string(field.name)])]
            if field.kind != "remove" { op["value"] = field.value }
            return .object(op)
        }
        return properties + edits.map { edit in
            .object(["kind": .string("replace"), "value": .string(edit.text),
                "at": .object(["path": .array(path.map(ProtocolReadValue.string)),
                    "range": .array([.number(Double(edit.range.lowerBound)), .number(Double(edit.range.upperBound))])])])
        }
    }

    init(intent: WorkspaceDocumentIntent, generations: [WorkspaceDocumentGeneration]) throws {
        path = intent.basis.reference.path.split(separator: "/").map(String.init)
        edits = []
        var original = Data(intent.basis.source.utf8)
        for generation in generations {
            let target = Data(generation.source.utf8)
            guard let before = ProtocolPage.parse(original), let after = ProtocolPage.parse(target),
                  before.id == after.id,
                  original.suffix(before.body.count) == before.body, target.suffix(after.body.count) == after.body,

                  generation.patch.moves == nil else {
                throw ProtocolValidationError.invalidValue("Cannot change page identity or move material in a plain edit")
            }
            let prefix = original.count - before.body.count
            if original.prefix(prefix) != target.dropLast(after.body.count) {
                guard after.canonicalFile == target, before.properties != after.properties else {
                    throw ProtocolValidationError.invalidValue("Cannot retain front matter spelling")
                }
                var projected = before
                for item in before.properties where after[item.name] == nil {
                    fields.append(Field(name: item.name, kind: "remove", value: .null))
                    projected = projected.setting(item.name, to: nil)
                }
                for item in after.properties where before[item.name] != item.value {
                    let value = try JSONDecoder().decode(ProtocolReadValue.self, from: JSONEncoder().encode(item.value.json))
                    fields.append(Field(name: item.name, kind: before[item.name] == nil ? "create" : "replace", value: value))
                    projected = projected.setting(item.name, to: item.value)
                }
                guard projected.properties == after.properties else {
                    throw ProtocolValidationError.invalidValue("Cannot reorder properties")
                }
            }
            var body = before.body
            // Disjoint ranges in one editor generation all refer to the same source.
            // Applying them right to left leaves earlier offsets intact.
            for edit in generation.patch.edits.reversed() {
                guard edit.lineage?.isEmpty != false, edit.copies?.isEmpty != false else {
                    throw ProtocolValidationError.invalidValue("This change requires source lineage")
                }
                let range = edit.utf8Range
                let step: Edit
                if range == 0..<original.count && generation.patch.edits.count == 1 {
                    if before.body == after.body { continue }
                    step = Edit(range: 0..<body.count, text: String(decoding: after.body, as: UTF8.self))
                } else if range.upperBound <= prefix && before.properties != after.properties {
                    continue
                } else {
                    guard range.lowerBound >= prefix else {
                        throw ProtocolValidationError.invalidValue("Body edit overlaps front matter")
                    }
                    step = Edit(range: (range.lowerBound - prefix)..<(range.upperBound - prefix), text: edit.replacement)
                }
                body.replaceSubrange(step.range, with: step.text.utf8)
                edits.append(step)
            }
            guard body == after.body else { throw ProtocolValidationError.invalidValue("Body edit differs from source") }
            original = target
        }
    }

    func applying(to graph: ProtocolSnapshot, at time: Int, expected: ProtocolPage? = nil) throws -> ProtocolSnapshot {
        _ = try NodeObjectCodec.verifyLazyDirectories(graph)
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
                for edit in edits {
                    guard edit.range.lowerBound >= 0, edit.range.upperBound <= page.body.count,
                          [edit.range.lowerBound, edit.range.upperBound].allSatisfy({
                              $0 == page.body.count || page.body[$0] & 0xc0 != 0x80
                          }) else { throw invalid }
                    page.body.replaceSubrange(edit.range, with: edit.text.utf8)
                }
                result.properties = try page.encodedNodeProperties().map(put)
                result.meta.modified = time
            }
            return result
        }
        let root = try put(NodeObjectCodec.encodeRoot(replace(NodeObjectCodec.decodeRoot(read(graph.root)), 0)))
        let projected = ProtocolSnapshot(root: root, objects: objects.map { .init(hash: $0.key, bytes: $0.value) })
        return try NodeObjectCodec.verifyLazyDirectories(projected, replacing: Set(graph.objects.map(\.hash)))
    }
}

/// Journal identities stay local. The wire identifies each element on the final chain.
struct NodeRequestBody: Codable {
    var base: String
    var updates: [[String: ProtocolReadValue]]
}

extension UpdateAttempt {
    static func nodeChain(tree: String, base: ProtocolUpdateBase, records: [LocalChange]) throws -> UpdateAttempt {
        guard let last = records.last else { throw UpdateError.requestEmpty }
        var expected = LocalChangeBasis.accepted(base)
        let elements = try records.map { record -> [String: ProtocolReadValue] in
            guard record.tree == tree, record.basis == expected, let body = record.nodeBody else { throw ProtocolValidationError.invalidValue("Mixed history") }
            expected = .authored(change: record.change)
            return ["authoredAt": .string(record.update.at), "operations": .array(body.operations)]
        }
        var updates = elements
        let ids = try NodeChange.ids(tree: tree, base: base.update, updates: elements)
        for index in updates.indices { updates[index]["changeId"] = .string(ids[index]) }
        let data = try sortedKeysJSON(NodeRequestBody(base: base.update, updates: updates))
        return UpdateAttempt(tree: tree, base: base, candidate: last.candidate.root, generation: 0,
            body: data, requestDigests: ids, digest: ids.last!, nodeChanges: records.map(\.change))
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
