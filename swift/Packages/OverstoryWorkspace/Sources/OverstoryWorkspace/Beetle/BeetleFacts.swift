import Foundation

// Facts as an action or a mutation's line says them, and the older spellings of an element's
// attributes, which are read as what they are now: a port of `packages/beetle/src/facts.ts`, with
// the parts of `check.ts` that say what an action does and what a control shows.

/// Words of the language that may still change, each written only here.
enum BeetleWord {
    /// The attribute that holds what an element does, and the start of the name of the unnamed
    /// mutation a fact there is (`do:12:9`).
    static let does = "do"
    /// What goes before a path for its value from before.
    static let before = "^"
    /// The blank a control's reader fills in.
    static let blank = "_"
}

/// The element types every client draws. Any other type is a view, whose attributes are its own.
private let elementTypes: Set<String> = [
    "Text", "Markdown", "Link", "Image", "Button", "TextField", "Toggle", "Picker", "Form", "Menu",
    "Section", "Card", "Row", "List", "Column", "Rows", "Bullet", "People", "Count", "Date",
]
private let controlTypes: Set<String> = ["TextField", "Toggle", "Picker"]

/// The line of a mutation that makes a fact so, or not so.
enum BeetleLine: Sendable {
    /// `row.field = value`.
    case set(BeetleExpr, BeetleExpr)
    /// `member in row.field with name: value`, and `= when`.
    case pair(BeetleExpr, of: BeetleExpr, [BeetleArgument], when: BeetleExpr?)
    /// `Table(field: value)`, and `= when`.
    case row(String, [BeetleArgument], when: BeetleExpr?)
    /// `not row`.
    case gone

    /// Nil when `fact` isn't one a line can say.
    init?(_ fact: BeetleExpr, negated: Bool, when: BeetleExpr? = nil) {
        switch fact {
        case .field:
            guard let when, !negated else { return nil }
            self = .set(fact, when)
        case .name:
            guard negated, when == nil else { return nil }
            self = .gone
        case .binary(.in, let member, let target), .binary(.notIn, let member, let target):
            guard case .field = target else { return nil }
            self = .pair(member, of: target, [], when: when)
        case .asked(.member(let member, let target, let fields), _): self = .pair(member, of: target, fields, when: when)
        case .asked(.row(let table, let arguments), _), .call(let table, let arguments): self = .row(table, arguments, when: when)
        default: return nil
        }
    }

    /// The fact it sets to `parameter` alone, if it does.
    fileprivate func fact(setTo parameter: String) -> BeetleExpr? {
        func gives(_ value: BeetleExpr?) -> Bool { if case .name(parameter)? = value { true } else { false } }
        switch self {
        case .set(let target, let value) where gives(value): return target
        case .pair(let member, let target, let fields, let when) where gives(when) && fields.isEmpty: return .binary(.in, member, target)
        case .row(let table, let arguments, let when) where gives(when): return .asking(.row(table, arguments))
        default: return nil
        }
    }
}

/// A fact asked as a condition, as it was written.
enum BeetleFact: Sendable {
    /// `Table(field: value)`.
    case row(String, [BeetleArgument])
    /// `member in row.field with name: value`.
    case member(BeetleExpr, of: BeetleExpr, [BeetleArgument])
}

/// What an action does, when it isn't a plain expression.
enum BeetlePlan: Sendable {
    /// Sets state, to what the reader gives when there is no value.
    case state(String, BeetleExpr?)
    /// Calls a mutation, whose parameter `fills` the reader gives.
    case call(fills: String)
    /// Runs its one line as an unnamed mutation, whose parameters are the names it uses.
    case line(fills: Bool)
}

extension BeetleExpr {
    var isBlank: Bool { if case .name(BeetleWord.blank) = self { true } else { false } }
    var holdsBlank: Bool { names.contains(BeetleWord.blank) }

    /// The names in it.
    var names: Set<String> {
        var names = Set<String>()
        collectNames(&names)
        return names
    }

    /// A fact as the `exists(…)` over the rows it is about, which a condition asks.
    static func asking(_ fact: BeetleFact) -> BeetleExpr {
        // No name in a file starts with #.
        let row = BeetleExpr.name("#it"), pair = BeetleExpr.name("#pair")
        func given(_ object: BeetleExpr, _ fields: [BeetleArgument]) -> [BeetleExpr] {
            fields.map { .binary(.equal, .field(object, $0.name ?? ""), $0.value) }
        }
        let rows: BeetleExpr = switch fact {
        case .row(let table, let fields): .comprehension(BeetleBinding(name: "#it", source: .name(table)), given(row, fields))
        case .member(let member, let target, let fields):
            .comprehension(BeetleBinding(name: "#it", pair: "#pair", source: target), [.binary(.equal, row, member)] + given(pair, fields))
        }
        return .asked(fact, .call("exists", [BeetleArgument(value: rows)]))
    }

