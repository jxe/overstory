import Foundation
import OverstoryWorkspace

/// A document over text that is no file: the title and text of a row's page.
///
/// What the editor captures is accepted here at once and stored shortly after, one call at a time
/// and only the latest text, with the text it was written from. `receive` takes the text as the row
/// has it now, which is often an echo of what was just stored.
public actor TextDocumentSession: WorkspaceDocumentSession {
    public nonisolated let identity: WorkspaceIdentity
    private var current: WorkspaceDocumentSnapshot
    private var revision = 0
    /// The stored text this one was written from: the row's, or the last one saved here.
    private var base: String
    /// The text last saved or taken from the row. What was stored of it is `base`.
    private var written: String
    /// Saved texts the row hasn't shown yet, oldest first.
    private var unseen: [String] = []
    /// The row's text, where it is neither `base` nor one saved here.
    private var other: String?
    private let save: @Sendable (_ text: String, _ was: String) async throws -> String
    private let failed: @Sendable (String?) -> Void
    private let delay: Duration, patience: Duration
    private var saving: Task<Void, Never>?
    private var adopting: Task<Void, Never>?
    private var observers: [UUID: AsyncThrowingStream<WorkspaceDocumentSnapshot, Error>.Continuation] = [:]

    /// `save` answers what was stored, as the row will have it.
    public init(
        reference: WorkspaceReference, source: String, delay: Duration = .milliseconds(600), patience: Duration = .seconds(2),
        save: @escaping @Sendable (_ text: String, _ was: String) async throws -> String, failed: @escaping @Sendable (String?) -> Void = { _ in }
    ) {
        identity = reference.identity
        current = WorkspaceDocumentSnapshot(reference: reference, source: source, contentRevision: "text-0")
        base = source
        written = source
        (self.save, self.failed, self.delay, self.patience) = (save, failed, delay, patience)
    }

    public func snapshot() -> WorkspaceDocumentSnapshot { current }

    public func updates() -> AsyncThrowingStream<WorkspaceDocumentSnapshot, Error> {
        let id = UUID()
        return AsyncThrowingStream { continuation in
            observers[id] = continuation
            continuation.onTermination = { [weak self] _ in Task { await self?.forget(id) } }
        }
    }

    private func forget(_ id: UUID) { observers[id] = nil }

    public func admit(source: String, baseContentRevision: String) throws -> WorkspaceDocumentSnapshot {
        guard baseContentRevision == current.contentRevision else { throw WorkspaceDocumentConflict(current: current, submittedSource: source) }
        set(source)
        if saving == nil { saving = Task { await saveLatest() } }
        return current
    }

    public func admit(patch: WorkspaceDocumentPatch) throws -> WorkspaceDocumentSnapshot {
        guard patch.baseContentRevision == current.contentRevision else {
            throw WorkspacePatchError.staleRevision(expected: patch.baseContentRevision, actual: current.contentRevision)
        }
        return try admit(source: patch.applying(to: current.source), baseContentRevision: patch.baseContentRevision)
    }

    /// Typing can be captured just as the row's text changes here, before the editor has seen that.
    /// It is merged into the newer text, or else saved as written from the older one, which the
    /// provider keeps when it can't merge it either.
    public func admit(intent: WorkspaceDocumentIntent) async throws -> WorkspaceDocumentSnapshot {
        try intent.validate()
        guard intent.basis.contentRevision != current.contentRevision else {
            return try admit(source: intent.source, baseContentRevision: current.contentRevision)
        }
        let merged = mergeLines(base: intent.basis.source, candidate: intent.source, current: current.source)
        if merged == nil { base = intent.basis.source }
        return try admit(source: merged ?? intent.source, baseContentRevision: current.contentRevision)
    }

    /// The text as the row has it now.
    public func receive(_ source: String) {
        if let echo = unseen.lastIndex(of: source) {
            unseen.removeSubrange(...echo)
            other = nil
        } else {
            other = source == base ? nil : source
        }
        adopt()
    }

    /// Takes the row's text once nothing here is waiting. Right after a save it may be from before
    /// it, so it waits for the row to show what was saved, which a merge never does.
    private func adopt() {
        adopting?.cancel()
        adopting = nil
        guard other != nil, saving == nil, current.source == written else { return }
        guard unseen.isEmpty else {
            adopting = Task { [patience] in
                try? await Task.sleep(for: patience)
                guard !Task.isCancelled else { return }
                unseen.removeAll()
                adopt()
            }
            return
        }
        guard let other else { return }
        self.other = nil
        show(other)
    }

    private func show(_ source: String) {
        base = source
        written = source
        set(source)
        for observer in observers.values { observer.yield(current) }
    }

    /// Goes back to what is stored, where the last save left something out.
    public func settle() async {
        await saving?.value
        if saving == nil, current.source == written, written != base { show(base) }
    }

    private func set(_ source: String) {
        revision += 1
        current.source = source
        current.contentRevision = "text-\(revision)"
    }

    private func saveLatest() async {
        try? await Task.sleep(for: delay)
        while current.source != written {
            let text = current.source
            do {
                let stored = try await save(text, base)
                if stored != base { unseen.append(stored) }
                base = stored
                written = text
                failed(nil)
            } catch {
                failed(error.localizedDescription)
                break
            }
        }
        saving = nil
        adopt()
    }

    public func flush() async throws { await saving?.value }
    public func history() -> [WorkspaceHistoryEntry] { [] }
    public func recover(revision: String) throws -> WorkspaceDocumentSnapshot { throw WorkspaceProviderError.invalidAction("This text has no history of its own") }

    public func close() async {
        await saving?.value
        adopting?.cancel()
        for observer in observers.values { observer.finish() }
        observers.removeAll()
    }
}
