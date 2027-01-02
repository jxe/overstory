import CryptoKit
import Foundation
import Observation
import OverstoryWorkspace

/// What a reader has changed in one drawing of a view: its `state` and `keep` values. It stays
/// on the device.
@MainActor
@Observable
public final class ViewState {
    public private(set) var values: [BeetleStateKey: JSONValue]
    @ObservationIgnored var changed: (@MainActor (BeetleStateKey) -> Void)?

    public init(_ values: [BeetleStateKey: JSONValue] = [:]) { self.values = values }

    public func set(_ key: BeetleStateKey, to value: JSONValue) {
        guard values[key] != value else { return }
        values[key] = value
        changed?(key)
    }

    /// Goes back to what the page's address says of it.
    func forget(_ name: String) { values = values.filter { !$0.key.isPageOwn || $0.key.isKept || $0.key.name != name } }

    /// The items of the view's long lists that have been drawn. A page lets go of a block the
    /// reader scrolls past, and one drawn again has to be as tall as it was.
    @ObservationIgnored private(set) var drawnItems: Set<String> = []
    func remember(_ items: Set<String>) { drawnItems.formUnion(items) }
}

/// Everything a file's views need to be drawn on this device.
public struct LocalViewSource: Sendable {
    let views: BeetleViews
    private(set) var rows: [String: SchemaRowsByTable]
    let context: BeetleContext
    /// The code version of each file whose mutations its views call.
    let versions: [String: String]
    /// Whether it draws anything other than the source it was read after.
    public let isChanged: Bool
    private let path: String
    private let files: BeetleFiles
    private let absent: Set<String>
    /// What each schema's rows were read as, where that says whether they have changed.
    private let revisions: [String: String]

    /// Reads what `names` in the file at `path` need, or nil when they all need what Story can't
    /// evaluate yet. `source` is the file's own text when it isn't read from the tree.
    ///
    /// What hasn't changed since `previous` is kept from it: most of a tree's changes are to other pages.
    @concurrent
    public static func load(
        path: String, source: String? = nil, names: [String], context: BeetleContext, previous: LocalViewSource? = nil,
        read: @Sendable (_ path: String) async -> String?,
        rows: @Sendable (_ folder: String) async throws -> WorkspaceCollectionRows
    ) async throws -> LocalViewSource? {
        let previous = previous?.path == path ? previous : nil
        var files: BeetleFiles = [:], absent = Set<String>()
        files[path] = source
        func add(_ path: String) async {
            guard files[path] == nil, !absent.contains(path) else { return }
            if let text = await read(path) { files[path] = text } else { absent.insert(path) }
        }
        if let previous { for path in previous.absent.union(previous.files.keys) { await add(path) } }
        let isSameCode = previous.map { $0.files == files && $0.absent == absent } ?? false
        let views: BeetleViews, versions: [String: String]
        if isSameCode, let previous {
            (views, versions) = (previous.views, previous.versions)
        } else {
            if previous != nil {
                // Files it no longer uses are left out.
                files = [:]
                files[path] = source
                absent = []
            }
            while true {
                let missing = try BeetleViews.missing(path: path, files: files, absent: absent)
                if missing.isEmpty { break }
                for path in missing { await add(path) }
            }
            views = try BeetleViews(path: path, files: files)
            var found: [String: String] = [:]
            for file in files.keys {
                guard let text = try views.versionText(of: file) else { continue }
                found[file] = Self.version(text)
            }
            versions = found
        }
        guard names.contains(where: { draws($0, views) }) else { return nil }
        var tables: [String: SchemaRowsByTable] = [:], revisions: [String: String] = [:]
        var isChanged = !isSameCode || previous?.context != context
        for schema in views.schemas {
            let folder = String(schema.dropLast("/schema.beetle".count))
            let collection = try await rows(folder.isEmpty ? "/" : folder)
            revisions[schema] = collection.revision
            if let revision = collection.revision, let previous, previous.revisions[schema] == revision, let kept = previous.rows[schema] {
                tables[schema] = kept
            } else {
                tables[schema] = try beetleRows(collection)
                isChanged = true
            }
        }
        return LocalViewSource(views: views, rows: tables, context: context, versions: versions, isChanged: isChanged, path: path, files: files, absent: absent, revisions: revisions)
    }

