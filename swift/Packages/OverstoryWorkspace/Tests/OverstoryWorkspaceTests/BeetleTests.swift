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

    @Test("The state of the view a page shows is written in its address as it is read from there")
    func addressedState() throws {
        let vectors = try Vectors.all.get()
        let views = try BeetleViews(path: "/supplies/state.beetle", files: vectors.files)
        let names = ["q", "open", "size", "visibility", "shown", "l", "person", "day"]
        #expect(views.addressedState("") == names)
        func drawing(_ input: [String: String], _ state: [String: JSONValue] = [:]) throws -> BeetleDrawing {
            try views.drawing("", input: input.mapValues(JSONValue.string), rows: vectors.rows, context: BeetleContext(me: nil, people: vectors.people),
                              state: Dictionary(uniqueKeysWithValues: state.map { (BeetleStateKey(instance: "", name: $0.key, isKept: false), $0.value) }), bindsState: true)
        }
        func written(_ drawing: BeetleDrawing) -> [String: String] {
            Dictionary(drawing.state.compactMap { state in state.written.map { (state.name, $0) } }) { $1 }
        }
        let address = ["q": "slow", "open": "true", "size": "4", "visibility": "Private", "shown": "Private", "l": "L1", "person": "tr_bob", "day": "2026-01-02"]
        let opened = try drawing(address)
        #expect(opened.state.map(\.name) == names)
        #expect(written(opened) == address)
        #expect(written(try drawing([:])).isEmpty)
        // At their first values, or unreadable, they are left out.
        #expect(written(try drawing(["q": "", "open": "false", "size": "2", "visibility": "", "shown": "Public", "l": "gone", "day": "someday"])).isEmpty)

        // As controls set them.
        let changed = try drawing([:], [
            "q": .string("slow"), "open": .bool(true), "size": .number(4), "visibility": .object(["enum": .string("Visibility"), "name": .string("Private")]),
            "shown": .null, "l": .object(["row": .string("List"), "key": .string("L1")]), "person": .object(["row": .string("Person"), "key": .string("tr_bob")]),
        ])
        #expect(written(changed) == ["q": "slow", "open": "true", "size": "4", "visibility": "Private", "shown": "", "l": "L1", "person": "tr_bob"])
        // What a reader changed comes before what the address said.
        #expect(written(try drawing(["q": "slow"], ["q": .string("")])).isEmpty)
    }

    // MARK: Facts

    private static let guides = """
    main table Guide:
      name: Text
      open: Bool
      editors: unordered Person[] (inverse Person.guides[]):
        since: Date?
    """

    /// The first element a view's source draws, over one guide that Ann edits.
    private func drawn(_ body: String, mutations: String = "", path: String = "/a.beetle", bindsState: Bool = false) throws -> (type: String, props: [String: JSONValue]) {
        let code = "import schema.beetle\n\n\(mutations)\nview(g: Guide):\n  state q = \"a\"\n  \(body)\n"
        let source = path.hasSuffix(".md") ? "# Page\n\n```view\n\(code)```\n" : code
        let views = try BeetleViews(path: path, files: [path: source, "/schema.beetle": Self.guides])
        let result = compileCollectionSchema(Self.guides)
        let logical = try schemaLogicalFromRows(result, layout: schemaLayout(result, store: .files),
                                                rows: ["Guide": [["id": .string("g1"), "name": .string("One"), "open": .bool(true), "editors": .array([.string("tr_ann")])]]], now: "2026-11-01T00:00:00.000Z")
        let rows = try schemaRowsFromLogical(result, layout: schemaLayout(result, store: .database), tables: logical)
        let nodes = try views.draw("", input: ["g": .string("g1")], rows: ["/schema.beetle": rows], context: BeetleContext(me: "tr_ann"), bindsState: bindsState)
        return try #require(nodes.first?.elements.first)
    }

    private func isTrue(_ condition: String) throws -> Bool { try drawn("<Text if={\(condition)} fallback={<Link to=\"no\">no</Link>}>yes</Text>").type == "Text" }

    @Test("A fact is asked with the words that make it so, and the older spellings read the same", arguments: [
        ("g.name = \"One\"", "g.name == \"One\"", true),
        ("me in g.editors", "me ∈ g.editors", true),
        ("not me in g.editors", "g.editors excludes me", false),
        ("me ∉ g.editors", "not (me in g.editors)", false),
        ("not g.name = \"Two\" and g.open", "g.name != \"Two\" and g.open == true", true),
        ("not not g.open", "g.open", true),
        ("Guide(name: \"One\")", "exists(x in Guide where x.name == \"One\")", true),
        ("not Guide(name: \"One\", open: false)", "true", true),
        ("me in g.editors with since: null", "me in g.editors", true),
        ("me in g.editors with since: \"2026-01-01\"", "false", false),
        ("(null ?? 1 + 1) = 2", "(null ?? (1 + 1)) == 2", true),
        ("[1, 2] = [2, 1, 1]", "[2, 1] == [1, 2]", true),
        ("[1, 2] = [1]", "[] == [1]", false),
    ])
    func spellings(now: String, older: String, holds: Bool) throws {
        #expect(try isTrue(now) == holds)
        #expect(try isTrue(older) == holds)
    }

    @Test("`not in` and a misplaced `with` don't read")
    func misspelled() {
        #expect(throws: BeetleFailure.self) { try isTrue("me not in g.editors") }
        #expect(throws: BeetleFailure.self) { try isTrue("1 in [1] with since: 1") }
    }

    @Test("Older attributes are read as what they are now", arguments: [
        ("<TextField value={q} />", "<TextField do={q = _} />"),
        ("<Button action={set(q, q + \"!\")}>x</Button>", "<Button do={q = ^q + \"!\"}>x</Button>"),
        ("<Text editable value={g.name} action={rename(g)} />", "<Text do={rename(g, name: _)} />"),
        ("<TextField value={g.name} action={rename(g)} then={set(q, \"\")} />", "<TextField do={rename(g, _)} then={q = \"\"} />"),
        ("<Text if={false} fallback={<Text>no</Text>}>x</Text>", "<Text if={false} else={<Text>no</Text>}>x</Text>"),
    ])
    func attributes(older: String, now: String) throws {
        let mutation = "mutation rename(g: Guide, name: Text):\n  if name == \"\":\n    invalid \"Name it\"\n  g.name = name\n"
        for bindsState in [false, true] {
            let (a, b) = (try drawn(older, mutations: mutation, bindsState: bindsState), try drawn(now, mutations: mutation, bindsState: bindsState))
            #expect(a.type == b.type && a.props == b.props)
        }
    }

    @Test("A fact about a row is a mutation named by where it starts, and given the names it uses")
    func namedByPlace() throws {
        func action(_ body: String, path: String = "/a.beetle") throws -> [String: JSONValue] {
            guard case .object(let fields)? = try drawn(body, path: path).props["action"] else { return [:] }
            return fields
        }
        let row = JSONValue.object(["row": .string("Guide"), "key": .string("g1")])
        // The body is the file's line 6, or a page's line 9, from column 3.
        #expect(try action("<Toggle do={g.open = _}>Open</Toggle>") == ["action": .string("do:6:15"), "from": .string("/a.beetle"), "args": .object(["g": row]), "fills": .string("_")])
        #expect(try action("<Toggle do={g.open = _}>Open</Toggle>", path: "/P.md")["action"] == .string("do:9:15"))
        #expect(try action("<Button do={not me in g.editors}>Leave</Button>")["action"] == .string("do:6:15"))
        #expect(try action("<Button do={ (g.name) = q}>Name</Button>") == ["action": .string("do:6:17"), "from": .string("/a.beetle"), "args": .object(["g": row, "q": .string("a")])])
        // Columns count UTF-16 units, as the host's do.
        #expect(try action("<Button key={\"👍\"} do={not g}>Delete</Button>")["action"] == .string("do:6:26"))
    }

    @Test("An action's one line can be shown on the rows before the host runs it")
    func shownFirst() throws {
        let schema = """
        main table Guide:
          name: Text
          open: Bool
          tags: Text[]
          editors: unordered Person[] (inverse Person.guides[])
          status: Status (inverse Status.guides[]) = Draft

        table Shelf:
          name: Text
          guides: ordered Guide[] (inverse Guide.shelves[])

        enum Status:
          Draft
          Done
        """
        let code = """
        import schema.beetle

        mutation rename(g: Guide, name: Text):
          g.name = name

        view(g: Guide, s: Shelf):
          <Column>
            <Toggle do={me in g.editors = _}>Like</Toggle>
            <Button do={not me in g.editors}>Leave</Button>
            <Toggle do={g in s.guides = _}>On the shelf</Toggle>
            <Picker do={g.status = _} />
            <TextField do={g.name = trim(_)} />
            <Toggle do={"new" in g.tags = _}>New</Toggle>
            <Toggle do={me in g.editors = (not me in ^g.editors)}>Turn</Toggle>
            <Button do={not g}>Delete</Button>
            <TextField do={rename(g, name: _)} />
          </Column>
        """
        let path = "/schema.beetle", views = try BeetleViews(path: "/a.beetle", files: ["/a.beetle": code, path: schema])
        let result = compileCollectionSchema(schema), context = BeetleContext(me: "tr_ann")
        let logical = try schemaLogicalFromRows(result, layout: schemaLayout(result, store: .files), rows: [
            "Guide": ["g1", "g2"].map { ["id": .string($0), "name": .string($0), "open": .bool(true), "tags": .array([]), "editors": .array([]), "status": .string("Draft")] },
            "Shelf": [["id": .string("s1"), "name": .string("Shelf"), "guides": .array([.string("g2")])]],
        ], now: "2026-11-01T00:00:00.000Z")
        let before = [path: try schemaRowsFromLogical(result, layout: schemaLayout(result, store: .database), tables: logical)]
        /// The actions drawn over `rows`, by place, and what each control shows.
        func elements(_ rows: [String: SchemaRowsByTable]) throws -> [[String: JSONValue]] {
            try views.draw("", input: ["g": .string("g1"), "s": .string("s1")], rows: rows, context: context).flatMap(\.elements).map(\.props).filter { $0["action"] != nil }
        }
        func after(_ rows: [String: SchemaRowsByTable], _ index: Int, _ value: JSONValue? = nil) throws -> (rows: [String: SchemaRowsByTable], isChanged: Bool)? {
            guard case .object(let action)? = try elements(rows)[index]["action"], case .object(var arguments)? = action["args"],
                  let name = action["action"]?.stringValue, let file = action["from"]?.stringValue else { throw CancellationError() }
            arguments["_"] = value
            return views.rows(rows, after: name, from: file, arguments: arguments, context: context)
        }
        func shown(_ rows: [String: SchemaRowsByTable], _ index: Int) throws -> JSONValue? { try elements(rows)[index]["value"] }

        // A like, twice, and taken back.
        let liked = try #require(try after(before, 0, .bool(true)))
        #expect(liked.isChanged)
        #expect(try shown(before, 0) == .bool(false) && shown(liked.rows, 0) == .bool(true))
        #expect(try after(liked.rows, 0, .bool(true))?.isChanged == false)
        #expect(try after(liked.rows, 1)?.rows == before)
        #expect(try after(before, 1)?.isChanged == false)
        #expect(try after(liked.rows, 6)?.rows == before)
        // A new member of an ordered list goes last.
        let shelved = try #require(try after(before, 2, .bool(true)))
        #expect(try shown(shelved.rows, 2) == .bool(true))
        let order = try BeetleViews(path: "/b.beetle", files: ["/b.beetle": "import schema.beetle\n\nview(s: Shelf):\n  <Text>{s.guides.name}</Text>\n", path: schema])
        #expect(try order.draw("", input: ["s": .string("s1")], rows: shelved.rows, context: context).first?.text == "g2, g1")
        #expect(try after(shelved.rows, 2, .bool(false))?.rows == before)
        // Fields, and a list of values.
        let done = try #require(try after(before, 3, .string("Done")))
        guard case .object(let status)? = try shown(done.rows, 3) else { throw CancellationError() }
        #expect(status["name"] == .string("Done"))
        #expect(try after(before, 4, .string(" One "))?.rows[path]?["Guide"]?.contains { $0["name"] == .string("One") } == true)
        let tagged = try #require(try after(before, 5, .bool(true)))
        #expect(try shown(tagged.rows, 5) == .bool(true))
        // An emptied list may be written or left out.
        let untagged = try #require(try after(tagged.rows, 5, .bool(false)))
        #expect(try untagged.isChanged && shown(untagged.rows, 5) == .bool(false))
        // What takes more than a line, or removes a row, waits for the host.
        #expect(try after(before, 7) == nil)
        #expect(try after(before, 8, .string("x")) == nil)
    }

    @Test("A line moved to another Section shows there before the host has moved it")
    func movedLines() throws {
        let schema = """
        main table Guide:
          name: Text
          owner: Person (inverse Person.guides[])
          editors: unordered Person[] (inverse Person.edits[])
        """
        let code = """
        import schema.beetle

        let all_guides = all g in Guide where g.name != "x"

        view:
          <List>
            <Section>  | each o in Guide.owner
              <Row>    | each g in all_guides where g.owner = o
                <Text>{g.name}</Text>
              </Row>
            </Section>
            <Section>  | each e in Guide.editors
              <Row>    | each g in Guide where e in g.editors
                <Text>{g.name}</Text>
              </Row>
              <Row>    | each g in Guide where e != g.owner
                <Text>{g.name}</Text>
              </Row>
            </Section>
          </List>
        """
        let path = "/schema.beetle", views = try BeetleViews(path: "/a.beetle", files: ["/a.beetle": code, path: schema])
        let result = compileCollectionSchema(schema), context = BeetleContext(me: "tr_ann")
        let logical = try schemaLogicalFromRows(result, layout: schemaLayout(result, store: .files), rows: [
            "Guide": [("g1", "tr_ann"), ("g2", "tr_bob")].map { ["id": .string($0.0), "name": .string($0.0), "owner": .string($0.1), "editors": .array([.string($0.1)])] },
        ], now: "2026-11-01T00:00:00.000Z")
        let before = [path: try schemaRowsFromLogical(result, layout: schemaLayout(result, store: .database), tables: logical)]
        /// Each line that can move, with the action that moves it and what it says.
        func lines(_ rows: [String: SchemaRowsByTable]) throws -> [(name: String, arguments: [String: JSONValue], text: String)] {
            func found(_ node: BeetleNode) -> [(name: String, arguments: [String: JSONValue], text: String)] {
                guard case .element(_, let props, let children, _) = node else { return [] }
                guard case .object(let move)? = props["move"], case .object(let arguments)? = move["args"] else { return children.flatMap(found) }
                return [(move["action"]?.stringValue ?? "", arguments, node.text)]
            }
            return try views.draw("", input: [:], rows: rows, context: context).flatMap(found)
        }
        let first = try lines(before)
        // The last Row's condition can't be made so.
        #expect(first.map(\.name) == ["move:8:7", "move:8:7", "move:13:7", "move:13:7"])
        let bob = JSONValue.object(["row": .string("Person"), "key": .string("tr_bob")])
        for index in [0, 2] {
            let name = first[index].name
            var arguments = first[index].arguments
            arguments["_"] = bob
            let moved = try #require(views.rows(before, after: name, from: "/a.beetle", arguments: arguments, context: context))
            #expect(moved.isChanged)
            let texts = try lines(moved.rows).filter { $0.name == name }.map(\.text)
            #expect(texts == ["g1", "g2"])
            // Rows that have the move already aren't changed by it.
            #expect(views.rows(moved.rows, after: name, from: "/a.beetle", arguments: arguments, context: context)?.isChanged == false)
        }
    }

    @Test("A fact about state sets it, and a control on it shows it")
    func stateFacts() throws {
        let key = BeetleStateKey(instance: "", name: "q", isKept: false)
        let button = try drawn("<Button do={q = ^q + \"b\"}>x</Button>", bindsState: true)
        #expect(button.props["action"] == .object(["set": .string("q"), "value": .string("ab"), "in": key.json]))
        let field = try drawn("<TextField do={q = _} />", bindsState: true)
        #expect(field.props == ["value": .string("a"), "state": key.json])
    }

    @Test("A control shows what its mutation's one line sets to the new value")
    func shownThrough() throws {
        func value(_ body: String, _ lines: String) throws -> JSONValue? {
            try drawn(body, mutations: "mutation change(g: Guide, to: Text, who: Person?):\n\(lines)\n").props["value"]
        }
        #expect(try value("<Text do={change(g, _)} />", "  g.name = to") == .string("One"))
        #expect(try value("<Text do={change(g, to: trim(_))} />", "  // Names it.\n  g.name = to  // now") == .string("One"))
        #expect(try value("<Toggle do={change(g, _, who: me)}>x</Toggle>", "  who in g.editors = to") == .bool(true))
        #expect(try value("<Toggle do={change(g, _)}>x</Toggle>", "  who in g.editors = to") == .bool(false))
        #expect(try value("<Toggle do={change(g, _)}>x</Toggle>", "  Guide(name: \"One\") = to") == .bool(true))
        // Not from a block, from two lines, or from a line that sets something else.
        #expect(try value("<Text do={change(g, _)} />", "  if g.open:\n    g.name = to") == nil)
        #expect(try value("<Text do={change(g, _)} />", "  g.name = to\n  g.about = to") == nil)
        #expect(try value("<Text do={change(g, _)} />", "  g.name = to + \"!\"") == nil)
        // Its own value wins.
        #expect(try value("<Text value={g.id} do={change(g, _)} />", "  g.name = to") == .string("g1"))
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

    @Test("A row's address by key survives a link, whatever the key holds")
    func rowAddresses() throws {
        let result = compileCollectionSchema("main table Game:\n  name: Text as title and path\n\ntable List:\n  name: Text\n\ntable Slot(day, hour):\n  day: Text\n  hour: Int\n")
        #expect(result.diagnostics.isEmpty)
        let at = JSONValue.string("2026-11-01T00:00:00.000Z")
        func row(_ id: String, _ name: String) -> SchemaRow { ["id": .string(id), "name": .string(name), "created": at, "modified": at] }
        let rows = WorkspaceCollectionRows(schema: result, rows: [
            "Game": [row("a/b c,(d)", "Star Map"), row("g2", "List of things")], "List": [row("L1", "Favorites")],
            "Slot": [["day": .string("Mon"), "hour": .number(9), "created": at, "modified": at]],
        ])
        let game = try #require(rows.row(at: ["Star Map"], in: "/games"))
        #expect(game.path == "/games/@(id:a%2Fb%20c%2C%28d%29)" && game.title == "Star Map" && game.table == "Game")
        for link in ["games/@(id:a%2Fb%20c%2C%28d%29)", buildOverstoryLocator(tree: "tr_x", path: game.path)!] {
            let target = try #require(resolveNodeTarget(sourceDirectory: "/", href: link))
            #expect(target.path == game.path && target.stableKey == nil)
            #expect(rows.row(at: [String(target.path.dropFirst("/games/".count))], in: "/games") == game)
        }
        #expect(WorkspaceReference(tree: "tr_x", path: game.path).encodedPath == game.path)
        let list = try #require(rows.row(at: ["List", "L1"], in: "/"))
        #expect(list.path == "/List/@(id:L1)" && list.title == "Favorites" && list.key == #"[["id","L1"]]"#)
        #expect(rows.row(at: ["Slot", "@(day:Mon,hour=9)"], in: "/games")?.path == "/games/Slot/@(day:Mon,hour=9)")
        #expect(rows.row(at: ["List"], in: "/games") == nil && rows.holdsTable("List") && !rows.holdsTable("Game"))
    }

    @Test("Everyone has a page in a collection, with the fields its schema gives them")
    func personAddresses() throws {
        let result = compileCollectionSchema("main table Team:\n  name: Text as title and path\n\ntable Person:\n  ...\n  nickname: Text?\n")
        #expect(result.diagnostics.isEmpty)
        let at = JSONValue.string("2026-11-01T00:00:00.000Z"), ali = "tr_aaaaaaaaaaaaaaaaaaaaaaaaaa", bob = "tr_bbbbbbbbbbbbbbbbbbbbbbbbbb"
        let rows = WorkspaceCollectionRows(schema: result, rows: ["People": [["id": .string(ali), "nickname": .string("Ali"), "created": at, "modified": at]]])
        for name in [ali, "@(id:\(ali))"] {
            let page = try #require(rows.row(at: ["Person", name], in: "/teams"))
            #expect(page.table == "Person" && page.person == ali && page.path == "/teams/Person/@(id:\(ali))" && page.fields == ["nickname": .string("Ali")])
        }
        #expect(rows.row(at: ["Person", bob], in: "/teams")?.fields == [:])
        #expect(rows.row(at: ["Person", "@(id:contact%3Ap1)"], in: "/")?.person == "contact:p1")
        // A handle is for Story to look up, and a key of anything else names nobody.
        for name in ["bob", "@(name:bob)", "@(id:bob)"] { #expect(rows.row(at: ["Person", name], in: "/teams") == nil, "\(name)") }
        #expect(rows.row(at: ["Person"], in: "/teams") == nil && rows.row(at: ["People", ali], in: "/teams")?.person == nil)
    }

    @Test("A control on a field the schema gives people shows it and offers its enum, before anyone has it")
    func personControls() throws {
        let path = "/teams/schema.beetle"
        let source = """
            main table Team:
              name: Text

            enum Role:
              Member
              Editor

            table Person:
              ...
              role: Role (inverse Role.people[]) = Member
              team: Team? (inverse Team.members[])

            view for p in Person:
              <Picker do={p.role = _} />
            """
        let views = try BeetleViews(path: path, files: [path: source])
        let drawn = try views.draw("for:Person", input: ["for": .string(#"[["id","tr_ali"]]"#)], rows: [:], context: BeetleContext(me: nil, people: [:]))
        let props = try #require(drawn.first?.elements.first?.props)
        guard case .array(let options)? = props["options"], case .object(let value)? = props["value"] else { throw CancellationError() }
        #expect(options.count == 2 && value["name"] == .string("Member"))
    }

    @Test("A row whose name can't be an address, or is taken, goes by its key")
    func rowNames() throws {
        let result = compileCollectionSchema("main table Game:\n  name: Text as title and path\n\ntable List:\n  name: Text as title and path\n")
        let at = JSONValue.string("2026-11-01T00:00:00.000Z")
        func row(_ id: String, _ name: String) -> SchemaRow { ["id": .string(id), "name": .string(name), "created": at, "modified": at] }
        let rows = WorkspaceCollectionRows(schema: result, rows: [
            "Game": [row("p3", "Go"), row("p1", "Go"), row("p2", "Aversion / Attraction"), row("p4", "List"), row("p5", "p2")], "List": [row("a/b", "x/y")],
        ])
        for (name, id) in ["Go": "p1", "p2": "p2", "p3": "p3", "p4": "p4", "p5": "p5"] {
            #expect(rows.row(at: [name], in: "/")?.key == "[[\"id\",\"\(id)\"]]")
            #expect(rows.row(at: ["@(id:\(id))"], in: "/")?.name == name)
        }
        #expect(rows.row(at: ["p2"], in: "/")?.title == "Aversion / Attraction")
        #expect(rows.row(at: ["List", "@(id:a%2Fb)"], in: "/")?.name.hasPrefix("~row-") == true)
    }

    @Test("A view for a table's rows has no name and draws an element")
    func rowViewProblems() throws {
        let table = "main table Game:\n  name: Text\n\n"
        for (view, problem) in ["view Page() for g in Game:\n  <Text/>\n": "has no name", "view for g in Game:\n  { a: 1 }\n": "draws an element, not data"] {
            #expect { try BeetleViews(path: "/schema.beetle", files: ["/schema.beetle": table + view]) } throws: { ($0 as? BeetleFailure)?.message.contains(problem) == true }
        }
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
