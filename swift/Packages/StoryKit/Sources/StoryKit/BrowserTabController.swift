import Foundation
import Observation

public struct BrowserTabPresentation: Hashable, Codable, Sendable {
    public var selection: String?
    public var scrollAnchor: String?
    public var inspectorPresented: Bool

    public init(selection: String? = nil, scrollAnchor: String? = nil, inspectorPresented: Bool = false) {
        self.selection = selection
        self.scrollAnchor = scrollAnchor
        self.inspectorPresented = inspectorPresented
    }
}

/// One step of a tab's trail: an opening of a location, which can be on the trail more than once.
public struct BrowserPlace: Hashable, Codable, Sendable, Identifiable {
    public var id = UUID()
    /// As it was opened. What its views' state has since made of its query is the controller's
    /// (`BrowserTabController.changedQuery(of:)`), so that typing in a view doesn't open it again.
    public fileprivate(set) var location: WorkspaceLocation
}

public struct BrowserTab: Hashable, Codable, Sendable, Identifiable {
    public var id: UUID
    public fileprivate(set) var place: BrowserPlace
    fileprivate var backPlaces: [BrowserPlace] = []
    fileprivate var forwardPlaces: [BrowserPlace] = []
    public var presentation: BrowserTabPresentation

    public var current: WorkspaceLocation { place.location }
    public var back: [WorkspaceLocation] { backPlaces.map(\.location) }
    public var forward: [WorkspaceLocation] { forwardPlaces.map(\.location) }

    public init(id: UUID = UUID(), current: WorkspaceLocation) {
        self.id = id
        self.place = BrowserPlace(location: current)
        self.presentation = BrowserTabPresentation()
    }

    fileprivate mutating func push(_ location: WorkspaceLocation) {
        backPlaces.append(place)
        place = BrowserPlace(location: location)
        forwardPlaces.removeAll()
    }

    fileprivate mutating func changeLocations(_ change: (WorkspaceLocation) -> WorkspaceLocation) {
        place.location = change(place.location)
        for index in backPlaces.indices { backPlaces[index].location = change(backPlaces[index].location) }
        for index in forwardPlaces.indices { forwardPlaces[index].location = change(forwardPlaces[index].location) }
    }
}

@MainActor
@Observable
public final class BrowserTabController {
    public private(set) var tabs: [BrowserTab]
    public private(set) var selectedTabID: UUID
    public private(set) var launchLocation: WorkspaceLocation
    /// The queries that readers' changes to views' state have given places, by place; empty for none.
    private var changedQueries: [UUID: String] = [:]
    public var sidebarPresented = true

    public init(launchLocation: WorkspaceLocation) {
        let tab = BrowserTab(current: launchLocation)
        self.launchLocation = launchLocation
        self.tabs = [tab]
        self.selectedTabID = tab.id
    }

    public convenience init(home: WorkspaceReference) {
        self.init(launchLocation: .reference(home))
    }

    public var selectedTab: BrowserTab {
        tabs[index(of: selectedTabID)]
    }

    public var canGoBack: Bool { !selectedTab.back.isEmpty }
    public var canGoForward: Bool { !selectedTab.forward.isEmpty }
    public var canGoParent: Bool { selectedTab.current.parent != nil }
    public var navigationRoot: WorkspaceLocation {
        selectedTab.back.first ?? selectedTab.current
    }
    public var navigationPath: [WorkspaceLocation] {
        guard !selectedTab.back.isEmpty else { return [] }
        return Array(selectedTab.back.dropFirst()) + [selectedTab.current]
    }

    @discardableResult
    public func newTab(at location: WorkspaceLocation? = nil) -> UUID {
        let tab = BrowserTab(current: location ?? launchLocation)
        tabs.append(tab)
        selectedTabID = tab.id
        return tab.id
    }

    public func closeTab(_ id: UUID) {
        guard tabs.count > 1, let position = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs.remove(at: position)
        if selectedTabID == id { selectedTabID = tabs[min(position, tabs.count - 1)].id }
    }

    public func selectTab(_ id: UUID) {
        guard tabs.contains(where: { $0.id == id }) else { return }
        selectedTabID = id
    }

