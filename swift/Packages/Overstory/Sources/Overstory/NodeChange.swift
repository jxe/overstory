import Foundation

/// Identity of an authored change. The first basis is the accepted commit
/// or null. Each successor commits to the preceding change's hash.
public enum NodeChange {
    public static func ids(tree: String, base: String?, updates: [[String: ProtocolReadValue]]) throws -> [String] {
        var basis: CanonicalCBORValue = base.map(CanonicalCBORValue.text) ?? .null
        guard !updates.isEmpty else { throw ProtocolValidationError.invalidValue("Missing updates") }
        return try updates.map { update in
            guard case let .string(at)? = update["authoredAt"], case let .array(operations)? = update["operations"] else {
                throw ProtocolValidationError.invalidValue("Missing authoredAt or operations")
            }
            let record = CanonicalCBORValue.map([
                ("domain", .text("overstory-update/3")), ("tree", .text(tree)), ("base", basis),
                ("authoredAt", .text(at)), ("operations", .array(try operations.map(authoredOperation))),
                ("resolves", ProtocolObjectCodec.cborValue(update["resolves"] ?? .array([]))),
                ("onlyIfHeadIs", ProtocolObjectCodec.cborValue(update["onlyIfHeadIs"] ?? .null))
            ])
            let hash = ProtocolObjectCodec.hash(CanonicalCBOR.encode(record))
            basis = .map([("changeId", .text(hash))])
            return hash
        }
    }

    private static func page(_ value: ProtocolReadValue) throws -> CanonicalCBORValue {
        let json = try JSONDecoder().decode(ProtocolSemanticValue.self, from: JSONEncoder().encode(value))
        return ProtocolPage.cborValue(try PageValue(json: json))
    }

    private static func authoredOperation(_ value: ProtocolReadValue) throws -> CanonicalCBORValue {
        guard case var .object(op) = value, case let .object(at)? = op["at"], at["row"] == nil else {
            return ProtocolObjectCodec.cborValue(value)
        }
        if at["field"] != nil {
            return .map(try op.map { key, item in
                if key == "value" || key == "after" { return (key, try page(item)) }
                if key == "at" {
                    return (key, .map(try at.map { name, part in
                        (name, name == "member" ? try page(part) : ProtocolObjectCodec.cborValue(part))
                    }))
                }
                return (key, ProtocolObjectCodec.cborValue(item))
            })
        }
        if at["range"] == nil, case var .object(entry)? = op["value"] {
            entry.removeValue(forKey: "supply")
            op["value"] = .object(entry)
        }
        return ProtocolObjectCodec.cborValue(.object(op))
    }
}

public struct NodeUpdateAnswer: Decodable, Sendable, Equatable {
    public struct Commit: Decodable, Sendable, Equatable {
        public struct Reference: Decodable, Sendable, Equatable {
            public let commitId: String
            public let root: String
        }
        public let commitId: String
        public let tree: String
        public let root: String
        public let previous: Reference?
        public let acceptedAt: Int
        public let submittedBy: String?
        public let conflicted: Bool
    }
    public struct Element: Decodable, Sendable, Equatable {
        public enum Outcome: String, Decodable, Sendable { case accepted, unchanged }
        public let changeId: String
        public let outcome: Outcome
        public let commit: Commit
        public let supply: [ProtocolReadValue]?
    }
    public let head: Commit
    public let results: [Element]
}

public struct NodeWatchEvent: Decodable, Sendable, Equatable {
    public struct Location: Codable, Sendable, Equatable {
        public let path: String
        public let origin: String
        public let parentTree: String?
        public let url: String?

        func descriptor(tree: String) throws -> ProtocolCanonicalDescriptor {
            guard let parts = URLComponents(string: origin), ["http", "https"].contains(parts.scheme),
                  parts.host != nil, parts.path.isEmpty, parts.user == nil, parts.password == nil,
                  parts.query == nil, parts.fragment == nil, path.hasPrefix("/") else {
                throw ProtocolValidationError.invalidValue("Invalid canonical location")
            }
            return .init(path: path, endpoint: origin + "/@@" + tree, parentTree: parentTree, url: url)
        }
    }
    public enum Access: String, Decodable, Sendable { case read, write }
    public let commit: NodeUpdateAnswer.Commit
    public let from: NodeUpdateAnswer.Commit.Reference?
    public let supply: [ProtocolReadValue]?
    public let changeId: String?
    public let access: Access
    public let canonical: Location?

