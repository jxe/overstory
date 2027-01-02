import Foundation

// Reads Beetle source into its syntax tree: a port of `packages/beetle/src/parse.ts`. The host
// reports what is wrong with a file; here the first mistake ends the reading.

private typealias Unit = UInt16

private func unit(_ character: Unicode.Scalar) -> Unit { Unit(character.value) }
private func isNameStart(_ c: Unit) -> Bool { (0x41...0x5A).contains(c) || (0x61...0x7A).contains(c) || c == 0x5F }
private func isDigit(_ c: Unit) -> Bool { (0x30...0x39).contains(c) }
private func isNamePart(_ c: Unit) -> Bool { isNameStart(c) || isDigit(c) }

private let space = unit(" "), tab = unit("\t"), newline = unit("\n"), carriageReturn = unit("\r")
private let quote = unit("\""), backslash = unit("\\"), openBrace = unit("{"), closeBrace = unit("}")

private struct Line {
    var start: Int
    var end: Int
    var indent: Int
    var isBlank: Bool
    var isComment: Bool
}

private final class Source {
    let text: [Unit]
    private(set) var lines: [Line] = []
    /// The file's lines above the source, which a page's view block has.
    let linesAbove: Int
    /// The notes beside a view's elements, by where each starts: where its line ends.
    var notes: [Int: Int] = [:]
    /// What a note can be about, by where it starts: where its opening ends, and the offset it is known by.
    var openings: [Int: (end: Int, id: Int)] = [:]
    /// The element below a view's own, by the offset of that one.
    var seconds: [Int: BeetleElement] = [:]

    convenience init(_ source: String, linesAbove: Int = 0) { self.init(Array(source.utf16), linesAbove: linesAbove) }

    init(_ text: [Unit], linesAbove: Int) {
        self.linesAbove = linesAbove
        self.text = text
        var start = 0
        while true {
            let next = text[start...].firstIndex(of: newline)
            var end = next ?? text.count
            if end > start, text[end - 1] == carriageReturn { end -= 1 }
            var content = start
            while content < end, text[content] == space || text[content] == tab { content += 1 }
            lines.append(Line(start: start, end: end, indent: content - start, isBlank: content == end,
                              isComment: content + 1 < end && text[content] == unit("/") && text[content + 1] == unit("/")))
            guard let next else { break }
            start = next + 1
        }
    }

    func line(at offset: Int) -> Int {
        var low = 0, high = lines.count - 1
        while low < high {
            let middle = (low + high + 1) / 2
            if lines[middle].start <= offset { low = middle } else { high = middle - 1 }
        }
        return low
    }

    func position(at offset: Int) -> BeetlePosition {
        let line = line(at: offset)
        return BeetlePosition(line: linesAbove + line + 1, column: offset - lines[line].start + 1)
    }
}

/// A position in one stretch of the source, which parsing never reads past.
private struct Cursor {
    let source: Source
    var position: Int
    let end: Int
    /// How deeply expressions, elements and records nest here, so a hostile file can't overflow the stack.
    var depth = 0
    /// It reads a view, whose lines may have a note at their end.
    var hasNotes = false

    init(_ source: Source, _ start: Int, _ end: Int, hasNotes: Bool = false) {
        self.source = source
        self.hasNotes = hasNotes
        position = start
        self.end = end
    }

    var atEnd: Bool { position >= end }
    /// The unit `offset` after the position, or 0 past the end.
    func peek(_ offset: Int = 0) -> Unit { position + offset < end ? source.text[position + offset] : 0 }
    func next(is character: Unicode.Scalar) -> Bool { peek() == unit(character) }
    func starts(with token: String) -> Bool {
        var at = position
        for c in token.utf16 {
            guard at < end, source.text[at] == c else { return false }
            at += 1
        }
        return true
    }

    func failure(_ message: String, at offset: Int? = nil) -> BeetleSyntaxError {
        BeetleSyntaxError(message: message, line: source.position(at: min(offset ?? position, source.text.count)).line)
    }

    /// Skips spaces, line breaks and comments.
    mutating func skipSpace() {
        while position < end {
            let c = source.text[position]
            if c == space || c == tab || c == newline || c == carriageReturn { position += 1 }
            else if starts(with: "//") { skipComment() }
            else if atNote { skipNote() }
            else { break }
        }
    }

    mutating func skipInlineSpace() {
        while position < end, source.text[position] == space || source.text[position] == tab { position += 1 }
    }

    var atNote: Bool { hasNotes && next(is: "|") }

    /// Steps over a note, to the end of its line. It is read once the view's elements are known.
    mutating func skipNote() {
        let start = position
        while position < end, source.text[position] != newline { position += 1 }
        source.notes[start] = position
    }

    mutating func skipComment() {
        while position < end, source.text[position] != newline { position += 1 }
    }

    /// Nothing but spaces and a comment remain on this line.
    var atLineEnd: Bool {
        var c = self
        c.skipInlineSpace()
        return c.atEnd || c.peek() == newline || c.peek() == carriageReturn || c.starts(with: "//") || c.atNote
    }

    var nameHere: String? {
        guard isNameStart(peek()) else { return nil }
        var stop = position + 1
        while stop < end, isNamePart(source.text[stop]) { stop += 1 }
        return String(decoding: source.text[position..<stop], as: UTF16.self)
    }

    mutating func name(_ what: String = "a name") throws -> String {
        guard let name = nameHere else { throw failure("Expected \(what)") }
        position += name.utf16.count
        return name
    }

    /// The next name after spaces, without taking it.
    var nextName: String? {
        var c = self
        c.skipSpace()
        return c.nameHere
    }

    /// Takes `word`, after spaces, when it is the next name.
    mutating func keyword(_ word: String) -> Bool {
        var c = self
        c.skipSpace()
        guard c.nameHere == word else { return false }
        c.position += word.utf16.count
        self = c
        return true
    }

    mutating func accept(_ token: String) -> Bool {
        var c = self
        c.skipSpace()
        guard c.starts(with: token) else { return false }
        c.position += token.utf16.count
        self = c
        return true
    }

    /// Takes a comma; true when it comes before another of the same, and not before a clause such as `sort by`.
    mutating func another() -> Bool {
        guard accept(",") else { return false }
        skipSpace()
        var c = self
        if c.keyword("sort") { return !c.keyword("by") }
        guard c.keyword("where") || c.keyword("limit") else { return true }
        // A name of something, unless what it cuts or asks comes next.
        if let next = c.nextName { return ["in", "and", "or"].contains(next) }
        c.skipSpace()
        guard !c.atEnd else { return true }
        return !["\"", "(", "-"].contains { c.starts(with: $0) } && !(0...9).contains { c.starts(with: String($0)) }
    }

