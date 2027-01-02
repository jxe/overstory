import Foundation

/// A collection's row, which is a page of its own (Beetle, "Rows in the tree").
public struct WorkspaceRow: Hashable, Codable, Sendable {
    /// The path of the folder that holds the schema.
    public var collection: String
    public var table: String
    /// Its stable key, `[["id","p1"]]`.
    public var key: String
    /// What its address calls it now. Another name leads elsewhere, and its stable address still here.
    public var name: String
    public var title: String
    /// Its key and its fields.
    public var fields: [String: JSONValue]
    /// Its address by key, `/practices/@(id:p1)`, which a change of name leaves alone.
    public var path: String
    /// The fields that are its page's title and text, for a table that says which (`as title`, `as body`).
    public var titleField: String?
    public var bodyField: String?
    /// Writing in its fields that isn't stored.
    public var held: [HeldRowEdit] = []
    /// Whether whoever opened it may change its fields.
    public var isWritable = false

    /// The profile id of the person whose page it is, `/practices/Person/@(id:tr_…)`. Everyone has
    /// one in every collection, and only their `name` and `title` come from elsewhere.
    public var person: String? {
        guard table == "Person", case .array(let key)? = try? JSONDecoder().decode(JSONValue.self, from: Data(key.utf8)),
              case .array(let pair)? = key.first else { return nil }
        return pair.last?.stringValue
    }
}

/// Whether an address's last part names a row by its key, as in `practices/@(id:p1)`. The key is
/// percent-encoded there, and a path holds the part as it is written.
public func isRowAddress(_ segment: some StringProtocol) -> Bool {
    segment.hasPrefix("@(") && segment.hasSuffix(")") && decodeStableKey(String(segment.dropFirst(2).dropLast())) != nil
}

extension WorkspaceReference {
    /// Whether it names a row by its key.
    public var isRow: Bool { path.split(separator: "/").last.map(isRowAddress) ?? false }

    /// Its path as a URL has it. A row's key is already encoded.
    public var encodedPath: String {
        path.split(separator: "/").map { isRowAddress($0) ? String($0) : percentEncodeUnreserved(String($0)) }.reduce("") { "\($0)/\($1)" }
    }
}

extension WorkspaceCollectionRows {
    /// The row that `parts` leads to from the collection at `path`: its name or key, after its
    /// table's name unless the table is the main one.
    public func row(at parts: [String], in path: String) -> WorkspaceRow? {
        if parts.count == 2, parts[0] == "Person" { return person(parts[1], in: path) }
        let main = schema.models.first(where: \.main)?.name
        var parts = parts, table = main
        if let first = parts.first, first != main, schema.models.contains(where: { $0.name == first && $0.rows != .fixed && $0.name != "Person" }) {
            table = first
            parts.removeFirst()
        }
        guard parts.count == 1, let table, let model = schema.models.first(where: { $0.name == table }),
              let logical = try? schemaLogicalFromRows(schema, layout: schemaLayout(schema, store: .files), rows: rows, now: "1970-01-01T00:00:00.000Z") else { return nil }
        let wanted = parts[0], key = isRowAddress(wanted) ? decodeStableKey(String(wanted.dropFirst(2).dropLast())) : nil
        var taken: Set<String> = table == main ? Set(schema.models.filter { $0.name != main && $0.rows != .fixed && $0.name != "Person" }.map(\.name)) : []
        for row in (logical[table] ?? []).sorted(by: { $0.keyText.utf8.lexicographicallyPrecedes($1.keyText.utf8) }) {
            let names = Self.names(row, model), name = names.first { !taken.contains($0) } ?? names[names.count - 1]
            taken.insert(name)
            guard key.map({ $0 == row.keyText }) ?? (name == wanted), let token = encodeStableKey(row.keyText) else { continue }
            let fields = row.fields.merging(row.key.map { ($0.name, $0.value) }) { $1 }
            let title = ([model.title].compactMap { $0 } + ["title", "name", "slug"]).lazy.compactMap { fields[$0]?.stringValue }.first { !$0.isEmpty }
            return WorkspaceRow(collection: path, table: table, key: row.keyText, name: name, title: title ?? name, fields: fields,
                                path: "\(path == "/" ? "" : path)/\(table == main ? "" : "\(table)/")@(\(token))",
                                titleField: model.title, bodyField: model.body,
                                held: held.filter { $0.table == table && $0.row == row.keyText })
        }
        return nil
    }

