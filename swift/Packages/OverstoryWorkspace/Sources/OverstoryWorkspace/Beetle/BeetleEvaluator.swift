import Foundation

// A view over a collection's rows into its view tree, and a data view into its JSON: a port of
// `packages/beetle/src/eval.ts`, checked against the same cases
// (`docs/overstory-spec/conformance/beetle-eval.json`). Mutations run on the host; here one is
// an action a client sends.

/// Who is asking, and where: what `me`, `page` and `community` mean. A view has no clock.
public struct BeetleContext: Sendable, Equatable {
    /// The reader's profile id, or nil for an anonymous one.
    public var me: String?
    /// The page and the community, each nil when it isn't known. A view that reads one then can't be drawn.
    public var page: JSONValue?
    public var community: String?
    /// People's fields beyond their id (`name`, `portrait`…), by profile id.
    public var people: [String: [String: JSONValue]]

    public init(me: String?, page: JSONValue? = nil, community: String? = nil, people: [String: [String: JSONValue]] = [:]) {
        self.me = me
        self.page = page
        self.community = community
        self.people = people
    }
}

/// One `state` or `keep` value: which drawing of its view it belongs to, and its name there.
public struct BeetleStateKey: Hashable, Sendable {
    /// The drawing: each view around it from the outermost, by where it is drawn and its element's key.
    public var instance: String
    public var name: String
    public var isKept: Bool
    /// Whether it belongs to the page's own view, or to its panel or footer, and not to a view drawn in one.
    public var isPageOwn: Bool { instance.isEmpty || BeetleView.Part.allCases.contains { $0.element == instance } }

    public init(instance: String, name: String, isKept: Bool) {
        self.instance = instance
        self.name = name
        self.isKept = isKept
    }

    /// As an element's props carry it, in a control's `state` and a `set` action's `in`.
    var json: JSONValue { .object(["instance": .string(instance), "name": .string(name), "kept": .bool(isKept)]) }

    public init?(_ value: JSONValue?) {
        guard case .object(let fields)? = value, let instance = fields["instance"]?.stringValue, let name = fields["name"]?.stringValue else { return nil }
        self.init(instance: instance, name: name, isKept: fields["kept"] == .bool(true))
    }
}

/// A `state` of the view a page shows, as the page's address has it.
public struct BeetleAddressState: Sendable, Equatable {
    public var name: String
    /// Nil at its first value, which an address leaves out, and for a value no address can hold.
    public var written: String?

    public init(name: String, written: String?) {
        self.name = name
        self.written = written
    }
}

/// A drawn view, and what its state puts in the address of the page that shows it.
public struct BeetleDrawing: Sendable {
    public var nodes: [BeetleNode]
    public var state: [BeetleAddressState]
}

/// A drawn element, or text among an element's children.
public indirect enum BeetleNode: Sendable, Equatable {
    case text(String)
    case element(type: String, props: [String: JSONValue], children: [BeetleNode], key: String?)
}

private struct BeetleAction: Sendable {
    enum Kind: Sendable {
        /// Runs on the host; `from` is the file that declares the mutation.
        case mutation(from: String)
        case set(BeetleStateKey?)
    }

    var name: String
    var arguments: [(name: String, value: BeetleValue)]
    var kind: Kind
    /// The argument a control's reader gives.
    var fills: String?
}

private indirect enum BeetleValue: Sendable {
    case null, bool(Bool), number(Double), string(String)
    case row(BeetleRow), enumeration(BeetleEnumValue), action(BeetleAction)
    case list([BeetleValue])
    case record([(name: String, value: BeetleValue)])

    init(_ json: JSONValue?) {
        self = switch json {
        case nil, .null?: .null
        case .bool(let value)?: .bool(value)
        case .number(let value)?: .number(value)
        case .string(let value)?: .string(value)
        case .array(let items)?: .list(items.map(BeetleValue.init))
        case .object(let fields)?: .record(fields.sorted { compareText($0.key, $1.key) < 0 }.map { ($0.key, BeetleValue($0.value)) })
        }
    }

    var isNull: Bool { if case .null = self { true } else { false } }

    var isTrue: Bool {
        switch self {
        case .null, .bool(false), .number(0): false
        case .number(let n): !n.isNaN
        case .string(let text): !text.isEmpty
        case .list(let items): !items.isEmpty
        default: true
        }
    }

    /// The values a `for` or a comprehension ranges over.
    var members: [BeetleValue] {
        switch self {
        case .null: []
        case .list(let items): items
        default: [self]
        }
    }

    /// What tells two values apart: rows by table and key, enum values by name.
    var identity: String {
        switch self {
        case .null, .bool, .number, .string: json.jsonText
        case .row(let row): "row:\(row.model):\(row.keyText)"
        case .enumeration(let value): "enum:\(value.name)"
        case .action(let action): "action:\(action.name):\(BeetleValue.record(action.arguments).identity)"
        case .list(let items): "[\(items.map(\.identity).joined(separator: ","))]"
        case .record(let fields): JSONValue.object(Dictionary(fields.map { ($0.name, .string($0.value.identity)) }) { $1 }).jsonText
        }
    }

    /// The value as a data view returns it: a row as its key, an enum value as its name.
    var json: JSONValue {
        switch self {
        case .null: .null
        case .bool(let value): .bool(value)
        case .number(let value): .number(value)
        case .string(let value): .string(value)
        case .row(let row): row.keyValue
        case .enumeration(let value): .string(value.name)
        case .action(let action): action.json(\.json)
        case .list(let items): .array(items.map(\.json))
        case .record(let fields): .object(Dictionary(fields.map { ($0.name, $0.value.json) }) { $1 })
        }
    }

    /// The value as an element's property: a row as `{ row, key }`, an enum value with its fields.
    var prop: JSONValue {
        switch self {
        case .row(let row): .object(["row": .string(row.model), "key": row.keyValue])
        case .enumeration(let value): .object(["enum": .string(value.enumeration), "name": .string(value.name)].merging(value.values) { $1 })
        case .action(let action): action.json(\.prop)
        case .list(let items): .array(items.map(\.prop))
        case .record(let fields): .object(Dictionary(fields.map { ($0.name, $0.value.prop) }) { $1 })
        default: json
        }
    }

    /// A value that is itself drawn, as a dot, a portrait or a choice: a row comes with its name and color.
    var shown: JSONValue {
        switch self {
        case .list(let items): return .array(items.map(\.shown))
        case .row(let row):
            var fields: [String: JSONValue] = ["row": .string(row.model), "key": row.keyValue]
            for name in ["name", "color", "portrait"] { if let text = row.data[name]?.stringValue { fields[name] = .string(text) } }
            return .object(fields)
        default: return prop
        }
    }

    /// The address of a person's profile; null for a placeholder, who has none yet.
    static func profile(_ person: BeetleRow) -> BeetleValue {
        guard let id = person.data["id"]?.stringValue, id.hasPrefix("tr_") else { return .null }
        return .string("overstory://\(id)")
    }

    /// The value drawn in text.
    var text: String {
        switch self {
        case .null, .action: ""
        case .bool(let value): value ? "true" : "false"
        case .number(let value): jsNumber(value)
        case .string(let value): value
        case .row(let row): row.model == "Person" ? row.data["name"]?.stringValue ?? BeetleValue(row.keyValue).text : BeetleValue(row.keyValue).text
        case .enumeration(let value): value.name
        case .list(let items): items.map(\.text).joined(separator: ", ")
        case .record(let fields): "{\(fields.map { "\(jsonString($0.name)):\($0.value.json.jsonText)" }.joined(separator: ","))}"
        }
    }

    static func distinct(_ values: [BeetleValue]) -> [BeetleValue] {
        var seen = Set<String>()
        return values.filter { seen.insert($0.identity).inserted }
    }

    /// Nulls have no third truth value: `null == null` holds. Rows equal their keys, enum values their names.
    static func equal(_ a: BeetleValue, _ b: BeetleValue) -> Bool {
        switch (a, b) {
        case (.null, .null): true
        case (.null, _), (_, .null): false
        case (.row(let x), .row(let y)): x.model == y.model && x.keyText == y.keyText
        case (.row(let row), let other), (let other, .row(let row)): BeetleValue(row.keyValue).identity == other.identity
        case (.enumeration(let x), .enumeration(let y)): x.name == y.name
        case (.enumeration(let x), .string(let y)), (.string(let y), .enumeration(let x)): x.name == y
        case (.enumeration, _), (_, .enumeration): false
        case (.bool(let x), .bool(let y)): x == y
        case (.number(let x), .number(let y)): x == y
        // By their characters' codes, as the host compares them, not as Swift folds accents.
        case (.string(let x), .string(let y)): x.utf8.elementsEqual(y.utf8)
        // Many values are equal when they have the same members, whatever their order.
        case (.list(let x), .list(let y)): x.allSatisfy { contains(b, $0) } && y.allSatisfy { contains(a, $0) }
        case (.list, _), (_, .list), (.record, _), (_, .record), (.action, _), (_, .action): a.identity == b.identity
        default: false
        }
    }

    /// Less than, equal or more as a number below, at or above 0; nil when the two have no order.
    static func compare(_ a: BeetleValue, _ b: BeetleValue) -> Double? {
        func plain(_ value: BeetleValue) -> BeetleValue {
            switch value {
            case .enumeration(let value): .string(value.name)
            case .row(let row): .string(row.keyText)
            default: value
            }
        }
        switch (plain(a), plain(b)) {
        case (.number(let x), .number(let y)): return x - y
        case (.string(let x), .string(let y)):
            return x.utf16.lexicographicallyPrecedes(y.utf16) ? -1 : x.utf16.elementsEqual(y.utf16) ? 0 : 1
        case (.bool(let x), .bool(let y)): return (x ? 1 : 0) - (y ? 1 : 0)
        default: return nil
        }
    }

    /// For `orderBy`: nulls last, then by value.
    static func order(_ a: BeetleValue, _ b: BeetleValue) -> Double {
        if a.isNull || b.isNull { return a.isNull && b.isNull ? 0 : a.isNull ? 1 : -1 }
        func first(_ value: BeetleValue) -> BeetleValue { if case .list(let items) = value { items.first ?? .null } else { value } }
        return compare(first(a), first(b)) ?? 0
    }

    static func contains(_ set: BeetleValue, _ x: BeetleValue) -> Bool {
        switch (set, x) {
        case (.null, _): false
        case (.list(let items), _): items.contains { equal($0, x) }
        case (.string(let text), .string(let part)): part.isEmpty || text.range(of: part, options: .literal) != nil
        default: equal(set, x)
        }
    }
}

