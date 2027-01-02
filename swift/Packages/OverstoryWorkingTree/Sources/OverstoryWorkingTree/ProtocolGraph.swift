import Overstory
import Foundation

extension ProtocolSnapshot {
    /// Both graph formats can be sparse. Only the root determines the codec.
    var hasNodeRoot: Bool {
        get throws {
            guard let object = objects.first(where: { $0.hash == root }) else { return false }
            return try NodeObjectCodec.hasNodeRoot(object.bytes)
        }
    }
}

enum ProtocolGraph {
    /// Combine independently loaded parts without changing the authored root.
    /// A hash can add detail to this view only when reachable from that root.
    static func expanding(_ graph: ProtocolSnapshot, with views: [ProtocolSnapshot]) throws -> ProtocolSnapshot {
        var objects = Dictionary(uniqueKeysWithValues: graph.objects.map { ($0.hash, $0.bytes) })
        for view in views {
            for object in view.objects where objects[object.hash] == nil { objects[object.hash] = object.bytes }
        }
        if let root = objects[graph.root], try NodeObjectCodec.hasNodeRoot(root) {
            let combined = ProtocolSnapshot(root: graph.root, objects: objects.map {
                ProtocolObjectEnvelope(hash: $0.key, bytes: $0.value)
            }.sorted { $0.hash < $1.hash })
            let additional = Set(objects.keys).subtracting(graph.objects.map(\.hash))
            return try NodeObjectCodec.verifyLazyDirectories(combined, replacing: additional, checked: graph)
        }
        return try reachable(from: graph.root, in: objects)
    }

    /// The graph reachable from `root` through the directory objects in
    /// `objects`, in hash order. Nested trees are boundaries and are not
    /// entered. An object absent from `objects` is reported to `missing`, which
    /// throws to reject the graph or returns to leave the object out.
    static func reachable(
        from root: String,
        in objects: [String: Data],
        missing: (String, ProtocolObjectKind) throws -> Void = { _, _ in }
    ) throws -> ProtocolSnapshot {
        var reachable = Set<String>()
        var pending: [(hash: String, kind: ProtocolObjectKind)] = [(root, .directory)]
        while let next = pending.popLast() {
            guard reachable.insert(next.hash).inserted else { continue }
            guard let bytes = objects[next.hash] else {
                try missing(next.hash, next.kind)
                continue
            }
            pending += try ProtocolObjectCodec.references(bytes, kind: next.kind)
        }
        return ProtocolSnapshot(root: root, objects: reachable.sorted().compactMap { hash in
            objects[hash].map { ProtocolObjectEnvelope(hash: hash, bytes: $0) }
        })
    }

    /// Whether `name` can be one component of a protocol path: nonempty, not a
    /// dot segment, free of separators and NUL, and NFC as protocol names must be.
    static func isPathComponent(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && !name.contains("\\") && !name.contains("\0")
            && Data(name.utf8) == Data(name.precomposedStringWithCanonicalMapping.utf8)
    }
}
