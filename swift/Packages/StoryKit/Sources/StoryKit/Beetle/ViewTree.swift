import Foundation
import OverstoryWorkspace

/// A view's drawing as a host answers it (calling views, "Answer forms"): plain
/// `{type, props, children, key}` data with text among the children.
public enum ViewTreeItem: Sendable, Equatable {
    case text(String)
    case element(ViewElement)
}

public struct ViewElement: Sendable, Equatable {
    public var type: String
    public var props: [String: JSONValue]
    public var children: [ViewTreeItem]
    public var key: String?
    /// The heading that titles a page of its own, drawn larger than the others.
    var isPageTitle = false

    public init(type: String, props: [String: JSONValue] = [:], children: [ViewTreeItem] = [], key: String? = nil) {
        self.type = type
        self.props = props
        self.children = children
        self.key = key
    }

    public func string(_ name: String) -> String? {
        if case let .string(value)? = props[name] { value } else { nil }
    }

    public func flag(_ name: String) -> Bool {
        if case .bool(true)? = props[name] { true } else { false }
    }

    /// How many lines a `Markdown` keeps to (`lines`).
    var lineCount: Int? {
        if case let .number(count)? = props["lines"], count >= 1, count < 10_000 { Int(count) } else { nil }
    }

    /// The text in this element, at any depth.
    public var text: String {
        children.map { child in
            switch child {
            case let .text(text): text
            case let .element(element): element.text
            }
        }.joined()
    }

    /// The first heading in it, which names what it shows.
    var heading: String? {
        // What a menu holds isn't on the page until it opens.
        if type == "Menu" { return nil }
        if string("style") == "heading" {
            let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }
        for element in elements { if let heading = element.heading { return heading } }
        return nil
    }

    /// Marks the first heading in it, and says whether there is one.
    fileprivate mutating func markPageTitle() -> Bool {
        if type == "Menu" || type == "Card" || string("style") == "card" { return false }
        if string("style") == "heading" {
            // With nothing in it yet it is still the title, and the next one isn't.
            isPageTitle = true
            return true
        }
        let marked = children.titled
        guard marked != children else { return false }
        children = marked
        return true
    }

    /// Whether it is a `Section` that starts with a heading.
    var isHeaded: Bool {
        guard type == "Section", case let .element(first)? = children.first else { return false }
        return first.string("style") == "heading"
    }

    var elements: [ViewElement] {
        children.compactMap { if case let .element(element) = $0 { element } else { nil } }
    }
}

extension [ViewTreeItem] {
    /// What goes around a row's own text, where that is its page (Beetle, "Panels and footers").
    public var rowPage: (panel: [ViewTreeItem], footer: [ViewTreeItem])? {
        guard count == 1, case let .element(page)? = first, page.type == "#page" else { return nil }
        func part(_ type: String) -> [ViewTreeItem] {
            page.children.flatMap { item in if case let .element(part) = item, part.type == type { part.children } else { [ViewTreeItem]() } }
        }
        return (part("#panel"), part("#footer"))
    }

    /// What a view drawn as a page of its own is called: its first heading.
    public var heading: String? {
        for case let .element(element) in self { if let heading = element.heading { return heading } }
        return nil
    }

    /// As a page of its own shows it, where the first heading is the page's title. A card's
    /// heading is the card's, and what a menu holds isn't on the page until it opens.
    var titled: [ViewTreeItem] {
        for (index, item) in enumerated() {
            guard case var .element(element) = item, element.markPageTitle() else { continue }
            var tree = self
            tree[index] = .element(element)
            return tree
        }
        return self
    }
}

extension ViewTreeItem: Decodable {
    private enum CodingKeys: String, CodingKey { case type, props, children, key }

    public init(from decoder: Decoder) throws {
        if let text = try? decoder.singleValueContainer().decode(String.self) {
            self = .text(text)
            return
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self = .element(ViewElement(
            type: try container.decode(String.self, forKey: .type),
            props: try container.decodeIfPresent([String: JSONValue].self, forKey: .props) ?? [:],
            children: try container.decodeIfPresent([ViewTreeItem].self, forKey: .children) ?? [],
            key: try container.decodeIfPresent(String.self, forKey: .key)))
    }
}

/// A mutation call in an element's `action` or `then` (Beetle, "Actions, forms and events").
/// A `set` action is a `ViewStateChange` instead.
public struct ViewAction: Sendable, Equatable {
    public var name: String
    /// The logical path of the file that declares the mutation.
    public var from: String?
    /// The code version the view was drawn from, which the host checks the call against.
    public var version: String?
    /// The mutation's input so far: a row as its key, an enum value as its name.
    public var input: [String: JSONValue]
    /// The input as the view was drawn with it, which says which table a row's key is of. It isn't
    /// part of what the call asks.
    var drawn: [String: JSONValue] = [:]

    public static func == (one: Self, other: Self) -> Bool {
        one.name == other.name && one.from == other.from && one.version == other.version && one.input == other.input
    }