    /// This with each part `put` gives something for replaced by it. Elements stay as they are.
    func replacing(_ put: (BeetleExpr) -> BeetleExpr?) -> BeetleExpr {
        if let found = put(self) { return found }
        func all(_ arguments: [BeetleArgument]) -> [BeetleArgument] { arguments.map { BeetleArgument(name: $0.name, value: $0.value.replacing(put)) } }
        func all(_ parts: [BeetleText]) -> [BeetleText] {
            parts.map { if case .expr(let expr) = $0 { .expr(expr.replacing(put)) } else { $0 } }
        }
        return switch self {
        case .name, .literal, .duration, .element: self
        case .template(let parts): .template(all(parts))
        case .list(let items): .list(items.map { $0.replacing(put) })
        case .record(let entries): .record(entries.map { ($0.name, $0.value.replacing(put)) })
        case .field(let object, let name): .field(object.replacing(put), name)
        case .call(let callee, let arguments): .call(callee, all(arguments))
        case .not(let operand): .not(operand.replacing(put))
        case .negative(let operand): .negative(operand.replacing(put))
        case .before(let operand): .before(operand.replacing(put))
        case .binary(let found, let left, let right): .binary(found, left.replacing(put), right.replacing(put))
        case .choice(let test, let then, let otherwise): .choice(test.replacing(put), then: then.replacing(put), otherwise: otherwise.replacing(put))
        case .asked(.row(let table, let arguments), _): .asking(.row(table, all(arguments)))
        case .asked(.member(let member, let target, let fields), _): .asking(.member(member.replacing(put), of: target.replacing(put), all(fields)))
        case .comprehension(let binding, let conditions):
            .comprehension(BeetleBinding(name: binding.name, pair: binding.pair, source: binding.source.replacing(put)), conditions.map { $0.replacing(put) })
        }
    }

    /// An action as it is written now: `set(x, v)` is `x = v`, and what reads `x` in `v` reads it from before.
    var actionNow: BeetleExpr {
        guard case .call("set", let arguments) = self, arguments.count == 2, arguments.allSatisfy({ $0.name == nil }),
              case .name(let name) = arguments[0].value else { return self }
        return .binary(.equal, .name(name), arguments[1].value.replacing { part in
            switch part {
            case .before: part
            case .name(name): .before(part)
            default: nil
            }
        })
    }

    /// What this does as an action; nil when it is a plain expression, such as a call with every
    /// argument given or a link. `isControl` says whether a reader's change runs it.
    func plan(isControl: Bool, mutations: [String: (mutation: BeetleMutation, from: String)]) -> BeetlePlan? {
        switch self {
        case .binary(.equal, .name(let name), let value): return .state(name, value.isBlank ? nil : value)
        case .binary(.equal, let fact, let value): return BeetleLine(fact, negated: false, when: value).map { _ in .line(fills: holdsBlank) }
        case .not(let fact): return BeetleLine(fact, negated: true).map { _ in .line(fills: holdsBlank) }
        case .call(let callee, let arguments):
            guard isControl, let index = arguments.firstIndex(where: \.value.holdsBlank) else { return nil }
            if !arguments[index].value.isBlank { return .line(fills: true) }
            let parameters = mutations[callee]?.mutation.parameters ?? []
            return (arguments[index].name ?? (parameters.indices.contains(index) ? parameters[index].name : nil)).map { .call(fills: $0) }
        default: return BeetleLine(self, negated: false).map { _ in .line(fills: holdsBlank) }
        }
    }
}

extension BeetleWord {
    /// Starts the name of what moving a line does.
    static let move = "move"
}

extension BeetleElement {
    /// This `List` with what moving each of its lines to another `Section` does: it makes each of the
    /// line's conditions that names the section's row so for the other section's.
    var withMoves: BeetleElement {
        var list = self
        for (index, child) in children.enumerated() {
            guard case .element(var section) = child, section.type == "Section", let bindings = section.attributes.bindings, bindings.count == 1, bindings[0].pair == nil else { continue }
            let name = bindings[0].name
            for (place, child) in section.children.enumerated() {
                guard case .element(var line) = child, line.type == "Row", let at = line.at, let rows = line.attributes.bindings,
                      !rows.contains(where: { $0.names.contains(name) || $0.source.names.contains(name) }),
                      let moves = (line.attributes.conditions("where") ?? []).moves(from: name) else { continue }
                line.moves = moves
                section.takes.append(at)
                section.children[place] = .element(line)
            }
            list.children[index] = .element(section)
        }
        return list
    }

    /// An element a reader changes, `Text` being one when it has an action or a form's `name`, and `Bullet` when it has an action.
    var isControl: Bool { controlTypes.contains(type) || (type == "Bullet" && self[BeetleWord.does] != nil) || (type == "Text" && (self[BeetleWord.does] != nil || self["name"] != nil)) }

