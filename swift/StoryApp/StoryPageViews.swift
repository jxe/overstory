import Overstory
import OverstoryClient
import OverstoryWorkspace
import Quagmire
import StoryEditor
import StoryKit
import SwiftUI

/// What one page's view blocks, or one `.beetle` file, draw, kept current while it is open
/// (Apps 011). The host checks each view and draws those this device can't draw itself.
/// Without a host, which alone checks a view and runs its mutations, a page shows its blocks' source.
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
        /// No view draws this row, which shows its fields instead.
        case noView
        case failed(String)

        var heading: String? { if case let .tree(tree) = self { tree.heading } else { nil } }
    }

    /// What one stream asks for. A change starts another stream.
    struct Request: Equatable, Sendable {
        var client: ProtocolClient
        var tree: String
        var path: String
        var names: [String]
        var input: [String: [String]] = [:]
        /// Those this device can't draw. The host is asked only whether it would draw the others.
        var undrawn: Set<String> = []

        static func == (one: Self, other: Self) -> Bool {
            one.client === other.client && one.tree == other.tree && one.path == other.path
                && one.names == other.names && one.input == other.input && one.undrawn == other.undrawn
        }
    }

    /// The views each view block draws, by the host's names for them.
    private(set) var names: [BlockID: [String]] = [:]
    private(set) var answers: [String: Answer] = [:]
    let local = LocalViews()
    /// The opening of the page whose views these are. Its query stays as it was opened, so a
    /// reader's change to the views' state asks no host and reads nothing again.
    private(set) var opened: Opened?

    struct Opened: Equatable {
        var place: UUID?
        var query: String?
    }

    /// From opening the page to its views being drawn here, until both are noted in the network log.
    @ObservationIgnored private var timing: StoryLaunchTiming.Stopwatch?
    /// From asking the host for the views to its first answer.
    @ObservationIgnored private var asking: StoryLaunchTiming.Stopwatch?

    /// The page is shown, at a place in its tab's history when it is the one in front.
    func open(_ reference: WorkspaceReference, at place: StoryViewPlace?) {
        guard opened == nil || (place != nil && opened?.place != place?.id) else { return }
        let query = place?.changedQuery() ?? reference.query ?? ""
        timing = .init()
        opened = Opened(place: place?.id, query: query.isEmpty ? nil : query)
        local.queryChanged = place?.setQuery
    }

    /// The page's view blocks as Markdown, for drawing them here.
    private(set) var source = ""
    /// The last stream failed and another hasn't answered since.
    private(set) var isDisconnected = false
    /// Blocks shown as their source by choice.
    var showsSource: Set<BlockID> = []
    /// Source being edited, kept here because a row off screen loses its own state.
    var drafts: [BlockID: String] = [:]

    func update(_ blocks: [ViewBlock]) {
        let next = Dictionary(zip(blocks.map(\.id), PageViewBlocks.names(in: blocks.map(\.source)))) { first, _ in first }
        if next != names { names = next }
        let source = blocks.map { block in
            let fence = String(repeating: "`", count: max(3, (block.source.split { $0 != "`" }.map(\.count).max() ?? 0) + 1))
            return "\(fence)view\n\(block.source)\n\(fence)\n"
        }.joined()
        if source != self.source { self.source = source }
        let wanted = Set(next.values.joined())
        if answers.keys.contains(where: { !wanted.contains($0) }) { answers = answers.filter { wanted.contains($0.key) } }
    }

    /// What to show for a view: this device's drawing when it has one. Only the host checks a
    /// view's types and who may read it, so what it refuses stays refused.
    func answer(_ name: String) -> Answer? {
        if case .failed? = answers[name] { return answers[name] }
        return local.trees[name].map(Answer.tree) ?? (local.unmatched.contains(name) ? .noView : answers[name])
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
        await asked()
        let mounts = request.names.map { ProtocolViewMount(id: "view \($0)", path: request.path, name: $0, input: request.input, isDrawnHere: !request.undrawn.contains($0)) }
        await runObservationLoop(maximumDelay: .seconds(30)) { connected in
            do {
                for try await event in try await request.client.views(tree: request.tree, views: mounts, as: Drawn.self) {
                    connected()
                    await take(event, undrawn: request.undrawn)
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

    /// What this device needs to draw some of the views itself. A change reads it all again.
    struct LocalRequest: Equatable {
        var tree: TreeID
        /// The file's path in the tree, and its text when that is being edited here.
        var file: String
        var source: String?
        var names: [String]
        var input: [String: [String]] = [:]
        var opened: Opened?
        /// Where the page is, without its query.
        var spot: String
        var me: String?
        var people: [String: [String: JSONValue]]
        var generation: Int
        var providerRevision: Int
    }

    func evaluate(_ request: LocalRequest, provider: any WorkspaceProvider) async {
        let context = BeetleContext(me: request.me, people: request.people)
        @Sendable func reference(_ path: String) -> WorkspaceReference { WorkspaceReference(tree: request.tree, path: path) }
        var last: LocalViewSource?
        for await _ in await provider.changes() {
            let read = try? await LocalViewSource.load(path: request.file, source: request.source, names: request.names, context: context, previous: last, read: { path in
                (try? await provider.readFile(reference(path))).map { String(decoding: $0, as: UTF8.self) }
            }, rows: { try await provider.collectionRows(reference($0)) })
            guard !Task.isCancelled else { return }
            timing?.mark("read")
            last = read
            if read?.isChanged != false {
                local.show(read, names: request.names, input: request.input, query: request.opened?.query, spot: request.spot, place: request.opened?.place)
            }
            if timing != nil, read != nil {
                await local.drawn()
                guard !Task.isCancelled else { return }
                timing?.mark("evaluate")
                timing?.record("view-open", detail: request.spot)
                timing = nil
            }
            // What arrives together is read once.
            try? await Task.sleep(for: .milliseconds(200))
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

    private func asked() { asking = .init() }

    private func take(_ event: ProtocolViewEvent<Drawn>, undrawn: Set<String>) {
        isDisconnected = false
        if asking != nil, case .ready = event {
            asking?.record("view-answers")
            asking = nil
        }
        func name(_ id: String) -> String { String(id.dropFirst("view ".count)) }
        switch event {
        // The host would draw it, so what this device draws stands.
        case let .answer(id, .data(.null)) where !undrawn.contains(name(id)): answers[name(id)] = nil
        case let .answer(id, .tree(tree)): answers[name(id)] = .tree(tree)
        case let .answer(id, .data(data)): answers[name(id)] = .data(data)
        case let .failed(id, failure): answers[name(id)] = failure.code == "not-found" ? .waiting : failure.code == "no-view" ? .noView : .failed(failure.message)
        case .ready, .reload, .other: break
        }
    }

    private func fail(_ names: [String], _ message: String) {
        for name in names { answers[name] = .failed(message) }
    }

    private func disconnected() { isDisconnected = true }
}

/// A place in a tab's history, as its page's views use it: what their state has made of the
/// page's query, or nil while it is as it was opened, and how a change to it is recorded.
struct StoryViewPlace {
    var id: UUID
    var changedQuery: @MainActor () -> String?
    var setQuery: @MainActor (String?) -> Void
}

/// Runs `content` with the views of the page in `binding`, and follows them while it is on screen.
struct StoryPageViewsScope<Content: View>: View {
    let binding: StoryDocumentBinding
    /// The folder the page's links and imports are written from.
    let sourceDirectory: String
    let reference: WorkspaceReference
    let place: StoryViewPlace?
    let workspace: StoryWorkspaceState
    @ViewBuilder let content: (StoryPageViews) -> Content
    @State private var views = StoryPageViews()

    var body: some View {
        content(views)
            // Apart from the editor, so that typing doesn't draw the editor again.
            .background { StoryPageViewsFollower(views: views, document: binding.document, sourceDirectory: sourceDirectory, reference: reference, place: place, workspace: workspace) }
    }
}

private struct StoryPageViewsFollower: View {
    let views: StoryPageViews
    let document: Quagmire.Document
    let sourceDirectory: String
    let reference: WorkspaceReference
    let place: StoryViewPlace?
    let workspace: StoryWorkspaceState
    @Environment(\.scenePhase) private var scenePhase

    private var request: StoryPageViews.Request? {
        guard scenePhase != .background, let opened = views.opened, let client = workspace.viewsClient(for: reference) else { return nil }
        // Once for each view, whichever blocks draw it.
        let names = Set(views.names.values.joined()).sorted()
        guard !names.isEmpty else { return nil }
        return .init(client: client, tree: reference.tree.rawValue, path: StoryWorkspaceState.presencePage(reference).path, names: names,
                     input: ViewAddress(query: opened.query).input, undrawn: views.local.undrawn.intersection(names))
    }

    private var localRequest: StoryPageViews.LocalRequest? {
        guard let request else { return nil }
        let folder = request.path == "/" ? "" : request.path
        // The body's own file, which imports are resolved from.
        let file = sourceDirectory == request.path ? folder + "/_index.md" : folder + ".md"
        return workspace.localViewRequest(request, tree: reference.tree, file: file, source: views.source, opened: views.opened, spot: "\(request.tree)\(reference.stableKey ?? request.path)")
    }

    var body: some View {
        let local = localRequest
        Color.clear
            .onChange(of: place?.id, initial: true) { views.open(reference, at: place) }
            .onChange(of: StoryPageViews.viewBlocks(in: document.children), initial: true) { _, blocks in views.update(blocks) }
            .task(id: request) { if let request { await views.follow(request) } }
            .task(id: local) { if let local { await views.evaluate(local, provider: workspace.provider) } }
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

    /// How the block is shown. The button beside it has the symbol of the one it is in.
    private enum Mode: CaseIterable {
        case view, source, edit

        var name: String {
            switch self {
            case .view: "View"
            case .source: "Source"
            case .edit: "Edit Source"
            }
        }

        var symbol: String {
            switch self {
            case .view: "eye"
            case .source: "chevron.left.forwardslash.chevron.right"
            case .edit: "pencil"
            }
        }
    }

    var body: some View {
        let names = views.names[id] ?? []
        let canDraw = !names.isEmpty && workspace.viewsClient(for: reference) != nil
        let isWaiting = !canDraw && !names.isEmpty && isConfirming
        let mode: Mode = views.drafts[id] != nil ? .edit : (canDraw || isWaiting) && !views.showsSource.contains(id) ? .view : .source
        HStack(alignment: .top, spacing: 8) {
            Group {
                switch mode {
                case .view where isWaiting: StoryDelayedProgressView().frame(height: 24)
                case .view: drawing(names)
                case .source: sourceText
                case .edit: editor(views.drafts[id] ?? source)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            menu(mode, canDraw: canDraw)
        }
        .font(StoryStyle.editorTheme.body())
        .foregroundStyle(StoryStyle.editorTheme.foreground)
        .padding(.vertical, 4)
    }

    /// The host is on its way, and the source would only flash.
    private var isConfirming: Bool { if case .confirming = workspace.launchPhase { true } else { false } }

    private func menu(_ mode: Mode, canDraw: Bool) -> some View {
        let modes = Mode.allCases.filter { $0 == mode || ($0 == .view ? canDraw : $0 == .source || !readOnly) }
        return Menu {
            Picker("Show as", selection: Binding(get: { mode }, set: { change(from: mode, to: $0) })) {
                ForEach(modes, id: \.self) { Label($0.name, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            Image(systemName: mode.symbol).frame(width: 24, height: 24).contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .foregroundStyle(.secondary)
        .help(mode.name)
        .accessibilityLabel("Show as")
        .accessibilityValue(mode.name)
        .disabled(modes.count < 2)
    }

    /// Leaving the editor this way keeps what was written, as Done does.
    private func change(from old: Mode, to new: Mode) {
        guard new != old else { return }
        if let draft = views.drafts[id] { commit(draft) }
        switch new {
        case .view: views.showsSource.remove(id)
        case .source: views.showsSource.insert(id)
        case .edit: views.drafts[id] = source
        }
    }

    @ViewBuilder
    private func drawing(_ names: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(names.enumerated()), id: \.offset) { _, name in
                StoryViewAnswer(answer: views.answer(name), isDisconnected: views.isDisconnected, host: treeHost(name))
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

    private func treeHost(_ name: String) -> ViewTreeHost {
        let document = document, host = host, openURL = openURL
        let open: @MainActor @Sendable (String) -> Void = { link in
            guard let url = URL(string: link) ?? link.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap(URL.init(string:)) else { return }
            if let target = host.resolveReference(from: url, in: document) { host.openDocument(target) }
            else if url.scheme != nil { openURL(url) }
        }
        return .story(workspace: workspace, reference: reference, local: views.local, state: views.local.trees[name] == nil ? nil : views.local.state(of: name), open: open) { source in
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
    /// Given where the view is a page of its own.
    var titleFont: Font?

    var body: some View {
        switch answer {
        case let .tree(tree)?:
            ViewTreeView(tree: tree, host: host, titleFont: titleFont)
        case let .data(data)?:
            Text(Self.json(data))
                .font(StoryStyle.editorTheme.mono())
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .waiting?:
            Label("Waiting for the host to have this view", systemImage: "clock").foregroundStyle(.secondary)
        case .noView?:
            EmptyView()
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
        workspace: StoryWorkspaceState, reference: WorkspaceReference, local: LocalViews, state: ViewState?,
        open: @escaping @MainActor @Sendable (String) -> Void, file: @escaping @MainActor @Sendable (String) async -> Data?
    ) -> ViewTreeHost {
        ViewTreeHost(
            run: { action in
                // A view the host drew changes when its next answer comes.
                guard state != nil else { return try await workspace.runViewAction(action, in: reference) }
                try await local.run(action) { try await workspace.runViewAction(action, in: reference) }
            },
            open: open,
            markdown: { source, lines in
                AnyView(Text(ViewMarkdown.text(source)).lineLimit(lines)
                    .environment(\.openURL, OpenURLAction { open($0.absoluteString); return .handled }))
            },
            image: { AnyView(StoryViewImage(source: $0, description: $1, file: file)) },
            portrait: { person in
                AnyView(StoryToolbarAvatar(person: workspace.directory.first { $0.id == person }, workspace: workspace,
                                           fallbackName: workspace.rememberedPeople.first { $0.id == person }?.name,
                                           tint: StoryAvatarView.tint(for: person), outlined: false))
            },
            personName: { person in
                workspace.personName(person)
            },
            state: state)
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
    /// What this device knows someone as.
    func personName(_ id: String) -> String? {
        directory.first { $0.id == id }?.title ?? rememberedPeople.first { $0.id == id }?.name
    }

    /// The page at `location`. A person's page in a collection is titled with their name, and is
    /// also found by their handle, `/games/Person/joe`: the tree knows neither.
    func resolve(_ location: WorkspaceLocation) async throws -> WorkspaceNode {
        var node: WorkspaceNode
        do { node = try await provider.resolve(location) } catch {
            let host = currentTreeCanonical.flatMap { URL(string: $0.endpoint) }
            guard case .reference(let reference) = location, let person = Self.personPage(reference, among: directory, host: host),
                  let found = try? await provider.resolve(.reference(person)) else { throw error }
            node = found
        }
        if case .row(var row) = node.surface, let person = row.person {
            row.title = personName(person) ?? "Person"
            node.surface = .row(row)
            node.title = row.title
        }
        return node
    }

    /// The page `/games/Person/joe` names, by profile id: whoever has the handle on the tree's own
    /// host, or else anywhere.
    static func personPage(_ reference: WorkspaceReference, among directory: [DirectoryPerson], host: URL?) -> WorkspaceReference? {
        let parts = reference.path.split(separator: "/").map(String.init)
        guard parts.count >= 2, parts[parts.count - 2] == "Person" else { return nil }
        let named = directory.filter { $0.entry.handle == parts[parts.count - 1] }
        guard let person = named.first(where: { person in host.map { sameOrigin($0, person.origin) } == true }) ?? named.first else { return nil }
        var page = reference
        page.path = "/" + (parts.dropLast() + [person.id]).joined(separator: "/")
        return page
    }

    /// What this device draws of `request`'s views, as their reader at the host sees them.
    func localViewRequest(_ request: StoryPageViews.Request, tree: TreeID, file: String, source: String? = nil, opened: StoryPageViews.Opened?, spot: String) -> StoryPageViews.LocalRequest {
        // A person's fields are those a host gives, and a name only this device knows.
        var people = Dictionary(rememberedPeople.map { ($0.id, ["name": JSONValue.string($0.name)]) }) { first, _ in first }
        for person in directory {
            var fields = people[person.id] ?? [:]
            fields["name"] = person.entry.displayName.map(JSONValue.string) ?? fields["name"]
            fields["handle"] = person.entry.handle.map(JSONValue.string)
            fields["bio"] = person.entry.summary.map(JSONValue.string)
            people[person.id] = fields
        }
        return .init(tree: tree, file: file, source: source, names: request.names, input: request.input, opened: opened, spot: spot,
                     me: knownAccounts.first { $0.origin.map { Self.sameOrigin($0, request.client.origin) } == true }?.profileTree, people: people,
                     generation: generation, providerRevision: providerRevision)
    }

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
