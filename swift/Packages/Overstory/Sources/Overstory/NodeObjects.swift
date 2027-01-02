import Foundation

public struct NodeMeta: Codable, Hashable, Sendable {
    public var created: Int
    public var modified: Int
    public var indexFile: Bool
    /// Preserve unknown style members as their canonical values.
    public var otherStyle: [String: Data]

    public init(created: Int, modified: Int, indexFile: Bool = false, otherStyle: [String: Data] = [:]) {
        self.created = created
        self.modified = modified
        self.indexFile = indexFile
        self.otherStyle = otherStyle
    }
}

public struct ProtocolNode: Codable, Hashable, Sendable {
    public var meta: NodeMeta
    public var id: String?
    public var properties: String?
    public var children: String?
    public var schema: String?

    public init(meta: NodeMeta, id: String? = nil, properties: String? = nil, children: String? = nil, schema: String? = nil) {
        self.meta = meta
        self.id = id
        self.properties = properties
        self.children = children
        self.schema = schema
    }
}

public enum ProtocolEntry: Hashable, Sendable {
    case node(ProtocolNode)
    case file(String, NodeMeta)
    case mount(String)
}

public enum NodeObjectCodec {
    private typealias Value = CanonicalCBORValue
    private static func invalid(_ message: String) -> ProtocolValidationError { .invalidCBOR(message) }

    private static func map(_ value: Value, allowed: Set<String>? = nil) throws -> [String: Value] {
        guard case let .map(fields) = value,
              fields.allSatisfy({ allowed?.contains($0.0) ?? true }) else { throw invalid("Invalid object members") }
        return Dictionary(uniqueKeysWithValues: fields)
    }

    private static func meta(_ value: Value?, indexAllowed: Bool) throws -> NodeMeta {
        let fields = try map(value ?? .null, allowed: ["created", "modified", "style"])
        guard let created = ProtocolObjectCodec.entryTime(fields["created"]),
              let modified = ProtocolObjectCodec.entryTime(fields["modified"]), created <= modified else {
            throw invalid("Invalid node times")
        }
        var result = NodeMeta(created: created, modified: modified)
        if let style = fields["style"] {
            var members = try map(style)
            guard !members.isEmpty else { throw invalid("Empty style") }
            if let file = members.removeValue(forKey: "file") {
                guard indexAllowed, file == .text("_index") else { throw invalid("Invalid file style") }
                result.indexFile = true
            }
            result.otherStyle = members.mapValues(CanonicalCBOR.encode)
        }
        return result
    }

    private static func entry(_ value: Value, root: Bool) throws -> ProtocolEntry {
        let fields = try map(value)
        if !root, let tree = fields["tree"] {
            guard fields.count == 1, case let .text(id) = tree, !id.isEmpty else { throw invalid("Invalid mount") }
            return .mount(id)
        }
        let metadata = try meta(fields["meta"], indexAllowed: !root && fields["file"] == nil)
        func text(_ key: String) throws -> String? {
            guard let value = fields[key] else { return nil }
            guard case let .text(s) = value, !s.isEmpty else { throw invalid("Expected nonempty text") }
            if key != "id" { try validateObjectHash(s) }
            return s
        }
        if !root, let file = try text("file") {
            guard fields.count == 2 else { throw invalid("Unexpected file members") }
            return .file(file, metadata)
        }
        guard Set(fields.keys).isSubset(of: ["meta", "id", "children", "properties", "schema"]) else {
            throw invalid("Unexpected node members")
        }
        return .node(try ProtocolNode(meta: metadata, id: text("id"), properties: text("properties"),
                                      children: text("children"), schema: text("schema")))
    }

    private static func encodedMeta(_ meta: NodeMeta) throws -> Value {
        guard (-ProtocolPage.maxSafeInteger...ProtocolPage.maxSafeInteger).contains(meta.created),
              (-ProtocolPage.maxSafeInteger...ProtocolPage.maxSafeInteger).contains(meta.modified),
              meta.otherStyle["file"] == nil else { throw invalid("Invalid metadata") }
        var fields: [(String, Value)] = [("created", .integer(meta.created)), ("modified", .integer(meta.modified))]
        var style = try meta.otherStyle.map { ($0.key, try CanonicalCBOR.decode($0.value)) }
        if meta.indexFile { style.append(("file", .text("_index"))) }
        if !style.isEmpty { fields.append(("style", .map(style))) }
        return .map(fields)
    }