extension BeetleAction {
    func json(_ value: (BeetleValue) -> JSONValue) -> JSONValue {
        switch kind {
        case .set(let state):
            var fields: [String: JSONValue] = ["set": .string(name), "value": arguments.first.map { value($0.value) } ?? .null]
            if let state { fields["in"] = state.json }
            return .object(fields)
        case .mutation(let from):
            var fields: [String: JSONValue] = ["action": .string(name), "from": .string(from), "args": .object(Dictionary(arguments.map { ($0.name, value($0.value)) }) { $1 })]
            if let fills { fields["fills"] = .string(fills) }
            return .object(fields)
        }
    }
}

/// Dates in Beetle are text: a day, `2027-01-01`, or an instant, `2027-01-01T09:30:00.000Z`.
enum BeetleDate {
    static func isDay(_ text: String) -> Bool { text.utf8.count == 10 && text.wholeMatch(of: /\d{4}-\d{2}-\d{2}/) != nil }

    /// Milliseconds from 1970; a time without a zone is UTC.
    static func milliseconds(_ text: String) -> Double? {
        guard let match = text.wholeMatch(of: /(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+\-]\d{2}:\d{2})?)?/) else { return nil }
        let (_, y, m, d, hour, minute, second, fraction, zone) = match.output
        guard let year = Int(y), let month = Int(m), let day = Int(d), (1...12).contains(month), (1...31).contains(day) else { return nil }
        let (h, n, s) = (hour.flatMap { Int($0) } ?? 0, minute.flatMap { Int($0) } ?? 0, second.flatMap { Int($0) } ?? 0)
        guard h < 24, n < 60, s < 60 else { return nil }
        var offset = 0
        if let zone, zone != "Z" {
            let parts = zone.dropFirst().split(separator: ":").compactMap { Int($0) }
            offset = (parts[0] * 60 + parts[1]) * (zone.hasPrefix("-") ? -1 : 1)
        }
        let date = days(year, month, day)
        // A day its month doesn't have is no date.
        guard civil(date) == (year, month, day) else { return nil }
        let part = fraction.flatMap { Double("0\($0)") } ?? 0
        return Double(date * 86_400 + h * 3600 + (n - offset) * 60 + s) * 1000 + (part * 1000).rounded(.down)
    }

    static func instant(_ milliseconds: Double) -> String {
        let total = Int(milliseconds.rounded(.towardZero))
        let day = Int((Double(total) / 86_400_000).rounded(.down)), rest = total - day * 86_400_000
        return "\(self.day(milliseconds))T\(pad(rest / 3_600_000)):\(pad(rest / 60_000 % 60)):\(pad(rest / 1000 % 60)).\(pad(rest % 1000, 3))Z"
    }

    static func day(_ milliseconds: Double) -> String {
        let (year, month, day) = civil(Int((milliseconds / 86_400_000).rounded(.down)))
        return "\(pad(year, 4))-\(pad(month))-\(pad(day))"
    }

    /// `text` moved by `milliseconds`, still a day when it was one.
    static func adding(_ milliseconds: Double, to text: String) -> String? {
        guard let start = self.milliseconds(text), abs(start + milliseconds) < 8.64e15 else { return nil }
        return isDay(text) ? day(start + milliseconds) : instant(start + milliseconds)
    }

    private static func pad(_ value: Int, _ width: Int = 2) -> String {
        let digits = String(value)
        return String(repeating: "0", count: max(0, width - digits.count)) + digits
    }

    /// Days from 1970 in the Gregorian calendar, and back.
    private static func days(_ year: Int, _ month: Int, _ day: Int) -> Int {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400, ofEra = y - era * 400
        let ofYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        return era * 146_097 + ofEra * 365 + ofEra / 4 - ofEra / 100 + ofYear - 719_468
    }

    private static func civil(_ days: Int) -> (Int, Int, Int) {
        let z = days + 719_468, era = (z >= 0 ? z : z - 146_096) / 146_097, ofEra = z - era * 146_097
        let yearOfEra = (ofEra - ofEra / 1460 + ofEra / 36_524 - ofEra / 146_096) / 365
        let ofYear = ofEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100), shifted = (5 * ofYear + 2) / 153
        let month = shifted < 10 ? shifted + 3 : shifted - 9
        return (yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, ofYear - (153 * shifted + 2) / 5 + 1)
    }
}

/// A file's views, ready to draw on this device.
public struct BeetleViews: Sendable {
    fileprivate let path: String
    fileprivate let files: BeetleFiles
    fileprivate let sources: BeetleSources
    /// Every file its views, rules and mutations come from.
    fileprivate let programs: [String: BeetleProgram]

    /// The schemas whose rows its views can read, by path.
    public var schemas: [String] { sources.schemas.keys.sorted() }

    /// Reads `path` and what it uses from `files`. Throws `BeetleFailure` when one doesn't read.
    public init(path: String, files: BeetleFiles) throws {
        self.path = path
        // Code versions are made from the files as they are.
        self.files = files
        var files = files
        if BeetlePath.isSchema(path), let source = files[path] {
            var own = BeetleSources()
            files[path] = try BeetleDefaultView.adding(to: source, at: path, files, &own)
        }
        var sources = BeetleSources(), programs: [String: BeetleProgram] = [:], queue = [path]
        while let next = queue.popLast() {
            guard programs[next] == nil else { continue }
            let program = try sources.program(next, files)
            programs[next] = program
            queue += program.views.values.map(\.from) + program.rules.values.map(\.from)
        }
        self.sources = sources
        self.programs = programs
    }

    /// Whether a schema with no unnamed view of its own is drawn with one written from its tables.
    public static func hasDefault(_ schema: String) -> Bool {
        let result = compileCollectionSchema(schema)
        return result.diagnostics.isEmpty && BeetleDefaultView.text(result.models) != nil
    }

    /// The files `path` needs that `files` doesn't hold yet: what it imports, and the schemas that
    /// could bind its tables. Ask again once they are read; one that doesn't exist is left out.
    public static func missing(path: String, files: BeetleFiles, absent: Set<String>) throws -> [String] {
        var sources = BeetleSources(), seen = Set<String>(), queue = [path], missing = Set<String>()
        while let next = queue.popLast() {
            guard seen.insert(next).inserted else { continue }
            guard files[next] != nil else {
                if !absent.contains(next) { missing.insert(next) }
                continue
            }
            if BeetlePath.isSchema(next), next != path, !seen.contains(path) { continue }
            // The nearest schema binds, so a farther one matters only when nearer ones don't exist.
            if let schema = BeetlePath.schemas(above: next).first(where: { !absent.contains($0) }) { queue.append(schema) }
            for case .use(let use) in try sources.declarations(next, files) { queue.append(BeetlePath.resolve(use.path, from: next)) }
        }
        return missing.sorted()
    }

    /// Whether the view needs something this evaluator doesn't run yet: timers, keys, or `my` and `session` tables.
    public func isUnsupported(_ name: String) -> Bool {
        programs.values.contains { program in program.models.values.contains { if case .state = $0 { true } else { false } } }
            || reaches(name) { $0.hasEvents }
    }

    /// The text a host makes `file`'s code version from (calling views, "Code versions"): the path and
    /// source of it and of everything it uses, in path order. Nil for a file these views don't use.
    public func versionText(of file: String) throws -> String? {
        guard files[file] != nil else { return nil }
        var sources = sources, used = Set<String>(), queue = [file]
        while let next = queue.popLast() {
            guard files[next] != nil, used.insert(next).inserted else { continue }
            for case .use(let use) in try sources.declarations(next, files) { queue.append(BeetlePath.resolve(use.path, from: next)) }
        }
        if let schema = BeetlePath.schemas(above: file).first(where: { files[$0] != nil }) { used.insert(schema) }
        return used.sorted().map { path in
            let text = files[path] ?? ""
            return "\(path)\0\(path.hasSuffix(".md") ? BeetleParser.blocks(text).map { "\($0.text)\n" }.joined() : text)\0"
        }.joined()
    }

    /// The mutation the file these views are in declares as `table`'s `operation`, and the names of what it takes.
    public func rowAction(_ operation: String, of table: String) throws -> (name: String, parameters: [String])? {
        var sources = sources
        for case .mutation(let mutation) in try sources.declarations(path, files) {
            if let action = mutation.rowAction, action.table == table, action.operation == operation { return (mutation.name, mutation.parameters.map(\.name)) }
        }
        return nil
    }

