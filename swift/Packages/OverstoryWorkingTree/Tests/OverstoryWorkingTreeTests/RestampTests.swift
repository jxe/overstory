import OverstoryWorkspace
import Overstory
@testable import OverstoryWorkingTree
import Foundation
import Testing

/// Queued edits made at different times publish as one update under the last
/// edit's time (TS: tests/integration/overstoryd/source-acceptance.test.ts,
/// "queued edits made at different times publish as one update under the
/// last edit's time").
@Suite("Restamped batches")
struct RestampTests {
    let tree = "tr_batch"
    let early = "2026-11-11T10:00:00.000Z", late = "2026-11-11T10:05:00.000Z"

    /// `/nested/left/note.md` and `/nested/right/note.md`, each a file dated
    /// `times`, holding `left` and `right`.
    func graph(left: String, right: String, leftTimes: (Int, Int) = (0, 0), rightTimes: (Int, Int) = (0, 0)) throws -> ProtocolSnapshot {
        var objects: [ProtocolObjectEnvelope] = []
        func side(_ source: String, _ times: (Int, Int)) throws -> String {
            let file = try ProtocolObjectCodec.object(.file(Data(source.utf8)))
            let directory = try ProtocolObjectCodec.object(.directory([.init(name: "note.md", file: file.hash, created: times.0, modified: times.1)]))
            objects += [file, directory]
            return directory.hash
        }
        let nested = try ProtocolObjectCodec.object(.directory([
            .init(name: "left", directory: try side(left, leftTimes)), .init(name: "right", directory: try side(right, rightTimes)),
        ]))
        let root = try ProtocolObjectCodec.object(.directory([.init(name: "nested", directory: nested.hash)]))
        objects += [nested, root]
        return ProtocolSnapshot(root: root.hash, objects: Dictionary(objects.map { ($0.hash, $0) }, uniquingKeysWith: { a, _ in a }).values.sorted { $0.hash < $1.hash })
    }

    func edit(_ graph: ProtocolSnapshot, basis: LocalChangeBasis, side: String, from source: String, to replacement: String, at: String) throws -> LocalChange {
        let reference = WorkspaceReference(tree: TreeID(rawValue: tree), path: "/nested/\(side)/note")
        let patch = WorkspaceDocumentPatch(baseContentRevision: "r", edits: [.init(utf8Range: 0..<3, replacement: replacement)])
        return try LocalChange(tree: tree, basis: basis, graph: graph, sourcePath: "/nested/\(side)/note.md",
            intent: .init(basis: .init(reference: reference, source: source, contentRevision: "r"), patch: patch, source: try patch.applying(to: source)), at: at)
    }

