// A `let` is only a name: using one means the same as writing out what it stands for (Beetle,
// "Names for rows and conditions"). So the rows a `let` names are written out where they are used,
// as is every `let` of a view's own, and the evaluator knows nothing of them. A `let` at the top of
// a file that names a condition or another value stays, and is called. A port of
// `packages/beetle/src/lets.ts`.

private let aggregates: Set<String> = ["count", "exists", "sum", "min", "max"]

typealias BeetleRules = [String: (rules: [BeetleRule], from: String)]

struct BeetleLets {
    /// What a name in a view stands for; `bound` is a parameter, state, or a row's name.
    private enum Named {
        case bound
        case rows(BeetleRows)
        case value(BeetleExpr)
    }
    private typealias Scope = [String: Named]

    private let path: String
    /// What the file calls its own and others' rules, with those added that written-out rows call.
    private(set) var rules: BeetleRules
    /// What each used file's own rules are, by the file.
    private let owners: [String: BeetleRules]
    private var calling: [String] = []

    init(path: String, rules: BeetleRules, owners: [String: BeetleRules]) {
        self.path = path
        self.rules = rules
        self.owners = owners
    }

    private func failure(_ message: String) -> BeetleFailure { BeetleFailure(.broken, message, path: path) }

    // MARK: - Declarations

    mutating func written(_ view: BeetleView) throws -> BeetleView {
        var view = view
        var scope = Scope(view.parameters.map { ($0.name, .bound) }) { first, _ in first }
        if var rows = view.rows {
            scope[rows.name] = .bound
            rows.conditions = try rows.conditions.map { try expr($0, scope) }
            view.rows = rows
        }
        func lets(at place: Int, _ writer: inout BeetleLets) throws {
            for named in view.lets where named.place == place {
                scope[named.name] = if let rows = named.rows { .rows(try writer.rows(rows, scope)) }
                    else { .value(joined(try named.conditions.map { try writer.expr($0, scope) })) }
            }
        }
        for index in view.state.indices {
            try lets(at: index, &self)
            view.state[index].value = try expr(view.state[index].value, scope)
            scope[view.state[index].name] = .bound
        }
        try lets(at: view.state.count, &self)
        view.lets = []
        if let body = view.body { view.body = try element(body, scope) }
        if let data = view.data { view.data = try record(data, scope) }
        return view
    }

    mutating func written(_ element: BeetleElement) throws -> BeetleElement { try self.element(element, [:]) }

    mutating func written(_ rule: BeetleRule) throws -> BeetleRule {
        var rule = rule
        let scope = Scope(rule.parameters.map { ($0.name, .bound) }) { first, _ in first }
        rule.conditions = try rule.conditions.map { try expr($0, scope) }
        if let rows = rule.rows { rule.rows = try self.rows(rows, scope) }
        return rule
    }

    // MARK: - Rows

    private typealias Found = (bindings: [BeetleBinding], conditions: [BeetleExpr], order: [BeetleOrder], limit: BeetleExpr?, scope: Scope)

    private mutating func rows(_ rows: BeetleRows, _ scope: Scope) throws -> BeetleRows {
        let found = try bindings([rows.binding], rows.conditions, scope)
        let order = try rows.order.map { BeetleOrder(value: try expr($0.value, found.scope), descending: $0.descending) }
        let limit = try rows.limit.map { try expr($0, scope) }
        let cut = try cut(found, order, limit, isNarrowed: !rows.conditions.isEmpty)
        return BeetleRows(binding: found.bindings[0], conditions: found.conditions, order: cut.order, limit: cut.limit)
    }

    /// The order and limit of rows that were named, and then given their own.
    private func cut(_ found: Found, _ order: [BeetleOrder], _ limit: BeetleExpr?, isNarrowed: Bool) throws -> (order: [BeetleOrder], limit: BeetleExpr?) {
        if found.limit != nil, isNarrowed || !order.isEmpty || limit != nil {
            throw failure("These rows are already cut to a limit, so they can't be narrowed, ordered or cut again")
        }
        return (order.isEmpty ? found.order : order, limit ?? found.limit)
    }

