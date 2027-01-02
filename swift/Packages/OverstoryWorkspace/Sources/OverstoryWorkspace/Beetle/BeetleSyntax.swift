import Foundation

// The syntax tree of a Beetle file as the evaluator walks it: a port of the parts of
// `packages/beetle/src/ast.ts` that say what a view draws. Comments and most positions are
// left out, because Story never writes a file back from this tree.

enum BeetleOperator: String, Sendable {
    case times = "*", over = "/", plus = "+", minus = "-"
    case equal = "==", unequal = "!=", less = "<", atMost = "<=", more = ">", atLeast = ">="
    case `in`, excludes, notIn = "∉", and, or, otherwise = "??"
}

indirect enum BeetleExpr: Sendable {
    case name(String)
    case literal(JSONValue)
    /// `16ms`, `5m`, `7d`, in milliseconds.
    case duration(Double)
    /// Quoted attribute text, which may hold `{expression}`.
    case template([BeetleText])
    case list([BeetleExpr])
    case record([(name: String, value: BeetleExpr)])
    case field(BeetleExpr, String)
    case call(String, [BeetleArgument])
    /// A fact asked as a condition, and the `exists(…)` it is read as.
    case asked(BeetleFact, BeetleExpr)
    case not(BeetleExpr)
    case negative(BeetleExpr)
    /// `^path`, the value from before a change.
    case before(BeetleExpr)
    case binary(BeetleOperator, BeetleExpr, BeetleExpr)
    case choice(BeetleExpr, then: BeetleExpr, otherwise: BeetleExpr)
    case element(BeetleElement)
    /// `name in source where …`, the argument of `count(…)` and the like.
    case comprehension(BeetleBinding, [BeetleExpr])
}

enum BeetleText: Sendable {
    case text(String)
    case expr(BeetleExpr)
}

struct BeetleArgument: Sendable {
    /// Set for a named argument, `name: value`.
    var name: String?
    var value: BeetleExpr
}

/// `name in source` or `(name, pair) in source`.
struct BeetleBinding: Sendable {
    var name: String
    /// The second name, bound to an n:m connection's own fields.
    var pair: String?
    var source: BeetleExpr

    var names: [String] { pair.map { [name, $0] } ?? [name] }
}

struct BeetleOrder: Sendable {
    var value: BeetleExpr
    var descending: Bool
}

/// `name in source where … sort by … limit n`: the rows a `let` names.
struct BeetleRows: Sendable {
    var binding: BeetleBinding
    var conditions: [BeetleExpr]
    var order: [BeetleOrder]
    var limit: BeetleExpr?
}

struct BeetleAttribute: Sendable {
    enum Value: Sendable {
        case expr(BeetleExpr)
        case text([BeetleText])
        case bare
        case bindings([BeetleBinding])
        /// `where` and `if`.
        case conditions([BeetleExpr])
        case order([BeetleOrder])
    }

    var name: String
    var value: Value
    /// Where an action starts in its file, which names a fact there (`do:12:9`).
    var at: BeetlePosition?
}

/// A line and a column in UTF-16 units, each from 1.
struct BeetlePosition: Sendable, Equatable {
    var line: Int
    var column: Int
}

struct BeetleElement: Sendable {
    var type: String
    /// Where it starts in its file, in UTF-16 units, which tells an element from its neighbours.
    var offset: Int
    var attributes: [BeetleAttribute]
    var children: [BeetleChild]
    /// Where it starts, which names what moving it does where it is a line (`move:12:5`).
    var at: BeetlePosition?
    /// What moving this line to another `Section` does, each part as an action that `_` fills; empty when it can't move.
    var moves: [BeetleExpr] = []
    /// The lines that can move to this `Section`, by where each starts.
    var takes: [BeetlePosition] = []

    subscript(name: String) -> BeetleAttribute.Value? { attributes.first { $0.name == name }?.value }

    /// Holds a view's elements where it has several, which are drawn one below the other.
    static let view = "#view"

    /// `elements`, of which there is at least one, in an element of `type`.
    static func holding(_ elements: [BeetleElement], as type: String? = nil) -> BeetleElement {
        BeetleElement(type: type ?? view, offset: elements[0].offset, attributes: [], children: elements.map { .element($0) })
    }
}

enum BeetleChild: Sendable {
    case element(BeetleElement)
    case text([BeetleText])
}

