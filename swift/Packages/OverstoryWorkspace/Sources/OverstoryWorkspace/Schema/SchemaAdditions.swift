import Foundation

// Blocks that start with `...` (spec 2.1, "Adding to a table" and "Fields on Person"): a port of
// `joinedTables` and `ownPeople` in `packages/beetle/src/schema.ts`.

/// The file with each table and enum once. A block that starts with `...` adds to the one declared
/// elsewhere: new fields and values join it, and what the block says of fields and values already
/// there becomes a `re` block.
func joinedTables(_ file: SchemaFile) -> (file: SchemaFile, diagnostics: [SchemaDiagnostic]) {
    guard file.declarations.contains(where: { if case .model(let decl) = $0 { decl.adds } else { false } }) else { return (file, []) }
    var diagnostics: [SchemaDiagnostic] = []
    func report(_ at: SchemaPosition, _ message: String, _ code: String = "table-addition") {
        diagnostics.append(SchemaDiagnostic(code: code, message: message, line: at.line, column: at.column))
    }
    let people = ownPeople(file, report)
    var joined: [SchemaDeclaration] = people.map { [.model($0)] } ?? []
    var declared: [String: Int] = [:], again: [SchemaDeclaration] = []
    for case .model(let decl) in file.declarations where !decl.adds {
        if decl.name == schemaPeopleTable, people != nil {
            report(decl.at, "`\(schemaPeopleTable)` holds the fields this schema gives Person; name this table something else", "reserved-model")
        }
        if declared[decl.name] == nil { declared[decl.name] = joined.count }
        joined.append(.model(decl))
    }
    func note(_ name: String, _ members: [SchemaMember], _ at: SchemaPosition) {
        if !members.isEmpty { again.append(.re(SchemaReDecl(name: name, members: members, at: at))) }
    }
    var own = Set<String>()
    for case .field(let field) in people?.members ?? [] { own.insert(field.name) }
    // A block's connections follow it in the file, and go where it goes.
    var isDropped = false
    for declaration in file.declarations {
        guard case .model(let decl) = declaration else {
            if case .connection = declaration, isDropped { continue }
            joined.append(declaration)
            continue
        }
        isDropped = false
        guard decl.adds else { continue }
        if decl.name == "Person", decl.form == .model {
            // What it says of its own fields goes with them, and of fields other tables give it, with the built-in table.
            func mentions(_ isOwn: Bool) -> [SchemaMember] { decl.members.filter { if case .mention(let named) = $0 { own.contains(named.name) == isOwn } else { false } } }
            note(schemaPeopleTable, mentions(true), decl.at)
            note("Person", mentions(false) + (people == nil ? decl.members.filter { if case .modelAttribute = $0 { true } else { false } } : []), decl.at)
            continue
        }
        guard let index = declared[decl.name], case .model(var open) = joined[index] else {
            report(decl.at, "`...` adds to \(decl.name), which this schema doesn't declare")
            isDropped = true
            continue
        }
        guard open.form == decl.form else {
            report(decl.at, "\(decl.name) is \(open.form == .enum ? "an enum" : "a table"); write `\(open.form == .enum ? "enum" : "table") \(decl.name):` to add to it")
            isDropped = true
            continue
        }
        if let key = decl.key { report(key.at, "\(decl.name)'s key goes where the table is declared, not where it is added to") }
        if decl.main != nil || decl.isConnection { report(decl.at, "Write `table \(decl.name):` to add to it; what kind of table it is goes where it is declared") }
        var named: [SchemaMember] = []
        for member in decl.members {
            switch member {
            case .mention: named.append(member)
            case .rows(let block) where block.mode == .fixed:
                let index = open.members.firstIndex { if case .rows(let rows) = $0 { rows.mode == .fixed } else { false } }
                guard let index, case .rows(var values) = open.members[index] else { continue }
                let known = Set(values.rows.map(\.name))
                for value in block.rows {
                    guard known.contains(value.name) else { values.rows.append(value); continue }
                    if !value.values.isEmpty { report(value.at, "\(decl.name) already has \(value.name), with the fields it was declared with") }
                    named.append(.mention(SchemaMention(name: value.name, attrs: value.attrs, at: value.at)))
                }
                open.members[index] = .rows(values)
            default: open.members.append(member)
            }
        }
        joined[index] = .model(open)
        note(decl.name, named, decl.at)
    }
    return (SchemaFile(declarations: joined + again), diagnostics)
}

/// The table that holds the fields a schema's `table Person: ...` blocks add to people, if they add any.
private func ownPeople(_ file: SchemaFile, _ report: (SchemaPosition, String, String) -> Void) -> SchemaModelDecl? {
    var blocks: [SchemaModelDecl] = [], gained = Set<String>()
    for declaration in file.declarations {
        switch declaration {
        case .model(let decl) where decl.adds && decl.form == .model && decl.name == "Person": blocks.append(decl)
        case .connection(let connection):
            if case .end(let far)? = connection.members.last, far.model == "Person" { gained.insert(far.field) }
        default: break
        }
    }
    var members: [SchemaMember] = [], isNamed = false
    for block in blocks {
        if block.main != nil || block.isConnection || block.key != nil {
            report(block.at, "Person is a built-in table, kept by profile; a schema only adds fields to it", "reserved-model")
        }
        for member in block.members {
            switch member {
            case .modelAttribute(let attribute):
                // The first `as "members"` names the table.
                if attribute.name == "table", attribute.sigil == .storage {
                    if isNamed { continue }
                    isNamed = true
                }
                members.append(member)
            case .rows(let rows): report(rows.at, "People come from their profiles, so Person has no seed rows", "reserved-model")
            case .field(let field):
                members.append(member)
                if schemaProfileFields.contains(field.name) { report(field.at, "A person's \(field.name) comes from their profile", "reserved-field") }
                else if gained.contains(field.name) { report(field.at, "Person already has \(field.name), from another table's (inverse Person.\(field.name))", "duplicate-field") }
                else if field.arity == .one, !field.hasDefault {
                    report(field.at, "Everyone has \(field.name), so it needs a value to start with (= …) or a type that may be empty (\(field.type)?)", "person-field")
                }
            case .end, .mention: break
            }
        }
    }
    guard let first = blocks.first, members.contains(where: { if case .field = $0 { true } else { false } }) else { return nil }
    return SchemaModelDecl(form: .model, name: schemaPeopleTable, main: nil, key: nil, members: members, at: first.at, people: true)
}
