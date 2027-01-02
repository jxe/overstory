import Foundation

/// What deleting a row takes. The host refuses to delete one that others still refer to, so they
/// let go of it in the same change.
public struct RowDeletion: Sendable, Equatable {
    public struct Others: Sendable, Equatable {
        public var table: String
        public var count: Int
    }

    public var edits: [RowEdit]
    /// The rows that held it and stay, by table.
    public var releases: [Others]
    /// The rows deleted with it, as a connection's are with either of its ends.
    public var deletes: [Others]

    /// Throws a `RowEditError` that a reader can be shown when the row can't be deleted.
    public init(of key: String, in model: String, from collection: WorkspaceCollectionRows, at: String) throws {
        let schema = collection.schema
        guard schema.diagnostics.isEmpty, let layout = try? schemaLayout(schema, store: .files),
              let target = layout.first(where: { $0.ends == nil && $0.stores == model }) else {
            throw RowEditError(message: "Rows of \(model) can’t be deleted here.")
        }
        func rows(_ table: SchemaTable) -> [SchemaRow] { collection.rows[table.name] ?? [] }
        guard let first = rows(target).first(where: { schemaRowKey(target, $0) == key }) else {
            throw RowEditError(message: "It’s already deleted.")
        }
        var gone: [(table: SchemaTable, key: String, row: SchemaRow)] = [(target, key, first)], next = 0
        func isGone(_ table: SchemaTable, _ key: String) -> Bool { gone.contains { $0.table.name == table.name && $0.key == key } }
        // All that goes is known before what stays is asked to let go of it.
        while next < gone.count {
            let (table, _, row) = gone[next]
            next += 1
            for other in layout where other.ends == nil {
                for foreign in other.foreignKeys where foreign.table == table.name && foreign.onDelete == .cascade {
                    for referring in rows(other) where Self.refers(referring, foreign, to: row) {
                        if let key = schemaRowKey(other, referring), !isGone(other, key) { gone.append((other, key, referring)) }
                    }
                }
            }
        }
        var released: [RowEdit] = [], holders: [(table: String, key: String)] = []
        for (table, _, row) in gone {
            let own = table.primaryKey.map { row[$0] ?? .null }
            for other in layout where other.ends == nil {
                for referring in rows(other) {
                    guard let key = schemaRowKey(other, referring), !isGone(other, key) else { continue }
                    let before = released.count
                    for column in other.columns where column.references?.table == table.name {
                        let named: JSONValue = own.count == 1 ? own[0] : .object(Dictionary(uniqueKeysWithValues: zip(table.primaryKey, own)))
                        for member in referring[column.name]?.arrayValue ?? [] where sameJSON(schemaMemberKey(member, pair: column.pair != nil), named) {
                            released.append(.disconnect(table: other.stores, row: key, field: column.name, member: member, at: at))
                        }
                    }
                    for foreign in other.foreignKeys where foreign.table == table.name && foreign.onDelete != .cascade && Self.refers(referring, foreign, to: row) {
                        guard foreign.onDelete == .setNull, foreign.columns.count == 1, let field = foreign.columns.first else {
                            throw RowEditError(message: "A row of \(other.stores) needs it. Delete that one first, or have it refer to another.")
                        }
                        released.append(.set(table: other.stores, row: key, field: field, before: referring[field] ?? .null, value: .null, at: at))
                    }
                    if released.count > before, !holders.contains(where: { $0 == (other.stores, key) }) { holders.append((other.stores, key)) }
                }
            }
        }
        edits = released + gone.reversed().map { .delete(table: $0.table.stores, row: $0.key) }
        releases = Self.counted(holders.map(\.table))
        deletes = Self.counted(gone.dropFirst().map(\.table.stores))
        guard let left = try? applyRowEdits(schema, collection.rows, edits),
              let problems = try? checkRows(schema, left), let known = try? checkRows(schema, collection.rows),
              problems.allSatisfy(known.contains) else {
            throw RowEditError(message: "Other rows still need it.")
        }
    }

    private static func refers(_ row: SchemaRow, _ foreign: SchemaForeignKey, to other: SchemaRow) -> Bool {
        zip(foreign.columns, foreign.refColumns).allSatisfy { column, key in
            guard let value = row[column], !value.isNull else { return false }
            return sameJSON(value, other[key] ?? .null)
        }
    }

    private static func counted(_ tables: [String]) -> [Others] {
        Dictionary(grouping: tables, by: \.self).map { Others(table: $0, count: $1.count) }.sorted { $0.table < $1.table }
    }
}
