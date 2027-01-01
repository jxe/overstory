import Overstory
import OverstoryWorkspace
import Quagmire
import StoryEditor
import StoryKit
import SwiftUI

/// What the host answers for one page's view blocks, kept current while the page is open
/// (Apps 011). Story doesn't evaluate views itself yet, so a page whose tree has no host
/// shows its blocks' source.
@MainActor
@Observable
final class StoryPageViews {
    struct ViewBlock: Equatable, Sendable {
        var id: BlockID
        var source: String
    }

    enum Answer: Equatable, Sendable {
        case tree([ViewTreeItem])
        /// A data view's JSON.
        case data(JSONValue)
        /// The host has no such view yet, as when the page's last edit is on its way there.
        case waiting
        case failed(String)
    }

    /// What one stream asks for. A change starts another stream.
    struct Request: Equatable, Sendable {
        var client: ProtocolClient
        var tree: String
        var path: String
        var names: [String]
        var input: [String: [String]] = [:]

        static func == (one: Self, other: Self) -> Bool {
            one.client === other.client && one.tree == other.tree && one.path == other.path
                && one.names == other.names && one.input == other.input
        }
    }

    /// The views each view block draws, by the host's names for them.
    private(set) var names: [BlockID: [String]] = [:]
    private(set) var answers: [String: Answer] = [:]
    /// The last stream failed and another hasn't answered since.
    private(set) var isDisconnected = false
    /// Blocks shown as their source by choice.
    var showsSource: Set<BlockID> = []
    /// Source being edited, kept here because a row off screen loses its own state.
    var drafts: [BlockID: String] = [:]

    func update(_ blocks: [ViewBlock]) {
        let next = Dictionary(zip(blocks.map(\.id), PageViewBlocks.names(in: blocks.map(\.source)))) { first, _ in first }
        if next != names { names = next }
        let wanted = Set(next.values.joined())
        if answers.keys.contains(where: { !wanted.contains($0) }) { answers = answers.filter { wanted.contains($0.key) } }
    }

    static func viewBlocks(in blocks: [Block], lists: Int = 0) -> [ViewBlock] {
        blocks.flatMap { block -> [ViewBlock] in
            switch block.kind {
            // The host reads a fence as far in as one list level. Deeper ones it doesn't count.
            case .code(let source, "view"): return lists < 2 ? [ViewBlock(id: block.id, source: source)] : []
            // A heading's blocks sit beside it in the page's Markdown.
            case .heading: return viewBlocks(in: block.children, lists: lists)
            default: return block.children.isEmpty ? [] : viewBlocks(in: block.children, lists: lists + 1)
            }
        }
    }

    nonisolated func follow(_ request: Request) async {
        // A file's unnamed view has an empty name, and a mount's ID can't be empty.
        let mounts = request.names.map { ProtocolViewMount(id: "view \($0)", path: request.path, name: $0, input: request.input) }
        await runObservationLoop(maximumDelay: .seconds(30)) { connected in
            do {
                for try await event in try await request.client.views(tree: request.tree, views: mounts, as: Drawn.self) {
                    connected()
                    await take(event)
                    if case .reload = event { return .reconnect }
                }
                return .reconnect
            } catch let error as ProtocolHTTPError where !error.retryable && error.status != 401 {
                // Asking again won't help: no access, or a host without views.
                await fail(request.names, error.message ?? "The host can’t draw this page’s views.")
                return .stop
            } catch {
                if !Task.isCancelled { await disconnected() }
                throw error
            }
        }
    }

    /// A view's tree is a list, and a data view's JSON an object.
    private enum Drawn: Decodable, Sendable {
        case tree([ViewTreeItem]), data(JSONValue)

        init(from decoder: Decoder) throws {
            if (try? decoder.unkeyedContainer()) != nil { self = .tree(try [ViewTreeItem](from: decoder)) }
            else { self = .data(try JSONValue(from: decoder)) }
        }
    }

    private func take(_ event: ProtocolViewEvent<Drawn>) {
        isDisconnected = false
        func name(_ id: String) -> String { String(id.dropFirst("view ".count)) }
        switch event {
        case let .answer(id, .tree(tree)): answers[name(id)] = .tree(tree)
        case let .answer(id, .data(data)): answers[name(id)] = .data(data)
        case let .failed(id, failure): answers[name(id)] = failure.code == "not-found" ? .waiting : .failed(failure.message)
        case .ready, .reload, .other: break
        }
    }

    private func fail(_ names: [String], _ message: String) {
        for name in names { answers[name] = .failed(message) }
    }

    private func disconnected() { isDisconnected = true }
}

/// Runs `content` with the views of the page in `binding`, and follows them while it is on screen.
struct StoryPageViewsScope<Content: View>: View {
    let binding: StoryDocumentBinding
    let reference: WorkspaceReference
    let workspace: StoryWorkspaceState
    @ViewBuilder let content: (StoryPageViews) -> Content
    @State private var views = StoryPageViews()