    /// The rows `expr` names, if it is a `let`'s.
    private mutating func named(_ expr: BeetleExpr, _ scope: Scope) throws -> BeetleRows? {
        let (name, arguments): (String, [BeetleArgument])
        switch expr {
        case .name(let found): (name, arguments) = (found, [])
        case .call(let found, let given): (name, arguments) = (found, given)
        default: return nil
        }
        if let own = scope[name] {
            if case .rows(let rows) = own, case .name = expr { return rows }
            return nil
        }
        guard let entry = rules[name], let rule = entry.rules.first(where: { $0.rows != nil }), var rows = rule.rows else { return nil }
        guard rule.parameters.count == arguments.count, arguments.allSatisfy({ $0.name == nil }) else {
            throw failure("\(name) takes \(rule.parameters.count) arguments, without names")
        }
        if entry.from != path {
            // What it calls is the other file's, which this one may know by another name.
            rows = rows.mapped { renamed($0, from: entry.from) }
        } else if calling.contains(name) { throw failure("\(name) refers to itself") } else {
            calling.append(name)
            defer { calling.removeLast() }
            rows = try self.rows(rows, Scope(rule.parameters.map { ($0.name, .bound) }) { first, _ in first })
        }
        let given = try zip(rule.parameters, arguments).map { ($0.name, try self.expr($1.value, scope)) }
        let values = Dictionary(given) { first, _ in first }
        return rows.mapped { $0.substituting(values) }
    }

    /// `expr` of the file `from`, with the rules it calls under the names this file has for them.
    private mutating func renamed(_ expr: BeetleExpr, from: String) -> BeetleExpr {
        for case let name in expr.callees where !aggregates.contains(name) {
            guard let entry = owners[from]?[name], rules[name]?.from != entry.from || rules[name]?.rules.first?.name != entry.rules.first?.name else { continue }
            rules["\(from)#\(name)"] = entry
        }
        let known = rules
        func rename(_ part: BeetleExpr) -> BeetleExpr? {
            guard case .call(let callee, let arguments) = part, known["\(from)#\(callee)"] != nil else { return nil }
            return .call("\(from)#\(callee)", arguments.map { BeetleArgument(name: $0.name, value: $0.value.replacing(rename)) })
        }
        return expr.replacing(rename)
    }

    /// `rows` with the row called `binding`'s name instead of their own.
    private func rows(_ rows: BeetleRows, as binding: BeetleBinding, _ scope: Scope) throws -> BeetleRows {
        if binding.pair != nil { throw failure("A second name goes with a connection, and these rows are named by a let") }
        let pair = rows.binding.pair.map { "#\($0)" }
        var fresh: [String: BeetleExpr] = [rows.binding.name: .name(binding.name)]
        if let own = rows.binding.pair, let pair { fresh[own] = .name(pair) }
        let taken = Set(scope.keys)
        return BeetleRows(binding: BeetleBinding(name: binding.name, pair: pair, source: rows.binding.source),
                          conditions: rows.conditions.map { $0.substituting(fresh, taken: taken) },
                          order: rows.order.map { BeetleOrder(value: $0.value.substituting(fresh, taken: taken), descending: $0.descending) }, limit: rows.limit)
    }

    private mutating func bindings(_ list: [BeetleBinding], _ conditions: [BeetleExpr], _ outer: Scope) throws -> Found {
        var found: Found = ([], [], [], nil, outer)
        for (index, binding) in list.enumerated() {
            if let named = try named(binding.source, found.scope) {
                let rows = try rows(named, as: binding, found.scope)
                found.bindings.append(rows.binding)
                found.conditions += rows.conditions
                if index == 0 { found.order = rows.order }
                if rows.limit != nil, list.count > 1 { throw failure("These rows are cut to a limit, so they can't be joined with others") }
                found.limit = found.limit ?? rows.limit
            } else { found.bindings.append(BeetleBinding(name: binding.name, pair: binding.pair, source: try expr(binding.source, found.scope))) }
            for name in binding.names { found.scope[name] = .bound }
        }
        found.conditions += try conditions.map { try expr($0, found.scope) }
        return found
    }

    // MARK: - Expressions

    private func onlyRows(_ name: String) -> BeetleFailure {
        failure("\(name) names rows: range over them, each g in \(name), count them, count(\(name)), ask whether one is there, g in \(name), or follow a path, each x in \(name).field")
    }