    public func navigate(to location: WorkspaceLocation) {
        guard !isShowing(location) else { return }
        mutateSelected { $0.push(location) }
    }

    /// Whether the selected tab is at `location` as its views are now: a link to the page as it
    /// was opened is a step once a reader has changed them.
    private func isShowing(_ location: WorkspaceLocation) -> Bool {
        let current = selectedTab.current
        guard let changed = changedQueries[selectedTab.place.id] else { return current == location }
        guard case let .reference(shown) = current, case let .reference(asked) = location else { return false }
        return shown.asked(nil) == asked.asked(nil) && ViewAddress(query: changed) == ViewAddress(query: asked.query)
    }

    /// The query a place's views have now, empty for none, or nil while it is as it was opened.
    public func changedQuery(of place: UUID) -> String? { changedQueries[place] }

    /// A reader changed a place's views: its address is another, and its step the same one.
    public func setQuery(_ query: String?, of place: UUID) {
        guard changedQueries[place] != query ?? "", tabs.contains(where: { tab in
            tab.place.id == place || tab.backPlaces.contains { $0.id == place } || tab.forwardPlaces.contains { $0.id == place }
        }) else { return }
        changedQueries[place] = query ?? ""
    }

    public func goBack() {
        mutateSelected { tab in
            guard let previous = tab.backPlaces.popLast() else { return }
            tab.forwardPlaces.append(tab.place)
            tab.place = previous
        }
    }

    public func goForward() {
        mutateSelected { tab in
            guard let next = tab.forwardPlaces.popLast() else { return }
            tab.backPlaces.append(tab.place)
            tab.place = next
        }
    }

    public func goParent() {
        if let parent = selectedTab.current.parent { navigate(to: parent) }
    }

    public func goHome(to location: WorkspaceLocation) { returnTo(location) }

    /// Pops back to `location` when it is already on this tab's trail, as if
    /// Back were pressed until it was reached; otherwise pushes it.
    public func returnTo(_ location: WorkspaceLocation) {
        mutateSelected { tab in
            guard tab.current != location else { return }
            guard let index = tab.back.lastIndex(of: location) else { return tab.push(location) }
            let popped = Array(tab.backPlaces[(index + 1)...]) + [tab.place]
            tab.forwardPlaces.append(contentsOf: popped.reversed())
            tab.place = tab.backPlaces[index]
            tab.backPlaces.removeSubrange(index...)
        }
    }
    /// Names the page the selected tab is at otherwise, or with `opening`, opens another in its place.
    public func replaceCurrent(with location: WorkspaceLocation, opening: Bool = false) {
        mutateSelected { if opening { $0.place = BrowserPlace(location: location) } else { $0.place.location = location } }
    }

    /// Replace stale path hints for one stable identity without adding a
    /// navigation step or disturbing per-tab presentation.
    public func reconcileReference(_ reference: WorkspaceReference) {
        let identity = reference.identity
        let reconcile: (WorkspaceLocation) -> WorkspaceLocation = { location in
            guard case let .reference(current) = location, current.identity == identity else { return location }
            return .reference(reference.asked(current.query))
        }
        launchLocation = reconcile(launchLocation)
        for index in tabs.indices {
            tabs[index].changeLocations(reconcile)
        }
    }

