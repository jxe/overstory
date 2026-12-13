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
