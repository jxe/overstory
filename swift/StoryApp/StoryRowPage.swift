import Overstory
import OverstoryWorkspace
import StoryEditor
import StoryKit
import SwiftUI

/// A row as an ordinary page (Beetle, "Panels and footers"): its title and text fields in the
/// page's editor, with what its table's schema draws between them and below.
struct StoryRowPage<Panel: View, Footer: View>: View {
    let text: RowPageText
    let row: WorkspaceRow
    let node: WorkspaceNode
    /// The folder links in the text are written from.
    let folder: String
    let workspace: StoryWorkspaceState
    let open: @MainActor (WorkspaceReference) -> Void
    @ViewBuilder let panel: Panel
    @ViewBuilder let footer: Footer
    @State private var opened: (session: TextDocumentSession, binding: StoryDocumentBinding, host: StoryEditorHost)?
    @State private var failure: String?
    @Environment(\.scenePhase) private var scenePhase

    private var collection: WorkspaceReference { WorkspaceReference(tree: node.reference.tree, path: row.collection) }

    var body: some View {
        Group {
            if let opened {
                StoryEditorSurface(binding: opened.binding, host: opened.host, configuration: StoryStyle.editorConfiguration, readOnly: !row.isWritable) {
                    VStack(alignment: .leading, spacing: 0) {
                        // It is drawn where a click already starts the text, so it takes none itself.
                        if row.isWritable, opened.binding.document.children.allSatisfy({ $0.headingLevel == .h1 && $0.children.isEmpty }) {
                            Text("Write something")
                                .font(StoryStyle.editorTheme.body())
                                .foregroundStyle(.tertiary)
                                .frame(height: 0)
                                .offset(y: -16)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                        footer
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                            // Between its controls a click is for none of the page's text.
                            .onTapGesture {}
                    }
                }
                .belowTitle { panel.padding(.vertical, 12) }
                .onChange(of: opened.binding.editorState.editingBlock) { _, block in
                    // A page keeps its name when someone empties its title.
                    guard block == nil || block != opened.binding.document.children.first?.id else { return }
                    Task {
                        await opened.binding.flush()
                        if RowPageText.isUntitled(await opened.session.snapshot().source) { await opened.session.settle() }
                    }
                }
            } else {
                StoryDelayedProgressView()
            }
        }
        .safeAreaInset(edge: .bottom) { notices }
        .onChange(of: text) { _, text in if let session = opened?.session { Task { await session.receive(text.source) } } }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active, let opened { Task { await opened.binding.flush() } }
        }
        .task {
            guard opened == nil else { return }
            // At a root's path Story presents the text as it is, adding no title or subpages.
            let reference = WorkspaceReference(tree: node.reference.tree, path: "/", stableKey: "row:\(row.path)")
            let collection = collection, provider = workspace.provider, text = text, row = row
            let session = TextDocumentSession(reference: reference, source: text.source) { source, was in
                let (edits, stored) = text.edits(from: was, to: source, in: row)
                if !edits.isEmpty { try await provider.appendRowWriting(edits, to: collection) }
                return stored
            } failed: { message in Task { @MainActor in failure = message } }
            do {
                let binding = try await StoryDocumentBinding.open(reference: reference, session: session)
                opened = (session, binding, StoryEditorHost(
                    binding: binding, provider: provider, linkPreviewService: workspace.linkPreviewService, sourceDirectory: folder, open: open))
                // The row may have changed while this opened.
                await session.receive(self.text.source)
            } catch { failure = error.localizedDescription }
        }
        .onDisappear {
            guard let opened else { return }
            Task { await opened.binding.flush(); await opened.session.close() }
        }
    }

    /// Writing that isn't stored: why, and what can be done with it.
    @ViewBuilder
    private var notices: some View {
        let failure = failure ?? opened?.binding.lastError?.localizedDescription
        if failure != nil || !row.held.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if let failure { Label(failure, systemImage: "exclamationmark.triangle") }
                ForEach(row.held, id: \.self) { held in
                    VStack(alignment: .leading, spacing: 6) {
                        Label(held.refusal.map { "Your change to the \(held.field) wasn’t saved: \($0)" }
                                ?? "Someone else changed the same part of the \(held.field), so yours isn’t saved yet.",
                              systemImage: "exclamationmark.triangle")
                            .fixedSize(horizontal: false, vertical: true)
                        HStack {
                            Button(held.refusal == nil ? "Keep Mine" : "Try Again") { settle { try await $0.appendRowWriting([held.again(in: row)], to: collection) } }
                            Button(held.refusal == nil ? "Use Theirs" : "Discard Mine") { settle { try await $0.dropHeldRowEdit(held, in: collection) } }
                        }
                    }
                }
            }
            .font(.callout)
            .padding(12)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
            .frame(maxWidth: StoryStyle.editorTheme.layout.maxContentWidth)
            .padding()
        }
    }

    private func settle(_ action: @escaping @Sendable (any WorkspaceProvider) async throws -> Void) {
        let provider = workspace.provider, opened = opened
        Task {
            // What was typed since is stored first, so that it isn't what is dropped.
            await opened?.binding.flush()
            try? await opened?.session.flush()
            do { try await action(provider); failure = nil } catch { failure = error.localizedDescription }
        }
    }
}

