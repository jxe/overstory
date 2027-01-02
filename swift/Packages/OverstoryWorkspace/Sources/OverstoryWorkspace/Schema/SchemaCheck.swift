import Foundation

// Checks a schema.beetle's tables (as SchemaSyntax.swift reads them) against the
// language's invariants and resolves
// each model's full set of fields: its own, those its connections give it,
// and, for a connection model, the ends that key it. `re` blocks are merged
// into the models they annotate first. A port of `packages/beetle/src/tables/check.ts`;
// diagnostics carry the same codes and positions.

public let schemaValueTypes = ["Text", "Markdown", "Int", "Number", "Bool", "Date"]
public let schemaBuiltinModels = ["Person"]
public let schemaImplicitFields = ["id", "created", "modified"]

// Each attribute name belongs to one layer (its sigil) and one level.
private let fieldAttributes: [String: SchemaSigil] = ["column": .storage, "fold": .storage, "body": .storage, "title": .storage, "color": .presentation]
private let modelAttributes: [String: SchemaSigil] = ["table": .storage, "index": .storage, "fold": .storage, "views": .presentation]
private let valueAttributes: [String: SchemaSigil] = ["stored": .storage, "color": .presentation]
private let modifierNames = ["ordered", "unique", "path"]
private let viewOptions = ["label", "line", "group", "sort", "rows"]
// Presentation of one item in a view's line: `~bullet` draws an enum value as
// the row's colored bullet, `~summary` shows a many-valued field as a count,
// `~label("lead")` names one of its members, and `~sort(field)` lists a
// connection's members by a field of theirs.
private let lineAttributes = ["bullet", "summary", "label", "sort", "latest", "earliest", "count", "ago"]

/// How a line item, or a view's sort, sums up the several values a path or `rows` gives it.
public enum SchemaAggregate: String, Sendable, CaseIterable { case latest, earliest, count }

private func layerName(_ sigil: SchemaSigil) -> String { sigil == .storage ? "storage" : "presentation" }

func isColor(_ text: String) -> Bool {
    text.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil
}

public struct SchemaResolvedField: Sendable, Equatable {
    public enum Origin: String, Sendable { case declared, connection, end }
    public var name: String
    /// A value type or a model name.
    public var type: String
    public var arity: SchemaArity
    /// declared: written in the model. connection: gained from a connection. end: one of this connection model's ends.
    public var origin: Origin
    public var ordered: Bool
    public var unique: Bool
    /// Holds the row's color (`~color`).
    public var color: Bool
    /// The stored column's name when it differs from the field's (`@column("…")`).
    public var column: String?
}

/// One end of a connection: the field `model` gains, and (for a connection model) the field the end gets there.
public struct SchemaResolvedEnd: Sendable, Equatable {
    public var model: String
    public var field: String
    public var arity: SchemaArity
    public var ordered: Bool
    /// The field this end gets in its connection model (`as`, or the model's name in lower case).
    public var `as`: String
    public var column: String?
    /// `@fold`: in data files, this end's rows hold the connection as an array.
    public var fold: Bool
}

/// A value written in the schema: a string, number, boolean, or a list of them.
public indirect enum SchemaRowValue: Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case list([SchemaRowValue])

    var json: JSONValue {
        switch self {
        case .string(let s): .string(s)
        case .number(let n): .number(n)
        case .bool(let b): .bool(b)
        case .list(let items): .array(items.map(\.json))
        }
    }
}

/// Where a connection's data lives.
public enum SchemaStorage: Sendable, Equatable {
    case column(on: String, field: String)
    case array(on: String, field: String)
    case table
    case fold(into: String)
}

public struct SchemaWrittenRow: Sendable, Equatable {
    public var name: String
    public var values: [(key: String, value: SchemaRowValue)]
    /// An enum value's `~color`.
    public var color: String?
    /// An enum value's `@stored` text.
    public var stored: String?

    public static func == (a: SchemaWrittenRow, b: SchemaWrittenRow) -> Bool {
        a.name == b.name && a.color == b.color && a.stored == b.stored && a.values.map(\.key) == b.values.map(\.key) && a.values.map(\.value) == b.values.map(\.value)
    }
}

/// One item of a view's line: a field, or a path through connections (`ties.group`), and its presentation.
public struct SchemaLineItem: Sendable, Equatable {
    public var field: String
    public var bullet: Bool
    public var summary: Bool
    public var label: String?
    /// `~sort(field)`: lists a connection's members by a field of theirs instead of as connected.
    public var sort: String?
    /// `~latest`, `~earliest`, `~count`: one value for the several the item gives.
    public var aggregate: SchemaAggregate?
    /// `~ago`: a date shown relative to now, by the client.
    public var ago: Bool

    public init(field: String, bullet: Bool = false, summary: Bool = false, label: String? = nil, sort: String? = nil,
                aggregate: SchemaAggregate? = nil, ago: Bool = false) {
        self.field = field
        self.bullet = bullet
        self.summary = summary
        self.label = label
        self.sort = sort
        self.aggregate = aggregate
        self.ago = ago
    }
}

/// A default arrangement from `~views`. A view without a `line` uses the first view's.
public struct SchemaResolvedView: Sendable, Equatable {
    public var label: String
    public var line: [SchemaLineItem]
    public var group: String?
    /// `group: field ~sort(name)`: the groups in order of a field of theirs.
    public var groupSort: String?
    public var sort: String?
    /// `sort: visits.at ~latest`: how a sort sums up several values.
    public var sortAggregate: SchemaAggregate?
    /// `rows: field`: one line per distinct value of a field, the other items summed up over the rows sharing it.
    public var rows: String?

    public init(label: String, line: [SchemaLineItem], group: String? = nil, groupSort: String? = nil, sort: String? = nil,
                sortAggregate: SchemaAggregate? = nil, rows: String? = nil) {
        self.label = label
        self.line = line
        self.group = group
        self.groupSort = groupSort
        self.sort = sort
        self.sortAggregate = sortAggregate
        self.rows = rows
    }
}

public struct SchemaResolvedModel: Sendable, Equatable {
    public enum Rows: String, Sendable { case fixed, seed, data }
    public var name: String
    /// `main model`: its rows are the collection folder's own children.
    public var main: Bool
    /// The stored table's name when it differs from the model's (`@table("…")`).
    public var table: String?
    /// `fixed` rows are an enum's values; `seed` rows are data with defaults; `data` is an ordinary collection.
    public var rows: Rows
    /// The fields that identify a row: its ends for a connection model, the header key, otherwise `id` (or the value's name, for an enum).
    public var key: [String]
    public var fields: [SchemaResolvedField]
    public var storage: SchemaStorage?
    /// The field whose value is each row's path segment in an Overstory tree (`path`); otherwise its key is.
    public var path: String?
    /// In Markdown row files, the field written as the body (`@body`, else a `Markdown` field named `content`).
    public var body: String?
    /// In Markdown row files, the field written as the page title (`@title`, else a `Text` field named `title`).
    public var title: String?
    /// A connection model's ends.
    public var ends: [SchemaResolvedEnd]
    /// An enum's values or `seed` rows.
    public var schemaRows: [SchemaWrittenRow]
    /// `~views`, in tab order; empty when the model has none.
    public var views: [SchemaResolvedView]
    /// `@index(...)`, each a list of single-valued fields to look rows up by.
    public var indexes: [[String]]
    /// Holds the schema's own fields of `Person`: its `id` is a profile id.
    public var people = false
}

