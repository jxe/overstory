import Foundation

// The rows a view reads: one collection's rows in its schema's database layout, read along the
// layout's relationships. A port of the reading half of `packages/beetle/src/store.ts` and of
// `tables/relationships.ts`.

/// One row of a table, or a person. Two rows are the same row when their tables and keys are.
final class BeetleRow: Sendable {
    let model: String
    let table: String
    let key: [String]
    let data: [String: JSONValue]
    /// The key as canonical text, to tell rows apart and to order them.
    let keyText: String

    init(model: String, table: String, key: [String], data: [String: JSONValue]) {
        self.model = model
        self.table = table
        self.key = key
        self.data = data
        keyText = JSONValue.array(key.map { data[$0] ?? .null }).jsonText
    }

    /// The key as a reference stores it: the one column's value, or an object of the key columns.
    var keyValue: JSONValue {
        if key.count == 1 { return data[key[0]] ?? .null }
        return .object(Dictionary(key.map { ($0, data[$0] ?? .null) }) { first, _ in first })
    }
}

/// A value of an enum: its name and the fields its schema record gives.
struct BeetleEnumValue: Sendable {
    var enumeration: String
    var name: String
    var values: [String: JSONValue] = [:]
}

/// How to get from a row of one table to the rows a field connects it to.
struct BeetleRelationship: Sendable {
    struct Columns: Sendable {
        /// The columns on the near side, and the ones on the far side they equal.
        var near: [String]
        var far: [String]
    }

    enum Route: Sendable {
        case direct(Columns)
        /// By way of a join table: from the source to it, and from it to the target.
        case through(String, Columns, Columns)
    }

    var source: String
    var name: String
    var target: String
    var isMany: Bool
    var route: Route
    /// The column that orders the rows it reaches: the join table's, or the target's.
    var position: String?
}

/// A collection's schema as the store reads it: its layout, relationships and enums.
struct BeetleSchema: Sendable {
    enum Place: Sendable {
        case column(String)
        case reference([String], target: String)
        case relationship(BeetleRelationship)
        case none
    }

    let result: SchemaCheckResult
    let layout: [SchemaTable]
    private(set) var enums: [String: [BeetleEnumValue]] = [:]
    /// The table that holds the schema's own fields of `Person`, if it gives any.
    let people: SchemaTable?
    private let peopleFields: Set<String>
    /// What those fields read as for someone who has been given none.
    var firstValues: [String: BeetleExpr] = [:]
    private var byModel: [String: SchemaTable] = [:]
    private var byName: [String: SchemaTable] = [:]
    /// By the table and the field they start from.
    private var relationships: [String: [String: BeetleRelationship]] = [:]

    init(_ result: SchemaCheckResult) throws {
        self.result = result
        let layout = try schemaLayout(result, store: .database)
        self.layout = layout
        let given = result.models.first(where: \.people)
        people = given.flatMap { given in layout.first { $0.stores == given.name } }
        peopleFields = Set(given?.fields.map(\.name) ?? [])
        for table in layout {
            byModel[table.stores] = table
            byName[table.name] = table
        }
        for model in result.models where model.rows == .fixed {
            enums[model.name] = model.schemaRows.map { row in
                BeetleEnumValue(enumeration: model.name, name: row.name,
                                values: Dictionary(row.values.map { ($0.key, $0.value.json) }) { first, _ in first })
            }
        }
        for relationship in relate() { relationships[relationship.source, default: [:]][relationship.name] = relationship }
    }

    /// The table a model's rows are in: `Person` for people.
    func table(_ model: String) -> String? { model == "Person" ? model : byModel[model]?.name }
    /// A table of the layout, by its own name.
    func stored(_ table: String) -> SchemaTable? { byName[table] }
    func key(_ table: String) -> [String] { byName[table]?.primaryKey ?? ["id"] }
    func relationship(_ table: String, _ field: String) -> BeetleRelationship? { relationships[table]?[field] }

    /// Whether `field` is one the schema itself gives `Person`.
    func givesPerson(_ field: String) -> Bool { peopleFields.contains(field) }

