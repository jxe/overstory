import Foundation

/// The view a schema without an unnamed one of its own is drawn with (Beetle, "Views of a typed
/// node"): its main table as a list to search. The host writes the same one
/// (`packages/beetle/src/default-view.ts`), down to the line and column its `do` is called by.
enum BeetleDefaultView {
    /// Nil when no table has a name to list its rows by.
    static func text(_ models: [SchemaResolvedModel]) -> String? {
        let tables = models.filter { $0.rows != .fixed && $0.ends.isEmpty && !$0.people && $0.name != "Person" }
        guard let table = tables.first(where: \.main) ?? tables.first else { return nil }
        let texts = table.fields.filter { $0.arity != .many && $0.type == "Text" }
        guard let title = texts.first(where: { $0.name == table.title }) ?? texts.first(where: { $0.name == "name" || $0.name == "title" }) ?? texts.first else { return nil }
        let status = table.fields.first { field in field.arity != .many && models.contains { $0.name == field.type && $0.rows == .fixed } }
        let people = table.fields.first { $0.type == "Person" }
        let row = table.name.prefix(1).lowercased()
        let single = table.fields.filter { $0.arity != .many && $0.type == "Markdown" }
        let body = single.first { $0.name == table.body } ?? single.first
        let found = [title, body].compactMap(\.self).map { "lower(search) in lower(\(row).\($0.name))" }.joined(separator: " or ")
        let none = "    <Text style=\"secondary\">Nothing found</Text>"
        let rows = "    <Rows>".padding(toLength: none.count, withPad: " ", startingAt: 0)
        var lines = [
            "view:",
            "  state search = \"\"",
            "  let found =",
            "    all \(row) in \(table.name)",
            "      where \(found)",
            "      sort by \(row).\(title.name)",
            "",
            "  <Column>",
            "    <TextField do={search = _} placeholder=\"Search\" maxWidth=\"20em\" />",
            "\(rows)  | each \(row) in found",
        ]
        if let status { lines.append("      <Bullet do={\(row).\(status.name) = _} />") }
        lines.append("      <Link to={\(row)}>{\(row).\(title.name)}</Link>")
        if let people { lines.append("      <People value={\(row).\(people.name)} />") }
        if let body { lines.append("      <Markdown source={\(row).\(body.name)} lines={2} />") }
        return (lines + ["    </Rows>", "\(none)  | else", "  </Column>", ""]).joined(separator: "\n")
    }

    /// A schema's source with that view added at its end when it has none of its own, so that
    /// nothing else in it moves.
    static func adding(to source: String, at path: String, _ files: BeetleFiles, _ sources: inout BeetleSources) throws -> String {
        let hasOwn = try sources.declarations(path, files).contains { declaration in
            if case .view(let view) = declaration { view.name == nil && view.rows == nil } else { false }
        }
        guard !hasOwn, let view = text(try sources.schema(path, files).result.models) else { return source }
        var end = source[...]
        while end.last == "\n" { end.removeLast() }
        return "\(end)\n\n\(view)"
    }
}