    private func reaches(_ name: String, _ test: (BeetleView) -> Bool) -> Bool {
        var seen = Set<String>()
        func visit(_ view: BeetleView, _ program: BeetleProgram) -> Bool {
            if test(view) { return true }
            return view.body.map { visit($0, program) } ?? false
        }
        func visit(_ element: BeetleElement, _ program: BeetleProgram) -> Bool {
            if let drawn = program.views[element.type], let owner = programs[drawn.from], seen.insert("\(drawn.from)\0\(element.type)").inserted,
               visit(drawn.view, owner) { return true }
            if case .expr(.element(let fallback))? = element["else"], visit(fallback, program) { return true }
            return element.children.contains { if case .element(let child) = $0 { visit(child, program) } else { false } }
        }
        guard let program = programs[path] else { return false }
        // Which of a table's views draws a row isn't known before the row is.
        let drawn = BeetlePath.table(drawnBy: name).map { table in program.rowViews.filter { $0.rows?.table == table } } ?? program.view(name).map { [$0] } ?? []
        return drawn.contains { visit($0, program) }
    }

    /// Whether the address names a data view; nil when it names no view.
    public func isData(_ name: String) -> Bool? { programs[path]?.view(name).map { $0.data != nil } }

    /// The names a view keeps in the address of the page that shows it. For a table's rows, those
    /// of every view that may draw one.
    public func addressedState(_ name: String) -> [String] {
        guard let program = programs[path] else { return [] }
        let drawn = BeetlePath.table(drawnBy: name).map { table in program.rowViews.filter { $0.rows?.table == table } } ?? program.view(name).map { [$0] } ?? []
        var seen = Set<String>()
        return drawn.flatMap(\.state).filter { !$0.isKept && seen.insert($0.name).inserted }.map(\.name)
    }

    /// Draws a view. `state` gives what a reader has changed, `input` what the page's address says of
    /// the view's own state, and the rest start at their first values.
    /// With `bindsState`, a control bound to state says which value it is in its `state` prop.
    public func draw(_ name: String, input: [String: JSONValue], rows: [String: SchemaRowsByTable], context: BeetleContext,
                     state: [BeetleStateKey: JSONValue] = [:], bindsState: Bool = false) throws -> [BeetleNode] {
        try drawing(name, input: input, rows: rows, context: context, state: state, bindsState: bindsState).nodes
    }

    /// `draw`, with what the view's state puts in the page's address.
    public func drawing(_ name: String, input: [String: JSONValue], rows: [String: SchemaRowsByTable], context: BeetleContext,
                        state: [BeetleStateKey: JSONValue] = [:], bindsState: Bool = false) throws -> BeetleDrawing {
        let run = BeetleRun(self, rows, context, state, bindsState)
        let nodes = try run.view(name, input)
        return BeetleDrawing(nodes: nodes, state: run.addressed)
    }

    /// The rows as an action's one line leaves them, to show before the host has run it: a line that
    /// sets a field, or says whether something is in a connection. `name` is the action's
    /// (`do:12:9`), `arguments` what it was drawn with and what its control gave. Nil for any other
    /// action, which shows once the host has done it.
    public func rows(_ rows: [String: SchemaRowsByTable], after name: String, from file: String, arguments: [String: JSONValue],
                     context: BeetleContext) -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        let parts = name.split(separator: ":")
        guard parts.count == 3, [BeetleWord.does, BeetleWord.move].contains(String(parts[0])), let line = Int(parts[1]), let column = Int(parts[2]), let program = programs[file] else { return nil }
        let at = BeetlePosition(line: line, column: column)
        if parts[0] == BeetleWord.move {
            let bodies = program.written.compactMap { declaration -> BeetleElement? in
                switch declaration {
                case .view(let view): view.body
                case .element(let element): element
                default: nil
                }
            }
            guard let moves = bodies.lazy.compactMap({ $0.line(at: at)?.moves }).first, !moves.isEmpty else { return nil }
            // Each part reads the rows from before the move.
            let run = BeetleRun(self, rows, context, [:], false)
            var changed = (rows: rows, isChanged: false)
            for move in moves {
                guard let next = try? run.rows(changed.rows, after: move, arguments, program) else { return nil }
                changed = (next.rows, changed.isChanged || next.isChanged)
            }
            return changed
        }
        for declaration in sources.parsed[file] ?? [] {
            let element: BeetleElement? = switch declaration {
            case .view(let view): view.body
            case .element(let element): element
            default: nil
            }
            guard let action = element?.expr(at: at) else { continue }
            return try? BeetleRun(self, rows, context, [:], false).rows(rows, after: action, arguments, program)
        }
        return nil
    }

    /// A data view's JSON.
    public func data(_ name: String, input: [String: JSONValue], rows: [String: SchemaRowsByTable], context: BeetleContext) throws -> JSONValue {
        try BeetleRun(self, rows, context, [:], false).data(name, input)
    }
}

private extension BeetleElement {
    /// The line of a list that starts at `position`, in this or an element inside it.
    func line(at position: BeetlePosition) -> BeetleElement? {
        if at == position { return self }
        if case .expr(.element(let other))? = self["else"], let found = other.line(at: position) { return found }
        for case .element(let child) in children { if let found = child.line(at: position) { return found } }
        return nil
    }

    /// The action written at `position`, in this or an element inside it.
    func expr(at position: BeetlePosition) -> BeetleExpr? {
        for attribute in attributes {
            guard case .expr(let expr) = attribute.value else { continue }
            if attribute.at == position { return expr }
            if case .element(let other) = expr, let found = other.expr(at: position) { return found }
        }
        for case .element(let child) in children { if let found = child.expr(at: position) { return found } }
        return nil
    }
}

/// A collection's rows as views read them, from rows laid out as data files lay them out
/// (`WorkspaceProvider.collectionRows`).
public func beetleRows(_ collection: WorkspaceCollectionRows) throws -> SchemaRowsByTable {
    // A row without its times is as old as can be; the host gives the ones it stores.
    let now = BeetleDate.instant(0)
    let logical = try schemaLogicalFromRows(collection.schema, layout: schemaLayout(collection.schema, store: .files), rows: collection.rows, now: now)
    return try schemaRowsFromLogical(collection.schema, layout: schemaLayout(collection.schema, store: .database), tables: logical)
}

// MARK: - Evaluation

/// The names an expression can use here: parameters, state and what `for` binds.
private typealias Names = [String: BeetleValue]

/// The attributes the language reads; the rest are the element's own.
private let languageAttributes: Set<String> = ["for", "where", "if", "orderBy", "group", "limit", "else", "key"]
/// The attributes whose value is drawn itself, by element type.
private let shownAttributes: [String: Set<String>] = ["Bullet": ["value"], "People": ["value"], "Image": ["person"], "Picker": ["value", "initial", "options"]]
/// The attribute holding a link, by element type.
private let linkAttributes = ["Link": "to", "Image": "src"]

/// Where an expression is written: its file's names, and the view drawing it is in.
private struct Place {
    var program: BeetleProgram
    /// The drawing of the view around it, which its state belongs to.
    var instance = ""
    /// The state the view declares, and whether each is kept.
    var state: [String: Bool] = [:]
    /// The types it declares for them.
    var stateTypes: [String: BeetleType] = [:]
    /// The mutation the form around it calls.
    var form: BeetleMutation?
}

/// One drawing, start to end, over rows that don't change.
private final class BeetleRun {
    let views: BeetleViews
    let context: BeetleContext
    let state: [BeetleStateKey: JSONValue]
    let bindsState: Bool
    /// In schema path order.
    private let stores: [(path: String, store: BeetleStore)]
    /// The first schema the drawn file knows that has a `view for` people, who then have pages in its collection.
    private let peoplePages: String?
    private var depth = 0
    /// The state of the view the page shows, once it is drawn.
    private(set) var addressed: [BeetleAddressState] = []

    init(_ views: BeetleViews, _ rows: [String: SchemaRowsByTable], _ context: BeetleContext, _ state: [BeetleStateKey: JSONValue], _ bindsState: Bool) {
        self.views = views
        self.context = context
        self.state = state
        self.bindsState = bindsState
        let people = context.people
        let first = views.programs[views.path]?.schemas ?? []
        peoplePages = first.first { path in
            let declarations = views.sources.parsed[path] ?? []
            return declarations.contains { if case .view(let view) = $0 { view.rows?.table == "Person" } else { false } }
        }
        let order = first + views.sources.schemas.keys.filter { !first.contains($0) }.sorted()
        stores = order.compactMap { path in
            views.sources.schemas[path].map { (path, BeetleStore($0, rows: rows[path] ?? [:], person: { people[$0] ?? [:] })) }
        }
    }

    func view(_ name: String, _ input: [String: JSONValue]) throws -> [BeetleNode] {
        if let table = BeetlePath.table(drawnBy: name) { return try rowPage(table, input) }
        let (program, view) = try find(name)
        if view.data != nil { throw BeetleFailure(.invalid, "\(name) is a data view") }
        return try draw(view, try bind(view.parameters, input, program), Place(program: program), address: input)
    }

    func data(_ name: String, _ input: [String: JSONValue]) throws -> JSONValue {
        let (program, view) = try find(name)
        guard let record = view.data else { throw BeetleFailure(.missing, "There is no data view \(name)") }
        return try self.record(record, try bind(view.parameters, input, program), .null, Place(program: program))
    }

