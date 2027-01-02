import Foundation
import Overstory
import OverstoryWorkspace

extension SnapshotBridge {
    /// A page's identity and contents are independent of its children and
    /// directory placement. Use the same projection as the document provider.
    static func page(in graph: ProtocolSnapshot, matching reference: WorkspaceReference) throws -> ProtocolNode? {
        let projection = try nodeReplacement(graph, update: "local-candidate", cursor: nil, acceptedAt: nil, lazy: true)
        let matches = projection.nodes.filter { node in
            WorkspaceReference(tree: reference.tree, path: node.path,
                               stableKey: node.pageID.map(markdownStableKey)).identity == reference.identity
        }
        guard matches.count == 1, let node = matches.first else { return nil }
        switch node.content {
        case .directory, .markdown: return node.nodeTemplate
        case .boundary, .file: return nil
        }
    }

    /// A complete node graph has one entry per path. Only the filesystem
    /// projection needs to distinguish a sibling page from an index file.
    static func nodeReplacement(_ snapshot: ProtocolSnapshot, update: String, cursor: String?, acceptedAt: Date?, lazy: Bool) throws -> WorkingTreeSystemReplacement {
        let checked = try lazy ? NodeObjectCodec.verifyLazyDirectories(snapshot) : NodeObjectCodec.verifyBundle(snapshot, path: nil)
        let objects = Dictionary(uniqueKeysWithValues: checked.objects.map { ($0.hash, $0.bytes) })
        var nodes: [WorkingTreeSystemNode] = []
        func read(_ hash: String) throws -> Data {
            guard let bytes = objects[hash] else { throw ProtocolValidationError.incompleteGraph(hash) }
            return bytes
        }
        func append(_ path: String, _ content: WorkingTreeSystemNodeContent, _ template: ProtocolNode, _ hash: String,
                    held: [String: Data] = [:]) {
            let meta = template.meta
            var value = WorkingTreeSystemNode(path: path, pageID: template.id, content: content, collectionObjects: held,
                times: WorkingTreeEntryTimes(content: hash, created: meta.created, modified: meta.modified))
            value.nodeTemplate = template
            value.metadata.modifiedAt = Date(timeIntervalSince1970: Double(meta.modified) / 1000)
            if case .directory(.some) = content, path != "/", !meta.indexFile { value.directoryBodyPlacement = .siblingMarkdown }
            nodes.append(value)
        }
        func visit(_ node: ProtocolNode, _ path: String) throws {
            let source: String, content: String
            if let hash = node.properties {
                let page = try decodedPages.page(hash, id: node.id) { try ProtocolPage.decodeNodeProperties(read(hash), id: node.id) }
                source = page.source; content = page.content
            } else {
                source = String(decoding: ProtocolPage(id: node.id, body: Data()).canonicalFile, as: UTF8.self)
                content = WorkingTreeEntryTimes.content(of: source)
            }
            let directory = path == "/" || node.children != nil || node.schema != nil || node.meta.indexFile
            let body = node.properties != nil || node.id != nil ? source : nil
            var held: [String: Data] = [:]
            if let schema = node.schema {
                held[schema] = try read(schema)
                var current = node.children
                while let hash = current {
                    let bytes = try read(hash)
                    held[hash] = bytes
                    let entry = try ProtocolObjectCodec.decodeLog(bytes, childLog: true)
                    if let file = entry.snapshot { held[file] = try read(file); break }
                    current = entry.previous
                }
            }
            append(path, directory ? .directory(source: body) : .markdown(source: source), node,
                   content, held: held)
            guard node.schema == nil, let children = node.children else { return }
            if lazy && objects[children] == nil {
                nodes[nodes.count - 1].unloadedDirectory = children
                return
            }
            for (name, entry) in try NodeObjectCodec.decodeDirectory(read(children)).sorted(by: { $0.key < $1.key }) {
                let child = path == "/" ? "/" + name : path + "/" + name
                switch entry {
                case let .mount(tree): nodes.append(.init(path: child, content: .boundary(tree: TreeID(rawValue: tree))))
                case let .node(next): try visit(next, child)
                case let .file(hash, meta):
                    let ref = objects[hash].map(ContentRef.inline) ?? .hash(hash, size: nil, mediaType: nil)
                    append(child, .file(ref: ref), ProtocolNode(meta: meta), hash)
                }
            }
        }
        try visit(NodeObjectCodec.decodeRoot(read(snapshot.root)), "/")
        return WorkingTreeSystemReplacement(root: snapshot.root, update: update, cursor: cursor, nodes: nodes, acceptedAt: acceptedAt)
    }
}