    /// A person's page in this collection, by their profile id or that as a key. Its fields are those
    /// the schema gives people, when this person has been given any.
    private func person(_ name: String, in path: String) -> WorkspaceRow? {
        var id: String? = name
        if isRowAddress(name) {
            guard let key = decodeStableKey(String(name.dropFirst(2).dropLast())),
                  case .array(let pairs)? = try? JSONDecoder().decode(JSONValue.self, from: Data(key.utf8)),
                  pairs.count == 1, case .array(let pair) = pairs[0], pair.count == 2, pair[0] == .string("id") else { return nil }
            id = pair[1].stringValue
        }
        guard let id, schemaIsPersonValue(id), let key = try? canonicalStableKey([("id", .string(id))]), let token = encodeStableKey(key) else { return nil }
        let given = schema.models.first(where: \.people).flatMap { row(at: [$0.name, "@(\(token))"], in: path) }
        return WorkspaceRow(collection: path, table: "Person", key: key, name: id, title: id, fields: given?.fields.filter { $0.key != "id" } ?? [:],
                            path: "\(path == "/" ? "" : path)/Person/@(\(token))")
    }

    /// Whether `name` is a table whose rows are under a child of the folder named after it.
    public func holdsTable(_ name: String) -> Bool {
        schema.models.contains { $0.name == name && !$0.main && $0.rows != .fixed && $0.name != "Person" }
    }

    /// What a row may be called, the best first: its `as path` field, its one text key, and its whole
    /// key encoded. A name that an earlier row has goes to none after it.
    private static func names(_ row: SchemaLogicalRow, _ model: SchemaResolvedModel) -> [String] {
        let given = model.path.flatMap { field in row.fields[field]?.stringValue ?? row.key.first { $0.name == field }?.value.stringValue }
        let only = row.key.count == 1 ? row.key[0].value.stringValue : nil
        let encoded = Data(row.keyText.utf8).base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
        return [given, only].compactMap { $0 }.filter(isName) + ["~row-\(encoded)"]
    }

    private static func isName(_ text: String) -> Bool {
        !text.isEmpty && text.utf8.elementsEqual(text.precomposedStringWithCanonicalMapping.utf8) && text != "." && text != ".."
            && !text.contains { "/\\\0".contains($0) } && !text.hasPrefix("~row-") && !text.lowercased().hasSuffix(".md")
    }
}

/// What a row of a collection's plain table opens.
public enum CollectionRowTarget: Hashable, Sendable {
    case tree(String)
    case profile(String)

    /// A row keyed by a tree's id opens that tree, and otherwise its first Person's profile.
    /// Someone with no profile, `contact:…`, has nothing to open.
    public init?(_ row: SchemaRow, in table: SchemaTable, fields: [SchemaResolvedField], people: Set<String> = ["Person"]) {
        func tree(_ column: String?) -> String? {
            column.flatMap { row[$0]?.stringValue }.flatMap { $0.hasPrefix("tr_") ? $0 : nil }
        }
        if table.primaryKey.count == 1, let id = tree(table.primaryKey.first) {
            self = .tree(id)
        } else if let id = fields.first(where: { $0.arity != .many && people.contains($0.type) && tree($0.column ?? $0.name) != nil }).flatMap({ tree($0.column ?? $0.name) }) {
            self = .profile(id)
        } else {
            return nil
        }
    }
}