    /// A page was renamed, moved, trashed or restored from `old` to `new`.
    /// Point every tab's trail at its new place: the page itself, matched by
    /// its page ID or, for a page without one, by its old path, and every
    /// entry beneath it, whose path moves with it. Entries the move made
    /// adjacent duplicates of each other collapse into one step, so Back
    /// never lands on the page it is leaving.
    public func relocate(from old: WorkspaceReference, to new: WorkspaceReference) {
        guard old.path != "/" else { return reconcileReference(new) }
        let prefix = old.path + "/"
        let relocate: (WorkspaceLocation) -> WorkspaceLocation = { location in
            guard case let .reference(reference) = location, reference.tree == old.tree else { return location }
            if let key = reference.stableKey {
                if key == old.stableKey || key == new.stableKey { return .reference(new.asked(reference.query)) }
            } else if reference.path == old.path {
                return .reference(new.asked(reference.query))
            }
            guard reference.path.hasPrefix(prefix) else { return location }
            return .reference(WorkspaceReference(
                tree: new.tree,
                path: new.path + "/" + reference.path.dropFirst(prefix.count),
                stableKey: reference.stableKey,
                query: reference.query
            ))
        }
        launchLocation = relocate(launchLocation)
        for index in tabs.indices {
            var tab = tabs[index]
            tab.changeLocations(relocate)
            tab.backPlaces = collapsingRepeats(tab.backPlaces)
            while let last = tab.backPlaces.last, address(of: last) == address(of: tab.place) { tab.backPlaces.removeLast() }
            tab.forwardPlaces = collapsingRepeats(tab.forwardPlaces)
            while let last = tab.forwardPlaces.last, address(of: last) == address(of: tab.place) { tab.forwardPlaces.removeLast() }
            tabs[index] = tab
        }
    }

    private func collapsingRepeats(_ trail: [BrowserPlace]) -> [BrowserPlace] {
        trail.reduce(into: []) { result, place in
            if result.last.map(address) != address(of: place) { result.append(place) }
        }
    }

    /// Where a place is now, with the query its views have.
    private func address(of place: BrowserPlace) -> WorkspaceLocation {
        guard let changed = changedQueries[place.id], case let .reference(reference) = place.location else { return place.location }
        return .reference(reference.asked(changed.isEmpty ? nil : changed))
    }

    /// Rename one location wherever a tab holds it, as when a new page gets its path.
    public func replaceLocation(_ location: WorkspaceLocation, with replacement: WorkspaceLocation) {
        let replace: (WorkspaceLocation) -> WorkspaceLocation = { $0 == location ? replacement : $0 }
        for index in tabs.indices {
            tabs[index].changeLocations(replace)
        }
    }

    /// Drop a location that no longer exists from every tab's Back and Forward trail.
    public func removeFromHistory(_ location: WorkspaceLocation) {
        for index in tabs.indices {
            tabs[index].backPlaces.removeAll { $0.location == location }
            tabs[index].forwardPlaces.removeAll { $0.location == location }
        }
    }

    /// Reconciles a system NavigationStack pop with this tab's browser history.
    /// Programmatic pushes continue to flow through `navigate(to:)`, while a
    /// native back gesture or toolbar action writes the shorter visible path.
    public func setNavigationPath(_ path: [WorkspaceLocation]) {
        let previous = navigationPath
        guard path != previous else { return }
        mutateSelected { tab in
            let trail = tab.backPlaces + [tab.place]
            let shared = zip(path, previous).prefix { $0 == $1 }.count
            if shared == path.count {
                tab.forwardPlaces.append(contentsOf: trail.dropFirst(shared + 1).reversed())
            } else {
                tab.forwardPlaces.removeAll()
            }
            // The stack's root is the trail's first place.
            var places = Array(trail.prefix(shared + 1)) + path.dropFirst(shared).map { BrowserPlace(location: $0) }
            tab.place = places.removeLast()
            tab.backPlaces = places
        }
    }

    public func updatePresentation(_ presentation: BrowserTabPresentation) {
        mutateSelected { $0.presentation = presentation }
    }

    private func index(of id: UUID) -> Int {
        tabs.firstIndex(where: { $0.id == id })!
    }

    private func mutateSelected(_ body: (inout BrowserTab) -> Void) {
        body(&tabs[index(of: selectedTabID)])
        guard !changedQueries.isEmpty else { return }
        let places = Set(tabs.flatMap { $0.backPlaces + [$0.place] + $0.forwardPlaces }.map(\.id))
        if changedQueries.keys.contains(where: { !places.contains($0) }) { changedQueries = changedQueries.filter { places.contains($0.key) } }
    }
}

extension WorkspaceReference {
    /// This node, asked for what a link to it asked: each query is a place of its own.
    public func asked(_ query: String?) -> WorkspaceReference {
        var reference = self
        reference.query = query
        return reference
    }
}