    var body: some View {
        content(views)
            // Apart from the editor, so that typing doesn't draw the editor again.
            .background { StoryPageViewsFollower(views: views, document: binding.document, reference: reference, workspace: workspace) }
    }
}

private struct StoryPageViewsFollower: View {
    let views: StoryPageViews
    let document: Quagmire.Document
    let reference: WorkspaceReference
    let workspace: StoryWorkspaceState
    @Environment(\.scenePhase) private var scenePhase

    private var request: StoryPageViews.Request? {
        guard scenePhase != .background, let client = workspace.viewsClient(for: reference) else { return nil }
        // Once for each view, whichever blocks draw it.
        let names = Set(views.names.values.joined()).sorted()
        guard !names.isEmpty else { return nil }
        return .init(client: client, tree: reference.tree.rawValue, path: StoryWorkspaceState.presencePage(reference).path, names: names)
    }

    var body: some View {
        Color.clear
            .onChange(of: StoryPageViews.viewBlocks(in: document.children), initial: true) { _, blocks in views.update(blocks) }
            .task(id: request) { if let request { await views.follow(request) } }
            .accessibilityHidden(true)
    }
}

/// A `view` block on a page: what its views draw, or its source.
struct StoryViewBlock: View {
    let id: BlockID
    let source: String
    let views: StoryPageViews
    let document: Quagmire.Document
    let host: StoryEditorHost
    let reference: WorkspaceReference
    let workspace: StoryWorkspaceState
    let readOnly: Bool
    @Environment(\.openURL) private var openURL

    var body: some View {
        let names = views.names[id] ?? []
        let canDraw = !names.isEmpty && workspace.viewsClient(for: reference) != nil
        HStack(alignment: .top, spacing: 8) {
            Group {
                if let draft = views.drafts[id] {
                    editor(draft)
                } else if canDraw, !views.showsSource.contains(id) {
                    drawing(names)
                } else {
                    sourceText
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            if views.drafts[id] == nil { menu(canDraw: canDraw) }
        }
        .font(StoryStyle.editorTheme.body())
        .foregroundStyle(StoryStyle.editorTheme.foreground)
        .padding(.vertical, 4)
    }

    private func menu(canDraw: Bool) -> some View {
        Menu {
            if canDraw {
                let showsSource = views.showsSource.contains(id)
                Button(showsSource ? "Show View" : "Show Source", systemImage: showsSource ? "rectangle.on.rectangle" : "chevron.left.forwardslash.chevron.right") {
                    if showsSource { views.showsSource.remove(id) } else { views.showsSource.insert(id) }
                }
            }
            if !readOnly {
                Button("Edit Source", systemImage: "pencil") { views.drafts[id] = source }
            }
        } label: {
            Image(systemName: "ellipsis").frame(width: 24, height: 24).contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .foregroundStyle(.secondary)
        .accessibilityLabel("View options")
        .disabled(!canDraw && readOnly)
    }

    @ViewBuilder
    private func drawing(_ names: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(names.enumerated()), id: \.offset) { _, name in
                StoryViewAnswer(answer: views.answers[name], isDisconnected: views.isDisconnected, host: treeHost)
            }
        }
    }

    private var sourceText: some View {
        Text(BeetleSource.highlighted(source))
            .font(StoryStyle.editorTheme.mono())
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(StoryViewSourceBox())
    }

    private func editor(_ draft: String) -> some View {
        VStack(alignment: .trailing, spacing: 8) {
            // The text it lays over sets the height, since a text editor has none of its own.
            Text(draft + "\n ")
                .font(StoryStyle.editorTheme.mono())
                .hidden()
                .padding(.horizontal, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay {
                    TextEditor(text: Binding(get: { views.drafts[id] ?? draft }, set: { views.drafts[id] = Self.straightened($0, like: source) }))
                        .font(StoryStyle.editorTheme.mono())
                        .scrollContentBackground(.hidden)
                        .scrollDisabled(true)
                        .autocorrectionDisabled()
#if os(iOS)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.asciiCapable)
                        .contentMargins(.all, 0)
#endif
                        .accessibilityLabel("View source")
                }
            HStack {
                Button("Cancel") { views.drafts[id] = nil }
                Button("Done") { commit(views.drafts[id] ?? draft) }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.return, modifiers: .command)
            }
            .controlSize(.small)
        }
        .modifier(StoryViewSourceBox())
    }

    /// Smart punctuation would break the code it lands in.
    static func straightened(_ text: String, like source: String) -> String {
        guard !source.contains(where: { "“”‘’".contains($0) }) else { return text }
        return String(text.map { "“”".contains($0) ? "\"" : "‘’".contains($0) ? "'" : $0 })
    }

    private func commit(_ text: String) {
        views.drafts[id] = nil
        views.showsSource.remove(id)
        guard text != source else { return }
        document.transaction(name: "Edit View") {
            document.mutate(id) { block in
                if case let .code(_, language) = block.kind { block.kind = .code(source: text, language: language) }
            }
        }
    }

    // MARK: What the drawn view needs of the page

    private var treeHost: ViewTreeHost {
        let document = document, host = host, openURL = openURL
        let open: @MainActor @Sendable (String) -> Void = { link in
            guard let url = URL(string: link) ?? link.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap(URL.init(string:)) else { return }
            if let target = host.resolveReference(from: url, in: document) { host.openDocument(target) }
            else if url.scheme != nil { openURL(url) }
        }
        return .story(workspace: workspace, reference: reference, open: open) { source in
            switch await host.imageResource(for: source, in: document) {
            case let .data(bytes)?: bytes
            case let .file(url)?: try? Data(contentsOf: url)
            case nil: nil
            }
        }
    }
}

/// What the host answered for a view, or why there is nothing yet.
struct StoryViewAnswer: View {
    let answer: StoryPageViews.Answer?
    let isDisconnected: Bool
    let host: ViewTreeHost