    private static func value(_ child: ProtocolEntry) throws -> Value {
        switch child {
        case let .mount(tree): return .map([("tree", .text(tree))])
        case let .file(file, meta): return .map([("file", .text(file)), ("meta", try encodedMeta(meta))])
        case let .node(node):
            var fields: [(String, Value)] = [("meta", try encodedMeta(node.meta))]
            if let id = node.id { fields.append(("id", .text(id))) }
            if let properties = node.properties { fields.append(("properties", .text(properties))) }
            if let children = node.children { fields.append(("children", .text(children))) }
            if let schema = node.schema { fields.append(("schema", .text(schema))) }
            return .map(fields)
        }
    }

    public static func decodeRoot(_ bytes: Data) throws -> ProtocolNode {
        guard case let .node(node) = try entry(CanonicalCBOR.decode(bytes), root: true) else { throw invalid("Invalid root") }
        return node
    }

    public static func encodeRoot(_ node: ProtocolNode) throws -> Data {
        let encoded = try value(.node(node))
        _ = try entry(encoded, root: true)
        return CanonicalCBOR.encode(encoded)
    }

    static func validateName(_ name: String) throws {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !name.contains("\0"), name.utf8.elementsEqual(name.precomposedStringWithCanonicalMapping.utf8) else {
            throw invalid("Invalid child name")
        }
    }

    public static func decodeDirectory(_ bytes: Data) throws -> [String: ProtocolEntry] {
        let fields = try map(CanonicalCBOR.decode(bytes))
        guard !fields.isEmpty else { throw invalid("Empty directory") }
        var children: [String: ProtocolEntry] = [:]
        for (name, value) in fields {
            try validateName(name)
            children[name] = try entry(value, root: false)
        }
        return children
    }

    public static func encodeDirectory(_ children: [String: ProtocolEntry]) throws -> Data {
        guard !children.isEmpty else { throw invalid("Empty directory") }
        return try CanonicalCBOR.encode(.map(children.map { name, child in
            try validateName(name)
            let encoded = try value(child)
            _ = try entry(encoded, root: false)
            return (name, encoded)
        }))
    }
}

public extension NodeObjectCodec {
    /// A nil path requires the entire snapshot. "/" requires only the root
    /// and its immediate content. A typed lookup brings the head log only.
    static func decodeBundle(_ data: Data, root: String, path: String? = nil) throws -> ProtocolSnapshot {
        try verifyBundle(ProtocolSnapshotBundleCodec.decodeEnvelope(data, root: root), path: path)
    }

    static func hasNodeRoot(_ bytes: Data) throws -> Bool {
        guard case let .map(fields) = try CanonicalCBOR.decode(bytes) else { throw invalid("Invalid root") }
        return fields.contains { $0.0 == "meta" }
    }

    static func verifyBundle(_ snapshot: ProtocolSnapshot, path: String?, includesChildAnswer: Bool = false) throws -> ProtocolSnapshot {
        try verifiedGraph(snapshot, path: path, includesChildAnswer: includesChildAnswer, basis: [])
    }

    /// For local directory projections only. Wire bundles always require their full proof.
    /// Objects in `replacing` may be unreachable, and are left out. What `checked`, a graph that
    /// has passed this, also holds is walked but not hashed again, nor its pages decoded.
    static func verifyLazyDirectories(_ snapshot: ProtocolSnapshot, replacing basis: Set<String> = [],
                                      checked: ProtocolSnapshot? = nil) throws -> ProtocolSnapshot {
        if snapshot.isChecked { return snapshot }
        let known = checked.flatMap { graph in
            graph.isChecked ? Dictionary(graph.objects.map { ($0.hash, $0.bytes) }, uniquingKeysWith: { first, _ in first }) : nil
        }
        var result = try verifiedGraph(snapshot, path: nil, includesChildAnswer: false, basis: basis, lazy: true, known: known ?? [:])
        result.isChecked = true
        return result
    }

