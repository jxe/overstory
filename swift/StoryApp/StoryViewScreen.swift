import OverstoryWorkspace
import StoryEditor
import StoryKit
import SwiftUI

/// A `.beetle` file opened by itself (Beetle, "View addresses"): what its view draws for the
/// link's query, or its source when it has no such view, or no host draws it. A collection folder
/// whose schema has a view of its own opens as that, or as its plain table.
struct StoryViewScreen: View {
    let node: WorkspaceNode
    let workspace: StoryWorkspaceState
    /// What the view calls itself, once it is drawn.
    let titled: @MainActor (String?) -> Void
    let open: @MainActor (WorkspaceReference) -> Void
    @State private var views = StoryPageViews()
    @State private var showsSource = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private var isCollection: Bool { if case .collection = node.surface { true } else { false } }
    /// The folder the view's links are written from, which for a schema is the one it describes.
    private var folder: String { isCollection ? node.reference.path : node.reference.parent?.path ?? "/" }
    private var file: String { isCollection ? (folder == "/" ? "" : folder) + "/schema.beetle" : node.reference.path }

    private var address: ViewAddress { ViewAddress(query: node.reference.query) }

    private var request: StoryPageViews.Request? {
        guard scenePhase != .background, let client = workspace.viewsClient(for: node.reference) else { return nil }
        return .init(client: client, tree: node.reference.tree.rawValue, path: node.reference.path, names: [address.name], input: address.input)
    }

    var body: some View {
        let answer = views.answer(address.name)
        // A file of only mutations or named views has nothing to open.
        let canDraw = workspace.viewsClient(for: node.reference) != nil && answer != .waiting
        ScrollView {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 16) {
                    if canDraw, !showsSource {
                        StoryViewAnswer(answer: answer, isDisconnected: views.isDisconnected, host: treeHost)
                            .accessibilityElement(children: .contain)
                    }
                    if !canDraw || showsSource {
                        if case let .collection(kind, rowCount) = node.surface {
                            StoryCollectionView(node: node, workspace: workspace, kind: kind, rowCount: rowCount)
                        } else {
                            StoryBeetleSourceView(node: node, workspace: workspace)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if canDraw {
                    let name = showsSource ? "Show View" : isCollection ? "Show Table" : "Show Source"
                    Button(name, systemImage: showsSource ? "rectangle.on.rectangle" : isCollection ? "tablecells" : "chevron.left.forwardslash.chevron.right") {
                        showsSource.toggle()
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .help(name)
                }
            }
            .font(StoryStyle.editorTheme.body())
            .foregroundStyle(StoryStyle.editorTheme.foreground)
            .frame(maxWidth: 960, alignment: .leading)
            .padding()
            .frame(maxWidth: .infinity)
        }
        .background(StoryStyle.editorTheme.background)
        .onChange(of: answer?.heading, initial: true) { _, heading in titled(heading) }
        .task(id: request) { if let request { await views.follow(request) } }
        .task(id: localRequest) { if let localRequest { await views.evaluate(localRequest, provider: workspace.provider) } }
    }

    private var localRequest: StoryPageViews.LocalRequest? {
        request.map {
            workspace.localViewRequest($0, tree: node.reference.tree, file: file,
                                       spot: "\($0.tree)\(node.reference.path)?\(node.reference.query ?? "")")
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
        return .story(workspace: workspace, reference: reference, state: state, open: { link in
            if let target = target(link) { open(target) }
            else if let url = URL(string: link), url.scheme != nil { openURL(url) }
        }, file: { source in
            guard let target = target(source) else { return nil }
            return try? await workspace.provider.readFile(target)
        })
    }
}

/// A collection folder: what its schema's unnamed view draws, or `table` when it declares none.
struct StoryCollectionScreen<Table: View>: View {
    let node: WorkspaceNode
    let workspace: StoryWorkspaceState
    let titled: @MainActor (String?) -> Void
    let open: @MainActor (WorkspaceReference) -> Void
    @ViewBuilder let table: Table
    @State private var hasView: Bool?

    private struct LoadKey: Hashable {
        var generation: Int
        var providerRevision: Int
    }

    var body: some View {
        Group {
            switch hasView {
            case true?: StoryViewScreen(node: node, workspace: workspace, titled: titled, open: open)
            case false?: table
            case nil: StoryDelayedProgressView()
            }
        }
        .task(id: LoadKey(generation: workspace.generation, providerRevision: workspace.providerRevision)) {
            let folder = node.reference.path == "/" ? "" : node.reference.path
            let schema = WorkspaceReference(tree: node.reference.tree, path: folder + "/schema.beetle")
            for await _ in await workspace.provider.changes() {
                let source = (try? await workspace.provider.readFile(schema)).map { String(decoding: $0, as: UTF8.self) }
                guard !Task.isCancelled else { return }
                let found = source.map(PageViewBlocks.hasUnnamedView) ?? false
                if hasView != found { hasView = found }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
    }
}
