import OverstoryWorkspace
import StoryEditor
import StoryKit
import SwiftUI

/// A `.beetle` file opened by itself (Beetle, "View addresses"): what its view draws for the
/// link's query, or its source when it has no such view, or no host draws it. A collection folder
/// opens as its schema's view, or as its plain table, and a row as the first
/// `view for` its table that draws it, as an ordinary page with the panel and footer its table has, or as its fields. A person no view draws is shown by their profile.
struct StoryViewScreen: View {
    let node: WorkspaceNode
    let place: StoryViewPlace?
    let workspace: StoryWorkspaceState
    /// What the view calls itself, once it is drawn.
    let titled: @MainActor (String?) -> Void
    let open: @MainActor (WorkspaceReference) -> Void
    /// Shows a page here instead of this one, which Back then doesn't return to.
    var replace: (@MainActor (WorkspaceReference) -> Void)?
    /// Asks whether to delete the row whose page this is.
    var delete: (@MainActor (WorkspaceRow) -> Void)?
    @State private var views = StoryPageViews()
    @State private var showsSource = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private var isCollection: Bool { if case .collection = node.surface { true } else { false } }
    /// The host couldn't be reached, so that no answer is on its way.
    private var isUnconfirmed: Bool { if case .unconfirmed = workspace.launchPhase { true } else { false } }
    private var row: WorkspaceRow? { if case let .row(row) = node.surface { row } else { nil } }
    /// The folder the view's links are written from, which for a schema is the one it describes.
    private var folder: String { row?.collection ?? (isCollection ? node.reference.path : node.reference.parent?.path ?? "/") }
    private var file: String { isCollection || row != nil ? (folder == "/" ? "" : folder) + "/schema.beetle" : node.reference.path }

    private var address: ViewAddress {
        var address = ViewAddress(query: views.opened?.query ?? node.reference.query)
        if let row {
            address.name = "for:\(row.table)"
            address.input["for"] = [row.key]
        }
        return address
    }

    private var request: StoryPageViews.Request? {
        guard scenePhase != .background, views.opened != nil, let client = workspace.viewsClient(for: node.reference) else { return nil }
        return .init(client: client, tree: node.reference.tree.rawValue, path: row?.collection ?? node.reference.path, names: [address.name], input: address.input,
                     undrawn: views.local.undrawn.intersection([address.name]))
    }

    var body: some View {
        let answer = views.answer(address.name)
        // A file of only mutations or named views has nothing to open.
        let canDraw = workspace.viewsClient(for: node.reference) != nil && answer != .waiting && answer != .noView
        Group {
            if let row, !showsSource, case let .tree(tree)? = answer, let page = tree.rowPage, let text = RowPageText(row) {
                StoryRowPage(text: text, row: row, node: node, folder: folder, workspace: workspace, open: open) {
                    part(page.panel)
                } footer: {
                    part(page.footer)
                }
                .overlay(alignment: .topTrailing) { sourceButton().padding() }
                .id(row.path)
            } else {
                page(answer, canDraw: canDraw)
            }
        }
        .background(StoryStyle.editorTheme.background)
        // A row has a title of its own.
        .onChange(of: row.map(title) ?? answer?.heading, initial: true) { _, title in titled(title) }
        .onChange(of: answer == .noView, initial: true) { _, isUndrawn in
            if isUndrawn, let person = row?.person, let profile = StoryPersonCard.profile(person) { replace?(profile) }
        }
        .onChange(of: place?.id, initial: true) { views.open(node.reference, at: place) }
        .task(id: request) { if let request { await views.follow(request) } }
        .task(id: localRequest) { if let localRequest { await views.evaluate(localRequest, provider: workspace.provider) } }
    }

    /// What a row's page shows around its text.
    private func part(_ tree: [ViewTreeItem]) -> some View {
        StoryViewAnswer(answer: .tree(tree), isDisconnected: views.isDisconnected, host: treeHost)
            .font(StoryStyle.editorTheme.body())
            .foregroundStyle(StoryStyle.editorTheme.foreground)
            .accessibilityElement(children: .contain)
    }