extension WorkingTreeProtocolCodec {
    static func nodeSnapshot(_ root: WorkingTreeNode, children: [String: [WorkingTreeNode]], count: Int,
                             memo: WorkingTreeSnapshotMemo?) throws -> WorkingTreeSnapshot {
        let previous = memo?.load()
        var pages: [String: WorkingTreeSnapshotMemo.NodePage] = [:]
        var directories: [String: WorkingTreeSnapshotMemo.NodeDirectory] = [:]
        var objects: [String: Data?] = [:]
        var visited = 0
        func put(_ bytes: Data) -> String {
            let hash = ProtocolObjectCodec.hash(bytes)
            objects[hash] = bytes
            return hash
        }
        func meta(_ node: WorkingTreeNode) -> NodeMeta {
            var result = node.nodeTemplate?.meta ?? NodeMeta(created: 0, modified: 0)
            if let times = node.times { result.created = times.created; result.modified = times.modified }
            return result
        }
        func encode(_ node: WorkingTreeNode) throws -> ProtocolNode {
            visited += 1
            var value = ProtocolNode(meta: meta(node))
            if let source = node.source {
                let held: WorkingTreeSnapshotMemo.NodePage
                if let known = previous?.nodePages[node.path], known.source == source { held = known }
                else {
                    guard let page = ProtocolPage.parse(Data(source.utf8)) else { throw WorkingTreeError.corruptState("Invalid node body") }
                    let bytes = try page.encodedNodeProperties()
                    held = .init(source: source, id: page.id, properties: bytes.map { (ProtocolObjectCodec.hash($0), $0) })
                }
                pages[node.path] = held
                value.id = held.id
                value.properties = held.properties?.hash
                if let (hash, bytes) = held.properties { objects[hash] = bytes }
            }
            if let schema = node.nodeTemplate?.schema {
                guard children[node.path] == nil else { throw WorkingTreeError.corruptState("Ordinary children under typed node") }
                value.schema = schema
                value.children = node.nodeTemplate?.children
                for hash in node.collectionObjects ?? [] where objects[hash] == nil { objects[hash] = .some(nil) }
                return value
            }
            if let hash = node.subtree {
                guard children[node.path] == nil, node.nodeTemplate?.children == hash else {
                    throw WorkingTreeError.corruptState("Invalid unloaded node directory")
                }
                value.children = hash
                if objects[hash] == nil { objects[hash] = .some(nil) }
                return value
            }
            var entries: [String: ProtocolEntry] = [:]
            for child in children[node.path] ?? [] {
                let name = (child.path as NSString).lastPathComponent
                switch child.kind {
                case .boundary:
                    guard let tree = child.boundaryTree else { throw WorkingTreeError.corruptState("Missing mount") }
                    entries[name] = .mount(tree)
                    visited += 1
                case .file:
                    guard let ref = child.ref else { throw WorkingTreeError.corruptState("Missing file") }
                    switch ref {
                    case let .inline(data): entries[name] = .file(put(data), meta(child))
                    case let .hash(hash, _, _):
                        if objects[hash] == nil { objects[hash] = .some(nil) }
                        entries[name] = .file(hash, meta(child))
                    }
                    visited += 1
                case .directory, .markdown: entries[name] = .node(try encode(child))
                }
            }
            if !entries.isEmpty {
                let held: WorkingTreeSnapshotMemo.NodeDirectory
                if let known = previous?.nodeDirectories[node.path], known.entries == entries { held = known }
                else {
                    let bytes = try NodeObjectCodec.encodeDirectory(entries)
                    held = .init(entries: entries, hash: ProtocolObjectCodec.hash(bytes), bytes: bytes)
                }
                directories[node.path] = held
                value.children = held.hash
                objects[held.hash] = held.bytes
            }
            return value
        }
        let hash = put(try NodeObjectCodec.encodeRoot(encode(root)))
        guard visited == count else { throw WorkingTreeError.corruptState("Disconnected node graph") }
        memo?.store(.init(nodePages: pages, nodeDirectories: directories))
        return WorkingTreeSnapshot(root: hash, objects: objects.map { WorkingTreeStoredObject(hash: $0.key, bytes: $0.value) }.sorted { $0.hash < $1.hash })
    }
}