public struct SchemaResolvedConnection: Sendable, Equatable {
    public var ends: [String]
    public var a: SchemaResolvedEnd
    public var b: SchemaResolvedEnd
    public var storage: SchemaStorage
    /// The fields an n:m connection keeps for each pair it connects; empty when it declares none.
    public var fields: [SchemaResolvedField] = []
    /// `as array "column"`: in a database Story never reads, `a`'s rows hold the member keys there.
    public var array: String?
    public var join: SchemaJoinNames?
}

/// A connection's join table as a `re` block names it. `first` is the column of the declaring end's row.
public struct SchemaJoinNames: Sendable, Equatable {
    public var table: String
    public var first: String?
    public var second: String?
    public var position: String?
}

public struct SchemaCheckResult: Sendable, Equatable {
    public var diagnostics: [SchemaDiagnostic]
    public var models: [SchemaResolvedModel]
    public var connections: [SchemaResolvedConnection]
}

private struct EndInfo {
    var decl: SchemaEndDecl
    /// The type of the field the end's model gains: the other end's model, or the connection model.
    var target: String
    /// The named model declaring the end, or nil for an unnamed connection.
    var owner: SchemaModelDecl?
}

func lowerFirst(_ s: String) -> String {
    guard let first = s.first else { return s }
    return first.lowercased() + s.dropFirst()
}

private func identArg(_ attrs: [SchemaAttribute], _ name: String) -> String? {
    if case .ident(let n, _, _)? = attrs.first(where: { $0.name == name })?.args.first { return n }
    return nil
}

/// The field a connection model gets for one of its ends: `as name`, or the end's model in lower case.
private func keyFieldOf(_ end: SchemaEndDecl) -> String { end.as?.name ?? lowerFirst(end.model) }

private func hasModifier(_ field: SchemaFieldDecl, _ name: String) -> Bool { field.modifiers.contains { $0.name == name } }

/// The name in `@column("…")`, when it is among the attributes.
private func columnOf(_ attrs: [SchemaAttribute]) -> String? {
    if case .string(let value, _)? = attrs.first(where: { $0.name == "column" })?.args.first { return value }
    return nil
}

private func resolvedEnd(_ end: SchemaEndDecl) -> SchemaResolvedEnd {
    SchemaResolvedEnd(
        model: end.model,
        field: end.field,
        arity: end.arity,
        ordered: end.ordered != nil,
        as: keyFieldOf(end),
        column: columnOf(end.attrs),
        fold: end.attrs.contains { $0.name == "fold" }
    )
}

private func rowValue(_ expr: SchemaExpr) -> SchemaRowValue {
    switch expr {
    case .string(let v, _): .string(v)
    case .number(let v, _): .number(v)
    case .ident(let name, _, _): name == "true" ? .bool(true) : name == "false" ? .bool(false) : .string(name)
    case .list(let items, _): .list(items.map(rowValue))
    // TypeScript writes an object's syntax as JSON here; nothing reads it.
    case .object(let entries, _): .string("{\(entries.map(\.key).joined(separator: ","))}")
    }
}

private func arityText(_ arity: SchemaArity) -> String {
    switch arity {
    case .many: "[]"
    case .optional: "?"
    case .one: ""
    }
}

private func isValueType(_ type: String) -> Bool { schemaValueTypes.contains(type) }

private typealias Report = (String, SchemaPosition, String) -> Void

private func hasAttr(_ attrs: [SchemaAttribute], _ name: String) -> Bool { attrs.contains { $0.name == name } }
private func hasAttr(_ attrs: [SchemaAttribute], _ name: String, _ sigil: SchemaSigil) -> Bool { attrs.contains { $0.name == name && $0.sigil == sigil } }

private func endsOf(_ members: [SchemaMember]) -> [SchemaEndDecl] {
    var result: [SchemaEndDecl] = []
    for case .end(let end) in members { result.append(end) }
    return result
}
private func fieldsOf(_ members: [SchemaMember]) -> [SchemaFieldDecl] {
    var result: [SchemaFieldDecl] = []
    for case .field(let field) in members { result.append(field) }
    return result
}
private func rowBlocksOf(_ members: [SchemaMember]) -> [SchemaRowsBlock] {
    var result: [SchemaRowsBlock] = []
    for case .rows(let block) in members { result.append(block) }
    return result
}
private func modelAttributesOf(_ members: [SchemaMember]) -> [SchemaModelAttribute] {
    var result: [SchemaModelAttribute] = []
    for case .modelAttribute(let attribute) in members { result.append(attribute) }
    return result
}