    /// Named rows as the argument of `count(…)` and the like.
    private func asked(_ named: BeetleRows, _ scope: Scope, where more: [BeetleExpr] = []) throws -> BeetleExpr {
        if named.limit != nil { throw failure("These rows are cut to a limit, and can only be drawn") }
        let rows = try rows(named, as: BeetleBinding(name: "#it", source: .literal(.null)), scope)
        return .comprehension(rows.binding, rows.conditions + more)
    }

    private mutating func expr(_ expr: BeetleExpr, _ scope: Scope) throws -> BeetleExpr {
        func all(_ arguments: [BeetleArgument], _ writer: inout BeetleLets) throws -> [BeetleArgument] {
            try arguments.map { BeetleArgument(name: $0.name, value: try writer.expr($0.value, scope)) }
        }
        switch expr {
        case .literal, .duration: return expr
        case .name(let name):
            if let own = scope[name] {
                switch own {
                case .bound: return expr
                case .value(let value): return value.substituting([:], taken: Set(scope.keys))
                case .rows: throw onlyRows(name)
                }
            }
            guard let top = rules[name]?.rules.first(where: { $0.isLet && $0.parameters.isEmpty }) else { return expr }
            if top.rows != nil { throw onlyRows(name) }
            return .call(name, [])
        case .call(let callee, let arguments):
            if aggregates.contains(callee), let first = arguments.first, first.name == nil, let rows = try named(first.value, scope) {
                return .call(callee, [BeetleArgument(value: try asked(rows, scope))] + arguments.dropFirst())
            }
            if scope[callee] == nil, rules[callee]?.rules.contains(where: { $0.rows != nil }) == true { throw onlyRows(callee) }
            return .call(callee, try all(arguments, &self))
        case .asked(.row(let table, let arguments), _): return .asking(.row(table, try all(arguments, &self)))
        case .asked(.member(let member, let target, let fields), _):
            return .asking(.member(try self.expr(member, scope), of: try self.expr(target, scope), try all(fields, &self)))
        case .binary(let found, let left, let right):
            let member = try self.expr(left, scope)
            guard [.in, .notIn].contains(found), let rows = try named(right, scope) else { return .binary(found, member, try self.expr(right, scope)) }
            let exists = BeetleExpr.call("exists", [BeetleArgument(value: try asked(rows, scope, where: [.binary(.equal, .name("#it"), member)]))])
            return found == .notIn ? .not(exists) : exists
        case .comprehension(let binding, let conditions):
            let found = try bindings([binding], conditions, scope)
            if found.limit != nil { throw failure("These rows are cut to a limit, and can only be drawn") }
            return .comprehension(found.bindings[0], found.conditions)
        case .element(let element): return .element(try self.element(element, scope))
        case .template(let parts): return .template(try text(parts, scope))
        case .list(let items): return .list(try items.map { try self.expr($0, scope) })
        case .record(let entries): return .record(try entries.map { ($0.name, try self.expr($0.value, scope)) })
        case .field(let object, let name):
            // `found.owner`: what the rows a `let` names lead to.
            if let rows = try named(object, scope) { return .field(try asked(rows, scope), name) }
            return .field(try self.expr(object, scope), name)
        case .not(let operand): return .not(try self.expr(operand, scope))
        case .negative(let operand): return .negative(try self.expr(operand, scope))
        case .before(let operand): return .before(try self.expr(operand, scope))
        case .choice(let test, let then, let otherwise):
            return .choice(try self.expr(test, scope), then: try self.expr(then, scope), otherwise: try self.expr(otherwise, scope))
        }
    }

    private mutating func text(_ parts: [BeetleText], _ scope: Scope) throws -> [BeetleText] {
        try parts.map { if case .expr(let part) = $0 { .expr(try expr(part, scope)) } else { $0 } }
    }

    // MARK: - Views