    /// What a control shows, when no `value` says: what would make its fact so now.
    func shown(in program: BeetleProgram) -> BeetleExpr? {
        guard isControl, self["name"] == nil, let does = attributes.expr(BeetleWord.does) else { return nil }
        if case .binary(.equal, let fact, let value) = does { return value.isBlank && !fact.holdsBlank ? fact : nil }
        guard self["value"] == nil, case .call(let callee, let arguments) = does, let mutation = program.mutations[callee]?.mutation,
              let index = arguments.firstIndex(where: \.value.holdsBlank),
              let parameter = arguments[index].name ?? (mutation.parameters.indices.contains(index) ? mutation.parameters[index].name : nil) else { return nil }
        return mutation.fact(setBy: parameter, given: arguments) { program.models[$0] != nil }
    }
}

extension BeetleMutation {
    /// What makes the one line that sets a fact to `parameter` alone so now, in the call's own
    /// terms. Nil when no line does, or several, or it uses a name the call can't give.
    fileprivate func fact(setBy parameter: String, given: [BeetleArgument], isTable: (String) -> Bool) -> BeetleExpr? {
        let facts = lines.compactMap { $0.fact(setTo: parameter) }
        guard facts.count == 1, !facts[0].hasCall else { return nil }
        var arguments: [String: BeetleExpr] = [:]
        for (index, own) in parameters.enumerated() {
            let inPlace = given.indices.contains(index) && given[index].name == nil ? given[index] : nil
            arguments[own.name] = (given.first { $0.name == own.name } ?? inPlace)?.value ?? .literal(.null)
        }
        let isKnown = facts[0].names.allSatisfy { $0.hasPrefix("#") || ($0 != parameter && (arguments[$0] != nil || $0 == "me" || isTable($0))) }
        guard isKnown else { return nil }
        return facts[0].replacing { if case .name(let name) = $0 { arguments[name] } else { nil } }
    }
}

private extension [BeetleExpr] {
    /// What makes each of these conditions that names `section` so for `_` instead. Nil when one of
    /// them isn't a fact a line can make so, or none names it.
    func moves(from section: String) -> [BeetleExpr]? {
        func parts(_ condition: BeetleExpr) -> [BeetleExpr] {
            if case .binary(.and, let left, let right) = condition { parts(left) + parts(right) } else { [condition] }
        }
        func filled(_ expr: BeetleExpr) -> BeetleExpr { expr.replacing { if case .name(section) = $0 { .name(BeetleWord.blank) } else { nil } } }
        func isField(_ expr: BeetleExpr) -> Bool { if case .field = expr { true } else { false } }
        var moves: [BeetleExpr] = []
        for condition in flatMap(parts) where condition.names.contains(section) {
            switch condition {
            case .binary(.equal, let left, let right):
                let (target, value) = isField(left) && !left.names.contains(section) ? (left, right) : (right, left)
                guard isField(target), !target.names.contains(section) else { return nil }
                moves.append(.binary(.equal, target, filled(value)))
            case .binary(.in, _, let target) where isField(target): moves += [.not(condition), filled(condition)]
            default: return nil
            }
        }
        return moves.isEmpty ? nil : moves
    }
}

private extension BeetleExpr {
    /// A call other than a fact's own is somewhere in it.
    var hasCall: Bool {
        var found = false
        _ = replacing { part in
            if case .call = part { found = true }
            return nil
        }
        return found
    }
}

/// An element's attributes as they are written now. `fallback` is `else` and `action` is `do`; a
/// control's `value` with no action sets the state it shows; and one whose action leaves out the
/// field it shows gives that field the blank.
func beetleAttributesNow(_ type: String, _ attributes: [BeetleAttribute]) -> [BeetleAttribute] {
    var now = attributes
    for index in now.indices where now[index].name == "fallback" { now[index].name = "else" }
    guard elementTypes.contains(type) else { return now }
    let isEditable = type == "Text" && now.contains { $0.name == "editable" }
    if isEditable { now.removeAll { $0.name == "editable" } }
    for index in now.indices {
        if now[index].name == "action" { now[index].name = BeetleWord.does }
        if [BeetleWord.does, "then"].contains(now[index].name), case .expr(let expr) = now[index].value { now[index].value = .expr(expr.actionNow) }
    }
    guard controlTypes.contains(type) || isEditable, !now.contains(where: { $0.name == "name" }),
          let value = now.firstIndex(where: { $0.name == "value" }), case .expr(let shown) = now[value].value else { return now }
    let blank = BeetleExpr.name(BeetleWord.blank)
    guard let action = now.firstIndex(where: { $0.name == BeetleWord.does }) else {
        guard case .name = shown else { return now }
        now[value].name = BeetleWord.does
        now[value].value = .expr(.binary(.equal, shown, blank))
        return now
    }
    guard case .expr(let does) = now[action].value, case .call(let callee, let arguments) = does, case .field(_, let field) = shown, !does.holdsBlank else { return now }
    now[action].value = .expr(.call(callee, arguments + [BeetleArgument(name: field, value: blank)]))
    return now
}
