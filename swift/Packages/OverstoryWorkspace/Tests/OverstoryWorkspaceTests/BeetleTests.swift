import Foundation
import Testing
@testable import OverstoryWorkspace

private let conformance = ProcessInfo.processInfo.environment["STORY_PROTOCOL_FIXTURES"].map { URL(fileURLWithPath: $0) }
    ?? URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../../../docs/overstory-spec/conformance").standardizedFileURL

private struct Vectors: Decodable {
    struct Case: Decodable {
        var path: String
        var view: String
        var me: String?
        var input: [String: JSONValue]?
        var tree: [JSONValue]?
        var data: JSONValue?
        var error: String?
    }

    var page: JSONValue
    var community: String
    var people: [String: [String: JSONValue]]
    var files: [String: String]
    var rows: [String: SchemaRowsByTable]
    var cases: [Case]
    var versions: [Version]

    struct Version: Decodable {
        var file: String
        var uses: [String]
    }

    static let all = Result { try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: conformance.appending(path: "beetle-eval.json"))) }
}

private extension BeetleNode {
    var json: JSONValue {
        switch self {
        case .text(let text): .string(text)
        case .element(let type, let props, let children, let key):
            .object(["type": .string(type), "props": .object(props), "children": .array(children.map(\.json)), "key": key.map(JSONValue.string) ?? .null])
        }
    }

    /// Every element in it, depth first.
    var elements: [(type: String, props: [String: JSONValue])] {
        guard case .element(let type, let props, let children, _) = self else { return [] }
        return [(type, props)] + children.flatMap(\.elements)
    }

    var text: String {
        switch self {
        case .text(let text): text
        case .element(_, _, let children, _): children.map(\.text).joined()
        }
    }
}

/// The evaluator draws what the host's does. The TypeScript reference (packages/beetle) makes these cases.
@Suite("Beetle views")
struct BeetleTests {
    private let schema = "/supplies/data/schema.beetle"

    @Test("Every shared case draws the same tree, data or error")
    func sharedCases() throws {
        let vectors = try Vectors.all.get()
        #expect(vectors.cases.count > 40)
        for (index, one) in vectors.cases.enumerated() {
            let name = "case \(index): \(one.path) \(one.view)"
            let context = BeetleContext(me: one.me, page: vectors.page, community: vectors.community, people: vectors.people)
            do {
                let views = try BeetleViews(path: one.path, files: vectors.files)
                if views.isData(one.view) == true {
                    let found = try views.data(one.view, input: one.input ?? [:], rows: vectors.rows, context: context)
                    #expect(found.jsonText == one.data?.jsonText, "\(name)")
                } else {
                    let found = try views.draw(one.view, input: one.input ?? [:], rows: vectors.rows, context: context)
                    #expect(JSONValue.array(found.map(\.json)).jsonText == one.tree.map { JSONValue.array($0).jsonText }, "\(name)")
                }
            } catch let error as BeetleFailure {
                #expect(error.code.rawValue == one.error, "\(name): \(error)")
            }
        }
    }

    @Test("What a reader types, picks and toggles redraws the view")
    func state() throws {
        let vectors = try Vectors.all.get()
        let views = try BeetleViews(path: "/supplies/Practices.beetle", files: vectors.files)
        #expect(!views.isUnsupported(""))
        func draw(_ state: [BeetleStateKey: JSONValue]) throws -> [BeetleNode] {
            try views.draw("", input: [:], rows: vectors.rows, context: BeetleContext(me: nil, people: vectors.people), state: state, bindsState: true)
        }
        func titles(_ nodes: [BeetleNode]) -> [String] {
            func links(_ node: BeetleNode) -> [String] {
                guard case .element(let type, _, let children, _) = node else { return [] }
                return type == "Link" ? [node.text] : children.flatMap(links)
            }
            return nodes.flatMap(links).filter { ["Gratitude", "Walks", "Feasts"].contains($0) }
        }
        let first = try draw([:])
        #expect(titles(first) == ["Feasts", "Gratitude", "Walks"])
        let controls = first.flatMap(\.elements)
        let search = try #require(BeetleStateKey(controls.first { $0.type == "TextField" }?.props["state"]))
        let sort = try #require(BeetleStateKey(controls.first { $0.type == "Picker" }?.props["state"]))
        #expect(search == BeetleStateKey(instance: "", name: "q", isKept: false))
        #expect(sort.isKept)
        #expect(try titles(draw([search: .string("al")])) == ["Walks"])
        #expect(try titles(draw([sort: .string("authors")])) == ["Walks", "Gratitude", "Feasts"])
        #expect(try draw([search: .string("zz")]).map(\.text).joined().contains("No practices match “zz”."))
    }

