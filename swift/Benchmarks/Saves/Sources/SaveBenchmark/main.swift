import Foundation
import Overstory
import OverstoryWorkingTree
import OverstoryWorkspace

let edits = 30

/// A node tree of `folders` folders holding `pages` pages each, 2 KB a page.
func graph(folders: Int, pages: Int) throws -> ProtocolSnapshot {
    let meta = NodeMeta(created: 1, modified: 2)
    var objects: [String: Data] = [:]
    func put(_ bytes: Data) -> String {
        let hash = ProtocolObjectCodec.hash(bytes)
        objects[hash] = bytes
        return hash
    }
    func listing(_ folder: Int) throws -> String {
        var entries: [String: ProtocolEntry] = [:]
        for page in 0..<pages {
            let id = "p\(folder)-\(page)"
            let body = "# Page \(folder) \(page)\n\n" + String(repeating: "- A line of text in page \(id).\n", count: 60)
            let held = ProtocolPage(id: id, properties: [.init("kind", .string("note"))], body: Data(body.utf8))
            entries["page-\(page)"] = .node(.init(meta: meta, id: id, properties: put(try held.encodedNodeProperties()!)))
        }
        return put(try NodeObjectCodec.encodeDirectory(entries))
    }
    let children: String
    if folders == 0 { children = try listing(0) }
    else {
        var entries: [String: ProtocolEntry] = [:]
        for folder in 0..<folders { entries["folder-\(folder)"] = .node(.init(meta: meta, children: try listing(folder))) }
        children = put(try NodeObjectCodec.encodeDirectory(entries))
    }
    let root = put(try NodeObjectCodec.encodeRoot(.init(meta: meta, children: children)))
    return ProtocolSnapshot(root: root, objects: objects.map { .init(hash: $0.key, bytes: $0.value) })
}

func run(_ name: String, folders: Int, pages: Int) async throws {
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: home) }
    let id = TreeID(rawValue: "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa")
    let tree = try await WorkingTree.inMemory(tree: id)
    try await tree.initializeFromSystem(SnapshotBridge.replacement(snapshot: graph(folders: folders, pages: pages), tree: id, update: "1"))
    let transport = ProtocolReplicaTransport(client: ProtocolClient(origin: URL(string: "http://127.0.0.1:9")!))
    let queue = try UpdateCoordinator(workingTree: tree, transport: transport, stateRoot: home, transportAvailable: false)
    let provider = WorkingTreeProvider(workingTree: tree, coordinator: queue)
    let page = try await provider.openDocument(.init(tree: id, path: folders == 0 ? "/page-3" : "/folder-3/page-3"))
    var now = try await page.snapshot()
    var times: [Double] = []
    for edit in 0..<edits {
        let start = ContinuousClock.now
        _ = try await page.admit(source: now.source + "- Edit \(edit)\n", baseContentRevision: now.contentRevision)
        let took = ContinuousClock.now - start
        times.append(Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15)
        now = try await page.snapshot()
    }
    times.removeFirst(5)
    times.sort()
    print(name, String(format: "median %.1f ms, p90 %.1f ms", times[times.count / 2], times[times.count * 9 / 10]))
    await page.close()
    await queue.close()
    await tree.close()
}

try await run("700 pages in 28 folders", folders: 28, pages: 25)
try await run("700 pages in one folder", folders: 0, pages: 700)