    public func snapshot(from previous: ProtocolSnapshot?) throws -> ProtocolSnapshot {
        guard (from ?? commit.previous)?.root == previous?.root else {
            throw ProtocolValidationError.invalidValue("Wrong watch basis")
        }
        return try reconstructNodeGraph(root: commit.root, supply: supply, from: previous)
    }
}

public extension NodeUpdateAnswer.Element {
    /// Reconstruct against the preceding accepted graph. A delta cannot use
    /// bytes from this same supply or an unrelated local object.
    func snapshot(from previous: ProtocolSnapshot?) throws -> ProtocolSnapshot {
        try reconstructNodeGraph(root: commit.root, supply: supply, from: previous)
    }
}

private func reconstructNodeGraph(root: String, supply: [ProtocolReadValue]?, from previous: ProtocolSnapshot?) throws -> ProtocolSnapshot {
    let invalid = ProtocolValidationError.invalidValue("Invalid node supply")
    let verified = try previous.map { try NodeObjectCodec.verifyBundle($0, path: nil) }
    let base = Dictionary(uniqueKeysWithValues: (verified?.objects ?? []).map { ($0.hash, $0.bytes) })
    var objects = base
    var supplied = Set<String>()
    func bytes(_ value: ProtocolReadValue) throws -> Data {
        guard case let .string(text) = value, let data = Data(base64Encoded: text),
              data.base64EncodedString() == text else { throw invalid }
        return data
    }
    for item in supply ?? [] {
        guard case let .object(fields) = item else { throw invalid }
        var data = Data()
        if let value = fields["bytes"], fields.count == 1 {
            data = try bytes(value)
        } else {
            guard fields.count == 2, case let .string(key)? = fields["base"], let source = base[key],
                  case let .array(parts)? = fields["instructions"], !parts.isEmpty else { throw invalid }
            for part in parts {
                guard case let .object(op) = part, op.count == 1 else { throw invalid }
                let chunk: Data
                if let value = op["insert"] {
                    chunk = try bytes(value)
                } else {
                    guard case let .array(pair)? = op["copy"], pair.count == 2,
                          case let .number(a) = pair[0], case let .number(b) = pair[1],
                          let start = Int(exactly: a), let count = Int(exactly: b),
                          start >= 0, count > 0, count <= source.count - start else { throw invalid }
                    chunk = source.dropFirst(start).prefix(count)
                }
                guard !chunk.isEmpty, chunk.count <= 1_000_000_000 - data.count else { throw invalid }
                data.append(chunk)
            }
        }
        let hash = ProtocolObjectCodec.hash(data)
        guard supplied.insert(hash).inserted else { throw invalid }
        objects[hash] = data
    }
    let snapshot = ProtocolSnapshot(root: root, objects: objects.map { .init(hash: $0.key, bytes: $0.value) })
    return try NodeObjectCodec.verifiedGraph(snapshot, path: nil, includesChildAnswer: false,
        basis: Set(base.keys).subtracting(supplied))
}

public struct NodeMutationAnswer: Decodable, Sendable, Equatable {
    public struct Affected: Decodable, Sendable, Equatable {
        public let tree: String
        public let commitId: String
    }
    public struct Row: Decodable, Sendable, Equatable {
        public let table: String
        public let key: String
        public let deleted: Bool?
    }
    public let mutationID: String
    public let requestDigest: String
    public let affected: Affected?
    public let rows: [Row]
}

extension NodeUpdateAnswer {
    /// The coordinator requests no supply and reads divergent heads from its object sources.
    func coordinatorResponse(tree: String) throws -> ProtocolUpdateResponse {
        guard head.tree == tree, !head.commitId.isEmpty else { throw ProtocolValidationError.invalidValue("Invalid node head") }
        try validateObjectHash(head.root)
        let elements = try results.map { item -> ProtocolUpdateElementResult in
            let commit = item.commit
            guard commit.tree == tree, item.supply?.isEmpty != false else {
                throw ProtocolValidationError.invalidValue("Unexpected node result")
            }
            let update = try ProtocolAcceptedUpdate(id: commit.commitId, tree: tree, root: commit.root,
                previous: commit.previous.map { .init(id: $0.commitId, root: $0.root) },
                acceptedAt: Double(commit.acceptedAt), subject: commit.submittedBy, conflicted: commit.conflicted).validated()
            return .init(result: item.outcome == .accepted ? .accepted(update) : .unchanged(update), requestDigest: item.changeId)
        }
        return .init(results: elements, head: .init(update: head.commitId, root: head.root, conflicted: head.conflicted))
    }
}
