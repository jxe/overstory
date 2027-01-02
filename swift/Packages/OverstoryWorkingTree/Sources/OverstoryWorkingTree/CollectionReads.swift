import Foundation
import OverstoryWorkspace

/// Each collection's rows as last read, by its folder. A page over a collection reads it several
/// times, and a change adds one log entry, so the next read applies only what is new. Hashes name
/// what was read, so it is never out of date, and an empty one reads the log from its snapshot.
final class CollectionReads: @unchecked Sendable {
    /// Rows by model and key text.
    typealias Tables = [String: [String: SchemaLogicalRow]]

    struct Read: Sendable {
        var schemaHash: String
        /// Whether the schema is a typed node's, which reads differently from a folder's file.
        var isNode: Bool
        /// The log entry whose rows these are.
        var head: String?
        var tables: Tables
        var rows: WorkspaceCollectionRows
    }

    private let lock = NSLock()
    private var reads: [String: Read] = [:]

    func read(_ path: String) -> Read? { lock.withLock { reads[path] } }
    func keep(_ read: Read, at path: String) { lock.withLock { reads[path] = read } }
}