    public init(name: String, from: String?, version: String? = nil, input: [String: JSONValue]) {
        self.name = name
        self.from = from
        self.version = version
        self.input = input
    }

    public init?(_ value: JSONValue?) {
        guard case let .object(fields)? = value, case let .string(name)? = fields["action"] else { return nil }
        self.name = name
        from = if case let .string(path)? = fields["from"] { path } else { nil }
        version = if case let .string(hash)? = fields["version"] { hash } else { nil }
        if case let .object(args)? = fields["args"] { drawn = args }
        input = drawn.mapValues(ViewValue.input)
    }

    /// This call with `value`, as a view was drawn with it, for its parameter `name`.
    func giving(_ value: JSONValue, as name: String) -> ViewAction {
        var call = giving([name: ViewValue.input(value)])
        call.drawn[name] = value
        return call
    }

    /// This call with more of its input given, as a form or a control does.
    public func giving(_ more: [String: JSONValue]) -> ViewAction {
        var call = self
        call.input.merge(more) { given, _ in given }
        return call
    }
}

/// A `set` action (Beetle, "State"): the state it changes, and the value it gives.
public struct ViewStateChange: Sendable, Equatable {
    public var key: BeetleStateKey
    public var value: JSONValue

    /// Nil for a change in a host's drawing, which doesn't say whose state it is.
    public init?(_ value: JSONValue?) {
        guard case let .object(fields)? = value, case .string? = fields["set"], let key = BeetleStateKey(fields["in"]) else { return nil }
        self.key = key
        self.value = fields["value"] ?? .null
    }
}

/// How the values in an element's props read: a row is `{row, key}`, with its `name`, `color`
/// and `portrait` when the element draws it, and an enum value `{enum, name, …fields}`.
public enum ViewValue {
    /// The color a row or an enum's value has of its own, as it is stored.
    static func color(_ value: JSONValue?) -> String? {
        guard case let .object(fields)? = value, case let .string(color)? = fields["color"] else { return nil }
        return color
    }

    /// The value as a mutation's input takes it.
    public static func input(_ value: JSONValue) -> JSONValue {
        switch value {
        case let .object(fields):
            if case .string? = fields["row"], let key = fields["key"] { return key }
            if case .string? = fields["enum"], let name = fields["name"] { return name }
            return .object(fields.mapValues(input))
        case let .array(items): return .array(items.map(input))
        default: return value
        }
    }

    /// The value as text; a person by the name `people` gives for their profile.
    public static func text(_ value: JSONValue?, people: (String) -> String? = { _ in nil }) -> String {
        switch value {
        case nil, .null?: return ""
        case let .string(text)?: return text
        case let .bool(flag)?: return flag ? "true" : "false"
        case let .number(number)?:
            return number == number.rounded() && abs(number) < 1e15 ? String(Int64(number)) : String(number)
        case let .array(items)?: return items.map { text($0, people: people) }.joined(separator: ", ")
        case let .object(fields)?:
            if let person = person(value), let name = people(person) { return name }
            if case .string? = fields["row"], case let .string(name)? = fields["name"] { return name }
            if case .string? = fields["row"], let key = fields["key"] { return text(key, people: people) }
            return text(fields["name"], people: people)
        }
    }

    /// The profile TreeID of a value that is a person.
    public static func person(_ value: JSONValue?) -> String? {
        guard case let .object(fields)? = value, fields["row"] == .string("Person"),
              case let .string(key)? = fields["key"] else { return nil }
        return key
    }

    public static func people(_ value: JSONValue?) -> [String] {
        if case let .array(items)? = value { return items.compactMap(person) }
        return person(value).map { [$0] } ?? []
    }

    /// How many rows a `Count` reaches: the host answers the rows, or their number.
    public static func count(_ value: JSONValue?) -> Int {
        switch value {
        case nil, .null?: 0
        case let .array(items)?: items.count
        case let .number(number)?: Int(exactly: number.rounded()) ?? 0
        default: 1
        }
    }

    /// A `Date` value: a day, or an instant. A day has no time zone, so it is read in the reader's.
    public static func date(_ value: JSONValue?, in timeZone: TimeZone = .current) -> (date: Date, isDay: Bool)? {
        guard case let .string(text)? = value else { return nil }
        if text.count == 10 {
            let parts = text.split(separator: "-").compactMap { Int($0) }
            guard parts.count == 3 else { return nil }
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = timeZone
            let components = DateComponents(year: parts[0], month: parts[1], day: parts[2])
            guard let date = calendar.date(from: components),
                  calendar.dateComponents([.year, .month, .day], from: date) == components else { return nil }
            return (date, true)
        }
        for style in [Date.ISO8601FormatStyle(includingFractionalSeconds: true), Date.ISO8601FormatStyle()] {
            if let date = try? style.parse(text) { return (date, false) }
        }
        return nil
    }
}