    /// The page of one of `table`'s rows, from the first declaration for it whose `where` holds: what
    /// a `view for` draws, or a `#page` with the row's title and text and the first panel and footer
    /// for it. The input's `for` is the row's stable key, and the rest the view's own parameters.
    private func rowPage(_ table: String, _ input: [String: JSONValue]) throws -> [BeetleNode] {
        let drawing = (views.programs[views.path]?.rowViews ?? []).filter { $0.rows?.table == table }
        if let program = views.programs[views.path], !drawing.isEmpty {
            guard let row = row(table, stableKey: input["for"], program) else { throw BeetleFailure(.missing, "No \(table) has this key") }
            var parts: [BeetleView.Part: BeetleNode] = [:]
            for view in drawing {
                guard let rows = view.rows, parts.isEmpty || view.part.map({ parts[$0] == nil }) == true else { continue }
                var names = try bind(view.parameters, input, program)
                names[rows.name] = row
                // Each part has state of its own.
                let place = Place(program: program, instance: view.part?.element ?? "")
                guard try holds(rows.conditions, names, place) else { continue }
                let drawn = try draw(view, names, place, address: input)
                guard let part = view.part else { return drawn }
                parts[part] = drawn.first
            }
            if !parts.isEmpty { return [try page(row, BeetleView.Part.allCases.compactMap { parts[$0] })] }
        }
        throw BeetleFailure(.noView, "No view for \(table) draws this row")
    }

    /// The page that is a row's own title and text, with what its schema draws around the text.
    private func page(_ row: BeetleValue, _ parts: [BeetleNode]) throws -> BeetleNode {
        guard case .row(let row) = row, let store = store(of: row.model), let model = store.schema.result.models.first(where: { $0.name == row.model }),
              let title = model.title, let body = model.body else { throw BeetleFailure(.invalid, "A panel or footer goes on a page with a title and a text") }
        func text(_ field: String) -> JSONValue { .string(stored(row, field, store).text) }
        return .element(type: "#page", props: ["title": text(title), "body": text(body), "fields": .object(["title": .string(title), "body": .string(body)])],
                        children: parts, key: nil)
    }

