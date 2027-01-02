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
}

/// Everything a file's views need to be drawn on this device.
public struct LocalViewSource: Sendable {
    let views: BeetleViews
    let rows: [String: SchemaRowsByTable]
    let context: BeetleContext
    /// The code version of each file whose mutations its views call.
    let versions: [String: String]

    /// Reads what `names` in the file at `path` need, or nil when they all need what Story can't
    /// evaluate yet. `source` is the file's own text when it isn't read from the tree.
    @concurrent
    public static func load(
        path: String, source: String? = nil, names: [String], context: BeetleContext,
        read: @Sendable (_ path: String) async -> String?,
        rows: @Sendable (_ folder: String) async throws -> WorkspaceCollectionRows
    ) async throws -> LocalViewSource? {
        var files: BeetleFiles = [:], absent = Set<String>()
        files[path] = source
        while true {
            let missing = try BeetleViews.missing(path: path, files: files, absent: absent)
            if missing.isEmpty { break }
            for path in missing {
                if let text = await read(path) { files[path] = text } else { absent.insert(path) }
            }
        }
        let views = try BeetleViews(path: path, files: files)
        guard names.contains(where: { draws($0, views) }) else { return nil }
        var tables: [String: SchemaRowsByTable] = [:]
        for schema in views.schemas {
            let folder = String(schema.dropLast("/schema.beetle".count))
            tables[schema] = try beetleRows(await rows(folder.isEmpty ? "/" : folder))
        }
        var versions: [String: String] = [:]
        for file in files.keys {
            guard let text = try views.versionText(of: file) else { continue }
            versions[file] = "sha256:" + SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
        }
        return LocalViewSource(views: views, rows: tables, context: context, versions: versions)
    }

    /// Whether this device can draw the view, rather than show the host's drawing.
    func draws(_ name: String) -> Bool { Self.draws(name, views) }

    private static func draws(_ name: String, _ views: BeetleViews) -> Bool {
        // Whether any view draws a table's rows is for the drawing to say.
        (name.hasPrefix("for:") || views.isData(name) == false) && !views.isUnsupported(name)
    }

    @concurrent
    func draw(_ name: String, input: [String: [String]], state: [BeetleStateKey: JSONValue]) async throws -> [ViewTreeItem] {
        let input = input.mapValues { $0.count == 1 ? JSONValue.string($0[0]) : .array($0.map(JSONValue.string)) }
        return try views.draw(name, input: input, rows: rows, context: context, state: state, bindsState: true).map(item)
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
    @ObservationIgnored private var source: LocalViewSource?
    @ObservationIgnored private var input: [String: [String]] = [:]
    @ObservationIgnored private var states: [String: ViewState] = [:]
    @ObservationIgnored private var drawing: Set<String> = []
    @ObservationIgnored private var outdated: Set<String> = []
    /// Where the views are, which their `keep` values are stored under.
    @ObservationIgnored private var spot = ""
    @ObservationIgnored private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    /// Draws `names` from `source`, or none of them without one.
    public func show(_ source: LocalViewSource?, names: [String], input: [String: [String]] = [:], spot: String) {
        if spot != self.spot {
            self.spot = spot
            states = [:]
        }
        self.source = source
        self.input = input
        let drawn = source.map { source in names.filter(source.draws) } ?? []
        for name in trees.keys where !drawn.contains(name) { trees[name] = nil }
        if !unmatched.isSubset(of: drawn) { unmatched.formIntersection(drawn) }
        for name in drawn { draw(name) }
    }

    /// What the reader has changed in the view `name`.
    public func state(of name: String) -> ViewState {
        if let state = states[name] { return state }
        let state = ViewState(kept(name))
        state.changed = { [weak self, weak state] key in
            guard let self, let state else { return }
            if key.isKept { self.keep(state.values, name) }
            self.draw(name)
        }
        states[name] = state
        return state
    }

    /// One drawing of a view at a time; what changes meanwhile is drawn after it.
    private func draw(_ name: String) {
        guard drawing.insert(name).inserted else { outdated.insert(name); return }
        Task {
            repeat {
                outdated.remove(name)
                guard let source, source.draws(name) else { break }
                // A view that can't be drawn here shows what the host answers, which says why.
                let drawn = await Result { try await source.draw(name, input: input, state: state(of: name).values) }
                guard self.source?.draws(name) == true else { continue }
                if trees[name] != (try? drawn.get()) { trees[name] = try? drawn.get() }
                let isUnmatched = if case let .failure(error as BeetleFailure) = drawn { error.code == .noView } else { false }
                if unmatched.contains(name) != isUnmatched { if isUnmatched { unmatched.insert(name) } else { unmatched.remove(name) } }
            } while outdated.contains(name)
            drawing.remove(name)
        }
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