    var body: some View {
        switch answer {
        case let .tree(tree)?:
            ViewTreeView(tree: tree, host: host)
        case let .data(data)?:
            Text(Self.json(data))
                .font(StoryStyle.editorTheme.mono())
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .waiting?:
            Label("Waiting for the host to have this view", systemImage: "clock").foregroundStyle(.secondary)
        case let .failed(message)?:
            Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
        case nil where isDisconnected:
            Label("Story can’t reach the host that draws this view", systemImage: "wifi.slash").foregroundStyle(.secondary)
        case nil:
            StoryDelayedProgressView().frame(height: 24)
        }
    }

    private static func json(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
}

extension ViewTreeHost {
    /// What a view in `reference`'s file needs of Story. `open` takes a link as the view wrote it,
    /// and `file` reads a file it names.
    @MainActor
    static func story(
        workspace: StoryWorkspaceState, reference: WorkspaceReference,
        open: @escaping @MainActor @Sendable (String) -> Void, file: @escaping @MainActor @Sendable (String) async -> Data?
    ) -> ViewTreeHost {
        ViewTreeHost(
            run: { try await workspace.runViewAction($0, in: reference) },
            open: open,
            markdown: { source, lines in
                AnyView(Text(ViewMarkdown.text(source)).lineLimit(lines)
                    .environment(\.openURL, OpenURLAction { open($0.absoluteString); return .handled }))
            },
            image: { AnyView(StoryViewImage(source: $0, description: $1, file: file)) },
            portrait: { person in
                AnyView(StoryToolbarAvatar(person: workspace.directory.first { $0.id == person }, workspace: workspace, fallbackName: nil, outlined: false))
            },
            personName: { person in workspace.directory.first { $0.id == person }?.title })
    }
}

private struct StoryViewSourceBox: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(12)
            .background(StoryStyle.editorTheme.codeBackground.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
    }
}

/// An image a view draws: a file named from the page, or one on the web.
private struct StoryViewImage: View {
    let source: String
    let description: String?
    let file: @MainActor @Sendable (String) async -> Data?
    @State private var image: Image?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                // Never larger than it is, and never wider than there is room for.
                ViewThatFits(in: .horizontal) { image; image.resizable().scaledToFit() }
            } else if failed {
                Label(description ?? "Image unavailable", systemImage: "photo").foregroundStyle(.secondary)
            } else {
                Color.clear.frame(width: 24, height: 24)
            }
        }
        .accessibilityLabel(description ?? "")
        .accessibilityHidden(description == nil)
        .task(id: source) {
            var data: Data?
            if let url = URL(string: source), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                data = try? await URLSession.shared.data(from: url).0
            } else {
                data = await file(source)
            }
            guard !Task.isCancelled else { return }
            image = data.flatMap { StoryAvatarImage.thumbnail($0, maxPixelSize: 1600) }.map { Image(decorative: $0, scale: 2) }
            failed = image == nil
        }
    }
}

extension StoryWorkspaceState {
    /// Run a mutation a view on `reference`'s page offers, as the reader.
    func runViewAction(_ action: ViewAction, in reference: WorkspaceReference) async throws {
        guard let client = viewsClient(for: reference) else {
            throw ViewActionError(code: "unavailable", message: "Story isn’t connected to this page’s host.")
        }
        guard let source = action.from, let version = action.version else {
            throw ViewActionError(code: "invalid-request", message: "This can’t run until the error in the page’s views is fixed.")
        }
        let mutation = UUID().uuidString
        func call() async throws {
            _ = try await client.invokeMutation(tree: reference.tree.rawValue, source: source, name: action.name, version: version,
                                                mutationID: mutation, input: action.input)
        }
        do {
            // The host may have run a call whose answer was lost; the same ID doesn't run it twice.
            do { try await call() } catch is URLError { try await call() }
        } catch let error as ProtocolHTTPError {
            throw ViewActionError(code: error.code, message: error.message ?? "The host refused this.", fields: error.fields)
        } catch is URLError {
            throw ViewActionError(code: "unavailable", message: "Story can’t reach the host.")
        }
    }
}
