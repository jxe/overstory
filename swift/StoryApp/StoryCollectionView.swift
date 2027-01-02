import OverstoryClient
import StoryKit
import SwiftUI

/// A logical collection folder, read-only: its main table's rows as a plain
/// list with a search field. Story drew rows arranged by the schema's
/// `~views` until USL went (2026-11-17); Apps 011 draws them from Beetle views.
struct StoryCollectionView: View {
    let node: WorkspaceNode
    let workspace: StoryWorkspaceState
    /// Shown when the folder holds no logical collection (a `_store.*` from before 005).
    let kind: String
    let rowCount: Int?
    let open: @MainActor (WorkspaceReference) -> Void

    private enum Load {
        case loading
        case loaded(WorkspaceCollectionRows)
        case notCollection
        case failed(String)
    }

    @State private var load = Load.loading
    @State private var query = ""
    /// Trees taken off the directory's list, until their rows are gone here too.
    @State private var removed: Set<String> = []
    /// What was last taken off, shown where its row was: below the line `after`, or first.
    @State private var undo: (title: String, edits: [RowEdit], after: String?)?
    /// The directory's trees that Story wouldn't list again by itself.
    @State private var removable: Set<String> = []

    private struct LoadKey: Hashable {
        var node: WorkspaceNode
        var generation: Int
        var providerRevision: Int
    }

    var body: some View {
        content
            .task(id: LoadKey(node: node, generation: workspace.generation, providerRevision: workspace.providerRevision)) {
                await reload()
            }
            .task(id: workspace.specialTrees) { await findRemovable() }
    }

    @ViewBuilder
    private var content: some View {
        switch load {
        case .loading:
            ProgressView().frame(maxWidth: .infinity)
        case .notCollection:
            LabeledContent("Collection", value: kind)
            if let rowCount { LabeledContent("Rows", value: rowCount.formatted()) }
        case let .failed(message):
            ContentUnavailableView("Can't show this collection", systemImage: "tablecells.badge.ellipsis", description: Text(message))
        case let .loaded(collection):
            presented(collection)
        }
    }

    private func reload() async {
        do {
            let collection = try await workspace.provider.collectionRows(node.reference)
            load = .loaded(collection)
            if !removed.isEmpty { removed.formIntersection(collection.rows["Tree"]?.compactMap { $0["id"]?.stringValue } ?? []) }
            await findRemovable()
        } catch WorkspaceCollectionError.notCollection {
            load = .notCollection
        } catch {
            load = .failed(error.localizedDescription)
        }
    }

    private func findRemovable() async {
        guard node.reference == workspace.directoryTreesReference, case let .loaded(collection) = load else { return }
        removable = await workspace.removableDirectoryTrees(collection.rows["Tree"]?.compactMap { $0["id"]?.stringValue } ?? [])
    }

    private func follow(_ target: CollectionRowTarget) {
        switch target {
        case let .tree(id):
            Task {
                do { try await workspace.openNestedTree(TreeID(rawValue: id)) }
                catch { workspace.errorMessage = error.localizedDescription }
            }
        case let .profile(id): open(WorkspaceReference(tree: TreeID(rawValue: id), path: "/"))
        }
    }

    private func remove(_ tree: String, title: String, after: String?) {
        removed.insert(tree)
        Task {
            do { undo = (title, try await workspace.removeFromDirectory(tree: tree), after) }
            catch {
                removed.remove(tree)
                workspace.errorMessage = error.localizedDescription
            }
        }
    }