public func checkSchema(_ parsed: SchemaFile) -> SchemaCheckResult {
    // A copy (Swift's values are), so merging `re` blocks never changes the parsed file.
    var file = parsed
    var diagnostics: [SchemaDiagnostic] = []
    let report: Report = { code, at, message in
        diagnostics.append(SchemaDiagnostic(code: code, message: message, line: at.line, column: at.column))
    }

    // 1. Model names. The model layer is declared once; `re` adds to it.
    var models = OrderedMap<SchemaModelDecl>()
    for case .model(let decl) in file.declarations {
        if isValueType(decl.name) || schemaBuiltinModels.contains(decl.name) {
            report("reserved-model", decl.at, "`\(decl.name)` is built in and can't be declared\(decl.name == "Person" ? "; to add to it, start the block with `...`" : "")")
        } else if models.has(decl.name) {
            report("duplicate-model", decl.at, "Model `\(decl.name)` is declared twice; to add to it, start the second block with `...`")
        } else {
            models[decl.name] = decl
        }
    }
    let mains = models.values.compactMap(\.main)
    for extra in mains.dropFirst() { report("main-model", extra, "A schema has at most one `main` model") }
    // `re Person { ... }` presents the built-in Person model; it declares nothing.
    let person = mergeRe(&file, &models, report)
    let modelExists = { (name: String) in models.has(name) || schemaBuiltinModels.contains(name) }
    let rowsOf = { (model: SchemaModelDecl) -> SchemaRowsBlock? in rowBlocksOf(model.members).first }
    let isFixed = { (name: String) -> Bool in
        guard let model = models[name] else { return false }
        return rowsOf(model)?.mode == .fixed
    }

    // 2. Connections and their ends. Each Model.field is declared by exactly one end.
    var ends = OrderedMap<EndInfo>()
    let declareEnd = { (decl: SchemaEndDecl, target: String, owner: SchemaModelDecl?) in
        if !modelExists(decl.model) {
            report("unknown-model", decl.at, "No model `\(decl.model)` for the end `\(decl.model).\(decl.field)`")
            return
        }
        let key = "\(decl.model).\(decl.field)"
        if let first = ends[key] {
            report("duplicate-end", decl.at, "`\(key)` is already declared by the connection on line \(first.decl.at.line)")
            return
        }
        ends[key] = EndInfo(decl: decl, target: target, owner: owner)
    }

    /// A connection's own fields: value fields, kept for each pair of an n:m connection.
    let pairFields = { (fields: [SchemaFieldDecl], a: SchemaEndDecl, b: SchemaEndDecl) -> [SchemaResolvedField] in
        guard let first = fields.first else { return [] }
        if a.arity != .many || b.arity != .many {
            report("connection-fields", first.at, "Only a connection that is many on both sides has fields of its own; put them on `\(a.arity == .many ? b.model : a.model)`")
            return []
        }
        var out = OrderedMap<SchemaResolvedField>()
        for field in fields {
            if schemaImplicitFields.contains(field.name) {
                report("reserved-field", field.at, "`\(field.name)` can't be declared on a connection")
            } else if out.has(field.name) {
                report("duplicate-field", field.at, "Field `\(field.name)` is declared twice in `\(a.model).\(a.field)`")
            } else if !isValueType(field.type) {
                report("connection-fields", field.at, "A connection's own field holds a value, and `\(field.type)` isn't a value type")
            } else {
                for m in field.modifiers {
                    if m.name != "ordered" {
                        report("connection-fields", m.at, m.name == "path" ? "A connected pair has no page for `as path` to name" : "`\(m.name)` doesn't apply to a connection's own field")
                    } else if field.arity != .many {
                        report("ordered-single", m.at, "`ordered` only applies to a many-valued field (`[]`)")
                    }
                }
                for (i, attr) in field.attrs.enumerated() {
                    if attr.name != "column" {
                        report("misplaced-attribute", attr.at, "`\(attr.name)` doesn't apply to a connection's own field")
                    } else if field.attrs.firstIndex(where: { $0.name == "column" }) != i {
                        report("duplicate-attribute", attr.at, "The stored name of `\(a.field).\(field.name)` is set twice")
                    } else if (columnOf([attr]) ?? "").isEmpty {
                        report("attribute-arguments", attr.at, "Name the stored column: `as \"added_on\"`")
                    }
                }
                out[field.name] = SchemaResolvedField(
                    name: field.name, type: field.type, arity: field.arity, origin: .declared,
                    ordered: hasModifier(field, "ordered"), unique: false, color: false, column: columnOf(field.attrs)
                )
            }
        }
        return out.values
    }

    var unnamed: [(a: SchemaEndDecl, b: SchemaEndDecl, fields: [SchemaResolvedField])] = []
    for case .connection(let decl) in file.declarations {
        var connectionEnds: [SchemaEndDecl] = []
        for member in decl.members {
            if case .end(let end) = member { connectionEnds.append(end) } else {
                report("connection-member", member.at, "An unnamed connection holds only its two ends; give it a name (`model X { ... }`) to add fields or attributes")
            }
        }
        if connectionEnds.count != 2 {
            report("connection-ends", decl.at, "An unnamed connection has exactly two ends, not \(connectionEnds.count)")
            continue
        }
        let a = connectionEnds[0], b = connectionEnds[1]
        if a.ordered != nil, let second = b.ordered { report("ordered-ends", second, "At most one end of a connection is `ordered`") }
        declareEnd(a, b.model, nil)
        declareEnd(b, a.model, nil)
        if modelExists(a.model) && modelExists(b.model) { unnamed.append((a, b, pairFields(decl.fields, a, b))) }
    }
    for model in models.values {
        for case .end(let end) in model.members { declareEnd(end, model.name, model) }
    }

    // 3. Each model's fields.
    var resolved = OrderedMap<SchemaResolvedModel>()
    var fieldMaps: [String: OrderedMap<SchemaResolvedField>] = [:]
    for name in schemaBuiltinModels + models.keys {
        let model = models[name]
        var fields = OrderedMap<SchemaResolvedField>()
        var declared = OrderedMap<SchemaFieldDecl>()
        let modelEnds: [SchemaEndDecl] = model.map { endsOf($0.members) } ?? []
        let rows = model.flatMap(rowsOf)

        if let model {
            for case .field(let member) in model.members {
                if schemaImplicitFields.contains(member.name) {
                    report("reserved-field", member.at, "`\(member.name)` is implicit on every row and can't be declared")
                    continue
                }
                if declared.has(member.name) {
                    report("duplicate-field", member.at, "Field `\(member.name)` is declared twice in `\(name)`")
                    continue
                }
                declared[member.name] = member
                if !isValueType(member.type) && !modelExists(member.type) {
                    report("unknown-type", member.at, "Unknown type `\(member.type)`")
                    continue
                }
                if isValueType(member.type) {
                    fields[member.name] = SchemaResolvedField(
                        name: member.name, type: member.type, arity: member.arity, origin: .declared,
                        ordered: hasModifier(member, "ordered"), unique: hasModifier(member, "unique"),
                        color: hasAttr(member.attrs, "color", .presentation), column: columnOf(member.attrs)
                    )
                }
            }
        }

        // A connection model is keyed by its ends and has a field for each.
        for end in modelEnds {
            if !modelExists(end.model) { continue }
            let fieldName = keyFieldOf(end)
            if fields.has(fieldName) || declared.has(fieldName) {
                let hint = end.as != nil ? "" : "; give this field another name"
                report("duplicate-field", end.at, "`\(name)` already has a field `\(fieldName)`, which this end would key it by\(hint)")
                continue
            }
            fields[fieldName] = SchemaResolvedField(name: fieldName, type: end.model, arity: .one, origin: .end, ordered: false, unique: false, color: false, column: columnOf(end.attrs))
        }

        // Fields gained from connections.
        for (key, info) in ends.items where info.decl.model == name {
            let field = info.decl.field
            if schemaImplicitFields.contains(field) {
                report("reserved-field", info.decl.at, "`\(field)` is implicit on every row and can't be declared")
                continue
            }
            let crossReference = declared[field]
            if fields.has(field) || (crossReference.map { isValueType($0.type) } ?? false) {
                report("duplicate-field", info.decl.at, "`\(key)` clashes with another field `\(field)` of `\(name)`")
                continue
            }
            fields[field] = SchemaResolvedField(
                name: field, type: info.target, arity: info.decl.arity, origin: .connection,
                ordered: info.decl.ordered != nil, unique: false, color: false, column: columnOf(info.decl.attrs)
            )
        }

        // Model-typed fields inside a model only cross-reference a connection.
        for decl in declared.values {
            if isValueType(decl.type) || !modelExists(decl.type) { continue }
            let written = "\(decl.name) \(decl.type)\(arityText(decl.arity))"
            guard let info = ends["\(name).\(decl.name)"] else {
                report("undeclared-connection", decl.at, "`\(decl.name)` is a \(decl.type), so it is a connection: name the field \(decl.type) gains, as in `\(decl.name): \(decl.type)\(arityText(decl.arity)) (inverse \(decl.type).<field>[])`")
                continue
            }
            let declaredEnd = "\(name).\(decl.name)\(arityText(info.decl.arity))"
            if info.target != decl.type {
                report("cross-reference-mismatch", decl.at, "`\(written)` says \(decl.type), but `\(declaredEnd)` connects to \(info.target)")
            } else if info.decl.arity != decl.arity {
                report("cross-reference-mismatch", decl.at, "`\(written)` disagrees with `\(declaredEnd)` on arity")
            }
            for attr in decl.attrs where !hasAttr(info.decl.attrs, attr.name) {
                report("cross-reference-mismatch", attr.at, "`\(attr.sigil.rawValue)\(attr.name)` belongs on the end `\(declaredEnd)`, where the connection is declared")
            }
            for modifier in decl.modifiers where modifier.name != "ordered" || info.decl.ordered == nil {
                report("cross-reference-mismatch", modifier.at, "`\(modifier.name)` belongs on the end `\(declaredEnd)`, where the connection is declared")
            }
        }

        let key = modelEnds.count >= 2 ? modelEnds.map(keyFieldOf) : rows?.mode == .fixed ? ["name"] : ["id"]
        // Fields written in the model come in the order they're written; the rest follow.
        let ordered = declared.keys.compactMap { fields[$0] } + fields.values.filter { !declared.has($0.name) }
        let schemaRows: [SchemaWrittenRow] = (rows?.rows ?? []).map { row in
            var color: String?
            var stored: String?
            if case .string(let value, _)? = row.attrs.first(where: { $0.name == "color" && $0.sigil == .presentation })?.args.first { color = value }
            if case .string(let value, _)? = row.attrs.first(where: { $0.name == "stored" && $0.sigil == .storage })?.args.first { stored = value }
            // Object.fromEntries keeps the last of a repeated key, in its first place.
            var values: [(key: String, value: SchemaRowValue)] = []
            for entry in row.values {
                if let i = values.firstIndex(where: { $0.key == entry.key }) { values[i].value = rowValue(entry.value) } else { values.append((entry.key, rowValue(entry.value))) }
            }
            return SchemaWrittenRow(name: row.name, values: values, color: color, stored: stored)
        }
        resolved[name] = SchemaResolvedModel(
            name: name, main: model?.main != nil, table: nil,
            rows: rows.map { $0.mode == .fixed ? SchemaResolvedModel.Rows.fixed : SchemaResolvedModel.Rows.seed } ?? SchemaResolvedModel.Rows.data, key: key,
            fields: ordered, storage: nil, path: nil, body: nil, title: nil, ends: modelEnds.map(resolvedEnd), schemaRows: schemaRows,
            views: model.map { resolvedViews($0.members) } ?? (name == "Person" ? resolvedViews(person) : []), indexes: [], people: model?.people == true
        )
        fieldMaps[name] = fields
    }

    // 4. Field and end modifiers and attributes.
    func checkFieldAttrs(_ attrs: [SchemaAttribute], _ arity: SchemaArity, _ type: String?, _ owner: String, end: (decl: SchemaEndDecl, named: Bool)? = nil) {
        var seen = Set<String>()
        for attr in attrs {
            let spelled = "\(attr.sigil.rawValue)\(attr.name)"
            if seen.contains(spelled) {
                report("duplicate-attribute", attr.at, "`\(spelled)` is set twice")
                continue
            }
            seen.insert(spelled)
            if modifierNames.contains(attr.name) || attr.name == "as" {
                report("attribute-layer", attr.at, "`\(attr.name)` is a keyword of the model: write it before the type (`\(attr.name == "as" ? "Model.field as name" : "field \(attr.name) Type")`)")
                continue
            }
            if attr.name == "bullet" || attr.name == "summary" || attr.name == "label" {
                report("misplaced-attribute", attr.at, "`~\(attr.name)` is presentation; put it on the field in a view's `line`")
                continue
            }
            guard let layer = fieldAttributes[attr.name] else {
                report("unknown-attribute", attr.at, "Unknown attribute `\(spelled)`")
                continue
            }
            if layer != attr.sigil {
                report("attribute-layer", attr.at, "`\(attr.name)` is \(layerName(layer)): write `\(layer.rawValue)\(attr.name)`")
                continue
            }
            if attr.name == "column" {
                var ok = false
                if attr.args.count == 1, case .string(let v, _) = attr.args[0], !v.isEmpty { ok = true }
                if !ok { report("attribute-arguments", attr.at, "`@column` names the stored column: `@column(\"list_id\")`") }
            } else if attr.name == "fold" {
                if end == nil { report("misplaced-attribute", attr.at, "`@fold` goes on a connection end") }
                else if end!.named { report("misplaced-attribute", attr.at, "A connection model folds with `@fold(Model)` as a model item") }
                else if !attr.args.isEmpty { report("attribute-arguments", attr.at, "`@fold` on an end takes no arguments") }
                // Whether the connection can fold is checked with its storage.
            } else if !attr.args.isEmpty {
                report("attribute-arguments", attr.at, "`\(spelled)` on a field takes no arguments")
            } else if end != nil {
                report("misplaced-attribute", attr.at, "`\(spelled)` goes on a value field, not a connection end")
            } else if attr.name == "color" && (type != "Text" || arity == .many) {
                report("color-field-type", attr.at, "`~color` marks a single `Text` field holding each row's color")
            } else if attr.name == "color" && isFixed(owner) {
                report("misplaced-attribute", attr.at, "An enum's colors go on its values; a `~color` field is for models")
            } else if attr.name == "body" && (type != "Markdown" || arity == .many) {
                report("body-field", attr.at, "`@body` marks a single `Markdown` field written as a Markdown row's body")
            } else if attr.name == "title" && (type != "Text" || arity == .many) {
                report("title-field", attr.at, "`@title` marks a single `Text` field written as a Markdown row's title")
            }
        }
    }
    func checkModifiers(_ field: SchemaFieldDecl, _ owner: String) {
        var seen = Set<String>()
        for modifier in field.modifiers {
            if seen.contains(modifier.name) {
                report("duplicate-attribute", modifier.at, "`\(modifier.name)` is written twice")
                continue
            }
            seen.insert(modifier.name)
            if modifier.name == "ordered" && field.arity != .many {
                report("ordered-single", modifier.at, "`ordered` only applies to a many-valued field (`[]`)")
            } else if modifier.name == "unique" && (!isValueType(field.type) || field.arity == .many) {
                report("unique-value", modifier.at, "`unique` applies to a single value field; a connection's arity already says how many")
            } else if modifier.name == "path" && (field.type != "Text" || field.arity != .one) {
                report("path-field", modifier.at, "`path` marks a required `Text` field whose value names the row in the tree")
            } else if modifier.name == "path" && isFixed(owner) {
                report("path-field", modifier.at, "An enum's values are named by themselves")
            }
        }
    }
    func checkEnd(_ end: SchemaEndDecl, _ named: Bool) {
        if let ordered = end.ordered, end.arity != .many { report("ordered-single", ordered, "`ordered` only applies to a many end (`[]`)") }
        if let name = end.as, !named { report("misplaced-attribute", name.at, "`as` names a connection model's field for this end; an unnamed connection has no such field") }
    }
    for model in models.values {
        for member in model.members {
            if case .field(let f) = member {
                checkModifiers(f, model.name)
                if isValueType(f.type) { checkFieldAttrs(f.attrs, f.arity, f.type, model.name) }
            }
            if case .end(let e) = member {
                checkEnd(e, true)
                checkFieldAttrs(e.attrs, e.arity, nil, model.name, end: (e, true))
            }
        }
        func marked(_ name: String) -> [SchemaFieldDecl] {
            fieldsOf(model.members).filter { f in f.attrs.contains { $0.name == name && $0.sigil == fieldAttributes[name] } }
        }
        let colorFields = marked("color")
        if colorFields.count > 1 {
            report("duplicate-color", colorFields[1].at, "Only one field per model can hold the row's color")
        }
        let pathFields = fieldsOf(model.members).filter { hasModifier($0, "path") }
        if pathFields.count > 1 { report("duplicate-path", pathFields[1].at, "Only one field per model can name its rows") }
        if let first = pathFields.first { resolved[model.name]!.path = first.name }
        for (name, fallback, type) in [("body", "content", "Markdown"), ("title", "title", "Text")] {
            let chosenFields = marked(name)
            if chosenFields.count > 1 { report("duplicate-\(name)", chosenFields[1].at, "Only one field per model is its `@\(name)`") }
            let conventional = fieldsOf(model.members).first { $0.name == fallback && $0.type == type && $0.arity != .many }
            if let chosen = chosenFields.first?.name ?? conventional?.name, model.form == .model {
                if name == "body" { resolved[model.name]!.body = chosen } else { resolved[model.name]!.title = chosen }
            }
        }
        let modelEnds = endsOf(model.members)
        let orderedEnds = modelEnds.compactMap(\.ordered)
        if orderedEnds.count > 1 { report("ordered-ends", orderedEnds[1], "At most one end of a connection is `ordered`") }
        if let main = model.main, model.form == .enum || !modelEnds.isEmpty {
            report("main-model", main, model.form == .enum ? "An enum has no rows of its own to be the main model" : "A connection model can't be the main model")
        }
    }
    for case .connection(let decl) in file.declarations {
        for case .end(let e) in decl.members {
            checkEnd(e, false)
            checkFieldAttrs(e.attrs, e.arity, nil, e.model, end: (e, false))
        }
    }

    // A connection's members sort by a field of theirs: `name` for a person or
    // an enum value, otherwise a field, `created` or `modified`.
    func sortable(_ target: String, _ field: String) -> Bool {
        let hasField = fieldMaps[target]?.has(field) ?? false
        return target == "Person" || isFixed(target) ? field == "name" || hasField : schemaImplicitFields.contains(field) || hasField
    }

    // 5. Header keys and model attributes. Person takes only `~views`.
    let personAttributes = modelAttributesOf(person)
    for (i, attr) in personAttributes.enumerated() {
        if attr.name != "views" || attr.sigil != .presentation {
            report("misplaced-attribute", attr.at, "`re Person` takes only `~views`: Person is a built-in model with no rows of its own")
        } else if personAttributes.firstIndex(where: { $0.name == "views" }) != i {
            report("duplicate-attribute", attr.at, "`~views` appears twice")
        } else {
            checkViews(attr, "Person", fieldMaps["Person"]!, sortable, report) { fieldMaps[$0] }
        }
    }
    for model in models.values {
        let fields = fieldMaps[model.name]!
        var seen = Set<String>()
        let modelEnds = endsOf(model.members)
        let rows = rowBlocksOf(model.members)

        if let key = model.key {
            if model.form == .enum {
                report("id-on-rows", key.at, "An enum's values are identified by their names")
            } else {
                var resolvedKey: [String] = []
                for field in key.fields {
                    if field.name == "id" {
                        resolvedKey.append("id") // the implicit id, unique only alongside the other key fields
                        continue
                    }
                    if let declared = fields[field.name] {
                        if declared.arity != .one { report("id-field", field.at, "`\(field.name)` is part of the key, so it must hold exactly one value") }
                        else { resolvedKey.append(field.name) }
                    } else {
                        report("unknown-field", field.at, "`\(model.name)` has no field `\(field.name)`")
                    }
                }
                resolved[model.name]!.key = resolvedKey
            }
        }
        if rows.count > 1 {
            report("duplicate-attribute", rows[1].at, model.form == .enum ? "An enum has no `seed` block; make it a model" : "A model has at most one `seed` block")
        }

        for attr in modelAttributesOf(model.members) {
            // A model may have several indexes; every other attribute appears once.
            if seen.contains(attr.name) && attr.name != "index" {
                report("duplicate-attribute", attr.at, "`\(attr.sigil.rawValue)\(attr.name)` appears twice")
                continue
            }
            seen.insert(attr.name)
            guard let layer = modelAttributes[attr.name] else {
                report("unknown-attribute", attr.at, "Unknown model attribute `\(attr.sigil.rawValue)\(attr.name)`")
                continue
            }
            if layer != attr.sigil {
                report("attribute-layer", attr.at, "`\(attr.name)` is \(layerName(layer)): write `\(layer.rawValue)\(attr.name)`")
            } else if attr.name == "views" {
                checkViews(attr, model.name, fields, sortable, report) { fieldMaps[$0] }
            } else if attr.name == "index" {
                if attr.args.isEmpty { report("attribute-arguments", attr.at, "`index` names at least one field") }
                var index: [String] = []
                for arg in attr.args {
                    guard case .ident(let argName, _, _) = arg else {
                        report("attribute-arguments", arg.at, "`index` takes field names")
                        continue
                    }
                    let field = fields[argName]
                    if field == nil && !schemaImplicitFields.contains(argName) { report("unknown-field", arg.at, "`\(model.name)` has no field `\(argName)`") }
                    else if let field, field.arity == .many { report("index-many", arg.at, "`\(argName)` holds many values; an index takes single-valued fields") }
                    else { index.append(argName) }
                }
                if index.count == attr.args.count && !index.isEmpty { resolved[model.name]!.indexes.append(index) }
            } else if attr.name == "table" && modelEnds.isEmpty {
                var value: String?
                if attr.args.count == 1, case .string(let v, _) = attr.args[0], !v.isEmpty { value = v }
                if value == nil {
                    report("attribute-arguments", attr.at, "`@table` names the stored table: `@table(\"lists\")`")
                } else if model.form == .enum {
                    report("stored-on-fixed", attr.at, "`\(model.name)` is an enum and has no table to name")
                } else {
                    resolved[model.name]!.table = value
                }
            } else if attr.name == "fold" || attr.name == "table" {
                if modelEnds.isEmpty {
                    report("storage-on-plain-model", attr.at, "`@\(attr.name)` chooses storage for a connection; `\(model.name)` has no ends")
                } else if attr.name == "fold" {
                    if attr.args.count == 1, case .ident(let target, _, let at) = attr.args[0] {
                        if !modelEnds.contains(where: { $0.model == target }) {
                            report("fold-target", at, "`\(model.name)` can fold only into a model it connects, not `\(target)`")
                        } else if target == "Person" || isFixed(target) {
                            report("stored-on-fixed", at, "`\(target)` has no table to fold into")
                        }
                    } else {
                        report("attribute-arguments", attr.at, "`@fold` on a connection model names one model: `@fold(List)`")
                    }
                }
            }
        }
        if seen.contains("fold") && seen.contains("table") && !modelEnds.isEmpty {
            let second = modelAttributesOf(model.members).first { $0.name == "table" }!
            report("fold-and-table", second.at, "`@fold` and `@table` contradict each other")
        }

        if let block = rows.first { checkRows(model, block, modelEnds, report) }

        if !modelEnds.isEmpty {
            let fold = modelAttributesOf(model.members).first { $0.name == "fold" }
            if case .ident(let into, _, _)? = fold?.args.first {
                resolved[model.name]!.storage = .fold(into: into)
            } else {
                resolved[model.name]!.storage = .table
            }
        }
    }

    // 6. Storage of unnamed connections: never on a model without a table.
    let hasTable = { (name: String) in name != "Person" && !isFixed(name) }
    var connections: [SchemaResolvedConnection] = []
    for (a, b, fields) in unnamed {
        let label = ["\(a.model).\(a.field)\(arityText(a.arity))", "\(b.model).\(b.field)\(arityText(b.arity))"]
        let nm = a.arity == .many && b.arity == .many
        let candidates = nm ? [a, b] : [a, b].filter { $0.arity != .many }
        let folded = [a, b].filter { hasAttr($0.attrs, "fold") }
        let foldAt = { (e: SchemaEndDecl) in e.attrs.first { $0.name == "fold" }!.at }
        if !folded.isEmpty && !nm {
            report("fold-end", foldAt(folded[0]), "Only an n:m connection folds; a 1:1 or 1:n is already a column on its single side")
        } else if folded.count > 1 {
            report("fold-end", foldAt(folded[1]), "Fold one end of a connection, not both")
        } else if folded.count == 1 && !hasTable(folded[0].model) {
            report("stored-on-fixed", foldAt(folded[0]), "`\(folded[0].model)` has no table to fold into")
        }
        let on: SchemaEndDecl? = folded.count == 1 && nm && hasTable(folded[0].model) ? folded[0] : candidates.first { hasTable($0.model) }
        for end in [a, b] {
            guard let column = end.attrs.first(where: { $0.name == "column" }), let on else { continue }
            let isFolded = folded.first.map { $0 == end } ?? false
            if nm && !isFolded {
                report("column-placement", column.at, "An n:m connection is stored in its own table; name its columns in a `re` block, or write `as array` with the column's name")
            } else if !nm && end != on {
                report("column-placement", column.at, "This connection is stored as a column on `\(on.model).\(on.field)`; write `as` there")
            }
        }
        guard let on else {
            var seenModels: [String] = []
            for e in candidates where !seenModels.contains(e.model) { seenModels.append(e.model) }
            report("stored-on-fixed", a.at, "`\(label[0]) (inverse \(label[1]))` would be stored on \(seenModels.joined(separator: " or ")), which \(candidates.count > 1 ? "have" : "has") no table (Person and enums don't)")
            continue
        }
        let storage: SchemaStorage = nm ? .array(on: on.model, field: on.field) : .column(on: on.model, field: on.field)
        connections.append(SchemaResolvedConnection(ends: label, a: resolvedEnd(a), b: resolvedEnd(b), storage: storage, fields: fields))
    }
    applyJoinNames(file, &connections, report)

    // Names that only clash once stored (two fields given one @column, or a key column and a field).
    var result = SchemaCheckResult(diagnostics: diagnostics, models: resolved.values, connections: connections)
    if diagnostics.isEmpty {
        for store in [SchemaStore.database, .files] {
            do {
                _ = try schemaLayout(result, store: store)
            } catch let error as SchemaLayoutError {
                let model = models[String((error.location ?? "").split(separator: ".", omittingEmptySubsequences: false).first ?? "")]
                report("duplicate-column", model?.at ?? SchemaPosition(line: 1, column: 1), error.message)
                break
            } catch {
                break
            }
        }
    }
    // A stable sort by position, as JavaScript's.
    result.diagnostics = diagnostics.enumerated().sorted {
        ($0.element.line, $0.element.column, $0.offset) < ($1.element.line, $1.element.column, $1.offset)
    }.map(\.element)
    return result
}