extension [BeetleAttribute] {
    private func value(_ name: String) -> BeetleAttribute.Value? { first { $0.name == name }?.value }
    func conditions(_ name: String) -> [BeetleExpr]? { if case .conditions(let list)? = value(name) { list } else { nil } }
    func expr(_ name: String) -> BeetleExpr? { if case .expr(let expr)? = value(name) { expr } else { nil } }
    var bindings: [BeetleBinding]? { if case .bindings(let list)? = value("for") { list } else { nil } }
    var order: [BeetleOrder] { if case .order(let terms)? = value("orderBy") { terms } else { [] } }
}

struct BeetleType: Sendable {
    enum Arity: Sendable { case one, optional, many }
    var name: String
    var arity: Arity
}

struct BeetleParameter: Sendable {
    var name: String
    var type: BeetleType?
}

struct BeetleView: Sendable {
    /// One value a viewer changes: `state x = …`, or `keep x = …`, which outlives the session.
    struct State: Sendable {
        var name: String
        /// As declared, or nil where it is the first value's.
        var type: BeetleType?
        var value: BeetleExpr
        var isKept: Bool
    }

    /// `let name = …`: rows, or a value, whose several lines are joined by *and*.
    struct Let: Sendable {
        var name: String
        var rows: BeetleRows?
        var conditions: [BeetleExpr]
        /// How many of the view's `state` lines come before it.
        var place: Int
    }

    /// The rows whose own pages a view draws: `view for p in Practice where …:`.
    struct Rows: Sendable {
        /// What the view calls the row.
        var name: String
        var table: String
        var conditions: [BeetleExpr]
    }

    /// Where on a row's own page a `panel for` or `footer for` goes: above its text, or below it.
    enum Part: String, CaseIterable, Sendable {
        case panel, footer
        /// The element that holds what it draws, in the row's `#page`.
        var element: String { "#\(rawValue)" }
    }

    /// Nil for an unnamed view.
    var name: String?
    var parameters: [BeetleParameter]
    var state: [State] = []
    /// What is left of the language once these are written out where they are used (`BeetleLets`).
    var lets: [Let] = []
    var body: BeetleElement?
    /// A data view's shape, in place of `state` and `body`.
    var data: BeetleRecord?
    /// Set for a `view for`, which has no name and which no other view draws.
    var rows: Rows?
    /// Set where it goes around the row's text, rather than drawing the whole page.
    var part: Part?
    /// It has `on` or `every` lines.
    var hasEvents = false
}

/// The braces of a data view: the shape of the JSON it returns.
struct BeetleRecord: Sendable {
    /// Where its brace is in its file, in UTF-16 units, which tells it from others.
    var offset: Int
    var entries: [BeetleEntry]
}

enum BeetleEntry: Sendable {
    case value(String, BeetleExpr)
    /// A list of one record per match of its `for`, or a record that holds only when its `if` does.
    case matches(String, [BeetleAttribute], BeetleRecord)
    /// The record of the row a path reaches.
    case path(String, BeetleExpr, BeetleRecord)
    /// A field of the row the braces are about, followed when it has a record of its own.
    case field(String, BeetleRecord?)
}

/// `let name(…) = …` at the top of a file, and `rule name(…):` as it was once written.
struct BeetleRule: Sendable {
    var name: String
    var parameters: [BeetleParameter]
    var conditions: [BeetleExpr]
    /// The rows it names, in place of conditions.
    var rows: BeetleRows?
    /// Written with `let`: it gives its value, where a `rule` gives true or false.
    var isLet = false
}

/// A mutation as a view calls it. The host runs its body.
struct BeetleMutation: Sendable {
    var name: String
    var parameters: [BeetleParameter]
    /// `as Game.delete`: what it does to a row of the table, in place of the plain operation.
    var rowAction: (table: String, operation: String)?
    /// Its own lines that say a fact is so exactly when a value is, which say what a control shows.
    var lines: [BeetleLine] = []
}

struct BeetleImport: Sendable {
    var path: String
    /// `from … import A, B as C`: only these names, some renamed.
    var picks: [(name: String, as: String)]?
}

/// A table or enum a file declares. A schema's data tables are read by the schema checker instead.
struct BeetleTable: Sendable {
    enum Kind: Sendable { case data, state, enumeration }
    var name: String
    var kind: Kind
    /// An enum's values.
    var values: [String] = []
    /// What the fields a `table Person: ...` block adds start at, for those that say.
    var firstValues: [String: BeetleExpr] = [:]
}

enum BeetleDeclaration: Sendable {
    case use(BeetleImport)
    case view(BeetleView)
    /// An element written on its own in a page's view block: an unnamed view.
    case element(BeetleElement)
    case rule(BeetleRule)
    case mutation(BeetleMutation)
    case table(BeetleTable)
}

public struct BeetleSyntaxError: Error, Sendable, Equatable {
    public var message: String
    /// From 1, in the file.
    public var line: Int
}