    /// Where `field` of `model`'s rows is held.
    func place(_ model: String, _ field: String) -> Place {
        guard let table = table(model) else { return .none }
        let found = relationship(table, field)
        let stored = byModel[model]?.fields.first { $0.name == field }
        if let target = stored?.target {
            if target != "Person", enums[target] == nil, let found { return .relationship(found) }
            return .reference(stored!.columns, target: target)
        }
        if let column = stored?.columns.first { return .column(column) }
        if let found { return .relationship(found) }
        return ["created", "modified", "id"].contains(field) ? .column(field) : .none
    }

    private func relate() -> [BeetleRelationship] {
        func keys(_ model: String) -> [String] { model == "Person" ? ["id"] : byModel[model]?.primaryKey ?? [] }
        func references(_ model: String, _ name: String) -> [String] {
            let key = keys(model)
            return key.count == 1 ? [name] : key.map { "\(name)_\($0)" }
        }
        func ordering(_ target: String, _ field: String) -> String? {
            byName[target]?.columns.contains { $0.name == "\(field)_position" } == true ? "\(field)_position" : nil
        }
        var out: [BeetleRelationship] = []
        for connection in result.connections {
            let (a, b) = (connection.a, connection.b)
            guard let tableA = table(a.model), let tableB = table(b.model) else { continue } // an enum's rows are values
            switch connection.storage {
            case .column(let on, let field):
                let (holder, other) = on == a.model && field == a.field ? (a, b) : (b, a)
                let (from, to) = on == a.model && field == a.field ? (tableA, tableB) : (tableB, tableA)
                let columns = references(other.model, holder.column ?? holder.field), key = keys(other.model)
                out.append(BeetleRelationship(source: from, name: holder.field, target: to, isMany: false,
                                              route: .direct(.init(near: columns, far: key)), position: ordering(to, holder.field)))
                out.append(BeetleRelationship(source: to, name: other.field, target: from, isMany: other.arity == .many,
                                              route: .direct(.init(near: key, far: columns)), position: ordering(from, other.field)))
            case .array:
                guard let join = byModel["\(a.model).\(a.field)"], let ends = join.ends, ends.count == 2 else { continue }
                for (end, other, source, target) in [(ends[0], ends[1], tableA, tableB), (ends[1], ends[0], tableB, tableA)] {
                    out.append(BeetleRelationship(source: source, name: end.field, target: target, isMany: true,
                                                  route: .through(join.name, .init(near: keys(end.model), far: end.columns),
                                                                  .init(near: other.columns, far: keys(other.model))),
                                                  position: end.position))
                }
            case .table, .fold: break
            }
        }
        // A connection model's rows connect each of its ends.
        for model in result.models {
            guard !model.ends.isEmpty, let table = byModel[model.name] else { continue }
            for end in model.ends {
                guard let target = self.table(end.model) else { continue }
                let columns = references(end.model, end.column ?? end.as), key = keys(end.model)
                out.append(BeetleRelationship(source: table.name, name: end.as, target: target, isMany: false,
                                              route: .direct(.init(near: columns, far: key)), position: ordering(target, end.as)))
                out.append(BeetleRelationship(source: target, name: end.field, target: table.name, isMany: true,
                                              route: .direct(.init(near: key, far: columns)), position: ordering(table.name, end.field)))
            }
        }
        return out
    }
}

/// One collection's rows, sorted by key, and indexed as they are read. Used by one evaluator at a time.
final class BeetleStore {
    let schema: BeetleSchema
    private let person: (String) -> [String: JSONValue]
    private let given: SchemaRowsByTable
    /// Each table in key order, once it is read.
    private var tables: [String: [BeetleRow]] = [:]
    private var indexes: [String: [String: [BeetleRow]]] = [:]
    private var people: [String: BeetleRow] = [:]

    init(_ schema: BeetleSchema, rows: SchemaRowsByTable, person: @escaping (String) -> [String: JSONValue]) {
        self.schema = schema
        self.person = person
        given = rows
    }

    private func rows(of table: SchemaTable) -> [BeetleRow] {
        if let found = tables[table.name] { return found }
        let rows = (given[table.name] ?? [])
            .map { BeetleRow(model: table.stores, table: table.name, key: table.primaryKey, data: $0) }.sorted(by: inKeyOrder)
        tables[table.name] = rows
        return rows
    }