/// A model's `~views`, as far as they are well formed; checkViews reports the rest.
private func resolvedViews(_ members: [SchemaMember]) -> [SchemaResolvedView] {
    let attr = modelAttributesOf(members).first { $0.name == "views" }
    guard case .list(let list, _)? = attr?.args.first else { return [] }
    func ident(_ e: SchemaExpr?) -> String? {
        if case .ident(let name, _, _)? = e { return name }
        return nil
    }
    var views: [SchemaResolvedView] = []
    for view in list {
        guard case .object(let entries, _) = view else { continue }
        func option(_ key: String) -> SchemaExpr? { entries.first { $0.key == key }?.value }
        var items: [SchemaLineItem]
        if case .list(let lineItems, _)? = option("line") {
            items = lineItems.compactMap { item in
                guard case .ident(let name, let attrs, _) = item else { return nil }
                var label: String?
                if case .string(let value, _)? = attrs.first(where: { $0.name == "label" && $0.sigil == .presentation })?.args.first { label = value }
                return SchemaLineItem(
                    field: name, bullet: hasAttr(attrs, "bullet", .presentation), summary: hasAttr(attrs, "summary", .presentation),
                    label: label, sort: identArg(attrs, "sort"), aggregate: aggregateOf(attrs), ago: hasAttr(attrs, "ago", .presentation)
                )
            }
        } else {
            items = views.first?.line ?? []
        }
        var label = ""
        if case .string(let value, _)? = option("label") { label = value }
        var groupSort: String?
        if case .ident(_, let attrs, _)? = option("group") { groupSort = identArg(attrs, "sort") }
        var sortAggregate: SchemaAggregate?
        if case .ident(_, let attrs, _)? = option("sort"), let aggregate = aggregateOf(attrs), aggregate != .count { sortAggregate = aggregate }
        views.append(SchemaResolvedView(label: label, line: items, group: ident(option("group")), groupSort: groupSort, sort: ident(option("sort")),
                                     sortAggregate: sortAggregate, rows: ident(option("rows"))))
    }
    return views
}

