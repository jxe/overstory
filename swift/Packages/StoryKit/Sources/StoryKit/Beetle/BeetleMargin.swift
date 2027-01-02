import Foundation

/// The notes beside a view's elements (`| each g in games`), found by the shape of the text alone,
/// so that a half written file has them too. Places are in UTF-16 units.
struct BeetleMargin: Equatable {
    struct Note: Equatable {
        /// Its line's start, and the end of what is left of it, without the spaces between.
        var line: Int
        var left: Int
        /// Where its `|` is, and where its line ends.
        var bar: Int
        var end: Int
        /// Its first word; nil for one that goes on from the note above.
        var word: NSRange?

        /// Columns taken on its left.
        var width: Int { left - line }
    }

    /// A declaration's notes, which line up. They are in order.
    struct Column: Equatable {
        /// How many columns from the left each `|` is drawn.
        var place: Int
        var notes: [Note]
        /// From the first noted line's start to the last one's end.
        var range: NSRange { NSRange(location: notes[0].line, length: notes[notes.count - 1].end - notes[0].line) }
        /// Columns its longest note takes.
        var longest: Int { notes.map { $0.end - $0.bar }.max() ?? 0 }
    }

    /// Lines longer than this don't push the rest of the margin away. `beetle fmt` breaks them at the same place.
    private static let widest = 64

    private(set) var columns: [Column] = []

    init(_ source: String) {
        let text = Array(source.utf16)
        func unit(_ scalar: Unicode.Scalar) -> UInt16 { UInt16(scalar.value) }
        let newline = unit("\n"), quote = unit("\""), backslash = unit("\\"), slash = unit("/"), bar = unit("|")
        func isSpace(_ c: UInt16) -> Bool { c == 0x20 || c == 0x09 || c == 0x0D }
        func isLetter(_ c: UInt16) -> Bool { (0x41...0x5A).contains(c) || (0x61...0x7A).contains(c) }
        var notes: [Note] = [], isView = false, start = 0
        func close(_ notes: inout [Note], _ columns: inout [Column]) {
            guard !notes.isEmpty else { return }
            let widths = notes.map(\.width)
            columns.append(Column(place: (widths.filter { $0 <= Self.widest }.max() ?? widths.min() ?? 0) + 2, notes: notes))
            notes = []
        }
        while start <= text.count {
            let end = text[start...].firstIndex(of: newline) ?? text.count
            let line = text[start..<end]
            // A declaration starts in the first column; what closes one, and a note, don't.
            if let first = line.first, !isSpace(first), first != unit("}"), first != bar, first != unit(">"), !line.starts(with: "</".utf16), !line.starts(with: "/>".utf16) {
                let isElse = first == unit("<") && notes.last.map { $0.line < start } == true && Self.endsInElse(line)
                if !isElse {
                    close(&notes, &columns)
                    isView = first == unit("<") || ["view", "panel", "footer"].contains { line.starts(with: $0.utf16) && !(line.dropFirst($0.utf16.count).first.map(isLetter) ?? false) }
                }
            }
            if isView {
                var index = start, isQuoted = false
                scan: while index < end {
                    switch text[index] {
                    case backslash: index += 1
                    case quote: isQuoted.toggle()
                    case slash where !isQuoted && index + 1 < end && text[index + 1] == slash && (index == start || isSpace(text[index - 1])): break scan
                    case bar where !isQuoted:
                        var left = index
                        while left > start, isSpace(text[left - 1]) { left -= 1 }
                        var from = index + 1
                        while from < end, isSpace(text[from]) { from += 1 }
                        var to = from
                        while to < end, isLetter(text[to]) { to += 1 }
                        let goesOn = from - index > 2 && from < end && !notes.isEmpty
                        notes.append(Note(line: start, left: left, bar: index, end: end, word: goesOn || to == from ? nil : NSRange(location: from, length: to - from)))
                        break scan
                    default: break
                    }
                    index += 1
                }
            }
            start = end + 1
        }
        close(&notes, &columns)
    }

    private static func endsInElse(_ line: ArraySlice<UInt16>) -> Bool {
        String(decoding: line, as: UTF16.self).range(of: #"\|\s*else\s*$"#, options: .regularExpression) != nil
    }

    /// The parts of a column a narrow screen leaves out, so that each note is its first word: what
    /// follows the word, and the lines that only go on with it. A note `selection` touches shows whole.
    static func hidden(_ column: Column, selection: NSRange) -> [NSRange] {
        var hidden: [NSRange] = []
        var index = 0
        while index < column.notes.count {
            let first = index
            index += 1
            while index < column.notes.count, column.notes[index].word == nil { index += 1 }
            let note = column.notes[first..<index]
            guard let word = note[first].word else { continue }
            let from = note[first].bar, to = note[index - 1].end
            if selection.location <= to, selection.location + selection.length >= from { continue }
            var parts = [NSRange(location: from, length: word.location - from), NSRange(location: NSMaxRange(word), length: note[first].end - NSMaxRange(word))]
            for more in note.dropFirst() {
                // A line with nothing on its left goes with its line break.
                let start = more.width == 0 ? more.line - 1 : more.left
                parts.append(NSRange(location: start, length: more.end - start))
            }
            hidden += parts.filter { $0.length > 0 }
        }
        return hidden
    }
}