    /// The rows of a model's table in key order; for `Person`, the people any row names.
    func rows(_ model: String) -> [BeetleRow] {
        guard model == "Person" else { return schema.table(model).flatMap(schema.stored).map(rows(of:)) ?? [] }
        var ids = Set<String>()
        for table in schema.layout {
            for column in table.columns where column.profile {
                for row in rows(of: table) { if let id = row.data[column.name]?.stringValue { ids.insert(id) } }
            }
        }
        return ids.map(personRow).sorted(by: inKeyOrder)
    }

    func personRow(_ id: String) -> BeetleRow {
        if let found = people[id] { return found }
        let row = BeetleRow(model: "Person", table: "Person", key: ["id"], data: person(id).merging(["id": .string(id)]) { $1 })
        people[id] = row
        return row
    }

    /// The row of the schema's own fields of a person, or nil when they have been given none.
    func ownRow(_ id: String) -> BeetleRow? { schema.people.flatMap { match($0.name, ["id"], [.string(id)]).first } }

    private func match(_ table: String, _ columns: [String], _ values: [JSONValue]) -> [BeetleRow] {
        if table == "Person" {
            guard let at = columns.firstIndex(of: "id"), let id = values[at].stringValue else { return [] }
            return [personRow(id)]
        }
        let name = ([table] + columns).joined(separator: "\0")
        if indexes[name] == nil {
            indexes[name] = Dictionary(grouping: schema.stored(table).map(rows(of:)) ?? []) { row in JSONValue.array(columns.map { row.data[$0] ?? .null }).jsonText }
        }
        return indexes[name]?[JSONValue.array(values).jsonText] ?? []
    }

    /// The row of a model with this key: one value, or an object of the key columns.
    func find(_ model: String, _ key: JSONValue) -> BeetleRow? {
        if model == "Person" { return key.stringValue.map(personRow) }
        guard let table = schema.table(model), !key.isNull else { return nil }
        let columns = schema.key(table)
        if columns.count == 1 { return match(table, columns, [key]).first }
        guard case .object(let fields) = key else { return nil }
        return match(table, columns, columns.map { fields[$0] ?? .null }).first
    }

    /// The rows an n:m connection reaches, each with the row of the connection that holds its own fields.
    func pairs(_ row: BeetleRow, _ relationship: BeetleRelationship) -> [(row: BeetleRow, pair: BeetleRow)] {
        guard case .through(let table, let near, let far) = relationship.route else { return [] }
        let found = joins(row, table, near, relationship.position).flatMap { join in
            match(relationship.target, far.far, far.near.map { join.data[$0] ?? .null }).map { (row: $0, pair: join) }
        }
        return relationship.position == nil ? found.sorted { inKeyOrder($0.row, $1.row) } : found
    }

    private func joins(_ row: BeetleRow, _ table: String, _ columns: BeetleRelationship.Columns, _ position: String?) -> [BeetleRow] {
        ordered(match(table, columns.far, columns.near.map { row.data[$0] ?? .null }), position)
    }

    private func ordered(_ rows: [BeetleRow], _ position: String?) -> [BeetleRow] {
        guard let position else { return rows }
        func place(_ row: BeetleRow) -> Double { row.data[position]?.numberValue ?? 0 }
        return rows.sorted { place($0) != place($1) ? place($0) < place($1) : inKeyOrder($0, $1) }
    }

    /// The rows a relationship reaches from `row`, in its order.
    func follow(_ row: BeetleRow, _ relationship: BeetleRelationship) -> [BeetleRow] {
        switch relationship.route {
        case .direct(let columns):
            let values = columns.near.map { row.data[$0] ?? .null }
            return values.contains(where: \.isNull) ? [] : ordered(match(relationship.target, columns.far, values), relationship.position)
        case .through:
            var seen = Set<String>()
            return pairs(row, relationship).map(\.row).filter { seen.insert($0.keyText).inserted }
        }
    }
}

/// Key order, by the key text's bytes.
private func inKeyOrder(_ a: BeetleRow, _ b: BeetleRow) -> Bool { a.keyText.utf8.lexicographicallyPrecedes(b.keyText.utf8) }