    /// The row a stable key names, `[["id","p1"]]`, its values in the order of the table's key.
    private func row(_ table: String, stableKey: JSONValue?, _ program: BeetleProgram) -> BeetleValue? {
        guard let text = stableKey?.stringValue, case .array(let pairs)? = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) else { return nil }
        if case .person? = program.models[table] {
            // Everyone has a page, whether or not any row names them.
            guard pairs.count == 1, case .array(let pair) = pairs[0], pair.count == 2, pair[0] == .string("id") else { return nil }
            return row(table, pair[1], program)
        }
        guard case .data(let schema, let model)? = program.models[table], let store = store(schema), let stored = store.schema.table(model) else { return nil }
        let columns = store.schema.key(stored)
        let values = pairs.compactMap { pair -> JSONValue? in if case .array(let parts) = pair, parts.count == 2 { parts[1] } else { nil } }
        guard values.count == pairs.count, values.count == columns.count else { return nil }
        return row(table, columns.count == 1 ? values[0] : .object(Dictionary(zip(columns, values)) { $1 }), program)
    }

    /// An address or a row as a link from the drawn file's folder: a person's is their page in the
    /// collection whose schema draws people, or else their profile.
    /// Null when it leads nowhere, and nil when the value is neither.
    private func link(_ value: BeetleValue, _ place: Place) -> JSONValue? {
        switch value {
        case .string(let link): return .string(BeetlePath.link(link, from: place.program.path, to: views.path))
        case .row(let row) where row.model == "Person":
            guard let id = row.data["id"]?.stringValue else { return .null }
            guard let schema = peoplePages else { return BeetleValue.profile(row).json }
            guard let key = try? canonicalStableKey([("id", .string(id))]), let token = encodeStableKey(key) else { return .null }
            return .string(BeetlePath.link("Person/@(\(token))", from: schema, to: views.path))
        case .row(let row):
            guard let (path, store) = stores.first(where: { $0.store.schema.table(row.model) != nil }),
                  let model = store.schema.result.models.first(where: { $0.name == row.model }), model.key.count == row.key.count,
                  let key = try? canonicalStableKey(zip(model.key, row.key).map { ($0, row.data[$1] ?? .null) }), let token = encodeStableKey(key) else { return .null }
            return .string(BeetlePath.link("\(model.main ? "" : "\(row.model)/")@(\(token))", from: path, to: views.path))
        default: return nil
        }
    }

    private func find(_ name: String) throws -> (BeetleProgram, BeetleView) {
        guard let program = views.programs[views.path], let view = program.view(name) else {
            throw BeetleFailure(.missing, name.isEmpty ? "The file has no unnamed view" : "There is no view \(name)")
        }
        return (program, view)
    }

    // MARK: Rows

    private func store(_ path: String) -> BeetleStore? { stores.first { $0.path == path }?.store }

    private func store(of model: String) -> BeetleStore? { stores.first { $0.store.schema.table(model) != nil && model != "Person" }?.store }

    private func person(_ id: String) -> BeetleValue {
        .row(stores.first?.store.personRow(id) ?? BeetleRow(model: "Person", table: "Person", key: ["id"], data: (context.people[id] ?? [:]).merging(["id": .string(id)]) { $1 }))
    }

    /// A row as views know it: one that holds a schema's own fields of a person is that person.
    private func known(_ row: BeetleRow) -> BeetleValue {
        guard row.model != "Person", stores.contains(where: { $0.store.schema.people?.name == row.table }), let id = row.data["id"]?.stringValue else { return .row(row) }
        return person(id)
    }

    /// The store whose schema gives `Person` the field itself.
    private func giving(_ field: String) -> BeetleStore? { stores.first { $0.store.schema.givesPerson(field) }?.store }

    /// A field a schema gives `Person` itself. Someone who has been given none has its first value.
    private func ownField(_ person: BeetleRow, _ name: String, _ store: BeetleStore) -> BeetleValue {
        guard let people = store.schema.people else { return .null }
        if let id = person.data["id"]?.stringValue, let row = store.ownRow(id) { return stored(row, name, store) }
        if let first = store.schema.firstValues[name], let program = views.programs[views.path] {
            return (try? evaluate(first, [:], Place(program: program))) ?? .null
        }
        let isMany = switch store.schema.place(people.stores, name) {
        case .relationship(let found): found.isMany
        case .column(let column): people.columns.contains { $0.name == column && $0.array }
        case .reference, .none: false
        }
        return isMany ? .list([]) : .null
    }

    /// A field as `store` holds it for a row of one of its tables.
    private func stored(_ row: BeetleRow, _ name: String, _ store: BeetleStore) -> BeetleValue {
        switch store.schema.place(row.model, name) {
        case .column(let column): return BeetleValue(row.data[column])
        case .reference(let columns, let target):
            guard let id = row.data[columns[0]]?.stringValue else { return .null }
            return target == "Person" ? person(id) : store.schema.enums[target]?.first { $0.name == id }.map(BeetleValue.enumeration) ?? .null
        case .relationship(let found): return follow(row, found, store)
        case .none: return BeetleValue(row.data[name])
        }
    }

    private func follow(_ row: BeetleRow, _ relationship: BeetleRelationship, _ store: BeetleStore) -> BeetleValue {
        let rows = store.follow(row, relationship).map(known)
        return relationship.isMany ? .list(rows) : rows.first ?? .null
    }

    /// The relationship a row's to-many field follows, and the store it is in.
    private func connection(_ row: BeetleRow, _ field: String) -> (store: BeetleStore, relationship: BeetleRelationship)? {
        let isPerson = row.model == "Person"
        if isPerson, let store = giving(field), let people = store.schema.people, let found = store.schema.relationship(people.name, field) {
            // The person's id is their row's key, so their own row is followed as well from them.
            return (store, found)
        }
        for store in isPerson ? stores.map(\.store) : [store(of: row.model)].compactMap({ $0 }) {
            if let table = store.schema.table(row.model), let found = store.schema.relationship(table, field) { return (store, found) }
        }
        return nil
    }

    /// The row a table-typed input's key names.
    private func row(_ type: String, _ key: JSONValue, _ program: BeetleProgram) -> BeetleValue? {
        switch program.models[type] {
        case .person?: key.stringValue.map(person)
        case .data(let schema, let name)?: store(schema)?.find(name, key).map(BeetleValue.row)
        default: nil
        }
    }

    private func field(_ value: BeetleValue, _ name: String) -> BeetleValue {
        switch value {
        case .list(let items):
            return .list(BeetleValue.distinct(items.flatMap { field($0, name).members }))
        case .enumeration(let value): return name == "name" ? .string(value.name) : BeetleValue(value.values[name])
        case .record(let fields): return fields.last { $0.name == name }?.value ?? .null
        case .row(let row):
            if row.model == "Person" {
                if let store = giving(name) { return ownField(row, name, store) }
                for (_, store) in stores { if let found = store.schema.relationship("Person", name) { return follow(row, found, store) } }
                return name == "profile" ? BeetleValue.profile(row) : BeetleValue(row.data[name])
            }
            return store(of: row.model).map { stored(row, name, $0) } ?? BeetleValue(row.data[name])
        default: return .null
        }
    }

    /// An enum value written by name.
    private func enumValue(_ name: String, _ program: BeetleProgram) -> BeetleValue? {
        guard let enums = program.enumValues[name], let first = enums.first else { return nil }
        for (_, store) in stores {
            for model in store.schema.result.models where model.rows == .fixed && enums.contains(model.name) {
                if let found = store.schema.enums[model.name]?.first(where: { $0.name == name }) { return .enumeration(found) }
            }
        }
        return .enumeration(BeetleEnumValue(enumeration: enums.count == 1 ? first : "", name: name))
    }

    // MARK: Expressions

    private func name(_ name: String, _ names: Names, _ place: Place) throws -> BeetleValue {
        if let found = names[name] { return found }
        switch name {
        case "me": return context.me.map(person) ?? .null
        case "page":
            guard let page = context.page else { throw BeetleFailure(.invalid, "What page this is on isn't known here") }
            return BeetleValue(page)
        case "community":
            guard let community = context.community else { throw BeetleFailure(.invalid, "What community this is isn't known here") }
            return .string(community)
        default: break
        }
        switch place.program.models[name] {
        case .data(let schema, let model)?: return .list(store(schema)?.rows(model).map(BeetleValue.row) ?? [])
        case .person?: return .list(stores.first?.store.rows("Person").map(BeetleValue.row) ?? [])
        case .enumeration(let schema, let model)?: return .list(schema.flatMap { store($0)?.schema.enums[model] }?.map(BeetleValue.enumeration) ?? [])
        case .state?: return .list([])
        case nil: break
        }
        if let value = enumValue(name, place.program) { return value }
        if let mutation = place.program.mutations[name] { return .action(BeetleAction(name: mutation.mutation.name, arguments: [], kind: .mutation(from: mutation.from))) }
        return .null
    }

    private func evaluate(_ expr: BeetleExpr, _ names: Names, _ place: Place) throws -> BeetleValue {
        switch expr {
        case .literal(let value): return BeetleValue(value)
        case .duration(let milliseconds): return .number(milliseconds)
        case .template(let parts): return .string(try text(parts, names, place))
        case .list(let items): return .list(try items.map { try evaluate($0, names, place) })
        case .record(let entries): return .record(try entries.map { ($0.name, try evaluate($0.value, names, place)) })
        case .name(let name): return try self.name(name, names, place)
        case .field(let object, let name): return field(try evaluate(object, names, place), name)
        case .not(let operand): return .bool(!(try evaluate(operand, names, place).isTrue))
        case .negative(let operand): if case .number(let value) = try evaluate(operand, names, place) { return .number(-value) } else { return .null }
        case .choice(let test, let then, let otherwise): return try evaluate(evaluate(test, names, place).isTrue ? then : otherwise, names, place)
        case .binary(let found, let left, let right): return try binary(found, left, right, names, place)
        case .call(let callee, let arguments): return try call(callee, arguments, names, place)
        case .asked(_, let exists): return try evaluate(exists, names, place)
        // A change reads the rows from before it, so this only says so.
        case .before(let operand): return try evaluate(operand, names, place)
        // Under a path from the rows a `let` names.
        case .comprehension(let binding, let conditions): return .list(try matched(binding, conditions, names, place))
        case .element: return .null
        }
    }

    private func text(_ parts: [BeetleText], _ names: Names, _ place: Place) throws -> String {
        try parts.map { part in
            switch part {
            case .text(let text): text
            case .expr(let expr): try evaluate(expr, names, place).text
            }
        }.joined()
    }

    private func holds(_ conditions: [BeetleExpr], _ names: Names, _ place: Place) throws -> Bool {
        try conditions.allSatisfy { try evaluate($0, names, place).isTrue }
    }

    private func binary(_ found: BeetleOperator, _ left: BeetleExpr, _ right: BeetleExpr, _ names: Names, _ place: Place) throws -> BeetleValue {
        let a = try evaluate(left, names, place)
        switch found {
        case .and where !a.isTrue: return .bool(false)
        case .or where a.isTrue: return .bool(true)
        case .otherwise where !a.isNull: return a
        default: break
        }
        let b = try evaluate(right, names, place)
        func ordered(_ test: (Double) -> Bool) -> BeetleValue { .bool(BeetleValue.compare(a, b).map(test) ?? false) }
        switch found {
        case .and, .or: return .bool(b.isTrue)
        case .otherwise: return b
        case .equal: return .bool(BeetleValue.equal(a, b))
        case .unequal: return .bool(!BeetleValue.equal(a, b))
        case .less: return ordered { $0 < 0 }
        case .atMost: return ordered { $0 <= 0 }
        case .more: return ordered { $0 > 0 }
        case .atLeast: return ordered { $0 >= 0 }
        case .in: return .bool(BeetleValue.contains(b, a))
        case .notIn: return .bool(!BeetleValue.contains(b, a))
        case .excludes: return .bool(!BeetleValue.contains(a, b))
        case .plus:
            switch (a, b) {
            case (.list(let items), _): return .list(BeetleValue.distinct(items + b.members))
            case (.number(let x), .number(let y)): return .number(x + y)
            case (.string(let date), .number(let time)): return .string(BeetleDate.adding(time, to: date) ?? a.text + b.text)
            case (.string, _), (_, .string): return .string(a.text + b.text)
            default: return .null
            }
        case .minus:
            switch (a, b) {
            case (.list(let items), .list(let less)): return .list(items.filter { item in !less.contains { BeetleValue.equal(item, $0) } })
            case (.list(let items), _): return .list(items.filter { !BeetleValue.equal($0, b) })
            case (.number(let x), .number(let y)): return .number(x - y)
            case (.string(let date), .number(let time)): return BeetleDate.adding(-time, to: date).map(BeetleValue.string) ?? .null
            case (.string(let x), .string(let y)):
                guard let x = BeetleDate.milliseconds(x), let y = BeetleDate.milliseconds(y) else { return .null }
                return .number(x - y)
            default: return .null
            }
        case .times: if case (.number(let x), .number(let y)) = (a, b) { return .number(x * y) } else { return .null }
        case .over: if case (.number(let x), .number(let y)) = (a, b), y != 0 { return .number(x / y) } else { return .null }
        }
    }

    /// One set of names per row a binding ranges over, with its second name's pair when it has one.
    private func bound(_ binding: BeetleBinding, _ names: Names, _ place: Place) throws -> [Names] {
        guard let pair = binding.pair, case .field(let object, let name) = binding.source else {
            return try evaluate(binding.source, names, place).members.map { value in
                var inner = names
                inner[binding.name] = value
                return inner
            }
        }
        return try evaluate(object, names, place).members.flatMap { owner -> [Names] in
            guard case .row(let row) = owner else { return [] }
            guard let (store, relationship) = connection(row, name) else { return [] }
            return store.pairs(row, relationship).map { found in
                var inner = names
                inner[binding.name] = known(found.row)
                inner[pair] = .row(found.pair)
                return inner
            }
        }
    }

    /// The rows or values a comprehension matches.
    private func matched(_ binding: BeetleBinding, _ conditions: [BeetleExpr], _ names: Names, _ place: Place) throws -> [BeetleValue] {
        try bound(binding, names, place).filter { try holds(conditions, $0, place) }.map { $0[binding.name] ?? .null }
    }

    private func call(_ callee: String, _ arguments: [BeetleArgument], _ names: Names, _ place: Place) throws -> BeetleValue {
        func argument(_ index: Int) throws -> BeetleValue { arguments.indices.contains(index) ? try evaluate(arguments[index].value, names, place) : .null }
        switch callee {
        case "count", "exists", "sum", "min", "max":
            if case .comprehension(let binding, let conditions)? = arguments.first?.value {
                return aggregate(callee, try matched(binding, conditions, names, place))
            }
            return aggregate(callee, try argument(0).members)
        case "lower": if case .string(let text) = try argument(0) { return .string(text.lowercased()) } else { return .null }
        case "upper": if case .string(let text) = try argument(0) { return .string(text.uppercased()) } else { return .null }
        case "trim": if case .string(let text) = try argument(0) { return .string(beetleTrimmed(text)) } else { return .null }
        case "length":
            switch try argument(0) {
            case .string(let text): return .number(Double(text.unicodeScalars.count))
            case .list(let items): return .number(Double(items.count))
            default: return .null
            }
        default: break
        }
        if let rule = place.program.rules[callee] {
            guard depth <= 64, let owner = views.programs[rule.from] else { return .bool(false) }
            let values = try arguments.map { try evaluate($0.value, names, place) }
            depth += 1
            defer { depth -= 1 }
            if let named = rule.rules.first(where: { $0.isLet && $0.parameters.count == values.count }) {
                return try evaluate(joined(named.conditions), Names(zip(named.parameters.map(\.name), values)) { $1 }, Place(program: owner))
            }
            return .bool(try rule.rules.contains { rule in
                guard rule.parameters.count == values.count else { return false }
                return try holds(rule.conditions, Names(zip(rule.parameters.map(\.name), values)) { $1 }, Place(program: owner))
            })
        }
        if let (mutation, from) = place.program.mutations[callee] {
            let given = try arguments.enumerated().map { index, argument in
                (name: argument.name ?? (mutation.parameters.indices.contains(index) ? mutation.parameters[index].name : String(index)),
                 value: try evaluate(argument.value, names, place))
            }
            return .action(BeetleAction(name: mutation.name, arguments: given, kind: .mutation(from: from)))
        }
        return .null
    }

    /// What an action attribute runs: `expr`, written at `at`.
    private func action(_ expr: BeetleExpr, at: BeetlePosition?, isControl: Bool, _ names: Names, _ place: Place) throws -> BeetleValue {
        switch expr.plan(isControl: isControl, mutations: place.program.mutations) {
        case nil: return try evaluate(expr, names, place)
        case .state(let name, let value)?:
            return .action(BeetleAction(name: name, arguments: [("value", try value.map { try evaluate($0, names, place) } ?? .null)], kind: .set(stateKey(name, place))))
        case .call(let fills)?:
            guard case .call(let callee, let arguments) = expr,
                  case .action(var action) = try call(callee, arguments, names, place) else { return .null }
            action.arguments.removeAll { $0.name == fills }
            action.fills = fills
            return .action(action)
        case .line(let fills)?:
            let used = expr.names.subtracting([BeetleWord.blank]).sorted().compactMap { name in names[name].map { (name: name, value: $0) } }
            return .action(BeetleAction(name: "\(BeetleWord.does):\(at?.line ?? 0):\(at?.column ?? 0)", arguments: used,
                                        kind: .mutation(from: place.program.path), fills: fills ? BeetleWord.blank : nil))
        }
    }

    // MARK: Changes shown before the host has made them

    /// `rows` after the one line `action`, as the host's `mutate.ts` would leave them but for times
    /// and what it checks. Nil when it does anything but set a field or change a connection's members.
    func rows(_ rows: [String: SchemaRowsByTable], after action: BeetleExpr, _ arguments: [String: JSONValue],
              _ program: BeetleProgram) throws -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        let names = arguments.mapValues(given), place = Place(program: program)
        let line: BeetleLine?, isNegated: Bool
        switch action {
        case .not(let fact): (line, isNegated) = (BeetleLine(fact, negated: true), true)
        case .binary(.equal, let fact, let value): (line, isNegated) = (BeetleLine(fact, negated: false, when: value), false)
        case .binary(.notIn, _, _): (line, isNegated) = (BeetleLine(action, negated: true), true)
        default: (line, isNegated) = (BeetleLine(action, negated: false), false)
        }
        switch line {
        case .set(.field(let object, let name), let value)?:
            guard case .row(let row) = try evaluate(object, names, place), row.model != "Person", let store = store(of: row.model),
                  let columns = columns(row, name, try evaluate(value, names, place), store) else { return nil }
            return write(columns, to: row, in: rows, store)
        case .pair(let member, .field(let object, let name), let fields, let when)?:
            guard fields.isEmpty, case .row(let row) = try evaluate(object, names, place) else { return nil }
            let value = try evaluate(member, names, place), isMember = try !isNegated && (when.map { try evaluate($0, names, place).isTrue } ?? true)
            guard let (store, relationship) = connection(row, name) else { return list(row, name, value, isMember, in: rows) }
            guard let other = self.row(value, in: relationship.target, store), relationship.isMany else { return nil }
            switch relationship.route {
            case .direct(let columns):
                let holder = columns.near.map { row.data[$0] ?? .null }, held = columns.far.map { other.data[$0] ?? .null }
                if !isMember, holder != held { return (rows, false) }
                return write(Dictionary(zip(columns.far, isMember ? holder : holder.map { _ in .null })) { $1 }, to: other, in: rows, store)
            case .through(let join, let near, let far):
                let pair = Dictionary(zip(near.far + far.near, near.near.map { row.data[$0] ?? .null } + far.far.map { other.data[$0] ?? .null })) { $1 }
                return connect(pair, isMember, join, in: rows, store)
            }
        default: return nil
        }
    }

    /// An argument as it was drawn: a row as `{ row, key }` and an enum value as `{ enum, name }`.
    private func given(_ prop: JSONValue) -> BeetleValue {
        switch prop {
        case .array(let items): return .list(items.map(given))
        case .object(let fields):
            if let model = fields["row"]?.stringValue, let key = fields["key"] {
                if model == "Person" { return key.stringValue.map(person) ?? .null }
                return store(of: model)?.find(model, key).map(BeetleValue.row) ?? .null
            }
            if let model = fields["enum"]?.stringValue, let name = fields["name"]?.stringValue {
                return stores.lazy.compactMap { $0.store.schema.enums[model]?.first { $0.name == name } }.first.map(BeetleValue.enumeration) ?? .string(name)
            }
            return BeetleValue(prop)
        default: return BeetleValue(prop)
        }
    }

    /// The row of `table` that a value is, or is the key of.
    private func row(_ value: BeetleValue, in table: String, _ store: BeetleStore) -> BeetleRow? {
        if case .row(let row) = value { return row.table == table || (row.model == "Person" && store.schema.people?.name == table) ? row : nil }
        guard !value.isNull, let model = table == "Person" ? table : store.schema.stored(table)?.stores else { return nil }
        return store.find(model, value.json)
    }

    /// The columns of `row` that hold `value` as its field `name`, or nil where others do.
    private func columns(_ row: BeetleRow, _ name: String, _ value: BeetleValue, _ store: BeetleStore) -> [String: JSONValue]? {
        switch store.schema.place(row.model, name) {
        case .column(let column): return [column: value.json]
        case .reference(let columns, _): return columns.count == 1 ? [columns[0]: value.json] : nil
        case .relationship(let found):
            guard !found.isMany, case .direct(let columns) = found.route,
                  store.schema.stored(row.table)?.fields.contains(where: { $0.name == name }) == true else { return nil }
            if value.isNull { return Dictionary(columns.near.map { ($0, .null) }) { $1 } }
            guard let other = self.row(value, in: found.target, store) else { return nil }
            return Dictionary(zip(columns.near, columns.far.map { other.data[$0] ?? .null })) { $1 }
        case .none: return nil
        }
    }

    /// `value` in a list of values the row holds itself, or no longer in it.
    private func list(_ row: BeetleRow, _ name: String, _ value: BeetleValue, _ isMember: Bool, in rows: [String: SchemaRowsByTable]) -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        guard row.model != "Person", let store = store(of: row.model), case .column(let column) = store.schema.place(row.model, name),
              store.schema.stored(row.table)?.columns.contains(where: { $0.name == column && $0.array }) == true else { return nil }
        let values = BeetleValue(row.data[column]).members, isHeld = values.contains { BeetleValue.equal($0, value) }
        if isMember == isHeld { return (rows, false) }
        return write([column: BeetleValue.list(isMember ? values + [value] : values.filter { !BeetleValue.equal($0, value) }).json], to: row, in: rows, store)
    }

    private func write(_ columns: [String: JSONValue], to row: BeetleRow, in rows: [String: SchemaRowsByTable], _ store: BeetleStore) -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        guard let path = stores.first(where: { $0.store === store })?.path,
              let index = rows[path]?[row.table]?.firstIndex(where: { stored in row.key.allSatisfy { stored[$0] == row.data[$0] } }) else { return nil }
        if columns.allSatisfy({ (row.data[$0.key] ?? .null) == $0.value }) { return (rows, false) }
        var rows = rows
        rows[path]?[row.table]?[index].merge(columns) { $1 }
        return (rows, true)
    }

    /// The row of a join table that holds `pair`, there or not. A new one goes last where its ends are ordered.
    private func connect(_ pair: [String: JSONValue], _ isMember: Bool, _ join: String, in rows: [String: SchemaRowsByTable], _ store: BeetleStore) -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        guard let path = stores.first(where: { $0.store === store })?.path, let layout = store.schema.stored(join) else { return nil }
        var held = rows[path]?[join] ?? []
        func holds(_ row: SchemaRow, _ columns: [String]) -> Bool { columns.allSatisfy { row[$0] == pair[$0] } }
        let isHeld = held.contains { holds($0, Array(pair.keys)) }
        if isMember == isHeld { return (rows, false) }
        if isMember {
            var row = pair
            for end in layout.ends ?? [] {
                guard let position = end.position else { continue }
                let last = held.lazy.filter { holds($0, end.columns) }.compactMap { $0[position]?.numberValue }.max()
                row[position] = .number((last ?? -1) + 1)
            }
            held.append(row)
        } else {
            held.removeAll { holds($0, Array(pair.keys)) }
        }
        var rows = rows
        rows[path, default: [:]][join] = held
        return (rows, true)
    }

    private func aggregate(_ name: String, _ values: [BeetleValue]) -> BeetleValue {
        switch name {
        case "count": return .number(Double(values.count))
        case "exists": return .bool(!values.isEmpty)
        case "sum": return .number(values.reduce(0) { sum, value in if case .number(let n) = value { sum + n } else { sum } })
        default:
            return values.filter { !$0.isNull }.reduce(.null) { best, value in
                if best.isNull { return value }
                guard let order = BeetleValue.compare(value, best) else { return best }
                return name == "min" ? (order < 0 ? value : best) : (order > 0 ? value : best)
            }
        }
    }

    // MARK: Inputs

    /// A view's parameters from its input, each read as its type says.
    private func bind(_ parameters: [BeetleParameter], _ input: [String: JSONValue], _ program: BeetleProgram) throws -> Names {
        var names = Names()
        for parameter in parameters {
            let type = parameter.type?.name ?? "Text", raw = input[parameter.name] ?? .null
            let isMany: Bool = if case .many? = parameter.type?.arity { true } else { false }
            if raw.isNull { names[parameter.name] = isMany ? .list([]) : .null } else if isMany {
                guard case .array(let items) = raw else { throw BeetleFailure(.invalid, "\(parameter.name) takes a list") }
                names[parameter.name] = .list(try items.map { try self.input(parameter.name, type, $0, program) })
            } else { names[parameter.name] = try self.input(parameter.name, type, raw, program) }
        }
        return names
    }

    private func input(_ name: String, _ type: String, _ raw: JSONValue, _ program: BeetleProgram) throws -> BeetleValue {
        switch program.models[type] {
        case .enumeration(_, let model)?:
            guard let text = raw.stringValue, case .enumeration(let value)? = enumValue(text, program), value.enumeration.isEmpty || value.enumeration == model
            else { throw BeetleFailure(.invalid, "\(name) is not a \(type)") }
            return .enumeration(value)
        case nil: break
        default:
            guard let row = row(type, raw, program) else { throw BeetleFailure(.missing, "No \(type) has the key given for \(name)") }
            return row
        }
        switch type {
        case "Int", "Number":
            let number: Double? = switch raw {
            case .number(let value): value
            case .string(let text): beetleTrimmed(text).isEmpty ? 0 : Double(beetleTrimmed(text))
            default: nil
            }
            guard let number, type == "Number" || number == number.rounded() else { throw BeetleFailure(.invalid, "\(name) is not a \(type == "Int" ? "whole " : "")number") }
            return .number(number)
        case "Bool":
            switch raw {
            case .bool(let value): return .bool(value)
            case .string("true"): return .bool(true)
            case .string("false"): return .bool(false)
            default: throw BeetleFailure(.invalid, "\(name) is not true or false")
            }
        case "Date":
            guard let text = raw.stringValue, BeetleDate.milliseconds(text) != nil else { throw BeetleFailure(.invalid, "\(name) is not a date") }
            return .string(text)
        default:
            guard let text = raw.stringValue else { throw BeetleFailure(.invalid, "\(name) is not text") }
            return .string(text)
        }
    }

    // MARK: State

    private func stateKey(_ name: String, _ place: Place) -> BeetleStateKey? {
        guard bindsState, let isKept = place.state[name] else { return nil }
        return BeetleStateKey(instance: place.instance, name: name, isKept: isKept)
    }

    // MARK: Elements

    /// `address` is what a page's address says, for the view the page shows.
    private func draw(_ view: BeetleView, _ given: Names, _ outer: Place, address: [String: JSONValue]? = nil) throws -> [BeetleNode] {
        guard depth <= 64 else { throw BeetleFailure(.invalid, "Views draw each other too deeply") }
        depth += 1
        defer { depth -= 1 }
        var names = given, place = outer
        place.state = [:]
        place.stateTypes = [:]
        place.form = nil
        for line in view.state {
            place.state[line.name] = line.isKept
            place.stateTypes[line.name] = line.type
            let changed = state[BeetleStateKey(instance: place.instance, name: line.name, isKept: line.isKept)]
            let first = try evaluate(line.value, names, place)
            var value = first
            if let changed { value = revived(changed, place.program) }
            else if !line.isKept, let raw = address?[line.name] { value = read(raw, line, first, place.program) }
            names[line.name] = value
            if address != nil, !line.isKept {
                let written = written(value), isFirst = value.isNull == first.isNull && written == self.written(first)
                addressed.append(BeetleAddressState(name: line.name, written: isFirst ? nil : written))
            }
        }
        var out: [BeetleNode] = []
        if let body = view.body { try element(body, names, place, &out) }
        return out
    }

    /// What an address says of a state, or its first value where it can't take that.
    private func read(_ raw: JSONValue, _ line: BeetleView.State, _ first: BeetleValue, _ program: BeetleProgram) -> BeetleValue {
        if case .optional? = line.type?.arity, raw == .string("") { return .null }
        switch raw {
        case .null, .array: return first
        default: break
        }
        if let type = line.type {
            if case .many = type.arity { return first }
            return (try? input(line.name, type.name, raw, program)) ?? first
        }
        switch first {
        // The first value's own table or enum, which its file need not import.
        case .row(let row):
            if row.model == "Person" { return raw.stringValue.map(person) ?? first }
            return store(of: row.model)?.find(row.model, raw).map(BeetleValue.row) ?? first
        case .enumeration(let value):
            for (_, store) in stores { if let found = store.schema.enums[value.enumeration]?.first(where: { $0.name == raw.stringValue }) { return .enumeration(found) } }
            return first
        case .bool: return (try? input(line.name, "Bool", raw, program)) ?? first
        case .number: return (try? input(line.name, "Number", raw, program)) ?? first
        case .null, .string: return (try? input(line.name, "Text", raw, program)) ?? first
        case .list, .record, .action: return first
        }
    }

    /// A state as an address has it, which `read` takes back; nil when none can hold it.
    private func written(_ value: BeetleValue) -> String? {
        switch value {
        case .null, .bool, .number, .string, .enumeration: return value.text
        case .row(let row):
            switch row.keyValue {
            case .string(let key): return key
            case .number: return BeetleValue(row.keyValue).text
            default: return nil
            }
        case .list, .record, .action: return nil
        }
    }

    /// A state value as it was set: a row or enum value comes back from the form its prop has.
    private func revived(_ value: JSONValue, _ program: BeetleProgram) -> BeetleValue {
        switch value {
        case .array(let items): return .list(items.map { revived($0, program) })
        case .object(let fields):
            if let model = fields["row"]?.stringValue, let key = fields["key"] {
                if model == "Person" { return key.stringValue.map(person) ?? .null }
                return store(of: model)?.find(model, key).map(BeetleValue.row) ?? .null
            }
            if let type = fields["enum"]?.stringValue, let name = fields["name"]?.stringValue {
                for (_, store) in stores { if let found = store.schema.enums[type]?.first(where: { $0.name == name }) { return .enumeration(found) } }
                return .enumeration(BeetleEnumValue(enumeration: type, name: name))
            }
            return BeetleValue(value)
        default: return BeetleValue(value)
        }
    }

    /// The matches of a `for`: one set of names per combination its `where` keeps, ordered and cut.
    private func matches(_ bindings: [BeetleBinding], _ attributes: [BeetleAttribute], _ names: Names, _ place: Place) throws -> [Names] {
        var found = [names]
        for binding in bindings { found = try found.flatMap { try bound(binding, $0, place) } }
        let conditions = attributes.conditions("where") ?? []
        found = try found.filter { try holds(conditions, $0, place) }
        let order = attributes.order
        if !order.isEmpty {
            let keyed = try found.enumerated().map { index, names in (index, names, try order.map { try evaluate($0.value, names, place) }) }
            found = keyed.sorted { x, y in
                for (index, term) in order.enumerated() {
                    let compared = BeetleValue.order(x.2[index], y.2[index])
                    if compared != 0 { return term.descending ? compared > 0 : compared < 0 }
                }
                return x.0 < y.0
            }.map(\.1)
        }
        if let limit = attributes.expr("limit"), case .number(let count) = try evaluate(limit, names, place), count.isFinite {
            found = Array(found.prefix(max(0, Int(min(count, 1e9)))))
        }
        return found
    }

    private struct Instance {
        var names: Names
        var key: String
    }

    private func element(_ element: BeetleElement, _ names: Names, _ place: Place, _ out: inout [BeetleNode]) throws {
        func fallback(_ out: inout [BeetleNode]) throws {
            if case .expr(.element(let other))? = element["else"] { try self.element(other, names, place, &out) }
        }
        guard let bindings = element.attributes.bindings else {
            if let conditions = element.attributes.conditions("if"), !(try holds(conditions, names, place)) { return try fallback(&out) }
            return try draw(element, names, nil, place, &out)
        }
        let found = try matches(bindings, element.attributes, names, place)
        if found.isEmpty { return try fallback(&out) }
        // It expands once per distinct combination of the names it uses.
        var used = Set<String>()
        element.collectNames(&used)
        let expands = bindings.flatMap(\.names).filter(used.contains)
        var seen = Set<String>()
        let instances = found.compactMap { names -> Instance? in
            let values = expands.map { names[$0] ?? .null }
            guard seen.insert(values.map(\.identity).joined(separator: "\0")).inserted else { return nil }
            return Instance(names: names, key: JSONValue.array(values.map(\.json)).jsonText)
        }
        let group = element.attributes.expr("group")
        func drawn(_ list: [Instance]) throws -> [BeetleNode] {
            // In a `Rows`, one line per match.
            if element.type == "Rows" {
                return try list.map { .element(type: "#row", props: [:], children: try children(element, $0.names, place), key: $0.key) }
            }
            var nodes: [BeetleNode] = []
            for instance in list { try draw(element, instance.names, instance.key, place, &nodes) }
            return nodes
        }
        let nodes = try group.map { try groups($0, instances, place, drawn) } ?? drawn(instances)
        if element.type == "Rows" {
            out.append(.element(type: "Rows", props: try props(element, names, place), children: nodes, key: nil))
        } else { out += nodes }
    }

    /// Matches grouped by a value: a match is in each group its value reaches, groups in value order.
    private func groups(_ expr: BeetleExpr, _ instances: [Instance], _ place: Place, _ draw: ([Instance]) throws -> [BeetleNode]) throws -> [BeetleNode] {
        var groups = OrderedMap<(value: BeetleValue, list: [Instance])>()
        for instance in instances {
            let value = try evaluate(expr, instance.names, place)
            var reached = [value]
            if case .list(let items) = value { reached = items.isEmpty ? [.null] : items }
            for value in reached { groups[value.identity] = (value, (groups[value.identity]?.list ?? []) + [instance]) }
        }
        return try groups.values.enumerated().sorted { a, b in
            let order = BeetleValue.order(a.element.value, b.element.value)
            return order != 0 ? order < 0 : a.offset < b.offset
        }.map { _, group in
            .element(type: "#group", props: ["value": group.value.prop], children: try draw(group.list), key: group.value.identity)
        }
    }

    /// An element once: a declared view drawn in place, or a UI element with its props and children.
    private func draw(_ element: BeetleElement, _ names: Names, _ key: String?, _ place: Place, _ out: inout [BeetleNode]) throws {
        if element.type == BeetleElement.view {
            for case .element(let child) in element.children { try self.element(child, names, place, &out) }
            return
        }
        var key = key
        if let own = element.attributes.expr("key") { key = try evaluate(own, names, place).json.jsonText }
        if let (view, from) = place.program.views[element.type], view.data == nil, let owner = views.programs[from] {
            var inner = Names()
            for parameter in view.parameters {
                // The last of two attributes with one name.
                let value = try element.attributes.last { $0.name == parameter.name && !languageAttributes.contains($0.name) }.map { try attribute($0, names, place) } ?? .null
                inner[parameter.name] = coerced(value, parameter, owner)
            }
            let drawing = Place(program: owner, instance: "\(place.instance)/\(element.type)@\(element.offset)\(key ?? "")")
            var nodes = try draw(view, inner, drawing)
            // All that a view draws stays together in what it is drawn in.
            if nodes.count > 1 { nodes = [.element(type: "Section", props: [:], children: nodes, key: nil)] }
            for node in nodes {
                if case .element(let type, let props, let children, nil) = node { out.append(.element(type: type, props: props, children: children, key: key)) }
                else { out.append(node) }
            }
            return
        }
        out.append(.element(type: element.type, props: try props(element, names, place), children: try children(element, names, place), key: key))
    }

    /// A key given for a table-typed parameter becomes its row.
    private func coerced(_ value: BeetleValue, _ parameter: BeetleParameter, _ program: BeetleProgram) -> BeetleValue {
        guard let type = parameter.type?.name else { return value }
        switch (program.models[type], value) {
        case (.data?, .string), (.data?, .number), (.data?, .record), (.person?, .string): return row(type, value.json, program) ?? .null
        default: return value
        }
    }

    private func children(_ element: BeetleElement, _ names: Names, _ outer: Place) throws -> [BeetleNode] {
        var place = outer
        if element.type == "Form", case .call(let callee, _)? = element.attributes.expr(BeetleWord.does) { place.form = place.program.mutations[callee]?.mutation }
        var out: [BeetleNode] = []
        for child in element.children {
            switch child {
            case .text(let parts):
                let text = try text(parts, names, place)
                if !text.isEmpty { out.append(.text(text)) }
            case .element(let child): try self.element(child, names, place, &out)
            }
        }
        return out
    }

    private func attribute(_ attribute: BeetleAttribute, _ names: Names, _ place: Place) throws -> BeetleValue {
        switch attribute.value {
        case .expr(let expr): try evaluate(expr, names, place)
        case .text(let parts): .string(try text(parts, names, place))
        case .bare: .bool(true)
        default: .null
        }
    }

    private func props(_ element: BeetleElement, _ names: Names, _ place: Place) throws -> [String: JSONValue] {
        var props: [String: JSONValue] = [:]
        func isShown(_ name: String) -> Bool { shownAttributes[element.type]?.contains(name) == true }
        let isControl = element.isControl, shown = element.shown(in: place.program)
        for attribute in element.attributes where !languageAttributes.contains(attribute.name) {
            let isAction = attribute.name == BeetleWord.does
            if isAction || attribute.name == "then", case .expr(let expr) = attribute.value {
                let value = try action(expr, at: attribute.at, isControl: isAction && isControl, names, place)
                // A control on state only sets what it shows, which its `state` prop says.
                if isAction, shown != nil, case .action(let action) = value, case .set = action.kind { continue }
                props[isAction ? "action" : attribute.name] = (isAction ? nil : link(value, place)) ?? value.prop
                continue
            }
            let value = try self.attribute(attribute, names, place)
            if element.type == "Count", attribute.name == "of" { props["of"] = .number(Double(value.members.count)) }
            else if linkAttributes[element.type] == attribute.name || attribute.name == "then", let link = link(value, place) {
                props[attribute.name] = link
            } else { props[attribute.name] = isShown(attribute.name) ? value.shown : value.prop }
        }
        // A line that can move to another `Section`, and what each section gives the lines that move to it.
        if !element.moves.isEmpty, let at = element.at {
            let used = element.moves.reduce(into: Set<String>()) { $0.formUnion($1.names) }.subtracting([BeetleWord.blank])
            let action = BeetleAction(name: "\(BeetleWord.move):\(at.line):\(at.column)", arguments: used.sorted().compactMap { name in names[name].map { (name: name, value: $0) } },
                                      kind: .mutation(from: place.program.path), fills: BeetleWord.blank)
            props["move"] = BeetleValue.action(action).prop
        }
        if !element.takes.isEmpty, let name = element.attributes.bindings?.first?.name {
            props["takes"] = .object(Dictionary(element.takes.map { ("\(BeetleWord.move):\($0.line):\($0.column)", (names[name] ?? .null).prop) }) { $1 })
        }
        guard isControl else { return props }
        // What a client needs beyond what is written: what the control shows, the state it is
        // bound to, and the values an enum offers.
        if let shown {
            let value = try evaluate(shown, names, place)
            props["value"] = isShown("value") ? value.shown : value.prop
            if case .name(let name) = shown, let key = stateKey(name, place) { props["state"] = key.json }
        }
        if element.type == "Text" { props["editable"] = .bool(true) }
        if element.type == "Picker" || element.type == "Bullet", props["options"] == nil, let offered = try offeredEnum(element, shown, names, place) {
            for (_, store) in stores {
                if let values = store.schema.enums[offered] {
                    props["options"] = .array(values.map { BeetleValue.enumeration($0).prop })
                    break
                }
            }
        }
        return props
    }

    /// The enum whose values a `Picker` without `options`, or a `Bullet`, offers: its field's, its parameter's, its state's or its value's.
    private func offeredEnum(_ element: BeetleElement, _ shown: BeetleExpr?, _ names: Names, _ place: Place) throws -> String? {
        if case .text(let parts)? = element["name"], let form = place.form {
            let name = try text(parts, names, place)
            guard let type = form.parameters.first(where: { $0.name == name })?.type?.name,
                  case .enumeration(_, let model)? = place.program.models[type] else { return nil }
            return model
        }
        guard let value = shown ?? element.attributes.expr("value") else { return nil }
        if case .field(let object, let field) = value, case .row(let row) = try evaluate(object, names, place) {
            let isPerson = row.model == "Person", schema = (isPerson ? giving(field) : store(of: row.model))?.schema
            if let schema, let model = isPerson ? schema.people?.stores : row.model, case .reference(_, let target) = schema.place(model, field) { return target }
        }
        if case .name(let name) = value, let type = place.stateTypes[name]?.name, case .enumeration(_, let model)? = place.program.models[type] { return model }
        if case .enumeration(let value) = try evaluate(value, names, place) { return value.enumeration }
        return nil
    }

    // MARK: Data views

    /// A data view's record, about `about` (the row its bare fields are of), or null at the top.
    private func record(_ record: BeetleRecord, _ names: Names, _ about: BeetleValue, _ place: Place) throws -> JSONValue {
        /// A path whose first name nothing binds starts at the row the braces are about.
        func value(_ expr: BeetleExpr) throws -> BeetleValue {
            switch expr {
            case .field(let object, let name): field(try value(object), name)
            case .name(let name) where !about.isNull && names[name] == nil && !place.program.resolves(name): field(about, name)
            default: try evaluate(expr, names, place)
            }
        }
        func inner(_ record: BeetleRecord, _ value: BeetleValue) throws -> JSONValue {
            switch value {
            case .row, .enumeration: try self.record(record, names, value, place)
            default: .null
            }
        }
        var out: [String: JSONValue] = [:]
        for entry in record.entries {
            switch entry {
            case .value(let key, let expr): out[key] = try value(expr).json
            case .path(let key, let expr, let record): out[key] = try inner(record, value(expr))
            case .field(let name, let record):
                let found = field(about, name)
                out[name] = try record.map { try inner($0, found) } ?? found.json
            case .matches(let key, let attributes, let record):
                if let bindings = attributes.bindings {
                    out[key] = .array(try matches(bindings, attributes, names, place).map { names in
                        var row = BeetleValue.null
                        switch names[bindings[0].name] {
                        case .row?, .enumeration?: row = names[bindings[0].name]!
                        default: break
                        }
                        return try self.record(record, names, row, place)
                    })
                } else if let conditions = attributes.conditions("if"), !(try holds(conditions, names, place)) { out[key] = .null }
                else { out[key] = try self.record(record, names, about, place) }
            }
        }
        return .object(out)
    }
}