    @ViewBuilder
    private func presented(_ collection: WorkspaceCollectionRows) -> some View {
        let names = Dictionary(
            (workspace.directory.map { ($0.id, $0.title) } + workspace.rememberedPeople.map { ($0.id, $0.name) }),
            uniquingKeysWith: { first, _ in first })
        switch Result(catching: { try CollectionList(collection, people: names) }) {
        case let .failure(error):
            ContentUnavailableView("Can't show this collection", systemImage: "tablecells.badge.ellipsis",
                                   description: Text((error as? CollectionListError)?.message ?? error.localizedDescription))
        case let .success(list):
            let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let listed = list.lines.filter { line in
                guard case let .tree(id)? = line.target else { return true }
                return !removed.contains(id)
            }
            let lines = trimmed.isEmpty ? listed : listed.filter { line in
                ([line.title] + line.details).contains { $0.localizedCaseInsensitiveContains(trimmed) }
            }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(list.table).font(.headline)
                    Text(listed.count.formatted()).foregroundStyle(.secondary)
                    Spacer()
                    TextField("Search", text: $query)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 220)
                }
                if let undo, !lines.contains(where: { $0.id == undo.after }) { removedNotice(undo.title, undo.edits) }
                ForEach(lines) { line in
                    if let target = line.target {
                        CollectionRowButton(line: line) { follow(target) }
                            .contextMenu {
                                if case let .tree(id) = target, removable.contains(id) {
                                    Button("Remove from List", systemImage: "minus.circle") {
                                        remove(id, title: line.title, after: lines.prefix { $0.id != line.id }.last?.id)
                                    }
                                }
                            }
                    } else {
                        CollectionRowLabel(line: line)
                    }
                    if let undo, undo.after == line.id { removedNotice(undo.title, undo.edits) }
                }
            }
        }
    }

    private func removedNotice(_ title: String, _ edits: [RowEdit]) -> some View {
        HStack {
            Text("Removed “\(title)”.").foregroundStyle(.secondary)
            Button("Undo") {
                undo = nil
                removed = []
                Task { await workspace.restoreToDirectory(edits) }
            }
        }
        .font(.callout)
    }
}

private struct CollectionRowLabel: View {
    let line: CollectionList.Line

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(line.title)
            if !line.details.isEmpty {
                Text(line.details.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
    }
}

/// A row that opens something.
private struct CollectionRowButton: View {
    let line: CollectionList.Line
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) { CollectionRowLabel(line: line).contentShape(.rect) }
            .buttonStyle(.plain)
            .background {
                // Wider than the text, which stays in line with the rows that open nothing.
                RoundedRectangle(cornerRadius: 6).fill(.quaternary).opacity(isHovering ? 1 : 0).padding(.horizontal, -6)
            }
            .onHover { isHovering = $0 }
    }
}

/// A person a collection names, by profile id.
struct PresentedPerson: Sendable, Equatable {
    var id: String
    var name: String
}

/// Why a collection's rows can't be listed.
private struct CollectionListError: Error {
    var message: String
}

/// A collection's main table as plain lines: each row's title (its `name` or
/// `title`, else its first text field, else its key) and its other single values.
fileprivate struct CollectionList {
    struct Line: Identifiable {
        var id: String
        var title: String
        var details: [String]
        var target: CollectionRowTarget?
    }

    var table: String
    var lines: [Line]

    init(_ collection: WorkspaceCollectionRows, people: [String: String]) throws {
        let schema = collection.schema
        if let first = schema.diagnostics.first { throw CollectionListError(message: first.message) }
        let data = schema.models.filter { $0.rows != .fixed && $0.ends.isEmpty && $0.name != "Person" && !$0.people }
        guard let model = data.first(where: \.main) ?? (data.count == 1 ? data.first : nil) else {
            throw CollectionListError(message: "This collection has no main table to list")
        }
        let tables = try schemaLayout(schema, store: .files)
        guard let stored = tables.first(where: { $0.ends == nil && $0.stores == model.name }) else {
            throw CollectionListError(message: "No table stores \(model.name)")
        }
        let columns = stored.fields.reduce(into: [String: String]()) { $0[$1.name] = $1.columns.first }
        let shown = model.fields.filter { $0.arity != .many && !["id", "created", "modified"].contains($0.name) }
        let titleField = shown.first { $0.name == "name" || $0.name == "title" }
            ?? shown.first { $0.type == "Text" }
        func text(_ value: JSONValue?, type: String) -> String? {
            let plain: String
            switch value {
            case .string(let s): plain = s
            case .bool(let b): plain = b ? "yes" : "no"
            case .number(let n): plain = n.formatted()
            default: return nil
            }
            if type == "Person" || schema.models.contains(where: { $0.people && $0.name == type }) { return people[plain] ?? plain }
            if type == "Markdown" { return plain.split(separator: "\n").first.map(String.init) }
            return plain.isEmpty ? nil : plain
        }
        let people = Set(schema.models.filter(\.people).map(\.name) + ["Person"])
        table = model.name
        lines = (collection.rows[stored.name] ?? []).enumerated().map { index, row in
            let value = { (field: SchemaResolvedField) in text(row[columns[field.name] ?? field.name], type: field.type) }
            let key = schemaRowKey(stored, row) ?? "\(index)"
            return Line(
                id: key,
                title: titleField.flatMap(value) ?? key,
                details: shown.filter { $0.name != titleField?.name }.compactMap(value),
                target: CollectionRowTarget(row, in: stored, fields: model.fields, people: people)
            )
        }
    }
}
