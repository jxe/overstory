import Foundation
import SwiftUI

/// Colors Beetle source for reading. It goes by the shape of the text alone, so a file that
/// doesn't check, or is half written, still colors.
public enum BeetleSource {
    public enum Kind: Sendable, Equatable {
        case comment, string, number, constant, keyword, type, element, function, attribute
    }

    public struct Token: Equatable, Sendable {
        public var range: Range<String.Index>
        public var kind: Kind
    }

    private static let keywords: Set<String> = [
        "import", "from", "as", "view", "panel", "footer", "rule", "mutation", "table", "main", "my", "session", "enum", "re", "seed",
        "state", "keep", "on", "every", "if", "for", "where", "let", "orderBy", "group", "limit", "else", "fallback", "key",
        "desc", "asc", "and", "or", "not", "in", "excludes", "with", "new", "ordered", "unordered", "unique", "inverse", "array",
        "each", "all", "sort", "by",
    ]
    private static let constants: Set<String> = ["true", "false", "null", "me", "community", "page", "now", "today"]

    public static func tokens(_ source: String) -> [Token] {
        var tokens: [Token] = []
        var index = source.startIndex
        var previous: Character?
        func character(after position: String.Index) -> Character? {
            let next = source.index(after: position)
            return next < source.endIndex ? source[next] : nil
        }
        while index < source.endIndex {
            let start = index
            let first = source[index]
            if first == "/", character(after: index) == "/", previous != ":" {
                index = source[index...].firstIndex(where: \.isNewline) ?? source.endIndex
                tokens.append(Token(range: start..<index, kind: .comment))
            } else if first == "\"" {
                index = source.index(after: index)
                while index < source.endIndex, source[index] != "\"", !source[index].isNewline {
                    // An escape takes the character after it, unless the line ends there.
                    if source[index] == "\\", let next = character(after: index), !next.isNewline { index = source.index(after: index) }
                    index = source.index(after: index)
                }
                if index < source.endIndex, source[index] == "\"" { index = source.index(after: index) }
                tokens.append(Token(range: start..<index, kind: .string))
            } else if first.isLetter || first == "_" {
                index = source[index...].firstIndex { !($0.isLetter || $0.isNumber || $0 == "_") } ?? source.endIndex
                let word = String(source[start..<index])
                let next = source[index...].first { !$0.isWhitespace || $0.isNewline }
                let isField = previous == "."
                let kind: Kind? = if isTagName(source, at: start) { .element }
                    else if ["each", "all", "sort", "by"].contains(word), !isClause(word, in: source, at: start, to: index) { nil }
                    else if isField { nil }
                    else if index < source.endIndex, source[index] == "(", !keywords.contains(word) { .function }
                    else if constants.contains(word) { .constant }
                    else if keywords.contains(word), next != ":" || isUnnamedPart(word, in: source, at: start) { .keyword }
                    else if first.isUppercase { .type }
                    else if index < source.endIndex, source[index] == "=", character(after: index) == "{" || character(after: index) == "\"" { .attribute }
                    else { nil }
                if let kind { tokens.append(Token(range: start..<index, kind: kind)) }
            } else if first == ".", previous == nil || previous == " " || previous == "\t" || previous?.isNewline == true, source[index...].hasPrefix("...") {
                // The first line of a block that adds to a table or enum declared elsewhere.
                index = source.index(index, offsetBy: 3)
                tokens.append(Token(range: start..<index, kind: .keyword))
            } else if first.isNumber {
                index = source[index...].firstIndex { !($0.isNumber || $0 == "." || $0.isLetter) } ?? source.endIndex
                tokens.append(Token(range: start..<index, kind: .number))
            } else {
                index = source.index(after: index)
            }
            previous = source[source.index(before: index)]
        }
        return tokens
    }

    /// Whether a word starts just after `<` or `</`. A comparison has a space there.
    private static func isTagName(_ source: String, at start: String.Index) -> Bool {
        let before = source[..<start].suffix(2)
        return before.last == "<" || before == "</"
    }

    /// `view:` starts a declaration, where `view: Text` inside a table is a field.
    private static func isUnnamedPart(_ word: String, in source: String, at start: String.Index) -> Bool {
        ["view", "panel", "footer"].contains(word) && (start == source.startIndex || source[source.index(before: start)].isNewline)
    }

    /// `each` and the like are common in a view's own text, where they aren't words of the language.
    private static func isClause(_ word: String, in source: String, at start: String.Index, to end: String.Index) -> Bool {
        let before = source[..<start].last { $0 != " " && $0 != "\t" }
        switch word {
        case "each": return before == nil || before == "|" || before?.isNewline == true
        case "sort": return source[end...].hasPrefix(" by ")
        case "by": return source[..<start].hasSuffix("sort ")
        default: return before == "=" || (before?.isNewline == true && source[end...].prefix(while: { !$0.isNewline }).contains(" in "))
        }
    }

    public static func highlighted(_ source: String) -> AttributedString {
        var text = AttributedString()
        var position = source.startIndex
        for token in tokens(source) {
            text += AttributedString(source[position..<token.range.lowerBound])
            var run = AttributedString(source[token.range])
            run.foregroundColor = color(token.kind)
            text += run
            position = token.range.upperBound
        }
        return text + AttributedString(source[position...])
    }

    static func color(_ kind: Kind) -> Color {
        switch kind {
        case .comment: .secondary
        case .string: .red
        case .number, .constant: .orange
        case .keyword: .pink
        case .type: .teal
        case .element: .blue
        case .function: .purple
        case .attribute: .indigo
        }
    }
}