    @Test("Each drawing of a view has state of its own")
    func instances() throws {
        let vectors = try Vectors.all.get()
        let views = try BeetleViews(path: "/supplies/drawing.beetle", files: vectors.files)
        func draw(_ state: [BeetleStateKey: JSONValue]) throws -> [(type: String, props: [String: JSONValue])] {
            try views.draw("", input: [:], rows: vectors.rows, context: BeetleContext(me: "tr_bob", people: vectors.people), state: state, bindsState: true).flatMap(\.elements)
        }
        let toggles = try draw([:]).filter { $0.type == "Toggle" }.compactMap { BeetleStateKey($0.props["state"]) }
        #expect(Set(toggles).count == 3)
        // The button beside a toggle sets the same value.
        guard case .object(let set)? = try draw([:]).first(where: { $0.type == "Button" })?.props["action"] else { throw CancellationError() }
        #expect(BeetleStateKey(set["in"]) == toggles[0])
        #expect(try draw([toggles[1]: .bool(false)]).filter { $0.type == "Toggle" }.map { $0.props["value"] } == [.bool(true), .bool(false), .bool(false)])
    }

    @Test("The files a view needs are asked for until they are all read")
    func missingFiles() throws {
        let vectors = try Vectors.all.get()
        var files: BeetleFiles = [:], absent = Set<String>(), rounds = 0
        while true {
            let missing = try BeetleViews.missing(path: "/supplies/List.beetle", files: files, absent: absent)
            if missing.isEmpty { break }
            for path in missing { if let text = vectors.files[path] { files[path] = text } else { absent.insert(path) } }
            rounds += 1
            try #require(rounds < 10)
        }
        #expect(files.keys.sorted() == ["/supplies/List.beetle", "/supplies/data/schema.beetle", "/supplies/mutations.beetle", "/supplies/parts/cards.beetle"])
        #expect(throws: Never.self) { try BeetleViews(path: "/supplies/List.beetle", files: files) }
    }

    @Test("A view that reads its page can't be drawn without one")
    func noPage() throws {
        let views = try BeetleViews(path: "/a.beetle", files: ["/a.beetle": "// On a page.\nview():\n  <Text>{page.title}</Text>\n\nview Other():\n  <Text>page</Text>\n"])
        #expect(throws: BeetleFailure.self) { try views.draw("", input: [:], rows: [:], context: BeetleContext(me: nil)) }
        #expect(try views.draw("Other", input: [:], rows: [:], context: BeetleContext(me: nil)).count == 1)
    }

    @Test("A file's code version covers it and everything it uses")
    func versions() throws {
        let vectors = try Vectors.all.get()
        #expect(vectors.versions.count == 3)
        for version in vectors.versions {
            let text = try #require(try BeetleViews(path: version.file, files: vectors.files).versionText(of: version.file))
            #expect(text.split(separator: "\0", omittingEmptySubsequences: false).enumerated().filter { $0.offset % 2 == 0 && !$0.element.isEmpty }.map { String($0.element) } == version.uses)
        }
        // A view's file gives the version of the mutations it calls, and knows no other file's.
        let list = try BeetleViews(path: "/supplies/List.beetle", files: vectors.files)
        #expect(try list.versionText(of: "/supplies/mutations.beetle") == BeetleViews(path: "/supplies/mutations.beetle", files: vectors.files).versionText(of: "/supplies/mutations.beetle"))
        #expect(try list.versionText(of: "/elsewhere.beetle") == nil)
    }

    @Test("Rows from a tree read as the host lays them out")
    func rowsFromTree() throws {
        let vectors = try Vectors.all.get()
        let result = compileCollectionSchema(try #require(vectors.files[schema]))
        let rows = try #require(vectors.rows[schema])
        let logical = try schemaLogicalFromRows(result, layout: schemaLayout(result, store: .database), rows: rows, now: "2026-11-01T00:00:00.000Z")
        let files = try schemaRowsFromLogical(result, layout: schemaLayout(result, store: .files), tables: logical)
        let views = try BeetleViews(path: "/supplies/List.beetle", files: vectors.files)
        let context = BeetleContext(me: "tr_bob", people: vectors.people)
        let again = try beetleRows(WorkspaceCollectionRows(schema: result, rows: files))
        #expect(try views.draw("", input: ["id": .string("L1")], rows: [schema: again], context: context)
            == views.draw("", input: ["id": .string("L1")], rows: [schema: rows], context: context))
    }

    @Test("Source that doesn't read fails with its line, and never crashes")
    func broken() throws {
        func problem(_ source: String) -> String? {
            do {
                _ = try BeetleViews(path: "/a.beetle", files: ["/a.beetle": source])
                return nil
            } catch { return (error as? BeetleFailure)?.message }
        }
        #expect(problem("view():\n  <Column>\n    <Text>Hi</Txt>\n  </Column>\n") == "Line 3: Expected </Text>, found </Txt>")
        #expect(problem("import nothing.beetle\n") == "There is no file at /nothing.beetle")
        #expect(problem("view():\n  <Text>{\(String(repeating: "(", count: 5000))}</Text>") != nil)
        #expect(problem(String(repeating: "<A>", count: 5000)) != nil)
        // Every prefix of a real file reads or fails.
        let file = try #require(try Vectors.all.get().files["/supplies/drawing.beetle"])
        for length in stride(from: 0, to: file.count, by: 7) { _ = try? BeetleParser.declarations(String(file.prefix(length))) }
    }
}