    private static func version(_ text: String) -> String {
        "sha256:" + SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// The call that deletes the row with `key`, when the schema at `path` declares a mutation for
    /// it (`as Game.delete`). Nil when it declares none.
    @concurrent
    public static func deletion(of key: String, in table: String, schema path: String, read: @Sendable (_ path: String) async -> String?) async throws -> ViewAction? {
        var files: BeetleFiles = [:], absent = Set<String>()
        files[path] = await read(path)
        guard files[path] != nil else { return nil }
        while true {
            let missing = try BeetleViews.missing(path: path, files: files, absent: absent)
            if missing.isEmpty { break }
            for path in missing { if let text = await read(path) { files[path] = text } else { absent.insert(path) } }
        }
        let views = try BeetleViews(path: path, files: files)
        guard let (name, parameters) = try views.rowAction("delete", of: table) else { return nil }
        guard parameters.count == 1, let text = try views.versionText(of: path) else {
            throw ViewActionError(code: "invalid-request", message: "\(name) asks for more than the row, so it can only be run from a view.")
        }
        return ViewAction(name: name, from: path, version: version(text), input: [parameters[0]: .string(key)])
    }

    /// Whether this device can draw the view, rather than show the host's drawing.
    func draws(_ name: String) -> Bool { Self.draws(name, views) }

    private static func draws(_ name: String, _ views: BeetleViews) -> Bool {
        // Whether any view draws a table's rows is for the drawing to say.
        (name.hasPrefix("for:") || views.isData(name) == false) && !views.isUnsupported(name)
    }

    /// The rows after `action`, when this device can say what it does to them.
    private func rows(after action: ViewAction) -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
        action.from.flatMap { views.rows(rows, after: action.name, from: $0, arguments: action.drawn.merging(action.input) { drawn, _ in drawn }, context: context) }
    }

    /// The last of `changes` that these rows already have.
    @concurrent
    func last(made changes: [ViewAction]) async -> Int? { changes.lastIndex { rows(after: $0)?.isChanged == false } }

    /// Draws a view over the rows as `changes` leave them, which the host may not have made yet.
    @concurrent
    func draw(_ name: String, input: [String: [String]], state: [BeetleStateKey: JSONValue], changes: [ViewAction] = []) async throws -> (tree: [ViewTreeItem], state: [BeetleAddressState]) {
        var changed = self
        for change in changes { if let found = changed.rows(after: change) { changed.rows = found.rows } }
        let rows = changed.rows
        let input = input.mapValues { $0.count == 1 ? JSONValue.string($0[0]) : .array($0.map(JSONValue.string)) }
        let drawing = try views.drawing(name, input: input, rows: rows, context: context, state: state, bindsState: true)
        return (drawing.nodes.map(item), drawing.state)
    }

    private func item(_ node: BeetleNode) -> ViewTreeItem {
        switch node {
        case let .text(text): return .text(text)
        case let .element(type, props, children, key):
            return .element(ViewElement(type: type, props: props.mapValues(versioned), children: children.map(item), key: key))
        }
    }

    /// A mutation call says which version of its code it is for, as a host's answer does.
    private func versioned(_ prop: JSONValue) -> JSONValue {
        guard case var .object(fields) = prop, case .string? = fields["action"], case let .string(file)? = fields["from"],
              let version = versions[file] else { return prop }
        fields["version"] = .string(version)
        return .object(fields)
    }
}