    @Test("Two edits at different times publish as one update dated by the last, every touched entry restamped")
    func mixedTimes() throws {
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late)), earlyMs = try #require(ProtocolEntryTime.milliseconds(early))
        // Locally, each edit stamped its own entry with its own time.
        #expect(second.candidate.root == (try graph(left: "One\r\n", right: "Two\r\n", leftTimes: (0, earlyMs), rightTimes: (0, lateMs))).root)

        let group = try #require(try LocalChange.publication([first, second], previous: []))
        #expect(group.update.at == late)
        #expect(group.update.trace?.count == 2)  // Two files: two frames.
        var held: [String: Data] = [:]
        for record in [first, second] { for object in record.graph.objects + record.candidate.objects { held[object.hash] = object.bytes } }
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: held))
        let expected = try graph(left: "One\r\n", right: "Two\r\n", leftTimes: (0, lateMs), rightTimes: (0, lateMs))
        #expect(restamped.update.candidate == expected.root)
        let trace = try #require(restamped.update.trace)
        #expect(trace.first?.before == start.root)
        #expect(zip(trace, trace.dropFirst()).allSatisfy { $0.after == $1.before })
        #expect(trace.last?.after == expected.root)
        #expect(trace.map(\.operations) == group.update.trace?.map(\.operations))
        // The new directories travel; the request still validates.
        for hash in [expected.root] { #expect(restamped.update.objects.contains { $0.hash == hash }) }
        _ = try JSONEncoder().encode(ProtocolUpdateRequest(base: "up_1", updates: [restamped.update]))
        if let dump = ProcessInfo.processInfo.environment["P003_RESTAMP_DUMP"] {
            let objects = held.merging(restamped.generated) { a, _ in a }.mapValues { $0.base64EncodedString() }
            let update = try JSONSerialization.jsonObject(with: JSONEncoder().encode(restamped.update))
            try JSONSerialization.data(withJSONObject: ["objects": objects, "update": update]).write(to: URL(fileURLWithPath: dump))
        }

        // An update after it continues from the restamped root.
        let third = try edit(second.candidate, basis: .authored(change: second.change), side: "left", from: "One\r\n", to: "Thr", at: late)
        let continued = try #require(try LocalChange.restamped(third.update, from: expected.root, held: held.merging(restamped.generated) { a, _ in a }))
        #expect(continued.update.trace?.first?.before == expected.root)
        #expect(continued.update.candidate == (try graph(left: "Thr\r\n", right: "Two\r\n", leftTimes: (0, lateMs), rightTimes: (0, lateMs))).root)
    }

    @Test("A later frame's basis reference to a directory names the restamped directory")
    func directoryBasisRestamped() throws {
        // Story 2026-12-05: "- " typed, then a page made and linked 0.2 s later;
        // the page's addEntry named "/" under the first edit's time, and the
        // host refused the batch ("Basis object does not match path").
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late))
        // A new page under /nested, made at `late` from the first edit's tree.
        var objects = Dictionary(first.candidate.objects.map { ($0.hash, $0.bytes) }, uniquingKeysWith: { a, _ in a })
        func entries(_ hash: String) throws -> [ProtocolDirectoryEntry] {
            guard case let .directory(entries, _) = try ProtocolObjectCodec.decode(try #require(objects[hash]), kind: .directory) else { throw ProtocolValidationError.invalidValue("dir") }
            return entries
        }
        func put(_ entries: [ProtocolDirectoryEntry]) throws -> String {
            let bytes = try ProtocolObjectCodec.encode(.directory(entries.sorted { Array($0.name.utf8).lexicographicallyPrecedes(Array($1.name.utf8)) }, collection: nil))
            let hash = ProtocolObjectCodec.hash(bytes); objects[hash] = bytes; return hash
        }
        let page = Data("New\r\n".utf8), pageHash = ProtocolObjectCodec.hash(page)
        objects[pageHash] = page
        let nestedBefore = try #require(try entries(first.candidate.root).first { $0.name == "nested" }?.directory)
        let nested = try put(try entries(nestedBefore) + [.init(name: "new.md", file: pageHash, created: lateMs, modified: lateMs)])
        let root = try put([.init(name: "nested", directory: nested)])
        let candidate = try ProtocolGraph.reachable(from: root, in: objects)
        let second = try LocalChange(tree: tree, basis: .authored(change: first.change), graph: first.candidate, candidate: candidate,
            creation: .init(document: .init(tree: TreeID(rawValue: tree), path: "/nested/new"), removals: ["/nested/new.md"]), at: late)

        let group = try #require(try LocalChange.publication([first, second], previous: []))
        var held: [String: Data] = [:]
        for record in [first, second] { for object in record.graph.objects + record.candidate.objects { held[object.hash] = object.bytes } }
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: held))
        let trace = try #require(restamped.update.trace)
        #expect(trace.count == 2)
        // The second frame's before is the restamped first tree; its /nested is what the reference names.
        let all = held.merging(restamped.generated) { a, _ in a }
        objects = all
        let restampedNested = try #require(try entries(trace[1].before).first { $0.name == "nested" }?.directory)
        #expect(restampedNested != nestedBefore)
        let parent = try #require(trace[1].operations.first { $0.kind == "addEntry" }?.wireFields["destination"])
        #expect(parent == .object(["name": .string("new.md"), "parent": .object(["path": .string("/nested"), "object": .string(restampedNested)])]))
        // The first frame's references are left as they were.
        #expect(trace[0].operations == group.update.trace?[0].operations)
    }

    @Test("An earlier frame is restamped even when the last tree already has the last time")
    func earlierFrameRestamped() throws {
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        let third = try edit(second.candidate, basis: .authored(change: second.change), side: "left", from: "One\r\n", to: "Thr", at: late)
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late))
        let group = try #require(try LocalChange.publication([first, second, third], previous: []))
        #expect(group.update.trace?.count == 3)
        var held: [String: Data] = [:]
        for record in [first, second, third] { for object in record.graph.objects + record.candidate.objects { held[object.hash] = object.bytes } }
        // The last edit dated both entries, so the final tree is already the restamped one.
        #expect(group.update.candidate == (try graph(left: "Thr\r\n", right: "Two\r\n", leftTimes: (0, lateMs), rightTimes: (0, lateMs))).root)
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: held))
        let trace = try #require(restamped.update.trace)
        // The first frame no longer carries the first edit's time.
        #expect(trace[0].after == (try graph(left: "One\r\n", right: "Old\r\n", leftTimes: (0, lateMs))).root)
        #expect(zip(trace, trace.dropFirst()).allSatisfy { $0.after == $1.before })
        #expect(restamped.update.candidate == group.update.candidate)
    }

    @Test("Records at different times whose intermediate trees are gone are not composed")
    func intermediateTreesStayApart() throws {
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let reference = WorkspaceReference(tree: TreeID(rawValue: tree), path: "/nested/left/note")
        let basis = WorkspaceDocumentSnapshot(reference: reference, source: "Old\r\n", contentRevision: "r")
        let one = WorkspaceDocumentPatch(baseContentRevision: "r", edits: [.init(utf8Range: 0..<3, replacement: "One")])
        let two = WorkspaceDocumentPatch(baseContentRevision: "r", edits: [.init(utf8Range: 3..<3, replacement: " more")])
        let intent = try WorkspaceDocumentIntent(basis: basis,
            patch: .init(baseContentRevision: "r", edits: [.init(utf8Range: 0..<3, replacement: "One more")]), source: "One more\r\n",
            generations: [.init(patch: one, source: "One\r\n"), .init(patch: two, source: "One more\r\n")])
        // Two generations, kept as two frames: the first frame's tree is in neither the basis nor the candidate.
        let first = try LocalChange(tree: tree, basis: .accepted(.init(root: start.root, update: "up_1")), graph: start,
            sourcePath: "/nested/left/note.md", intent: intent, compact: false, at: early)
        #expect(first.update.trace?.count == 2)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        #expect(try LocalChange.publication([first, second], previous: []) == nil)
        // At one time there is nothing to restamp, and they compose.
        let together = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: early)
        #expect(try LocalChange.publication([first, together], previous: []) != nil)
    }

    @Test("A batch at one time is left as it is")
    func sameTime() throws {
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: late)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        let group = try #require(try LocalChange.publication([first, second], previous: []))
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: [:].merging((first.graph.objects + first.candidate.objects + second.candidate.objects).map { ($0.hash, $0.bytes) }) { a, _ in a }))
        #expect(restamped.update == group.update)
    }

    @Test("A batch made at different times that relocates an entry is not composed")
    func relocationsStayApart() throws {
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let transfer = EntryTransfer(kind: .copyEntry, source: "/nested/left/note.md", parent: "/nested", name: "copy.md")
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late))
        let copied = try transfer.prepare(graph: first.candidate, at: lateMs)
        let second = try LocalChange(tree: tree, basis: .authored(change: first.change), graph: first.candidate, candidate: copied.candidate, entryTransfer: transfer, at: late)
        // The copy is a new entry, created and modified when it was made.
        #expect(try LocalChange.entry(at: "/nested/copy.md", in: second.candidate).map { [$0.created, $0.modified] } == [lateMs, lateMs])
        #expect(try LocalChange.publication([first, second], previous: []) == nil)
    }

    @Test("A move after a restamped batch continues from its root, keeping the moved entry's restamped times")
    func moveAfterRestamped() throws {
        // Story 2026-12-09: a batch was restamped, and the move after it kept
        // its own basis; the host refused the request ("Trace does not follow its basis").
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late))
        let group = try #require(try LocalChange.publication([first, second], previous: []))
        var held: [String: Data] = [:]
        for record in [first, second] { for object in record.graph.objects + record.candidate.objects { held[object.hash] = object.bytes } }
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: held))
        held.merge(restamped.generated) { a, _ in a }

        let transfer = EntryTransfer(kind: .moveEntry, source: "/nested/left/note.md", parent: "/nested", name: "moved.md")
        let moved = try transfer.prepare(graph: second.candidate, at: lateMs)
        let third = try LocalChange(tree: tree, basis: .authored(change: second.change), graph: second.candidate, candidate: moved.candidate, entryTransfer: transfer, at: late)
        for object in third.candidate.objects { held[object.hash] = object.bytes }
        // Locally the moved note keeps the first edit's time.
        let earlyMs = try #require(ProtocolEntryTime.milliseconds(early))
        #expect(try LocalChange.entry(at: "/nested/moved.md", in: third.candidate)?.modified == earlyMs)

        let continued = try #require(try LocalChange.restamped(third.update, from: restamped.update.candidate, held: held))
        let trace = try #require(continued.update.trace)
        #expect(trace.first?.before == restamped.update.candidate)
        #expect(zip(trace, trace.dropFirst()).allSatisfy { $0.after == $1.before })
        // The same move made on the restamped tree, as the host replays it.
        let restampedGraph = try ProtocolGraph.reachable(from: restamped.update.candidate, in: held)
        let expected = try transfer.prepare(graph: restampedGraph, at: lateMs)
        #expect(continued.update.candidate == expected.candidate.root)
        #expect(try LocalChange.entry(at: "/nested/moved.md", in: expected.candidate)?.modified == lateMs)
        _ = try JSONEncoder().encode(ProtocolUpdateRequest(base: "up_1", updates: [restamped.update, continued.update]))
    }

    @Test("An update whose middle trees are gone goes as a restamped snapshot after a restamped one")
    func snapshotWhenFramesCannotReplay() throws {
        // Story 2026-12-10: three text moves in one update followed a
        // restamped one; its middle trees weren't kept, so it went unrebased
        // and the host refused the request ("Trace does not follow its basis").
        let start = try graph(left: "Old\r\n", right: "Old\r\n")
        let first = try edit(start, basis: .accepted(.init(root: start.root, update: "up_1")), side: "left", from: "Old\r\n", to: "One", at: early)
        let second = try edit(first.candidate, basis: .authored(change: first.change), side: "right", from: "Old\r\n", to: "Two", at: late)
        let lateMs = try #require(ProtocolEntryTime.milliseconds(late))
        let group = try #require(try LocalChange.publication([first, second], previous: []))
        var held: [String: Data] = [:]
        for record in [first, second] { for object in record.graph.objects + record.candidate.objects { held[object.hash] = object.bytes } }
        let restamped = try #require(try LocalChange.restamped(group.update, from: start.root, held: held))
        held.merge(restamped.generated) { a, _ in a }

        let reference = WorkspaceReference(tree: TreeID(rawValue: tree), path: "/nested/left/note")
        let basis = WorkspaceDocumentSnapshot(reference: reference, source: "One\r\n", contentRevision: "r")
        let one = WorkspaceDocumentPatch(baseContentRevision: "r", edits: [.init(utf8Range: 0..<3, replacement: "Thr")])
        let two = WorkspaceDocumentPatch(baseContentRevision: "r", edits: [.init(utf8Range: 3..<3, replacement: " more")])
        let intent = try WorkspaceDocumentIntent(basis: basis,
            patch: .init(baseContentRevision: "r", edits: [.init(utf8Range: 0..<3, replacement: "Thr more")]), source: "Thr more\r\n",
            generations: [.init(patch: one, source: "Thr\r\n"), .init(patch: two, source: "Thr more\r\n")])
        let third = try LocalChange(tree: tree, basis: .authored(change: second.change), graph: second.candidate,
            sourcePath: "/nested/left/note.md", intent: intent, compact: false, at: late)
        #expect(third.update.trace?.count == 2)
        for object in third.candidate.objects { held[object.hash] = object.bytes }

        let continued = try #require(try LocalChange.restamped(third.update, from: restamped.update.candidate, held: held))
        #expect(continued.update.trace == nil)
        let expected = try graph(left: "Thr more\r\n", right: "Two\r\n", leftTimes: (0, lateMs), rightTimes: (0, lateMs))
        #expect(continued.update.candidate == expected.root)
        #expect(continued.update.objects.contains { $0.hash == expected.root })
        _ = try JSONEncoder().encode(ProtocolUpdateRequest(base: "up_1", updates: [restamped.update, continued.update]))
    }
}