    /// Without a view there is nothing to switch to, and only what else the corner offers.
    private func sourceButton(switches: Bool = true) -> some View {
        let name = showsSource ? "Show View" : row != nil ? "Show Fields" : "Show Source"
        let toggle = Button(name, systemImage: showsSource ? "eye" : row != nil ? "list.bullet.rectangle" : "chevron.left.forwardslash.chevron.right") {
            showsSource.toggle()
        }
        return Group {
            if let row, row.isDeletable, let delete {
                Menu("More", systemImage: "ellipsis.circle") {
                    if switches {
                        toggle
                        Divider()
                    }
                    Button("Delete \(row.table)…", systemImage: "trash", role: .destructive) { delete(row) }
                }
                .menuStyle(.button)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("More")
            } else {
                toggle.help(name)
            }
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
    }

    private func page(_ answer: StoryPageViews.Answer?, canDraw: Bool) -> some View {
        ScrollView {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 16) {
                    if canDraw, !showsSource {
                        StoryViewAnswer(answer: answer, isDisconnected: views.isDisconnected, host: treeHost, titleFont: StoryStyle.pageTitleFont)
                            .accessibilityElement(children: .contain)
                    }
                    if !canDraw || showsSource {
                        if isCollection, !showsSource, !isUnconfirmed {
                            // The tree's host, or this folder's first answer from it, isn't there yet.
                            StoryDelayedProgressView().frame(maxWidth: .infinity)
                        } else if let row, let person = row.person, !canDraw {
                            StoryPersonCard(person: person, name: title(of: row), workspace: workspace, open: open)
                        } else if let row {
                            StoryRowFields(row: row)
                        } else {
                            StoryBeetleSourceView(node: node, workspace: workspace)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                // Most people have been given no fields to show.
                if canDraw || row?.isDeletable == true, row?.person == nil || row?.fields.isEmpty == false { sourceButton(switches: canDraw) }
            }
            .font(StoryStyle.editorTheme.body())
            .foregroundStyle(StoryStyle.editorTheme.foreground)
            .frame(maxWidth: 960, alignment: .leading)
            .padding()
            .frame(maxWidth: .infinity)
        }
    }

    /// A person's name may come, or change, after their page is opened.
    private func title(of row: WorkspaceRow) -> String { row.person.flatMap(workspace.personName) ?? row.title }

    private var localRequest: StoryPageViews.LocalRequest? {
        request.map {
            workspace.localViewRequest($0, tree: node.reference.tree, file: file, opened: views.opened,
                                       spot: "\($0.tree)\(node.reference.path)")
        }
    }

    private var treeHost: ViewTreeHost {
        let workspace = workspace, reference = node.reference, open = open, openURL = openURL, folder = folder
        func target(_ link: String) -> WorkspaceReference? {
            let addresses = workspace.canonicalTreeAddresses
            guard let target = resolveNodeTarget(sourceDirectory: folder, href: link) ?? resolveCanonicalWebURL(link, among: addresses) else { return nil }
            return WorkspaceReference(tree: target.tree.map(TreeID.init(rawValue:)) ?? reference.tree, path: target.path,
                                      stableKey: target.stableKey, query: target.query)
        }
        let state = views.local.trees[address.name] == nil ? nil : views.local.state(of: address.name)
        return .story(workspace: workspace, reference: reference, local: views.local, state: state, open: { link in
            if let target = target(link) { open(target) }
            else if let url = URL(string: link), url.scheme != nil { openURL(url) }
        }, file: { source in
            guard let target = target(source) else { return nil }
            return try? await workspace.provider.readFile(target)
        })
    }
}

extension WorkspaceReference {
    /// The schema of this folder of rows.
    var schema: WorkspaceReference { WorkspaceReference(tree: tree, path: (path == "/" ? "" : path) + "/schema.beetle") }
}

/// A collection folder: what its schema's unnamed view draws, or the list written from its tables when
/// it declares none. `undrawn` stands in where neither can, and for your own lists of people and trees.
struct StoryCollectionScreen<Undrawn: View>: View {
    let node: WorkspaceNode
    let place: StoryViewPlace?
    let workspace: StoryWorkspaceState
    let titled: @MainActor (String?) -> Void
    let open: @MainActor (WorkspaceReference) -> Void
    @ViewBuilder let undrawn: Undrawn
    @State private var hasView: Bool?

    private struct LoadKey: Hashable {
        var generation: Int
        var providerRevision: Int
        /// Which tree is your directory may be known only after its list is opened.
        var directory: TreeID?
    }

    var body: some View {
        Group {
            switch hasView {
            case true?: StoryViewScreen(node: node, place: place, workspace: workspace, titled: titled, open: open)
            case false?: undrawn
            case nil: StoryDelayedProgressView()
            }
        }
        .task(id: LoadKey(generation: workspace.generation, providerRevision: workspace.providerRevision, directory: workspace.directoryTreesReference?.tree)) {
            let schema = node.reference.schema
            for await _ in await workspace.provider.changes() {
                let source = (try? await workspace.provider.readFile(schema)).map { String(decoding: $0, as: UTF8.self) }
                guard !Task.isCancelled else { return }
                let isDirectory = node.reference.tree == workspace.directoryTreesReference?.tree
                let found = source.map { PageViewBlocks.hasUnnamedView($0) || (!isDirectory && BeetleViews.hasDefault($0)) } ?? false
                if hasView != found { hasView = found }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
    }
}

/// A row's page, followed while it is open: what its schema's view draws, or its fields.
struct StoryRowScreen: View {
    let node: WorkspaceNode
    let row: WorkspaceRow
    let place: StoryViewPlace?
    let workspace: StoryWorkspaceState
    let titled: @MainActor (String?) -> Void
    let open: @MainActor (WorkspaceReference) -> Void
    let replace: @MainActor (WorkspaceReference) -> Void
    let delete: @MainActor (WorkspaceRow) -> Void
    @State private var current: WorkspaceNode?
    @State private var isGone = false

    private struct LoadKey: Hashable {
        var generation: Int
        var providerRevision: Int
    }

    var body: some View {
        Group {
            if isGone {
                ContentUnavailableView("“\((current ?? node).title)” was deleted", systemImage: "trash")
            } else {
                StoryViewScreen(node: current ?? node, place: place, workspace: workspace, titled: titled, open: open, replace: replace, delete: delete)
            }
        }
        .task(id: LoadKey(generation: workspace.generation, providerRevision: workspace.providerRevision)) {
            for await _ in await workspace.provider.changes() {
                do {
                    let found = try await workspace.resolve(node.location)
                    guard !Task.isCancelled else { return }
                    if current != found { current = found }
                    isGone = false
                } catch {
                    guard !Task.isCancelled else { return }
                    // The collection still reads, and the row isn't in it.
                    let folder = WorkspaceReference(tree: node.reference.tree, path: row.collection)
                    if (try? await workspace.provider.collectionRows(folder)) != nil { isGone = true }
                }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
    }
}

/// Someone whose page here nothing draws: who they are, and the way to their profile. A
/// placeholder for a contact has none.
struct StoryPersonCard: View {
    let person: String
    let name: String
    let workspace: StoryWorkspaceState
    let open: @MainActor (WorkspaceReference) -> Void

    static func profile(_ person: String) -> WorkspaceReference? {
        person.hasPrefix("tr_") ? WorkspaceReference(tree: TreeID(rawValue: person), path: "/") : nil
    }

    var body: some View {
        HStack(spacing: 12) {
            StoryToolbarAvatar(person: workspace.directory.first { $0.id == person }, workspace: workspace, fallbackName: name,
                               tint: StoryAvatarView.tint(for: person), outlined: false)
            Text(name).font(.title2.bold())
            if let profile = Self.profile(person) { Button("Open Profile") { open(profile) } }
        }
    }
}

/// A row's fields as they are stored.
struct StoryRowFields: View {
    let row: WorkspaceRow

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(row.title).font(.title2.bold())
            ForEach(row.fields.keys.sorted(), id: \.self) { name in
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.caption).foregroundStyle(.secondary)
                    Text(Self.text(row.fields[name] ?? .null)).textSelection(.enabled)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private static func text(_ value: JSONValue) -> String {
        switch value {
        case .null: ""
        case let .string(text): text
        case let .bool(value): value ? "yes" : "no"
        case let .number(value): value.formatted()
        case let .array(items): items.map(text).joined(separator: ", ")
        case let .object(fields): fields.keys.sorted().map { "\($0): \(text(fields[$0] ?? .null))" }.joined(separator: ", ")
        }
    }
}