/// The views of one page or file as this device draws them: with their state, which the host never
/// learns, and with names only this device knows. The last drawing stays until the next is ready.
@MainActor
@Observable
public final class LocalViews {
    public private(set) var trees: [String: [ViewTreeItem]] = [:]
    /// Of the names that draw a row, those the schema has no view for.
    public private(set) var unmatched: Set<String> = []
    /// The names this device has tried and can't draw, which the host has to.
    public private(set) var undrawn: Set<String> = []
    @ObservationIgnored private var source: LocalViewSource?
    /// What the views are asked for now: how the page was opened, and what was changed since.
    @ObservationIgnored private var input: [String: [String]] = [:]
    @ObservationIgnored private var opening: Opening?
    /// The names `names` keep in the page's address, in the order it has them.
    @ObservationIgnored private var addressedNames: [String] = []
    /// What each view's state puts in the address.
    @ObservationIgnored private var addressed: [String: [BeetleAddressState]] = [:]
    /// State a reader changed that isn't in the address yet, and the view it was changed in.
    @ObservationIgnored private var unwritten: [String: String] = [:]
    /// Takes the page's new query when a reader changes its views' state.
    @ObservationIgnored public var queryChanged: (@MainActor (String?) -> Void)?
    @ObservationIgnored private var states: [String: ViewState] = [:]
    @ObservationIgnored private var drawing: Set<String> = []
    @ObservationIgnored private var drawings: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var outdated: Set<String> = []
    /// Where the views are, which their `keep` values are stored under.
    @ObservationIgnored private var spot = ""
    @ObservationIgnored private let defaults: UserDefaults
    /// What a reader did that the rows read here don't have yet, in order.
    @ObservationIgnored private var changes: [Change] = []
    /// How long to wait for the rows of a change the host accepted.
    @ObservationIgnored private let patience: Duration

    public init(defaults: UserDefaults = .standard, patience: Duration = .seconds(5)) {
        self.defaults = defaults
        self.patience = patience
    }

    private struct Change {
        let id = UUID()
        var action: ViewAction
        var isAccepted = false
    }

    /// Runs `action` with `host`, and where it is one line that this device can show, draws the
    /// views as if it were done until its rows arrive. What the host refuses is undone.
    public func run(_ action: ViewAction, with host: @MainActor () async throws -> Void) async throws {
        guard source != nil, action.name.hasPrefix("do:") || action.name.hasPrefix("move:") else { return try await host() }
        let change = Change(action: action)
        changes.append(change)
        redraw()
        do { try await host() } catch {
            drop(change)
            throw error
        }
        if let index = changes.firstIndex(where: { $0.id == change.id }) { changes[index].isAccepted = true }
        await settle()
        guard changes.contains(where: { $0.id == change.id }) else { return }
        let patience = patience
        Task { [weak self] in
            try? await Task.sleep(for: patience)
            self?.drop(change)
        }
    }

    /// How many changes have been undone, which a drawing under way may still show.
    @ObservationIgnored private var undone = 0

    private func drop(_ change: Change) {
        guard let index = changes.firstIndex(where: { $0.id == change.id }) else { return }
        changes.remove(at: index)
        undone += 1
        redraw()
    }

    /// Lets go of the accepted changes that the rows have. The host makes them in order, so rows
    /// with one have those before it, even what a later one undid.
    private func settle() async {
        let accepted = changes.filter(\.isAccepted)
        guard !accepted.isEmpty, let source, let last = await source.last(made: accepted.map(\.action)) else { return }
        let made = Set(accepted[...last].map(\.id))
        changes.removeAll { made.contains($0.id) }
    }

    private func redraw() {
        guard let source else { return }
        for name in Set(trees.keys).union(unmatched) where source.draws(name) { draw(name) }
    }

    private struct Opening: Equatable {
        var input: [String: [String]]
        var query: String?
        var spot: String
        var place: UUID?
    }

    /// Draws `names` from `source`, or none of them without one. They start at what the page's
    /// `query` says, which `input` has too, each time the page is opened: another `place` in a
    /// tab's history is another opening. `spot` is where the page is, without its query.
    public func show(_ source: LocalViewSource?, names: [String], input: [String: [String]] = [:], query: String? = nil, spot: String, place: UUID? = nil) {
        let opening = Opening(input: input, query: query, spot: spot, place: place)
        if opening != self.opening {
            self.opening = opening
            self.input = input
            states = [:]
            addressed = [:]
            unwritten = [:]
        }
        self.source = source
        var seen = Set<String>()
        // `view` in an address names the view itself.
        addressedNames = names.flatMap { source?.views.addressedState($0) ?? [] }.filter { $0 != "view" && seen.insert($0).inserted }
        addressed = addressed.filter { names.contains($0.key) }
        // What is kept belongs to the address without its state, which changes.
        let kept = spot + (ViewAddress.query(query, replacing: seen).map { "?\($0)" } ?? "")
        if kept != self.spot {
            self.spot = kept
            states = [:]
        }
        let drawn = source.map { source in names.filter(source.draws) } ?? []
        for name in trees.keys where !drawn.contains(name) { trees[name] = nil }
        if !unmatched.isSubset(of: drawn) { unmatched.formIntersection(drawn) }
        // One tried before stays as it was until it is drawn again.
        let undrawn = Set(names.filter { !drawn.contains($0) || self.undrawn.contains($0) })
        if undrawn != self.undrawn { self.undrawn = undrawn }
        for name in drawn { draw(name) }
        if !changes.isEmpty { Task { await settle() } }
    }

