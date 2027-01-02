import Foundation
import OverstoryWorkspace

/// A row's page as Markdown: its `as title` field as the heading and its `as body` field under it.
/// Writing in them that isn't stored is shown in their place.
public struct RowPageText: Sendable, Equatable {
    public var source: String
    private let titleField: String
    private let bodyField: String

    /// Nil for a table that doesn't say which fields those are.
    public init?(_ row: WorkspaceRow) {
        guard let title = row.titleField, let body = row.bodyField else { return nil }
        (titleField, bodyField) = (title, body)
        func text(_ field: String) -> String {
            let held = row.held.last { $0.field == field }?.value
            return (held ?? row.fields[field] ?? .null).stringValue ?? ""
        }
        source = Self.source(title: text(title), body: text(body))
    }

    /// What a page that read `was` and reads `text` now sets, and the page as those fields then make
    /// it. An empty title is not stored.
    public func edits(from was: String, to text: String, in row: WorkspaceRow, at time: Date = Date()) -> (edits: [RowEdit], stored: String) {
        let old = Self.parts(was), new = Self.parts(text), at = time.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        func set(_ field: String, _ before: String, _ value: String) -> RowEdit {
            .set(table: row.table, row: row.key, field: field, before: before.isEmpty ? .null : .string(before), value: value.isEmpty ? .null : .string(value), at: at)
        }
        var edits: [RowEdit] = []
        let title = new.title.isEmpty ? old.title : new.title
        if title != old.title { edits.append(set(titleField, old.title, title)) }
        // An empty line at the end is where the caret is, and no change to the text.
        let isSame = Self.trimmed(new.body) == Self.trimmed(old.body)
        let body = isSame ? old.body : Self.trimmed(new.body) + (old.body.hasSuffix("\n") && !Self.trimmed(new.body).isEmpty ? "\n" : "")
        if !isSame { edits.append(set(bodyField, old.body, body)) }
        return (edits, Self.source(title: title, body: body))
    }

    /// Whether a page's text has no title to store.
    public static func isUntitled(_ source: String) -> Bool { parts(source).title.isEmpty }

    private static func source(title: String, body: String) -> String { "# \(title)" + (body.isEmpty ? "" : "\n\n\(body)") }

    private static func trimmed(_ body: String) -> String { String(body.prefix(upTo: body.lastIndex { $0 != "\n" }.map { body.index(after: $0) } ?? body.startIndex)) }

    /// The title, empty when the text no longer begins with one, and everything after the blank line under it.
    private static func parts(_ source: String) -> (title: String, body: String) {
        let lines = source.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
        guard let first = lines.first, first == "#" || first.hasPrefix("# ") else { return ("", source) }
        var body = lines.count > 1 ? lines[1] : ""
        if body.hasPrefix("\n") { body = body.dropFirst() }
        return (first.dropFirst(2).trimmingCharacters(in: .whitespaces), String(body))
    }
}

public extension HeldRowEdit {
    /// The edit that stores this over what `row` has now.
    func again(in row: WorkspaceRow, at time: Date = Date()) -> RowEdit {
        .set(table: table, row: self.row, field: field, before: row.fields[field] ?? .null, value: value,
             at: time.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
    }
}
