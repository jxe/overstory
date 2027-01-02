import Foundation
import SwiftUI

/// Colors Beetle source for reading. It goes by the shape of the text alone, so a file that
/// doesn't check, or is half written, still colors.
public enum BeetleSource {
    public enum Kind: Sendable, Equatable {
        case comment, string, number, constant, keyword, type, element, function, attribute
        /// Only in a note, where every word has one: a name in scope, a field after a period, and punctuation.
        case name, field, punctuation
    }

    public struct Token: Equatable, Sendable {
        public var range: Range<String.Index>
        public var kind: Kind
        /// Whether it is in a note (`| each g in games`), which has one hue of its own.
        public var isNote = false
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
        return withNotes(tokens, in: source)
    }

    /// Marks the tokens in notes, and adds one for everything else there.
    private static func withNotes(_ tokens: [Token], in source: String) -> [Token] {
        let notes = BeetleMargin(source).columns.flatMap(\.notes)
        guard !notes.isEmpty else { return tokens }
        let units = source.utf16
        var result: [Token] = [], next = 0, place = source.startIndex, offset = 0
        for note in notes {
            let start = units.index(place, offsetBy: note.bar - offset), end = units.index(start, offsetBy: note.end - note.bar)
            (place, offset) = (end, note.end)
            while next < tokens.count, tokens[next].range.lowerBound < start { result.append(tokens[next]); next += 1 }
            var position = start
            while next < tokens.count, tokens[next].range.lowerBound < end {
                result += rest(of: source, in: position..<tokens[next].range.lowerBound)
                result.append(Token(range: tokens[next].range, kind: tokens[next].kind, isNote: true))
                position = tokens[next].range.upperBound
                next += 1
            }
            if position < end { result += rest(of: source, in: position..<end) }
        }
        return result + tokens[next...]
    }

    private static func rest(of source: String, in range: Range<String.Index>) -> [Token] {
        var tokens: [Token] = [], index = range.lowerBound
        while index < range.upperBound {
            let start = index, isWord = source[index].isLetter || source[index] == "_"
            guard !source[index].isWhitespace else { index = source.index(after: index); continue }
            index = source[index..<range.upperBound].firstIndex { $0.isWhitespace || ($0.isLetter || $0.isNumber || $0 == "_") != isWord } ?? range.upperBound
            let isField = start > source.startIndex && source[source.index(before: start)] == "."
            tokens.append(Token(range: start..<index, kind: !isWord ? .punctuation : isField ? .field : .name, isNote: true))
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
            run.foregroundColor = color(token)
            if isStrong(token) { run.inlinePresentationIntent = .stronglyEmphasized }
            text += run
            position = token.range.upperBound
        }
        return text + AttributedString(source[position...])
    }

    /// The words a note is read by stand out from the rest of it.
    static func isStrong(_ token: Token) -> Bool { token.isNote && token.kind == .keyword }

    static func color(_ token: Token) -> Color { token.isNote ? noteColor(token.kind) : color(token.kind) }

    private static func color(_ kind: Kind) -> Color {
        switch kind {
        case .comment: .secondary
        case .string: .red
        case .number, .constant: .orange
        case .keyword: .pink
        case .type: .teal
        case .element: .blue
        case .function: .purple
        case .attribute: .indigo
        case .name, .field, .punctuation: .primary
        }
    }

    /// One hue, so a note reads apart from the element it is beside.
    private static func noteColor(_ kind: Kind) -> Color {
        switch kind {
        case .comment: .secondary
        case .keyword: NoteColor.keyword
        case .type, .element, .function: NoteColor.bright
        case .string, .number, .constant: NoteColor.literal
        case .field, .attribute: NoteColor.field
        case .name: NoteColor.name
        case .punctuation: NoteColor.faint
        }
    }

    private enum NoteColor {
        static let keyword = color(light: 0x5F20B6, dark: 0xA76EF7)
        static let bright = color(light: 0x3C1178, dark: 0xD4BCF5)
        static let name = color(light: 0x6F5E87, dark: 0xBCACD2)
        static let field = color(light: 0x7143B1, dark: 0xB798E1)
        static let literal = color(light: 0x382786, dark: 0xB9ADEB)
        static let faint = color(light: 0xA597BA, dark: 0x755C99)

        private static func color(light: Int, dark: Int) -> Color {
            func part(_ hex: Int, _ shift: Int) -> CGFloat { CGFloat((hex >> shift) & 0xFF) / 255 }
            #if os(macOS)
            return Color(nsColor: NSColor(name: nil) {
                let hex = $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
                return NSColor(srgbRed: part(hex, 16), green: part(hex, 8), blue: part(hex, 0), alpha: 1)
            })
            #else
            return Color(uiColor: UIColor {
                let hex = $0.userInterfaceStyle == .dark ? dark : light
                return UIColor(red: part(hex, 16), green: part(hex, 8), blue: part(hex, 0), alpha: 1)
            })
            #endif
        }
    }
}