/// The aggregate among the attributes, if any.
private func aggregateOf(_ attrs: [SchemaAttribute]) -> SchemaAggregate? {
    SchemaAggregate.allCases.first { hasAttr(attrs, $0.rawValue, .presentation) }
}

private func checkViews(
    _ attr: SchemaModelAttribute, _ model: String, _ fields: OrderedMap<SchemaResolvedField>,
    _ sortable: (String, String) -> Bool, _ report: Report, _ fieldsOf: (String) -> OrderedMap<SchemaResolvedField>?
) {
    /// `~sort(x)` on a view's field: it names a field of the members of a connection.
    func checkSort(_ field: String, _ a: SchemaAttribute) {
        guard a.args.count == 1, case .ident(let name, _, let at) = a.args[0] else {
            report("attribute-arguments", a.at, "`~sort` names one field of the members: `~sort(name)`")
            return
        }
        guard let resolved = fields[field] else { return }
        if isValueType(resolved.type) {
            report("sort-field", a.at, "`\(field)` holds values, not a connection's members")
        } else if !sortable(resolved.type, name) {
            report("unknown-field", at, "`\(resolved.type)` has no field `\(name)` to sort by")
        }
    }
    guard attr.args.count == 1, case .list(let list, _) = attr.args[0] else {
        report("attribute-arguments", attr.at, "`~views` takes one list of views: `~views([ { label: ... }, ... ])`")
        return
    }
    // A field, or a path through connections: each step but the last reaches
    // the rows of another model. A person is called by their `name`.
    func fieldRef(_ expr: SchemaExpr, _ allowImplicit: Bool) {
        guard case .ident(let name, _, _) = expr else {
            report("view-field", expr.at, "Expected a field name")
            return
        }
        let steps = name.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        var owner = model
        var ownerFields: OrderedMap<SchemaResolvedField>? = fields
        for (i, step) in steps.enumerated() {
            let last = i == steps.count - 1
            let implicit = last && ((allowImplicit && (step == "created" || step == "modified")) || (owner == "Person" && step == "name"))
            let field = ownerFields?[step]
            if !implicit && field == nil {
                report("unknown-field", expr.at, "`\(owner)` has no field `\(step)`")
                return
            }
            guard !last, let field else { return }
            if isValueType(field.type) {
                report("view-field", expr.at, "`\(owner).\(step)` holds values; a path goes on only through connections")
                return
            }
            owner = field.type
            ownerFields = fieldsOf(owner)
        }
    }
    var labels = Set<String>()
    for view in list {
        guard case .object(let entries, _) = view else {
            report("attribute-arguments", view.at, "Each view is an object: `{ label: \"...\", ... }`")
            continue
        }
        if let label = entries.first(where: { $0.key == "label" }), case .string(let text, _) = label.value {
            if labels.contains(text) { report("duplicate-view", label.at, "Two views are labelled \"\(text)\"") }
            else { labels.insert(text) }
        } else {
            report("view-label", view.at, "Each view needs a `label` string")
        }
        for entry in entries {
            if !viewOptions.contains(entry.key) {
                report("unknown-view-option", entry.at, "Unknown view option `\(entry.key)`")
            } else if entry.key == "line" {
                guard case .list(let items, _) = entry.value else {
                    report("view-field", entry.value.at, "`line` is a list of fields")
                    continue
                }
                var bullets = 0
                for item in items {
                    fieldRef(item, false)
                    guard case .ident(let itemName, let attrs, _) = item else { continue }
                    for a in attrs {
                        let badArguments: Bool
                        if a.name == "label" {
                            if a.args.count == 1, case .string = a.args[0] { badArguments = false } else { badArguments = true }
                        } else {
                            badArguments = !a.args.isEmpty
                        }
                        if !lineAttributes.contains(a.name) {
                            report("unknown-attribute", a.at, "`\(a.sigil.rawValue)\(a.name)` isn't presentation; a line takes \(lineAttributes.map { "`~\($0)`" }.joined(separator: ", "))")
                        } else if a.sigil != .presentation {
                            report("attribute-layer", a.at, "`\(a.name)` is presentation: write `~\(a.name)`")
                        } else if a.name == "sort" {
                            if itemName.contains(".") { report("sort-field", a.at, "`~sort` orders the members of one field, not of a path") }
                            else { checkSort(itemName, a) }
                        } else if badArguments {
                            report("attribute-arguments", a.at, a.name == "label" ? "`~label` takes one string: `~label(\"lead\")`" : "`~\(a.name)` takes no arguments")
                        } else if a.name == "bullet" {
                            bullets += 1
                            if bullets > 1 { report("duplicate-bullet", a.at, "A line has at most one `~bullet`") }
                        }
                    }
                }
            } else if entry.key == "group" || entry.key == "sort" {
                fieldRef(entry.value, entry.key == "sort")
                guard case .ident(let name, let attrs, _) = entry.value else { continue }
                for a in attrs {
                    if entry.key == "group" && a.name == "sort" && a.sigil != .presentation { report("attribute-layer", a.at, "`sort` is presentation: write `~sort`") }
                    else if entry.key == "group" && a.name == "sort" { checkSort(name, a) }
                    else if entry.key == "sort" && (a.name == "latest" || a.name == "earliest") && a.sigil == .presentation && a.args.isEmpty { continue }
                    else { report("misplaced-attribute", a.at, entry.key == "group" ? "A `group` takes only `~sort`; other attributes go on the items of a `line`" : "A `sort` takes only `~latest` or `~earliest`; other attributes go on the items of a `line`") }
                }
            } else if entry.key == "rows" {
                let value = entry.value
                if model == "Person" {
                    report("view-rows", value.at, "A view of Person lists people already; `rows` goes on a view of the rows that name them")
                } else if case .ident(let name, let attrs, _) = value, !name.contains(".") {
                    if let field = fields[name] {
                        if field.arity == .many { report("view-rows", value.at, "`\(name)` holds many values; `rows` takes a single-valued field") }
                        else if let first = attrs.first { report("misplaced-attribute", first.at, "Attributes go on the items of a `line`") }
                    } else {
                        report("unknown-field", value.at, "`\(model)` has no field `\(name)`")
                    }
                } else {
                    report("view-rows", value.at, "`rows` names one field of the model")
                }
            }
        }
    }
}