extension WorkspaceRow {
    /// Whether its page offers to delete it. A person's is theirs, whatever this tree says of them.
    var isDeletable: Bool { isWritable && person == nil }
}

/// A row about to be deleted, once its reader agrees.
struct StoryRowDeletion {
    enum Way {
        case edits(RowDeletion)
        /// The mutation its schema declares for it.
        case action(ViewAction)
    }

    let title: String
    let table: String
    let collection: WorkspaceReference
    let location: WorkspaceLocation
    let way: Way

    var explanation: String {
        guard case let .edits(deletion) = way else { return "You can’t undo this." }
        func list(_ others: [RowDeletion.Others]) -> String {
            others.map { "\($0.count) \($0.count == 1 ? "row" : "rows") of \($0.table)" }.formatted(.list(type: .and))
        }
        var lines: [String] = []
        if !deletion.releases.isEmpty { lines.append("It will also be taken out of \(list(deletion.releases)).") }
        if !deletion.deletes.isEmpty { lines.append("\(list(deletion.deletes)) will be deleted with it.") }
        return (lines + ["You can’t undo this."]).joined(separator: " ")
    }
}

extension StoryAppModel {
    /// The row whose page is open, when it can be deleted.
    var deletableRow: WorkspaceRow? {
        if case let .row(row)? = node?.surface, row.isDeletable { row } else { nil }
    }

    /// Works out what deleting `row` takes, and asks.
    func askToDelete(_ row: WorkspaceRow) {
        let location = currentLocation, provider = workspace.provider
        let collection = WorkspaceReference(tree: currentReference.tree, path: row.collection)
        Task {
            do {
                let action = try await LocalViewSource.deletion(of: row.key, in: row.table, schema: collection.schema.path) { path in
                    (try? await provider.readFile(WorkspaceReference(tree: collection.tree, path: path))).map { String(decoding: $0, as: UTF8.self) }
                }
                let way: StoryRowDeletion.Way = if let action { .action(action) } else {
                    .edits(try await RowDeletion(of: row.key, in: row.table, from: provider.collectionRows(collection), at: ProtocolSourceOperation.rowTime(.now)))
                }
                guard currentLocation == location else { return }
                rowDeletion = StoryRowDeletion(title: row.title, table: row.table, collection: collection, location: location, way: way)
                isAskingToDeleteRow = true
            } catch { rowDeletionFailure = Self.reason(error) }
        }
    }

    func delete(_ deletion: StoryRowDeletion) async {
        do {
            switch deletion.way {
            case let .action(action):
                try await workspace.runViewAction(action, in: deletion.collection)
                await leave(deletion)
            case let .edits(rows):
                // What was typed on its page is sent as the page closes.
                await leave(deletion)
                try await workspace.appendRows(rows.edits, to: deletion.collection)
            }
        } catch { rowDeletionFailure = Self.reason(error) }
    }

    /// Goes to the folder the row was in, from its page.
    private func leave(_ deletion: StoryRowDeletion) async {
        guard currentLocation == deletion.location else { return }
        let folder = WorkspaceLocation.reference(deletion.collection)
        if tabs.selectedTab.back.last == folder { await goBack() } else { await showRequestedLocation(folder) }
    }

    private static func reason(_ error: any Error) -> String { (error as? RowEditError)?.message ?? error.localizedDescription }
}

/// Asks whether to delete a row, and says why it couldn't be.
struct StoryRowDeletionDialogs: ViewModifier {
    @Bindable var model: StoryAppModel

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                model.rowDeletion.map { "Delete “\($0.title)”?" } ?? "", isPresented: $model.isAskingToDeleteRow,
                titleVisibility: .visible, presenting: model.rowDeletion
            ) { deletion in
                Button("Delete \(deletion.table)", role: .destructive) { Task { await model.delete(deletion) } }
                Button("Cancel", role: .cancel) {}
            } message: { deletion in
                Text(deletion.explanation)
            }
            .alert("Can’t delete this", isPresented: Binding(get: { model.rowDeletionFailure != nil }, set: { if !$0 { model.rowDeletionFailure = nil } })) {
                Button("OK") {}
            } message: {
                Text(model.rowDeletionFailure ?? "")
            }
    }
}