    internal static func verifiedGraph(_ snapshot: ProtocolSnapshot, path: String?, includesChildAnswer: Bool, basis: Set<String>, lazy: Bool = false,
                                       known: [String: Data] = [:]) throws -> ProtocolSnapshot {
        let root = snapshot.root
        var objects: [String: Data] = [:]
        objects.reserveCapacity(snapshot.objects.count)
        for object in snapshot.objects {
            guard objects[object.hash] == nil,
                  known[object.hash] == object.bytes || ProtocolObjectCodec.hash(object.bytes) == object.hash else {
                throw invalid("Duplicate or corrupt object")
            }
            objects[object.hash] = object.bytes
        }
        var reached = Set<String>()
        func read(_ hash: String) throws -> Data {
            guard let bytes = objects[hash] else { throw invalid("Missing object " + hash) }
            reached.insert(hash)
            return bytes
        }
        var selected: ProtocolNode? = try decodeRoot(read(root))
        let parts = try ProtocolPathRead.components(path ?? "/")
        var typedLookup = false
        for (i, name) in parts.enumerated() {
            guard let node = selected else { break }
            if node.schema != nil {
                typedLookup = true
                break
            }
            selected = nil
            guard let hash = node.children, let child = try decodeDirectory(read(hash))[name] else { break }
            switch child {
            case .mount: break
            case let .file(file, _):
                if i == parts.count - 1 { _ = try read(file) }
            case let .node(next): selected = next
            }
        }

        if includesChildAnswer && !typedLookup { throw invalid("Child answer outside typed node") }
        var pending = selected.map { [$0] } ?? []
        var directories = Set<String>()
        var logs = Set<String>()
        while let node = pending.popLast() {
            if let hash = node.properties {
                let bytes = try read(hash)
                if known[hash] == nil { _ = try ProtocolPage.decodeNodeProperties(bytes, id: node.id) }
            }
            if let schema = node.schema {
                _ = try read(schema)
                var current = node.children
                while let hash = current, logs.insert(hash).inserted {
                    let log = try ProtocolObjectCodec.decodeLog(read(hash), childLog: true)
                    if path != nil { break }
                    if let file = log.snapshot {
                        _ = try read(file)
                        break
                    }
                    current = log.previous
                }
            } else if let hash = node.children, directories.insert(hash).inserted {
                if lazy && objects[hash] == nil { continue }
                let entries = try decodeDirectory(read(hash))
                if path != nil { continue }
                for child in entries.values {
                    switch child {
                    case .mount: break
                    case let .file(file, _): if !lazy || objects[file] != nil { _ = try read(file) }
                    case let .node(next): pending.append(next)
                    }
                }
            }
        }
        guard objects.keys.allSatisfy({ reached.contains($0) || basis.contains($0) }) else {
            throw invalid("Unreachable bundle objects")
        }
        return ProtocolSnapshot(root: root, objects: snapshot.objects.filter { reached.contains($0.hash) })
    }
}

/// Walk structural objects by their role. A file may contain the exact bytes
/// of a directory and must not prevent that directory from being visited.
public struct NodeGraphWalk {
    private enum Role: Hashable { case directory, log }
    private struct Reference: Hashable {
        let hash: String
        let role: Role
    }
    private var pending: [Reference] = []
    private var queued: Set<Reference> = []
    public private(set) var hashes: Set<String> = []

    public init(root: String, bytes: Data) throws {
        guard ProtocolObjectCodec.hash(bytes) == root else { throw ProtocolValidationError.invalidValue("Wrong graph root") }
        hashes.insert(root)
        include(try NodeObjectCodec.decodeRoot(bytes))
    }

    private mutating func include(_ node: ProtocolNode) {
        if let properties = node.properties { hashes.insert(properties) }
        if let schema = node.schema { hashes.insert(schema) }
        if let children = node.children { enqueue(children, node.schema == nil ? .directory : .log) }
    }

    private mutating func enqueue(_ hash: String, _ role: Role) {
        hashes.insert(hash)
        let reference = Reference(hash: hash, role: role)
        if queued.insert(reference).inserted { pending.append(reference) }
    }

    public var next: String? { pending.last?.hash }

    public mutating func consume(_ bytes: Data) throws {
        guard let ref = pending.popLast(), ProtocolObjectCodec.hash(bytes) == ref.hash else {
            throw ProtocolValidationError.invalidValue("Wrong graph object")
        }
        switch ref.role {
        case .directory:
            for child in try NodeObjectCodec.decodeDirectory(bytes).values {
                switch child {
                case .mount: break
                case let .file(hash, _): hashes.insert(hash)
                case let .node(node): include(node)
                }
            }
        case .log:
            let log = try ProtocolObjectCodec.decodeLog(bytes, childLog: true)
            if let file = log.snapshot { hashes.insert(file) }
            else if let previous = log.previous { enqueue(previous, .log) }
        }
    }
}