private func checkRows(_ model: SchemaModelDecl, _ block: SchemaRowsBlock, _ modelEnds: [SchemaEndDecl], _ report: Report) {
    if !modelEnds.isEmpty {
        report("rows-with-ends", block.at, "`\(model.name)` is a connection; its rows can't be written in the schema")
    }
    if block.mode == .fixed && block.rows.isEmpty {
        report("empty-enum", model.at, "Enum `\(model.name)` has no values")
    }
    var fields = OrderedMap<SchemaFieldDecl>()
    for case .field(let f) in model.members where isValueType(f.type) { fields[f.name] = f }
    if block.mode == .seed {
        let name = fields["name"]
        if name == nil || name!.type != "Text" || name!.arity != .one {
            report("seed-needs-name", block.at, "A `seed` model needs a `name Text` field, so people can rename its rows")
        }
    }
    var names = Set<String>()
    var texts: [String: String] = [:]
    for row in block.rows where !hasAttr(row.attrs, "stored") { texts[row.name] = row.name }
    for row in block.rows {
        let stored = row.attrs.filter { $0.name == "stored" }
        if stored.count > 1 { report("duplicate-attribute", stored[1].at, "The stored text of `\(row.name)` is set twice") }
        if case .string(let text, _)? = stored.first?.args.first {
            if let other = texts[text] { report("duplicate-stored", stored[0].at, "`\(row.name)` and `\(other)` would both be stored as \(jsonString(text))") }
            else { texts[text] = row.name }
        }
        if names.contains(row.name) { report("duplicate-row", row.at, "Row \"\(row.name)\" appears twice") }
        names.insert(row.name)
        for attr in row.attrs {
            var oneString: String?
            if attr.args.count == 1, case .string(let v, _) = attr.args[0] { oneString = v }
            guard let layer = valueAttributes[attr.name] else {
                report("unknown-attribute", attr.at, "Unknown value attribute `\(attr.sigil.rawValue)\(attr.name)`")
                continue
            }
            if layer != attr.sigil {
                report("attribute-layer", attr.at, "`\(attr.name)` is \(layerName(layer)): write `\(layer.rawValue)\(attr.name)`")
            } else if block.mode == .seed {
                report("misplaced-attribute", attr.at, "A `seed` row's \(attr.name == "color" ? "color is data; give it a value for the `~color` field" : "stored text is its id")")
            } else if attr.name == "stored" && (oneString ?? "").isEmpty {
                report("attribute-arguments", attr.at, "`@stored` gives the text a store holds: `@stored(\"pt\")`")
            } else if attr.name == "color" && !(oneString.map(isColor) ?? false) {
                report("bad-color", attr.at, "A value's color is `~color(\"#rrggbb\")`")
            }
        }
        var given = Set<String>()
        for entry in row.values {
            guard let field = fields[entry.key] else {
                report("unknown-field", entry.at, "`\(model.name)` has no value field `\(entry.key)`")
                continue
            }
            if given.contains(entry.key) { report("duplicate-value", entry.at, "`\(entry.key)` is given twice") }
            given.insert(entry.key)
            checkValue(entry, field, report)
        }
        for field in fields.values where field.arity == .one && !given.contains(field.name) {
            report("missing-value", row.at, "Row \"\(row.name)\" needs a value for `\(field.name)`")
        }
    }
}