// MARK: - The names an element uses

private extension BeetleElement {
    /// In its attributes (not `for`, `where` and the other language ones, but `key`), its text, and anywhere among its children.
    func collectNames(_ used: inout Set<String>, whole: Bool = false) {
        for attribute in attributes where whole || attribute.name == "key" || !languageAttributes.contains(attribute.name) {
            switch attribute.value {
            case .expr(let expr): expr.collectNames(&used)
            case .text(let parts): parts.collectNames(&used)
            case .bare: break
            case .bindings(let bindings): for binding in bindings { binding.source.collectNames(&used) }
            case .conditions(let conditions): for condition in conditions { condition.collectNames(&used) }
            case .order(let terms): for term in terms { term.value.collectNames(&used) }
            }
        }
        for child in children {
            switch child {
            case .text(let parts): parts.collectNames(&used)
            case .element(let element): element.collectNames(&used, whole: true)
            }
        }
    }
}

private extension [BeetleText] {
    func collectNames(_ used: inout Set<String>) {
        for case .expr(let expr) in self { expr.collectNames(&used) }
    }
}

extension BeetleExpr {
    func collectNames(_ used: inout Set<String>) {
        switch self {
        case .name(let name): used.insert(name)
        case .literal, .duration: break
        case .template(let parts): parts.collectNames(&used)
        case .list(let items): for item in items { item.collectNames(&used) }
        case .record(let entries): for entry in entries { entry.value.collectNames(&used) }
        case .field(let object, _): object.collectNames(&used)
        case .call(_, let arguments): for argument in arguments { argument.value.collectNames(&used) }
        case .asked(_, let exists): exists.collectNames(&used)
        case .not(let operand), .negative(let operand), .before(let operand): operand.collectNames(&used)
        case .binary(_, let left, let right):
            left.collectNames(&used)
            right.collectNames(&used)
        case .choice(let test, let then, let otherwise):
            for expr in [test, then, otherwise] { expr.collectNames(&used) }
        case .comprehension(let binding, let conditions):
            binding.source.collectNames(&used)
            for condition in conditions { condition.collectNames(&used) }
        case .element(let element): element.collectNames(&used)
        }
    }
}
