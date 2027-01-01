import OverstoryWorkspace
import StoryEditor
import StoryKit
import SwiftUI

/// A `.beetle` file opened by itself (Beetle, "View addresses"): what its view draws for the
/// link's query, or its source when it has no such view, or no host draws it.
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
                    if !canDraw || showsSource { StoryBeetleSourceView(node: node, workspace: workspace) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if canDraw {
                    Button(showsSource ? "Show View" : "Show Source", systemImage: showsSource ? "rectangle.on.rectangle" : "chevron.left.forwardslash.chevron.right") {
                        showsSource.toggle()
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .help(showsSource ? "Show View" : "Show Source")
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
            workspace.localViewRequest($0, tree: node.reference.tree, file: node.reference.path,
                                       spot: "\($0.tree)\(node.reference.path)?\(node.reference.query ?? "")")
        }
    }

    private var treeHost: ViewTreeHost {
        let workspace = workspace, reference = node.reference, open = open, openURL = openURL
        // Its links are written from the folder that holds it.
        let folder = reference.parent?.path ?? "/"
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