private func checkValue(_ entry: SchemaObjectEntry, _ field: SchemaFieldDecl, _ report: Report) {
    func fits(_ value: SchemaExpr) -> Bool {
        switch (field.type, value) {
        case ("Text", .string), ("Markdown", .string): return true
        case ("Number", .number): return true
        case ("Int", .number(let n, _)): return n == n.rounded() && abs(n) <= 9_007_199_254_740_991
        case ("Bool", .ident(let name, _, _)): return name == "true" || name == "false"
        case ("Date", .string(let s, _)): return parsesAsDate(s)
        default: return false
        }
    }
    let value = entry.value
    let ok: Bool
    if field.arity == .many {
        if case .list(let items, _) = value { ok = items.allSatisfy(fits) } else { ok = false }
    } else {
        ok = fits(value)
    }
    if !ok { report("bad-value", value.at, "`\(field.name)` holds \(field.type)\(arityText(field.arity))") }
    if hasAttr(field.attrs, "color", .presentation), case .string(let s, _) = value, !isColor(s) {
        report("bad-color", value.at, "A color is \"#rrggbb\"")
    }
}

/// Merges each `re Name { ... }` into the model or enum it names: a mention adds
/// its attributes to that field, end or value, and a model attribute joins the
/// model's own. Nothing in a `re` block declares.
private func mergeRe(_ file: inout SchemaFile, _ models: inout OrderedMap<SchemaModelDecl>, _ report: Report) -> [SchemaMember] {
    // The built-in Person model has no declaration; its `re` blocks gather here.
    var person: [SchemaMember] = []
    for case .re(let decl) in file.declarations {
        if models[decl.name] == nil, decl.name == "Person" {
            for member in decl.members {
                if case .modelAttribute = member {
                    person.append(member)
                    continue
                }
                guard case .mention(let mention) = member else { continue }
                if annotateOutsideEnd(&file, &models, model: "Person", field: mention.name, attrs: mention.attrs) { continue }
                report("unknown-field", mention.at, "`Person` has no field or value `\(mention.name)`")
            }
            continue
        }
        guard var model = models[decl.name] else {
            report("unknown-model", decl.at, "No model or enum `\(decl.name)` to annotate")
            continue
        }
        for member in decl.members {
            if case .modelAttribute = member {
                model.members.append(member)
                continue
            }
            guard case .mention(let mention) = member else { continue }
            if let own = mention.own {
                // `editors.since`: a field of the connection this table declares.
                var found = false
                for (i, d) in file.declarations.enumerated() {
                    guard case .connection(var c) = d, case .end(let near)? = c.members.first, near.model == decl.name, near.field == mention.name,
                          let f = c.fields.firstIndex(where: { $0.name == own }) else { continue }
                    c.fields[f].attrs += mention.attrs
                    file.declarations[i] = .connection(c)
                    found = true
                    break
                }
                if !found { report("unknown-field", mention.at, "`\(decl.name).\(mention.name)` declares no connection with a field `\(own)`") }
                continue
            }
            // The value, then the field or end, then a connection end declared outside the model.
            if let m = model.members.firstIndex(where: { if case .rows(let r) = $0 { r.mode == .fixed } else { false } }),
               case .rows(var block) = model.members[m], let r = block.rows.firstIndex(where: { $0.name == mention.name }) {
                // `Public as "public"` is the value's stored text.
                block.rows[r].attrs += mention.attrs.map { attr in
                    var attr = attr
                    if attr.name == "column" { attr.name = "stored" }
                    return attr
                }
                model.members[m] = .rows(block)
                continue
            }
            if let m = model.members.firstIndex(where: {
                switch $0 {
                case .field(let f): f.name == mention.name
                case .end(let e): e.field == mention.name
                default: false
                }
            }) {
                switch model.members[m] {
                case .field(var f):
                    f.attrs += mention.attrs
                    model.members[m] = .field(f)
                case .end(var e):
                    e.attrs += mention.attrs
                    model.members[m] = .end(e)
                default: break
                }
                continue
            }
            if annotateOutsideEnd(&file, &models, model: model.name, field: mention.name, attrs: mention.attrs) { continue }
            report("unknown-field", mention.at, "`\(decl.name)` has no field or value `\(mention.name)`")
        }
        models[decl.name] = model
    }
    return person
}