    /// What the reader has changed in the view `name`.
    public func state(of name: String) -> ViewState {
        if let state = states[name] { return state }
        let state = ViewState(kept(name))
        state.changed = { [weak self, weak state] key in
            guard let self, let state else { return }
            if key.isKept { self.keep(state.values, name) }
            else if key.isPageOwn, self.addressedNames.contains(key.name) { self.unwritten[key.name] = name }
            self.draw(name)
        }
        states[name] = state
        return state
    }

    /// One drawing of a view at a time; what changes meanwhile is drawn after it.
    private func draw(_ name: String) {
        guard drawing.insert(name).inserted else { outdated.insert(name); return }
        drawings[name] = Task {
            repeat {
                outdated.remove(name)
                guard let source, source.draws(name) else { break }
                let undone = undone
                // A view that can't be drawn here shows what the host answers, which says why.
                let drawn = await Result { try await source.draw(name, input: input, state: state(of: name).values, changes: changes.map(\.action)) }
                guard self.source?.draws(name) == true, undone == self.undone else { continue }
                let tree = try? drawn.get().tree
                if trees[name] != tree { trees[name] = tree }
                // Only what the reader has settled on.
                if let state = try? drawn.get().state, !outdated.contains(name) { address(state, of: name) }
                let isUnmatched = if case let .failure(error as BeetleFailure) = drawn { error.code == .noView } else { false }
                if unmatched.contains(name) != isUnmatched { if isUnmatched { unmatched.insert(name) } else { unmatched.remove(name) } }
                let isUndrawn = tree == nil && !isUnmatched
                if undrawn.contains(name) != isUndrawn { if isUndrawn { undrawn.insert(name) } else { undrawn.remove(name) } }
            } while outdated.contains(name)
            drawing.remove(name)
            drawings[name] = nil
        }
    }

    /// Waits until what is being drawn now is drawn.
    public func drawn() async { for task in Array(drawings.values) { await task.value } }

    /// Puts what a reader changed in the view `name` in the page's address, and in the other views
    /// that have a state of the same name.
    private func address(_ state: [BeetleAddressState], of name: String) {
        addressed[name] = state
        let changed = state.filter { unwritten[$0.name] == name }
        guard !changed.isEmpty, let opening, let source else { return }
        for value in changed {
            unwritten[value.name] = nil
            input[value.name] = value.written.map { [$0] }
            for (other, values) in addressed where other != name {
                guard let index = values.firstIndex(where: { $0.name == value.name }) else { continue }
                addressed[other]?[index].written = value.written
            }
            for other in trees.keys where other != name && source.views.addressedState(other).contains(value.name) {
                states[other]?.forget(value.name)
                draw(other)
            }
        }
        let written = addressedNames.compactMap { name in
            addressed.values.lazy.joined().first { $0.name == name && $0.written != nil }?.written.map { (name: name, value: $0) }
        }
        queryChanged?(ViewAddress.query(opening.query, replacing: Set(addressedNames), with: written))
    }

    // MARK: Kept values

    private func key(_ name: String) -> String { "StoryViewKept \(spot) \(name)" }

    private struct Kept: Codable {
        var instance: String
        var name: String
        var value: JSONValue
    }

    private func kept(_ name: String) -> [BeetleStateKey: JSONValue] {
        guard let data = defaults.data(forKey: key(name)), let kept = try? JSONDecoder().decode([Kept].self, from: data) else { return [:] }
        return Dictionary(kept.map { (BeetleStateKey(instance: $0.instance, name: $0.name, isKept: true), $0.value) }) { $1 }
    }

    private func keep(_ values: [BeetleStateKey: JSONValue], _ name: String) {
        let kept = values.filter(\.key.isKept).map { Kept(instance: $0.key.instance, name: $0.key.name, value: $0.value) }
        defaults.set(try? JSONEncoder().encode(kept), forKey: key(name))
    }
}