    /// An element's or a list's attributes written out, and the scope of what is inside it.
    private mutating func attributes(_ attributes: [BeetleAttribute], _ scope: Scope) throws -> ([BeetleAttribute], Scope) {
        var written = attributes, inner = scope
        func set(_ name: String, _ value: BeetleAttribute.Value) {
            if let index = written.firstIndex(where: { $0.name == name }) { written[index].value = value } else { written.append(BeetleAttribute(name: name, value: value)) }
        }
        if let bindings = attributes.bindings {
            let conditions = attributes.conditions("where")
            let found = try self.bindings(bindings, conditions ?? [], scope)
            inner = found.scope
            let order = try attributes.order.map { BeetleOrder(value: try expr($0.value, inner), descending: $0.descending) }
            let limit = try attributes.expr("limit").map { try expr($0, scope) }
            let cut = try cut(found, order, limit, isNarrowed: conditions != nil)
            set("for", .bindings(found.bindings))
            if !found.conditions.isEmpty { set("where", .conditions(found.conditions)) }
            if !cut.order.isEmpty { set("orderBy", .order(cut.order)) }
            if let limit = cut.limit { set("limit", .expr(limit)) }
        }
        for index in written.indices {
            let name = written[index].name
            switch written[index].value {
            case .expr(.element(let other)): written[index].value = .expr(.element(try element(other, scope)))
            case .expr(let value) where name != "limit": written[index].value = .expr(try expr(value, inner))
            case .text(let parts): written[index].value = .text(try text(parts, inner))
            case .conditions(let list) where name == "if": written[index].value = .conditions(try list.map { try expr($0, inner) })
            default: break
            }
        }
        return (written, inner)
    }

    private mutating func element(_ element: BeetleElement, _ scope: Scope) throws -> BeetleElement {
        var element = element
        let (attributes, inner) = try attributes(element.attributes, scope)
        element.attributes = attributes
        element.children = try element.children.map { child in
            switch child {
            case .element(let inside): .element(try self.element(inside, inner))
            case .text(let parts): .text(try text(parts, inner))
            }
        }
        return element.type == "List" ? element.withMoves : element
    }

    private mutating func record(_ record: BeetleRecord, _ scope: Scope) throws -> BeetleRecord {
        var record = record
        record.entries = try record.entries.map { entry in
            switch entry {
            case .value(let key, let value): return .value(key, try expr(value, scope))
            case .path(let key, let path, let inside): return .path(key, try expr(path, scope), try self.record(inside, scope))
            case .field(let key, let inside): return .field(key, try inside.map { try self.record($0, scope) })
            case .matches(let key, let attributes, let inside):
                let (written, inner) = try self.attributes(attributes, scope)
                return .matches(key, written, try self.record(inside, inner))
            }
        }
        return record
    }
}

/// Conditions as one expression, joined by *and*.
func joined(_ conditions: [BeetleExpr]) -> BeetleExpr {
    conditions.dropFirst().reduce(conditions.first ?? .literal(.bool(true))) { .binary(.and, $0, $1) }
}

private extension BeetleRows {
    func mapped(_ map: (BeetleExpr) -> BeetleExpr) -> BeetleRows {
        BeetleRows(binding: BeetleBinding(name: binding.name, pair: binding.pair, source: map(binding.source)), conditions: conditions.map(map),
                   order: order.map { BeetleOrder(value: map($0.value), descending: $0.descending) }, limit: limit.map(map))
    }
}

private extension BeetleExpr {
    /// What it calls.
    var callees: Set<String> {
        var found = Set<String>()
        func visit(_ part: BeetleExpr) -> BeetleExpr? {
            guard case .call(let callee, let arguments) = part else { return nil }
            found.insert(callee)
            for argument in arguments { _ = argument.value.replacing(visit) }
            return part
        }
        _ = replacing(visit)
        return found
    }

    /// This with names replaced. A comprehension's own name that a replacement uses, or that is `taken`, is renamed.
    func substituting(_ given: [String: BeetleExpr], taken: Set<String> = []) -> BeetleExpr {
        let used = given.values.reduce(into: taken) { $0.formUnion($1.names) }
        func put(_ part: BeetleExpr, _ map: [String: BeetleExpr]) -> BeetleExpr? {
            switch part {
            case .name(let name): return map[name] ?? part
            case .comprehension(let binding, let conditions):
                var inner = map
                func own(_ name: String) -> String {
                    inner[name] = nil
                    guard used.contains(name) else { return name }
                    var fresh = name + "'"
                    while used.contains(fresh) { fresh += "'" }
                    inner[name] = .name(fresh)
                    return fresh
                }
                let source = binding.source.replacing { put($0, map) }
                let name = own(binding.name), pair = binding.pair.map(own)
                return .comprehension(BeetleBinding(name: name, pair: pair, source: source), conditions.map { condition in condition.replacing { put($0, inner) } })
            default: return nil
            }
        }
        return replacing { put($0, given) }
    }
}