/// The join tables and array columns that `re` blocks name for n:m connections.
private func applyJoinNames(_ file: SchemaFile, _ connections: inout [SchemaResolvedConnection], _ report: Report) {
    for case .re(let decl) in file.declarations {
        for case .mention(let mention) in decl.members where mention.join != nil || mention.array != nil {
            let i = connections.firstIndex { $0.a.model == decl.name && $0.a.field == mention.name }
            var holder: String?
            if let i, case .array(let on, _) = connections[i].storage { holder = on }
            if let array = mention.array {
                guard let i, holder == connections[i].a.model else {
                    report("invalid-array", mention.at, "`as array` goes on the declaring end of a many-to-many connection, on a table with rows")
                    continue
                }
                let c = connections[i]
                if c.join != nil || c.array != nil {
                    report("duplicate-attribute", mention.at, "How `\(decl.name).\(mention.name)` is stored is set twice")
                } else if !c.fields.isEmpty {
                    report("invalid-array", mention.at, "A connection with fields of its own can't be stored `as array`")
                } else if c.b.ordered {
                    report("invalid-array", mention.at, "An array on `\(decl.name)` can't hold the order of `\(c.b.model).\(c.b.field)`")
                } else {
                    connections[i].array = array
                }
                continue
            }
            guard let named = mention.join else { continue }
            guard let i, holder != nil, connections[i].join == nil, connections[i].array == nil, !named.table.isEmpty else {
                report("invalid-join", mention.at, "Name a join table once on the declaring end of a many-to-many connection")
                continue
            }
            let c = connections[i]
            var join = SchemaJoinNames(table: named.table)
            for entry in named.columns {
                // List.games names the Game key, while the inverse names the List key.
                let key: WritableKeyPath<SchemaJoinNames, String?>? =
                    entry.field == c.a.field ? \.second : entry.field == c.b.field ? \.first : entry.field == "position" && c.a.ordered ? \.position : nil
                if let key, join[keyPath: key] == nil, !entry.column.isEmpty {
                    join[keyPath: key] = entry.column
                } else {
                    report("invalid-join-column", mention.at, "Invalid or repeated join mapping for \(entry.field)")
                }
            }
            connections[i].join = join
        }
    }
}

/// Adds attributes to the end `model.field` declared by an unnamed connection or another model.
private func annotateOutsideEnd(_ file: inout SchemaFile, _ models: inout OrderedMap<SchemaModelDecl>, model: String, field: String, attrs: [SchemaAttribute]) -> Bool {
    func annotate(_ members: inout [SchemaMember]) -> Bool {
        for (i, member) in members.enumerated() {
            if case .end(var e) = member, e.model == model, e.field == field {
                e.attrs += attrs
                members[i] = .end(e)
                return true
            }
        }
        return false
    }
    for (i, decl) in file.declarations.enumerated() {
        if case .connection(var c) = decl, annotate(&c.members) {
            file.declarations[i] = .connection(c)
            return true
        }
    }
    for name in models.keys where name != model {
        var other = models[name]!
        if annotate(&other.members) {
            models[name] = other
            return true
        }
    }
    return false
}
