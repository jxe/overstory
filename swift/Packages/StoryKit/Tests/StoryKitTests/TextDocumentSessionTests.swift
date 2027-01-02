import Foundation
@testable import OverstoryWorkspace
import Testing
@testable import StoryKit

@Suite("The text of a row's page")
struct TextDocumentSessionTests {
    private actor Saved { var all: [[String]] = []; func add(_ text: String, _ was: String) { all.append([text, was]) } }

    private func session(_ saved: Saved, refusing: Bool = false) -> TextDocumentSession {
        TextDocumentSession(reference: WorkspaceReference(tree: TreeID(rawValue: "tr_x"), path: "/", stableKey: "k"), source: "a",
                            delay: .milliseconds(20), patience: .milliseconds(40)) {
            if refusing { throw CancellationError() }
            await saved.add($0, $1)
            return $0
        }
    }

    private func type(_ text: String, in session: TextDocumentSession) async throws {
        _ = try await session.admit(source: text, baseContentRevision: session.snapshot().contentRevision)
    }

    @Test("Edits are saved together from the text they began with, and their echoes change nothing")
    func saves() async throws {
        let saved = Saved(), session = session(saved)
        try await type("ab", in: session)
        try await type("abc", in: session)
        try await session.flush()
        try await type("abcd", in: session)
        try await session.flush()
        #expect(await saved.all == [["abc", "a"], ["abcd", "abc"]])
        await session.receive("abc")
        #expect(await session.snapshot().source == "abcd")
        await session.receive("abcd")
        await session.receive("theirs")
        #expect(await session.snapshot().source == "theirs")
        try await type("theirs too", in: session)
        try await session.flush()
        #expect(await saved.all.last == ["theirs too", "theirs"])
    }

    @Test("Someone else's text waits for work here, and what the host made of both is shown")
    func outside() async throws {
        let saved = Saved(), session = session(saved)
        try await type("mine", in: session)
        await session.receive("theirs")
        #expect(await session.snapshot().source == "mine")
        try await session.flush()
        #expect(await saved.all == [["mine", "a"]])
        #expect(await session.snapshot().source == "mine")
        await session.receive("theirs and mine")
        try await Task.sleep(for: .milliseconds(150))
        #expect(await session.snapshot().source == "theirs and mine")
    }

    @Test("A refused save keeps the text")
    func refused() async throws {
        let session = session(Saved(), refusing: true)
        try await type("mine", in: session)
        try await session.flush()
        await session.receive("theirs")
        #expect(await session.snapshot().source == "mine")
    }

    @Test("A row's page is its title and text, and only what changed is set")
    func rowPage() throws {
        let row = WorkspaceRow(collection: "/games", table: "Game", key: "[[\"id\",\"g1\"]]", name: "Chess", title: "Chess",
                               fields: ["name": .string("Chess"), "description": .string("Old *game*\n\n- one")], path: "/games/@(id:g1)",
                               titleField: "name", bodyField: "description")
        let page = try #require(RowPageText(row))
        #expect(page.source == "# Chess\n\nOld *game*\n\n- one")
        func fields(_ text: String) -> [String] {
            page.edits(from: page.source, to: text, in: row).edits.map {
                guard case let .set(_, _, field, before, value, _) = $0 else { return "?" }
                return "\(field) \(before.stringValue ?? "null") > \(value.stringValue ?? "null")"
            }
        }
        #expect(fields("# Go\n\nOld *game*\n\n- one") == ["name Chess > Go"])
        #expect(fields("# Chess\n\nNew") == ["description Old *game*\n\n- one > New"])
        #expect(fields("# Chess") == ["description Old *game*\n\n- one > null"])
        // An empty title isn't stored, and the next one still replaces the title there was.
        #expect(fields("# \n\nNew") == ["description Old *game*\n\n- one > New"])
        #expect(page.edits(from: page.source, to: "# \n\nNew", in: row).stored == "# Chess\n\nNew")
        #expect(RowPageText.isUntitled("# \n\nNew") && RowPageText.isUntitled("New") && !RowPageText.isUntitled("# Go"))
        // A caret on an empty line at the end is no text.
        #expect(fields("# Chess\n\nOld *game*\n\n- one\n\n").isEmpty)
        #expect(fields("# Chess\n\n\n") == ["description Old *game*\n\n- one > null"])
    }

    @Test("Writing that isn't stored is what the page shows, and can be stored over what is there now")
    func held() throws {
        var row = WorkspaceRow(collection: "/games", table: "Game", key: "k", name: "Chess", title: "Chess",
                               fields: ["name": .string("Chess"), "description": .string("Theirs")], path: "/games/@(id:g1)",
                               titleField: "name", bodyField: "description")
        let mine = RowEdit.set(table: "Game", row: "k", field: "description", before: .string("Old"), value: .string("Mine"), at: nil)
        let held = try #require(HeldRowEdit(mine))
        row.held = [held]
        #expect(RowPageText(row)?.source == "# Chess\n\nMine")
        guard case let .set(_, _, _, before, value, at) = held.again(in: row) else { throw CancellationError() }
        #expect(before == .string("Theirs") && value == .string("Mine") && at != nil)
    }

    @Test("Typing captured against the text before an outside change is merged, or saved as written from it")
    func stale() async throws {
        let saved = Saved()
        let session = TextDocumentSession(reference: WorkspaceReference(tree: TreeID(rawValue: "tr_x"), path: "/", stableKey: "k"), source: "# T\n\na\n\nb",
                                          delay: .milliseconds(10), patience: .milliseconds(20)) { await saved.add($0, $1); return $0 }
        func write(_ text: String, over basis: WorkspaceDocumentSnapshot) async throws -> String {
            let patch = WorkspaceDocumentPatch(baseContentRevision: basis.contentRevision, edits: [.init(utf8Range: 0..<basis.source.utf8.count, replacement: text, expected: basis.source)])
            let shown = try await session.admit(intent: WorkspaceDocumentIntent(basis: basis, patch: patch, source: text)).source
            try await session.flush()
            return shown
        }
        let first = await session.snapshot()
        await session.receive("# T\n\na\n\nb\n\nc")
        #expect(try await write("# T\n\na!\n\nb", over: first) == "# T\n\na!\n\nb\n\nc")
        #expect(await saved.all.last == ["# T\n\na!\n\nb\n\nc", "# T\n\na\n\nb\n\nc"])
        let second = await session.snapshot()
        await session.receive("# T\n\na!\n\nb\n\nc")
        await session.receive("# T\n\na?\n\nb\n\nc")
        #expect(try await write("# T\n\nmine\n\nb\n\nc", over: second) == "# T\n\nmine\n\nb\n\nc")
        #expect(await saved.all.last == ["# T\n\nmine\n\nb\n\nc", "# T\n\na!\n\nb\n\nc"])
    }

    @Test("What a save leaves out comes back when the page is settled, and not before")
    func settles() async throws {
        let session = TextDocumentSession(reference: WorkspaceReference(tree: TreeID(rawValue: "tr_x"), path: "/", stableKey: "k"), source: "# Old\n\na",
                                          delay: .milliseconds(20), patience: .milliseconds(40)) { text, was in
            text.replacing("# \n", with: was.prefix { $0 != "\n" } + "\n")
        }
        try await type("# \n\nab", in: session)
        try await session.flush()
        await session.receive("# Old\n\nab")
        try await Task.sleep(for: .milliseconds(80))
        #expect(await session.snapshot().source == "# \n\nab")
        await session.settle()
        #expect(await session.snapshot().source == "# Old\n\nab")
    }
}