    func looking(at token: String) -> Bool {
        var c = self
        return c.accept(token)
    }

    mutating func expect(_ token: String) throws {
        guard accept(token) else {
            skipSpace()
            throw failure("Expected '\(token)'")
        }
    }

    mutating func finish(_ what: String) throws {
        skipSpace()
        if !atEnd { throw failure("Unexpected text after \(what)") }
    }

    mutating func nested<T>(_ parse: (inout Cursor) throws -> T) throws -> T {
        guard depth < 64 else { throw failure("This nests too deeply") }
        depth += 1
        defer { depth -= 1 }
        return try parse(&self)
    }
}

// MARK: - Expressions

private let comprehensionFunctions: Set<String> = ["count", "exists", "sum", "min", "max"]
private let keywords: Set<String> = ["in", "excludes", "not", "and", "or", "true", "false", "null", "where", "for", "orderBy", "desc", "asc"]
private let durations: [String: Double] = ["ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000]

extension Cursor {
    mutating func expression() throws -> BeetleExpr {
        try nested { c in
            let test = try c.binary(0)
            var ahead = c
            ahead.skipSpace()
            guard ahead.next(is: "?"), ahead.peek(1) != unit("?") else { return test }
            c = ahead
            c.position += 1
            let then = try c.expression()
            try c.expect(":")
            return .choice(test, then: then, otherwise: try c.expression())
        }
    }

    /// Binary operators by how tightly they bind, loosest first: `or`, `and`, comparisons,
    /// membership, `??`, sums, products; those from `loosest` on. `not` covers the comparison or
    /// membership after it: `not x in S`. One call reads every level, to keep the stack small.
    private mutating func binary(_ loosest: Int) throws -> BeetleExpr {
        skipSpace()
        var left: BeetleExpr
        if loosest <= 2, nameHere == "not" {
            position += 3
            left = .not(try nested { try $0.binary(2) })
        } else { left = try unary() }
        while true {
            var c = self
            c.skipSpace()
            var found: (operation: BeetleOperator, level: Int)?
            for level in stride(from: 6, through: loosest, by: -1) {
                if let operation = try c.operation(level) { found = (operation, level); break }
            }
            guard let found else { return left }
            self = c
            left = .binary(found.operation, left, try binary(found.level + 1))
            guard found.level == 3, case .binary(.in, let member, let target) = left, keyword("with") else { continue }
            guard case .field = target else { throw failure("`with` gives a connection's own fields, so it follows a row's connection, such as `me in g.editors with since: today`") }
            left = .asking(.member(member, of: target, try withFields()))
        }
    }

    /// A membership, or something that binds tighter, as a mutation's line starts with.
    mutating func membership() throws -> BeetleExpr { try binary(3) }

    /// `name: value, …` after `with`, as long as names follow the commas.
    private mutating func withFields() throws -> [BeetleArgument] {
        var fields: [BeetleArgument] = []
        while true {
            skipSpace()
            let name = try name("a field name")
            try expect(":")
            fields.append(BeetleArgument(name: name, value: try binary(4)))
            var c = self
            guard c.accept(",") else { return fields }
            c.skipSpace()
            let next = c
            guard let name = c.nameHere, !keywords.contains(name) else { return fields }
            c.position += name.utf16.count
            c.skipInlineSpace()
            guard c.next(is: ":") else { return fields }
            self = next
        }
    }

    private mutating func operation(_ level: Int) throws -> BeetleOperator? {
        func symbol(_ c: inout Cursor, _ token: String, _ found: BeetleOperator) -> BeetleOperator? {
            guard c.starts(with: token) else { return nil }
            c.position += token.utf16.count
            return found
        }
        func word(_ c: inout Cursor, _ token: String, _ found: BeetleOperator) -> BeetleOperator? {
            guard c.nameHere == token else { return nil }
            c.position += token.utf16.count
            return found
        }
        switch level {
        case 0: return word(&self, "or", .or)
        case 1: return word(&self, "and", .and)
        case 2:
            for two in [BeetleOperator.equal, .unequal, .atMost, .atLeast] {
                if let found = symbol(&self, two.rawValue, two) { return found }
            }
            if next(is: "<"), peek(1) == unit("/") { return nil }
            return symbol(&self, "=", .equal) ?? symbol(&self, "<", .less) ?? symbol(&self, ">", .more)
        case 3:
            if let found = word(&self, "in", .in) ?? word(&self, "excludes", .excludes)
                ?? symbol(&self, "∈", .in) ?? symbol(&self, "∉", .notIn) { return found }
            if nameHere == "not" {
                var c = self
                c.position += 3
                if c.nextName == "in" { throw failure("Write `not x in S` or `x ∉ S` for not-in") }
            }
            return nil
        case 4: return symbol(&self, "??", .otherwise)
        case 5:
            if next(is: "-"), peek(1) == unit(">") { return nil }
            return symbol(&self, "+", .plus) ?? symbol(&self, "-", .minus)
        default:
            if next(is: "/"), peek(1) == unit("/") { return nil }
            return symbol(&self, "*", .times) ?? symbol(&self, "/", .over)
        }
    }

    private mutating func unary() throws -> BeetleExpr {
        skipSpace()
        if next(is: "-"), peek(1) != unit(">") {
            position += 1
            return .negative(try nested { try $0.unary() })
        }
        if starts(with: BeetleWord.before) {
            position += BeetleWord.before.utf16.count
            return .before(try postfix())
        }
        return try postfix()
    }

    /// A primary expression followed by fields.
    mutating func postfix() throws -> BeetleExpr {
        var expr = try primary()
        while true {
            var c = self
            c.skipSpace()
            guard c.next(is: "."), isNameStart(c.peek(1)) else { return expr }
            c.position += 1
            expr = .field(expr, try c.name())
            self = c
        }
    }

    private mutating func primary() throws -> BeetleExpr {
        skipSpace()
        let start = position
        switch peek() {
        case unit("("):
            position += 1
            let inner = try expression()
            try expect(")")
            return inner
        case quote: return .literal(.string(try string()))
        case let c where isDigit(c): return try number()
        case unit("["):
            position += 1
            var items: [BeetleExpr] = []
            if !accept("]") {
                repeat { items.append(try expression()) } while accept(",")
                try expect("]")
            }
            return .list(items)
        case openBrace: return .record(try record())
        case unit("<") where isNameStart(peek(1)): return .element(try element())
        default: break
        }
        guard let name = nameHere else { throw failure(atEnd ? "Expected an expression" : "Unexpected '\(String(decoding: [peek()], as: UTF16.self))'") }
        position += name.utf16.count
        switch name {
        case "true": return .literal(.bool(true))
        case "false": return .literal(.bool(false))
        case "null": return .literal(.null)
        case _ where keywords.contains(name): throw failure("'\(name)' can't start an expression", at: start)
        default:
            guard next(is: "(") else { return .name(name) }
            let arguments = try arguments(of: name)
            // A table's name starts with a capital, a rule's or a function's doesn't.
            let isRow = (0x41...0x5A).contains(source.text[start]) && !arguments.isEmpty && arguments.allSatisfy { $0.name != nil }
            return isRow ? .asking(.row(name, arguments)) : .call(name, arguments)
        }
    }

    private mutating func number() throws -> BeetleExpr {
        let start = position
        while isDigit(peek()) { position += 1 }
        if next(is: "."), isDigit(peek(1)) {
            position += 1
            while isDigit(peek()) { position += 1 }
        }
        let value = Double(String(decoding: source.text[start..<position], as: UTF16.self)) ?? 0
        guard isNamePart(peek()) else { return .literal(.number(value)) }
        guard let suffix = nameHere, let unit = durations[suffix] else { throw failure("Expected a number, or a duration such as 16ms, 5m or 7d", at: start) }
        position += suffix.utf16.count
        return .duration(value * unit)
    }

    /// `(a, name: b)`, the cursor at its opening parenthesis.
    mutating func arguments(of callee: String) throws -> [BeetleArgument] {
        position += 1
        var arguments: [BeetleArgument] = []
        if !accept(")") {
            repeat { arguments.append(try argument(of: callee)) } while accept(",")
            try expect(")")
        }
        return arguments
    }

    private mutating func argument(of callee: String) throws -> BeetleArgument {
        skipSpace()
        let ranges = comprehensionFunctions.contains(callee)
        if ranges, next(is: "(") {
            var c = self
            if let (name, pair) = c.pairNames(), c.keyword("in") {
                self = c
                return BeetleArgument(value: try comprehension(name, pair))
            }
        }
        if let name = nameHere, !keywords.contains(name) {
            var c = self
            c.position += name.utf16.count
            c.skipInlineSpace()
            if c.next(is: ":") {
                self = c
                position += 1
                return BeetleArgument(name: name, value: try expression())
            }
            if ranges, c.keyword("in") {
                self = c
                return BeetleArgument(value: try comprehension(name, nil))
            }
        }
        return BeetleArgument(value: try expression())
    }

    private mutating func comprehension(_ name: String, _ pair: String?) throws -> BeetleExpr {
        let source = try postfix()
        return .comprehension(BeetleBinding(name: name, pair: pair, source: source), keyword("where") ? try conditions() : [])
    }

    private mutating func record() throws -> [(name: String, value: BeetleExpr)] {
        try expect("{")
        var entries: [(name: String, value: BeetleExpr)] = []
        if !accept("}") {
            repeat {
                if looking(at: "}") { break } // a trailing comma
                skipSpace()
                let name = try name("a field name")
                try expect(":")
                entries.append((name, try expression()))
            } while accept(",")
            try expect("}")
        }
        return entries
    }

    private mutating func escape() throws -> Unit {
        let next = peek(1)
        if position + 1 >= end { throw failure("Unfinished escape") }
        position += 2
        return next == unit("n") ? newline : next == unit("t") ? tab : next
    }

    mutating func string() throws -> String {
        let start = position
        position += 1
        var value: [Unit] = []
        while true {
            if atEnd || peek() == newline { throw failure("Unterminated text", at: start) }
            if peek() == quote {
                position += 1
                return String(decoding: value, as: UTF16.self)
            }
            if peek() == backslash { value.append(try escape()) } else {
                value.append(peek())
                position += 1
            }
        }
    }

    /// Quoted attribute text, which may hold `{expression}`.
    private mutating func template() throws -> [BeetleText] {
        let start = position
        position += 1
        var parts: [BeetleText] = []
        var text: [Unit] = []
        func flush(_ parts: inout [BeetleText], _ text: inout [Unit]) {
            if !text.isEmpty { parts.append(.text(String(decoding: text, as: UTF16.self))) }
            text = []
        }
        while true {
            if atEnd || peek() == newline { throw failure("Unterminated text", at: start) }
            switch peek() {
            case quote:
                position += 1
                flush(&parts, &text)
                return parts
            case backslash: text.append(try escape())
            case openBrace:
                flush(&parts, &text)
                position += 1
                parts.append(.expr(try expression()))
                try expect("}")
            case let c:
                text.append(c)
                position += 1
            }
        }
    }

    mutating func conditions() throws -> [BeetleExpr] {
        var result = [try expression()]
        while another() { result.append(try expression()) }
        return result
    }

    /// `(name, pair)`, the cursor at its parenthesis; nil when it is something else.
    private mutating func pairNames() -> (String, String)? {
        var names: [String] = []
        position += 1
        for close in [",", ")"] {
            skipSpace()
            guard let name = nameHere, !keywords.contains(name) else { return nil }
            position += name.utf16.count
            names.append(name)
            guard accept(close) else { return nil }
        }
        return (names[0], names[1])
    }

    mutating func bindings() throws -> [BeetleBinding] {
        var result: [BeetleBinding] = []
        repeat {
            skipSpace()
            var first = "", pair: String?
            if next(is: "(") {
                guard let names = pairNames() else { throw failure("Expected two names, such as (person, pair)") }
                (first, pair) = (names.0, names.1)
            } else { first = try name("a name to bind") }
            guard keyword("in") else { throw failure("Expected 'in'") }
            result.append(BeetleBinding(name: first, pair: pair, source: try postfix()))
        } while another()
        return result
    }

    /// The attributes an `each` stands for, or the rows of an `all`: `where …, sort by …, limit n`, each
    /// optional and its comma too.
    mutating func clauses() throws -> (conditions: [BeetleExpr], order: [BeetleOrder], limit: BeetleExpr?) {
        let conditions = keyword("where") ? try conditions() : []
        var order: [BeetleOrder] = []
        if keyword("sort") {
            guard keyword("by") else { throw failure("Expected 'sort by'") }
            order = try self.order()
        }
        let limit = keyword("limit") ? try expression() : nil
        if let late = nextName, ["where", "sort", "limit"].contains(late) { throw failure("These go in the order where, sort by, limit") }
        return (conditions, order, limit)
    }

    /// What follows a `let`'s `=`, to the end of its lines: `all …`, or a value with further conditions on lines of their own.
    mutating func letBody() throws -> (rows: BeetleRows?, conditions: [BeetleExpr]) {
        skipSpace()
        if nameHere == "all" {
            var c = self
            c.position += 3
            if c.nextName != nil || c.looking(at: "(") {
                self = c
                let found = try bindings()
                guard found.count == 1 else { throw failure("A let names the rows of one table or connection: all g in Guide") }
                let clauses = try clauses()
                try finish("the rows")
                return (BeetleRows(binding: found[0], conditions: clauses.conditions, order: clauses.order, limit: clauses.limit), [])
            }
        }
        var values: [BeetleExpr] = []
        repeat {
            values.append(try expression())
            if !atLineEnd { try finish("the value") }
            skipSpace()
        } while !atEnd
        return (nil, values)
    }

    mutating func order() throws -> [BeetleOrder] {
        var result: [BeetleOrder] = []
        repeat {
            let value = try expression()
            let descending = keyword("desc")
            if !descending { _ = keyword("asc") }
            result.append(BeetleOrder(value: value, descending: descending))
        } while another()
        return result
    }
}

// MARK: - Data views

extension Cursor {
    mutating func data() throws -> BeetleRecord { try nested { try $0.dataRecord() } }

    private mutating func dataRecord() throws -> BeetleRecord {
        try expect("{")
        let start = position - 1
        var entries: [BeetleEntry] = []
        while true {
            var separated = false, comma = false
            while !atEnd {
                if peek() == newline { separated = true }
                if next(is: ",") {
                    if comma { throw failure("Expected an entry between the commas") }
                    comma = true
                } else if starts(with: "//") {
                    skipComment()
                    continue
                } else if atNote {
                    skipNote()
                    continue
                } else if ![space, tab, newline, carriageReturn].contains(peek()) { break }
                position += 1
            }
            if next(is: "}") {
                position += 1
                return BeetleRecord(offset: start, entries: entries)
            }
            if atEnd { throw failure("Expected '}'") }
            if !entries.isEmpty, !separated, !comma { throw failure("Expected ',', a new line or '}' after the entry") }
            let at = position
            let entry = try entry()
            entries.append(entry)
            let opened: (at: Int, record: BeetleRecord)? = switch entry {
            // A list's note is beside its record, which may be on a line below the key.
            case .matches(_, let attributes, let record) where attributes.isEmpty: (record.offset, record)
            case .matches(_, _, let record): (at, record)
            case .field(_, let record?): (at, record)
            case .field, .value, .path: nil
            }
            if let opened { source.openings[opened.at] = (source.lines[source.line(at: opened.record.offset)].end, opened.record.offset) }
        }
    }

    /// An attribute, `name=…`, comes next, on this line if `inline`.
    private func atAttribute(inline: Bool = false) -> Bool {
        var c = self
        if inline { c.skipInlineSpace() } else { c.skipSpace() }
        guard let name = c.nameHere else { return false }
        let length = name.utf16.count
        return c.peek(length) == unit("=") && c.peek(length + 1) != unit("=")
    }

    /// A note is on the line of the `{` that comes next.
    private var hasNoteBeside: Bool {
        var c = self
        c.skipSpace()
        var isQuoted = false
        while !c.atEnd, c.peek() != newline {
            if isQuoted, c.peek() == backslash { c.position += 1 }
            else if c.peek() == quote { isQuoted.toggle() }
            else if !isQuoted, c.starts(with: "//") { return false }
            else if !isQuoted, c.next(is: "|") { return true }
            c.position += 1
        }
        return false
    }

    private mutating func entry() throws -> BeetleEntry {
        let key = try name("an entry: a field name, or key: value")
        skipInlineSpace()
        guard next(is: ":") else { return .field(key, next(is: "{") ? try data() : nil) }
        position += 1
        let word = nextName
        if word == "for" || (word == "if" && !atAttribute()) {
            throw failure("A list of records is written key: [ { … } ] with | each … beside the record, and a conditional record key: { … }  | if …")
        }
        if word == "if" {
            skipSpace()
            let condition = try attribute()
            return .matches(key, [condition], try data())
        }
        var list = self
        if list.accept("["), list.atAttribute() {
            self = list
            var attributes: [BeetleAttribute] = []
            while atAttribute() {
                skipSpace()
                attributes.append(try attribute())
            }
            let record = try data()
            try expect("]")
            return .matches(key, attributes, record)
        }
        // `[ { … } ]` with a note beside the record is a list of records. Without one it is a list of values.
        list = self
        if list.accept("["), list.hasNotes, list.looking(at: "{"), list.hasNoteBeside {
            self = list
            let record = try data()
            try expect("]")
            return .matches(key, [], record)
        }
        if looking(at: "{") {
            let record = try data()
            // The form before 2026-11-19 puts a list's attributes after its record.
            var attributes: [BeetleAttribute] = []
            while atAttribute(inline: true) {
                skipInlineSpace()
                attributes.append(try attribute())
            }
            return attributes.isEmpty ? .field(key, record) : .matches(key, attributes, record)
        }
        let value = try expression()
        var c = self
        c.skipInlineSpace()
        guard c.next(is: "{") else { return .value(key, value) }
        self = c
        return .path(key, value, try data())
    }
}

// MARK: - Elements

extension Cursor {
    mutating func element() throws -> BeetleElement { try nested { try $0.parseElement() } }

    private mutating func parseElement() throws -> BeetleElement {
        skipSpace()
        let start = position
        try expect("<")
        let type = try name("an element type")
        var attributes: [BeetleAttribute] = []
        while true {
            skipSpace()
            if accept("/>") {
                source.openings[start] = (position, start)
                return BeetleElement(type: type, offset: start, attributes: beetleAttributesNow(type, attributes), children: [])
            }
            if accept(">") {
                source.openings[start] = (position, start)
                return BeetleElement(type: type, offset: start, attributes: beetleAttributesNow(type, attributes), children: try children(of: type))
            }
            if atEnd { throw failure("Unclosed <\(type)>", at: start) }
            attributes.append(try attribute())
        }
    }

    private mutating func attribute() throws -> BeetleAttribute {
        let name = try name("an attribute name")
        guard accept("=") else { return BeetleAttribute(name: name, value: .bare) }
        skipSpace()
        if peek() == quote { return BeetleAttribute(name: name, value: .text(try template())) }
        guard next(is: "{") else { throw failure("Expected text or {expression} for \(name)") }
        position += 1
        // An expression starts inside the parentheses around it.
        var inside = self
        repeat { inside.skipSpace() } while inside.accept("(")
        let value: BeetleAttribute.Value = switch name {
        case "for": .bindings(try bindings())
        case "where", "if": .conditions(try conditions())
        case "orderBy": .order(try order())
        default: .expr(try expression())
        }
        try expect("}")
        return BeetleAttribute(name: name, value: value, at: source.position(at: inside.position))
    }

    private mutating func children(of type: String) throws -> [BeetleChild] {
        var children: [BeetleChild] = []
        var run: [BeetleText] = []
        var text: [Unit] = []
        func endText(_ run: inout [BeetleText], _ text: inout [Unit]) {
            if !text.isEmpty { run.append(.text(String(decoding: text, as: UTF16.self))) }
            text = []
        }
        func flush(_ children: inout [BeetleChild], _ run: inout [BeetleText], _ text: inout [Unit]) {
            endText(&run, &text)
            let parts = normalized(run)
            if !parts.isEmpty { children.append(.text(parts)) }
            run = []
        }
        while true {
            if atEnd { throw failure("Expected </\(type)>") }
            if starts(with: "</") {
                flush(&children, &run, &text)
                let start = position
                position += 2
                let closing = try name("an element type")
                if closing != type { throw failure("Expected </\(type)>, found </\(closing)>", at: start) }
                try expect(">")
                return children
            }
            if next(is: "<") {
                flush(&children, &run, &text)
                children.append(.element(try element()))
            } else if starts(with: "//"), startsLine {
                // A comment between two lines of text parts them, as an element does.
                flush(&children, &run, &text)
                skipComment()
            } else if atNote {
                skipNote()
            } else if next(is: "{") {
                endText(&run, &text)
                position += 1
                run.append(.expr(try expression()))
                try expect("}")
            } else if peek() == backslash {
                text.append(try escape())
            } else {
                text.append(peek())
                position += 1
            }
        }
    }

    /// Only spaces stand before the position on its line.
    private var startsLine: Bool {
        var at = position - 1
        while at >= 0, source.text[at] != newline {
            if source.text[at] != space, source.text[at] != tab { return false }
            at -= 1
        }
        return true
    }
}

private func isSpace(_ c: Unit) -> Bool {
    switch c {
    case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
    default: false
    }
}

/// Element text: runs of space collapse to one, and the run's ends are trimmed.
private func normalized(_ parts: [BeetleText]) -> [BeetleText] {
    var result = parts.map { part -> BeetleText in
        guard case .text(let text) = part else { return part }
        var out: [Unit] = []
        for c in text.utf16 {
            if !isSpace(c) { out.append(c) } else if out.last != space { out.append(space) }
        }
        return .text(String(decoding: out, as: UTF16.self))
    }
    if case .text(let first)? = result.first, first.hasPrefix(" ") { result[0] = .text(String(first.dropFirst())) }
    if case .text(let last)? = result.last, last.hasSuffix(" ") { result[result.count - 1] = .text(String(last.dropLast())) }
    return result.filter { if case .text("") = $0 { false } else { true } }
}

/// JavaScript's `trim`.
func beetleTrimmed(_ text: String) -> String {
    let units = Array(text.utf16)
    guard let first = units.firstIndex(where: { !isSpace($0) }), let last = units.lastIndex(where: { !isSpace($0) }) else { return "" }
    return String(decoding: units[first...last], as: UTF16.self)
}

// MARK: - Declarations

extension Cursor {
    private mutating func parameters() throws -> [BeetleParameter] {
        try expect("(")
        var result: [BeetleParameter] = []
        if accept(")") { return result }
        repeat {
            skipSpace()
            let name = try name("a parameter name")
            result.append(BeetleParameter(name: name, type: accept(":") ? try type() : nil))
        } while accept(",")
        try expect(")")
        return result
    }

    private mutating func type() throws -> BeetleType {
        skipSpace()
        if next(is: "[") {
            position += 1
            skipSpace()
            let type = BeetleType(name: try name("a type"), arity: .many)
            try expect("]")
            return type
        }
        let of = try name("a type")
        if next(is: "?") { position += 1; return BeetleType(name: of, arity: .optional) }
        if starts(with: "[]") { position += 2; return BeetleType(name: of, arity: .many) }
        return BeetleType(name: of, arity: .one)
    }

    /// After a header's `:`, only a comment may follow on its line.
    private mutating func headerEnd() throws {
        try expect(":")
        if !atLineEnd { throw failure("Nothing follows ':' on its line; the body goes on the lines below, indented") }
    }

    mutating func declaration(_ first: Int, _ last: Int) throws -> BeetleDeclaration {
        if next(is: "<") {
            hasNotes = true
            let element = try element()
            try finish("the element (a view block has at most one)")
            return .element(element)
        }
        let word = try name("a declaration (import, from, view, panel, footer, let, mutation, table or enum)")
        switch word {
        case "import", "from":
            skipSpace()
            var path = ""
            if peek() == quote { path = try string() } else {
                let start = position
                while !atEnd, !isSpace(peek()) { position += 1 }
                path = String(decoding: source.text[start..<position], as: UTF16.self)
            }
            if path.isEmpty { throw failure("Expected a path, such as data/schema.beetle") }
            var picks: [(name: String, as: String)]?
            if word == "from" {
                guard keyword("import") else { throw failure("Expected import and the names to take from \(path)") }
                var list: [(name: String, as: String)] = []
                repeat {
                    skipSpace()
                    let name = try name("a name to import, or view")
                    var given = name
                    if keyword("as") {
                        skipSpace()
                        given = try self.name()
                    }
                    list.append((name, given))
                } while accept(",")
                picks = list
            }
            try finish("the import")
            return .use(BeetleImport(path: path, picks: picks))
        case "view", "panel", "footer":
            let part = BeetleView.Part(rawValue: word)
            hasNotes = true
            skipInlineSpace()
            let name = nameHere == "for" ? nil : nameHere
            position += name?.utf16.count ?? 0
            var view = BeetleView(name: name, parameters: looking(at: "(") ? try parameters() : [])
            if keyword("for") {
                if name != nil { throw failure("A \(word) for a table's rows has no name") }
                skipSpace()
                let row = try self.name("a name for the row")
                guard keyword("in") else { throw failure("Expected 'in'") }
                skipSpace()
                view.rows = .init(name: row, table: try self.name("a table"), conditions: keyword("where") ? try conditions() : [])
                try headerEnd()
                if looking(at: "{") { throw failure("A \(word) for a table's rows draws an element, not data") }
                view.part = part
                try body(of: &view, first, last)
                return .view(view)
            }
            if let part { throw failure("\(part.rawValue) is for a table's rows: \(part.rawValue) for g in Game:") }
            if !looking(at: "{") {
                try expect(":")
                skipInlineSpace()
                if !next(is: "{"), !atLineEnd { throw failure("Nothing follows ':' on its line; the body goes on the lines below, indented") }
            }
            if looking(at: "{") {
                view.data = try data()
                try finish("the data view")
            } else if let braces = dataStart(first, last) {
                // A data view's `let` lines come before its braces.
                try body(of: &view, first, braces - 1, isData: true)
                if view.hasEvents || !view.state.isEmpty { throw failure("A data view has let lines, and no state or actions") }
                position = source.lines[braces].start
                view.data = try data()
                try finish("the data view")
            } else { try body(of: &view, first, last) }
            return .view(view)
        case "let":
            skipSpace()
            let name = try name()
            let parameters = next(is: "(") ? try parameters() : []
            try expect("=")
            let body = try letBody()
            return .rule(BeetleRule(name: name, parameters: parameters, conditions: body.conditions, rows: body.rows, isLet: true))
        case "rule":
            skipSpace()
            let name = try name("a rule name")
            let parameters = try parameters()
            try headerEnd()
            let conditions = try items(first + 1, last).map { item in
                var c = item
                let condition = try c.expression()
                try c.finish("the condition")
                return condition
            }
            return .rule(BeetleRule(name: name, parameters: parameters, conditions: conditions))
        case "mutation":
            skipSpace()
            var mutation = BeetleMutation(name: try name("a mutation name"), parameters: try parameters())
            skipSpace()
            if keyword("as") || keyword("for") {
                skipSpace()
                let table = try name("a table name")
                try expect(".")
                mutation.rowAction = (table, try name("create, edit, delete or move"))
            }
            // The host says what is wrong with a mutation's body; a line that doesn't read says nothing here.
            mutation.lines = (try? items(first + 1, last))?.compactMap { item in
                var line = item
                return try? line.mutationLine()
            } ?? []
            return .mutation(mutation)
        case "table", "main", "connection", "my", "session", "enum", "re":
            if ["main", "connection", "my", "session"].contains(word), !keyword("table") { throw failure("Expected 'table' after '\(word)'") }
            skipSpace()
            let name = try name("a table name")
            guard word == "enum" else {
                var table = BeetleTable(name: name, kind: word == "my" || word == "session" ? .state : .data)
                if word == "table", name == "Person" {
                    for item in try items(first + 1, last) {
                        var line = item
                        // The schema checker says what is wrong with a field; one that doesn't read has no first value here.
                        if let (field, value) = try? line.firstValue() { table.firstValues[field] = value }
                    }
                }
                return .table(table)
            }
            let values = try items(first + 1, last).compactMap { item -> String? in
                var c = item
                if c.peek() == quote { return try c.string() }
                if c.starts(with: "...") { return nil }
                let value = try c.name("a value name")
                c.skipInlineSpace()
                return c.atLineEnd || c.next(is: "{") || c.keyword("as") ? value : nil
            }
            return .table(BeetleTable(name: name, kind: .enumeration, values: values))
        default: throw failure("Expected import, view, panel, footer, let, mutation, table or enum, found '\(word)'")
        }
    }

    /// A table's field and its default, in `role: Role (inverse Role.people[]) = Member`; nil for
    /// any line without one.
    private mutating func firstValue() throws -> (String, BeetleExpr)? {
        let field = try name("a field name")
        try expect(":")
        skipSpace()
        _ = try name("a type")
        while let more = nextName, more != "as" {
            skipSpace()
            position += more.utf16.count
        }
        _ = accept("?")
        if accept("[") { try expect("]") }
        if accept("(") {
            while !atEnd, !next(is: ")") { position += 1 }
            try expect(")")
        }
        guard accept("=") else { return nil }
        return (field, try expression())
    }

    /// A mutation's line when it is `fact = value`; nil for any other.
    private mutating func mutationLine() throws -> BeetleLine? {
        if let word = nameHere, ["if", "for", "each", "let", "not", "new"].contains(word) { return nil }
        let fact = try membership()
        guard looking(at: "="), !looking(at: "==") else { return nil }
        try expect("=")
        let value = try expression()
        try finish("the fact")
        return BeetleLine(fact, negated: false, when: value)
    }

    /// The line a data view's braces start on, when `let` lines come before them.
    private func dataStart(_ first: Int, _ last: Int) -> Int? {
        var base: Int?, hasLets = false
        for index in first + 1..<max(first + 1, last + 1) {
            let line = source.lines[index]
            if line.isBlank || line.isComment { continue }
            if line.indent > base ?? line.indent { continue }
            base = base ?? line.indent
            let c = Cursor(source, line.start + line.indent, line.end)
            if c.next(is: "{") { return hasLets ? index : nil }
            guard let word = c.nameHere, viewLineWords.contains(word) else { return nil }
            hasLets = true
        }
        return nil
    }

    /// `isData`: only the lines before a data view's braces, which have no element.
    private mutating func body(of view: inout BeetleView, _ first: Int, _ last: Int, isData: Bool = false) throws {
        var base: Int?
        var index = first + 1
        // A panel or footer has one or more elements.
        var elements: [BeetleElement] = []
        while index <= last {
            let line = source.lines[index]
            if line.isBlank { index += 1; continue }
            let start = line.start + line.indent
            var c = Cursor(source, start, source.lines[last].end, hasNotes: true)
            if c.atNote {
                c.skipNote()
                index += 1
                continue
            }
            if line.indent != base ?? line.indent { throw failure("This line's indentation doesn't match the lines above it", at: line.start) }
            base = line.indent
            if line.isComment { index += 1; continue }
            guard elements.isEmpty, let word = c.nameHere, viewLineWords.contains(word) else {
                let element = try c.element()
                if view.part != nil {
                    elements.append(element)
                    c.skipInlineSpace()
                    if c.atNote { c.skipNote() }
                    if !c.atLineEnd { throw c.failure("Unexpected text after the element") }
                    repeat { index += 1 } while index <= last && source.lines[index].start <= c.position
                    continue
                }
                view.body = element
                c.skipSpace()
                if c.next(is: "<") { source.seconds[element.offset] = try c.element() }
                try c.finish("the view's element (a view has one)")
                return
            }
            let end = itemEnd(source, index, last, line.indent)
            c = Cursor(source, start + word.utf16.count, source.lines[end].end)
            if word == "state" || word == "keep" {
                c.skipSpace()
                let name = try c.name()
                let type = c.accept(":") ? try c.type() : nil
                // A type that may be empty needs no first value.
                let isEmpty = if case .optional? = type?.arity { !c.looking(at: "=") } else { false }
                if !isEmpty { try c.expect("=") }
                view.state.append(.init(name: name, type: type, value: isEmpty ? .literal(.null) : try c.expression(), isKept: word == "keep"))
                try c.finish("\(word) \(name)")
            } else if word == "let" {
                c.skipSpace()
                let name = try c.name()
                try c.expect("=")
                let body = try c.letBody()
                view.lets.append(.init(name: name, rows: body.rows, conditions: body.conditions, place: view.state.count))
            } else { view.hasEvents = true }
            index = end + 1
        }
        if let part = view.part, let first = elements.first {
            view.body = BeetleElement(type: part.element, offset: first.offset, attributes: [], children: elements.map { .element($0) })
        }
        if base == nil, !isData { throw failure("Expected the view's element") }
    }

    /// A body's lines at its own indentation, each with the lines indented past it.
    private func items(_ first: Int, _ last: Int) throws -> [Cursor] {
        var result: [Cursor] = []
        var base: Int?
        var index = first
        while index <= last {
            let line = source.lines[index]
            if line.isBlank { index += 1; continue }
            if line.indent != base ?? line.indent { throw failure("This line's indentation doesn't match the lines above it", at: line.start) }
            base = line.indent
            let end = line.isComment ? index : itemEnd(source, index, last, line.indent)
            if !line.isComment { result.append(Cursor(source, line.start + line.indent, source.lines[end].end)) }
            index = end + 1
        }
        return result
    }
}

private let viewLineWords: Set<String> = ["state", "keep", "let", "on", "every"]

/// The last line of the item at `first`: the lines after it that are indented past `indent`.
private func itemEnd(_ source: Source, _ first: Int, _ last: Int, _ indent: Int) -> Int {
    var end = first
    for index in first + 1..<max(first + 1, last + 1) {
        let line = source.lines[index]
        if line.isBlank { continue }
        if line.indent <= indent { break }
        end = index
    }
    return end
}

// MARK: - Notes

/// Gives each note beside a view's element, list or record to it, as the attributes that say the
/// same: `| each g in games` is `for={g in games}`, and an element with `else` beside it becomes
/// the `else` of the one before.
private struct BeetleNotes {
    private let source: Source
    private var given: [Int: [BeetleAttribute]] = [:]
    private var elses: Set<Int> = []

    init(_ source: Source) throws {
        self.source = source
        guard !source.notes.isEmpty else { return }
        let openings = source.openings.map { (start: $0.key, end: $0.value.end, id: $0.value.id) }.sorted { $0.start < $1.start }
        let notes = source.notes.sorted { $0.key < $1.key }
        // The source with everything but the notes blanked out, so that one note can go on over lines.
        var text = source.text.map { $0 == newline ? newline : space }
        var groups: [(start: Int, end: Int)] = []
        for (start, end) in notes {
            text.replaceSubrange(start + 1..<end, with: source.text[start + 1..<end])
            let content = source.text[start + 1..<end].prefix { $0 == space || $0 == tab }
            let goesOn = (content.count >= 2 || content.first == tab) && start + 1 + content.count < end
            if goesOn, !groups.isEmpty { groups[groups.count - 1].end = end } else { groups.append((start, end)) }
        }
        let said = Source(text, linesAbove: source.linesAbove)
        for group in groups {
            let line = source.lines[source.line(at: group.start)].start
            var c = Cursor(said, group.start + 1, group.end)
            func failure(_ message: String) -> BeetleSyntaxError { c.failure(message, at: group.start) }
            // The first thing that starts on the line, or whose opening goes on there.
            let target = openings.first { $0.start >= line && $0.start < group.start } ?? openings.last { $0.start < line && $0.end > line }
            c.skipSpace()
            guard let word = c.nameHere, ["each", "if", "else"].contains(word) else {
                throw failure("A note says each, if or else. One that goes on from the line above has two or more spaces after its |")
            }
            guard let target else { throw failure("Nothing starts on this line for the note to cover") }
            guard given[target.id] == nil, !elses.contains(target.id) else { throw failure("This already has a note") }
            c.position += word.utf16.count
            var attributes: [BeetleAttribute] = []
            if word == "each" {
                attributes.append(BeetleAttribute(name: "for", value: .bindings(try c.bindings())))
                let clauses = try c.clauses()
                if !clauses.conditions.isEmpty { attributes.append(BeetleAttribute(name: "where", value: .conditions(clauses.conditions))) }
                if !clauses.order.isEmpty { attributes.append(BeetleAttribute(name: "orderBy", value: .order(clauses.order))) }
                if let limit = clauses.limit { attributes.append(BeetleAttribute(name: "limit", value: .expr(limit))) }
            } else if word == "if" { attributes.append(BeetleAttribute(name: "if", value: .conditions(try c.conditions()))) }
            try c.finish("the note")
            if word == "else" { elses.insert(target.id) } else { given[target.id] = attributes }
        }
    }

    func beside(_ declarations: [BeetleDeclaration]) throws -> [BeetleDeclaration] {
        guard !source.notes.isEmpty || !source.seconds.isEmpty else { return declarations }
        var result: [BeetleDeclaration] = []
        for declaration in declarations {
            switch declaration {
            case .element(let element):
                // An element on its own in a page's block may have one drawn otherwise below it.
                if elses.contains(element.offset), case .element(let before)? = result.last {
                    result[result.count - 1] = .element(try self.element(before, otherwise: element))
                } else { result.append(.element(try self.element(element))) }
            case .view(var view):
                if view.part != nil {
                    let drawn = try children(view.body?.children ?? [])
                    view.body?.children = drawn
                } else if let body = view.body {
                    let second = source.seconds[body.offset]
                    if let second, !elses.contains(second.offset) { throw failure("A view has one element, and below it at most another with else beside it", second.offset) }
                    view.body = try element(body)
                    if let second { view.body = try element(view.body!, otherwise: second) }
                }
                if let data = view.data { view.data = try record(data) }
                result.append(.view(view))
            default: result.append(declaration)
            }
        }
        return result
    }

    private func failure(_ message: String, _ offset: Int) -> BeetleSyntaxError {
        BeetleSyntaxError(message: message, line: source.position(at: offset).line)
    }

    /// `before`, whose own notes are in place, with the element drawn in its stead.
    private func element(_ before: BeetleElement, otherwise other: BeetleElement) throws -> BeetleElement {
        guard before["for"] != nil || before["if"] != nil, before["else"] == nil else { throw alone(other) }
        var before = before
        before.attributes.append(BeetleAttribute(name: "else", value: .expr(.element(try within(other)))))
        return before
    }

    private func alone(_ other: BeetleElement) -> BeetleSyntaxError { failure("else follows an element with each or if beside it", other.offset) }

    private func element(_ element: BeetleElement) throws -> BeetleElement {
        if elses.contains(element.offset) { throw alone(element) }
        return try within(element)
    }

    private func within(_ element: BeetleElement) throws -> BeetleElement {
        var element = element
        if let note = given[element.offset] {
            if let own = element.attributes.first(where: { ["for", "where", "if", "orderBy", "limit"].contains($0.name) }) {
                throw failure("This has both a note and \(own.name)={…}; say it in the note", element.offset)
            }
            element.attributes += note
        }
        for index in element.attributes.indices {
            if case .expr(.element(let inner)) = element.attributes[index].value { element.attributes[index].value = .expr(.element(try self.element(inner))) }
        }
        element.children = try children(element.children)
        return element
    }

    private func children(_ children: [BeetleChild]) throws -> [BeetleChild] {
        var kept: [BeetleChild] = []
        for child in children {
            guard case .element(let element) = child else { kept.append(child); continue }
            guard elses.contains(element.offset) else { kept.append(.element(try self.element(element))); continue }
            guard case .element(let before)? = kept.last else { throw alone(element) }
            kept[kept.count - 1] = .element(try self.element(before, otherwise: element))
        }
        return kept
    }

    private func record(_ record: BeetleRecord) throws -> BeetleRecord {
        var record = record
        record.entries = try record.entries.map { entry in
            func note(_ inner: BeetleRecord) throws -> [BeetleAttribute]? {
                if elses.contains(inner.offset) { throw failure("else goes beside an element", inner.offset) }
                return given[inner.offset]
            }
            switch entry {
            case .value: return entry
            case .path(let key, let path, let inner): return .path(key, path, try self.record(inner))
            case .field(_, nil): return entry
            case .field(let key, let inner?):
                guard let note = try note(inner) else { return .field(key, try self.record(inner)) }
                guard note.first?.name == "if" else { throw failure("each goes beside a record in brackets, as in guides: [ { … } ]", inner.offset) }
                return .matches(key, note, try self.record(inner))
            case .matches(let key, let attributes, let inner):
                let note = try note(inner) ?? []
                if !note.isEmpty, !attributes.isEmpty { throw failure("This has both a note and attributes; say it in the note", inner.offset) }
                return .matches(key, attributes + note, try self.record(inner))
            }
        }
        return record
    }
}

enum BeetleParser {
    static let sourceBytes = 1_048_576

    /// A `.beetle` file's declarations.
    static func declarations(_ text: String, linesAbove: Int = 0) throws -> [BeetleDeclaration] {
        guard text.utf8.count <= sourceBytes else { throw BeetleSyntaxError(message: "A file is at most \(sourceBytes) bytes", line: 1) }
        let source = Source(text, linesAbove: linesAbove)
        var result: [BeetleDeclaration] = []
        var index = 0
        while index < source.lines.count {
            let line = source.lines[index]
            if line.isBlank || (line.isComment && line.indent == 0) { index += 1; continue }
            if line.indent > 0 { throw BeetleSyntaxError(message: "A declaration starts in the first column", line: linesAbove + index + 1) }
            // It runs to the line before the next one in the first column, but for a closing brace or tag.
            var end = index
            for next in index + 1..<max(index + 1, source.lines.count) {
                let line = source.lines[next]
                if line.isBlank { continue }
                if line.indent == 0, !closes(source.text[line.start..<line.end]) { break }
                end = next
            }
            var cursor = Cursor(source, line.start, source.lines[end].end)
            result.append(try cursor.declaration(index, end))
            index = end + 1
        }
        return try BeetleNotes(source).beside(result)
    }

    private static func closes(_ line: ArraySlice<Unit>) -> Bool {
        let two = Array(line.prefix(2))
        return two.first == closeBrace || two.first == unit("|") || two == Array("</".utf16) || two.first == unit(">") || two == Array("/>".utf16)
    }

    /// A page's view blocks as one source, each line where it is in the page.
    static func declarations(page markdown: String) throws -> [BeetleDeclaration] {
        try blocks(markdown).flatMap { try declarations($0.text, linesAbove: $0.line - 1) }
    }

    /// Each `view` block's text, and the page line it starts on.
    static func blocks(_ markdown: String) -> [(text: String, line: Int)] {
        func fence(_ line: Substring) -> (mark: Character, count: Int, indent: Int, info: Substring)? {
            let indent = line.prefix { $0 == " " }.count
            let rest = line.dropFirst(indent)
            guard indent <= 3, let mark = rest.first, mark == "`" || mark == "~" else { return nil }
            let count = rest.prefix { $0 == mark }.count
            return count < 3 ? nil : (mark, count, indent, rest.dropFirst(count))
        }
        let lines = markdown.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" })
        var result: [(text: String, line: Int)] = []
        var index = 0
        while index < lines.count {
            defer { index += 1 }
            guard let open = fence(lines[index]) else { continue }
            let info = open.info.trimmingCharacters(in: .whitespaces)
            if info.contains(where: \.isWhitespace) { continue }
            var end = index + 1
            while end < lines.count {
                if let close = fence(lines[end]), close.mark == open.mark, close.count >= open.count, close.info.allSatisfy(\.isWhitespace) { break }
                end += 1
            }
            if info == "view" {
                let body = lines[min(index + 1, lines.count)..<min(end, lines.count)].map { line in line.dropFirst(min(open.indent, line.prefix { $0 == " " }.count)) }
                result.append((body.joined(separator: "\n"), index + 2))
            }
            index = end
        }
        return result
    }
}
