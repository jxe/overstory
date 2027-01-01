import Foundation
import ImageIO
import SwiftUI
import Testing
@testable import StoryKit

private func decode(_ json: String) throws -> [ViewTreeItem] {
    try JSONDecoder().decode([ViewTreeItem].self, from: Data(json.utf8))
}

private func element(_ json: String) throws -> ViewElement {
    guard case let .element(element)? = try decode("[\(json)]").first else { throw CocoaError(.coderInvalidValue) }
    return element
}

@Suite("View trees")
struct ViewTreeTests {
    @Test("A host's tree answer decodes, text and elements alike")
    func decodes() throws {
        let tree = try decode(#"[{"type":"Column","props":{"spacing":"small"},"children":["a ",{"type":"Text","props":{},"children":["b"],"key":"[\"g1\"]"}],"key":null}]"#)
        #expect(tree == [.element(ViewElement(type: "Column", props: ["spacing": .string("small")],
                                              children: [.text("a "), .element(ViewElement(type: "Text", children: [.text("b")], key: "[\"g1\"]"))]))])
        #expect(try element(#"{"type":"Row","props":{},"children":["a",{"type":"Text","props":{},"children":["b"],"key":null}],"key":null}"#).text == "ab")
    }

    @Test("An action's input is keys and names, and a form's own arguments win")
    func actions() throws {
        let button = try element(##"{"type":"Button","props":{"action":{"action":"setVisibility","from":"/m.beetle","version":"sha256:1","args":{"g":{"row":"Guide","key":"g1"},"visibility":{"enum":"Visibility","name":"Public","color":"#fff"},"n":3}}},"children":[],"key":null}"##)
        let action = try #require(ViewAction(button.props["action"]))
        #expect(action == ViewAction(name: "setVisibility", from: "/m.beetle", version: "sha256:1", input: ["g": .string("g1"), "visibility": .string("Public"), "n": .number(3)]))
        #expect(action.giving(["n": .number(4), "name": .string("x")]).input["n"] == .number(3))
        #expect(action.giving(["name": .string("x")]).input["name"] == .string("x"))
        #expect(action.giving([:]) == action)
        // State changes aren't the host's to run.
        #expect(ViewAction(.object(["set": .string("q"), "value": .string("")])) == nil)
    }

    @Test("A link's query names a view and gives its input")
    func viewAddress() {
        #expect(ViewAddress(query: nil) == ViewAddress(query: ""))
        let address = ViewAddress(query: "view=ByOwner&who=a%26b+c&tag=x&tag=y&open")
        #expect(address.name == "ByOwner")
        #expect(address.input == ["who": ["a&b c"], "tag": ["x", "y"], "open": [""]])
    }

    @Test("Each query to a .beetle file is a place of its own")
    func viewLocation() async throws {
        let provider = InMemoryWorkspaceProvider.sample()
        let file = try #require(try await provider.children(of: WorkspaceReference(tree: "tr_sample", path: "/")).first)
        var asked = file.reference
        asked.query = "id=a"
        let node = try await provider.resolve(.reference(asked))
        #expect(node.reference.query == "id=a")
        #expect(node.location == .reference(node.reference))
        #expect(node.id == file.id)
    }

    @Test("A page's blocks are numbered as the host numbers them")
    func pageBlocks() {
        #expect(PageViewBlocks.names(in: [
            "import lib.beetle\n\n<Column>\n  <Text>a</Text>\n</Column>",
            "view Late():\n  <Text>b</Text>\n\nview For(id: Text):\n  <Text/>\n\nview Data():\n  // rows\n  { a: 1 }\n\nview Inline(): { a: 1 }",
            "view():\n  <Text>c</Text>\n\nmutation add():\n  let x = 1",
            "// nothing",
            "<Text>\n  d\n</Text>",
        ]) == [["#1"], ["Late"], ["#2"], [], ["#3"]])
    }

    @Test("A view's Markdown reads as text with its marks")
    func markdown() {
        #expect(String(ViewMarkdown.text("# Title\n- [x] **done**\n  * [a](b)\n\nend").characters) == "Title\n☑ done\n  • a\n\nend")
    }

    @Test("Values read as text, people, counts and dates")
    func values() throws {
        #expect(ViewValue.text(.number(3)) == "3")
        #expect(ViewValue.text(.number(1.5)) == "1.5")
        #expect(ViewValue.text(.object(["enum": .string("V"), "name": .string("Public")])) == "Public")
        let person = JSONValue.object(["row": .string("Person"), "key": .string("tr_a")])
        #expect(ViewValue.text(person) { $0 == "tr_a" ? "Ann" : nil } == "Ann")
        #expect(ViewValue.people(.array([person, .null])) == ["tr_a"])
        // A row an element draws comes with its name, and is still its key as input.
        let named = JSONValue.object(["row": .string("Tag"), "key": .string("t1"), "name": .string("warm"), "color": .string("#f00")])
        #expect(ViewValue.text(named) == "warm")
        #expect(ViewValue.input(named) == .string("t1"))
        #expect(ViewValue.count(.array([person, person])) == 2)
        #expect(ViewValue.count(.number(7)) == 7)
        #expect(ViewValue.count(nil) == 0)
        let utc = try #require(TimeZone(identifier: "UTC"))
        let day = try #require(ViewValue.date(.string("2026-11-11"), in: utc))
        #expect(day.isDay && day.date == Date(timeIntervalSince1970: 1_794_355_200))
        #expect(ViewValue.date(.string("2026-02-31")) == nil)
        #expect(ViewValue.date(.string("2026-11-11T00:00:00.500Z"))?.date == Date(timeIntervalSince1970: 1_794_355_200.5))
        #expect(ViewValue.date(.string("2026-11-11T00:00:00Z"))?.isDay == false)
    }

    @Test("Layout attributes say where a child sits by its container")
    func layoutFacts() {
        let child = ViewElement(type: "Text", props: ["right": .bool(true), "bottom": .bool(true), "grow": .bool(true), "padding": .string("large"),
                                                       "maxWidth": .string("40em"), "minWidth": .string("10px"), "style": .string("fancy")])
        let inColumn = ViewLayoutFacts(child, inRow: false), inRow = ViewLayoutFacts(child, inRow: true)
        #expect(inColumn.placement == .end && inRow.placement == .end)
        #expect(inRow.grow == 1 && inRow.padding == .large && inRow.maxWidth == 40 && inRow.minWidth == nil && inRow.role == nil)
        #expect(ViewLayoutFacts(ViewElement(type: "Text", props: ["right": .bool(true)]), inRow: true).placement == .center)
        #expect(ViewLayoutFacts(ViewElement(type: "Text"), inRow: false).placement == .start)
        #expect(ViewLayoutFacts(ViewElement(type: "Text", props: ["grow": .number(2.5)]), inRow: true).grow == 2.5)
    }

    @Test("Rows are a native list only when every cell is a native kind")
    func rows() throws {
        func rows(_ cell: String) throws -> ViewRows {
            ViewRows(try element(##"{"type":"Rows","props":{},"children":[{"type":"#group","props":{"value":{"enum":"V","name":"Public"}},"children":[{"type":"#row","props":{},"children":[{"type":"Text","props":{},"children":["a"],"key":null},"## + cell + ##"],"key":"[1]"}],"key":"enum:Public"}],"key":null}"##))
        }
        let native = try rows(#"{"type":"Count","props":{"of":[]},"children":[],"key":null}"#)
        #expect(native.isNative && native.groups.count == 1 && native.groups[0].lines.count == 1)
        #expect(native.groups[0].value.map { ViewValue.text($0) } == "Public")
        #expect(try !rows(#"{"type":"Button","props":{},"children":["Go"],"key":null}"#).isNative)
        #expect(try !rows(#""loose text""#).isNative)
        #expect(ViewRows(ViewElement(type: "Rows")).groups == [ViewRows.Group(value: nil, lines: [])])
    }

    @Test("A row wraps what doesn't fit and shares what is left")
    func flow() {
        let wrapped = FlowLines(widths: [60, 60, 60], grow: [0, 0, 0], spacing: 10, available: 140)
        #expect(wrapped.lines.map(\.items) == [0..<2, 2..<3])
        let shared = FlowLines(widths: [20, 20], grow: [1, 3], spacing: 10, available: 130)
        #expect(shared.lines.map(\.widths) == [[40, 80]])
        #expect(FlowLines(widths: [500], grow: [0], spacing: 10, available: 100).lines.map(\.widths) == [[100]])
        #expect(FlowLines(widths: [20, 20], grow: [1, 0], spacing: 10, available: .infinity).lines.map(\.widths) == [[20, 20]])
        #expect(FlowLines(widths: [], grow: [], spacing: 10, available: 100).lines.isEmpty)
    }

    @Test("Beetle source keeps its text and colors comments, tags and keywords")
    func source() throws {
        let text = "// Notes\nview(id):\n  <Text for={g in Guide} where={g.key < 3}>\"{g.name}\\\" http://x\"</Text>\n  key: Text\n\"open"
        #expect(String(BeetleSource.highlighted(text).characters) == text)
        let found = BeetleSource.tokens(text).map { (String(text[$0.range]), $0.kind) }
        #expect(found.contains { $0 == ("// Notes", .comment) })
        #expect(found.filter { $0 == ("Text", .element) }.count == 2)
        #expect(found.contains { $0 == ("view", .keyword) })
        #expect(found.contains { $0 == ("Guide", .type) })
        #expect(found.contains { $0 == ("3", .number) })
        #expect(!found.contains { $0.0 == "key" })
        #expect(found.contains { $0 == ("\"open", .string) })
    }
}

@MainActor
@Suite("View actions and forms")
struct ViewActionTests {
    private final class Calls {
        var actions: [ViewAction] = []
        var links: [String] = []
        var failure: (any Error)?
    }

    private func host(_ calls: Calls) -> ViewTreeHost {
        ViewTreeHost(
            run: { action in
                calls.actions.append(action)
                if let failure = calls.failure { throw failure }
            },
            open: { calls.links.append($0) },
            markdown: { source, lines in AnyView(Text(source).lineLimit(lines)) },
            image: { _, _ in AnyView(RoundedRectangle(cornerRadius: 6).fill(.quaternary).frame(width: 80, height: 50)) },
            portrait: { _ in AnyView(Circle().fill(.green).frame(width: 22, height: 22)) },
            personName: { $0 == "tr_ann" ? "Ann" : nil })
    }

    private let form = #"{"type":"Form","props":{"action":{"action":"addPractice","from":"/m.beetle","args":{"g":{"row":"Guide","key":"g1"}}},"then":"List"},"children":[{"type":"Row","props":{},"children":[{"type":"TextField","props":{"name":"name","placeholder":"Practice name","grow":true},"children":[],"key":null},{"type":"Toggle","props":{"name":"shared","initial":true},"children":["Shared"],"key":null},{"type":"Button","props":{},"children":["Add"],"key":null}],"key":null}],"key":null}"#

    @Test("A form sends its controls' values, follows `then`, and clears")
    func submits() async throws {
        let calls = Calls(), model = ViewFormModel()
        model.update(try element(form), host: host(calls))
        #expect(model.input == ["shared": .bool(true)])
        model.values["name"] = .string("Stretching")
        await model.submit()
        #expect(calls.actions == [ViewAction(name: "addPractice", from: "/m.beetle", input: ["g": .string("g1"), "name": .string("Stretching"), "shared": .bool(true)])])
        #expect(calls.links == ["List"])
        #expect(model.values.isEmpty)
    }

    @Test("A refused form keeps what was typed and says which field is wrong")
    func refused() async throws {
        let calls = Calls(), model = ViewFormModel()
        calls.failure = ViewActionError(code: "invalid", message: "Wrong", fields: ["name": "Too short"])
        model.update(try element(form), host: host(calls))
        model.values["name"] = .string("S")
        await model.submit()
        #expect(model.values["name"] == .string("S"))
        #expect(model.run.error?.fields == ["name": "Too short"])
        #expect(calls.links.isEmpty && !model.run.isRunning)
        #expect(model.errorText == nil)
        calls.failure = ViewActionError(code: "invalid", message: "Wrong", fields: ["name": "Too short", "g": "Not a guide"])
        await model.submit()
        #expect(model.errorText == "g: Not a guide")
        calls.failure = ViewActionError(code: "forbidden", message: "You can't add here")
        await model.submit()
        #expect(model.errorText == "You can't add here")
    }

    /// Set STORY_VIEW_IMAGE to a path to look at the drawing.
    @Test("The element types draw")
    func draws() throws {
        let tree = try decode("""
        [{"type":"Column","props":{"padding":"large","spacing":"large"},"key":null,"children":[
          {"type":"Row","props":{"stretch":true},"key":null,"children":[
            {"type":"Text","props":{"style":"heading"},"children":["Practices"],"key":null},
            {"type":"Column","props":{"grow":true},"children":[],"key":null},
            {"type":"Button","props":{"action":{"action":"like","from":null,"args":{}}},"children":["👍 3"],"key":null}]},
          {"type":"Row","props":{},"key":null,"children":[
            {"type":"Text","props":{"style":"secondary"},"children":["a list by"],"key":null},
            {"type":"Image","props":{"person":{"row":"Person","key":"tr_ann"}},"children":[],"key":null},
            {"type":"Link","props":{"to":"Profile?id=tr_ann"},"children":["Ann"],"key":null}]},
          {"type":"Column","props":{"style":"card","maxWidth":"20em"},"key":null,"children":[
            {"type":"Text","props":{"style":"heading"},"children":["Stretching"],"key":null},
            {"type":"Markdown","props":{"source":"Ten minutes each morning, before anything else gets a chance to start."},"children":[],"key":null},
            {"type":"Row","props":{"spacing":"small"},"key":null,"children":[
              {"type":"Text","props":{"style":"tag"},"children":["body"],"key":"1"},
              {"type":"Text","props":{"style":"tag"},"children":["daily"],"key":"2"}]},
            {"type":"Text","props":{"right":true},"children":["right"],"key":null}]},
          \(form),
          {"type":"Rows","props":{},"key":null,"children":[
            {"type":"#group","props":{"value":{"row":"Person","key":"tr_ann"}},"key":"p","children":[
              {"type":"#row","props":{},"key":"a","children":[
                {"type":"Bullet","props":{"value":{"enum":"V","name":"Public","color":"#2e9e6b"}},"children":[],"key":null},
                {"type":"Text","props":{},"children":["Morning"],"key":null},
                {"type":"Count","props":{"of":12},"children":[],"key":null},
                {"type":"Date","props":{"value":"2026-11-11"},"children":[],"key":null}]},
              {"type":"#row","props":{},"key":"b","children":[
                {"type":"Bullet","props":{"value":{"enum":"V","name":"Private","color":"#9aa0aa"}},"children":[],"key":null},
                {"type":"Text","props":{},"children":["Evening"],"key":null},
                {"type":"Count","props":{"of":4},"children":[],"key":null},
                {"type":"Date","props":{"value":"2026-11-12"},"children":[],"key":null}]}]}]},
          {"type":"Row","props":{"stretch":true},"key":null,"children":[
            {"type":"Column","props":{"grow":1,"style":"card","stretch":true},"key":null,"children":[{"type":"Text","props":{},"children":["one share"],"key":null}]},
            {"type":"Column","props":{"grow":2,"style":"card","stretch":true},"key":null,"children":[{"type":"Text","props":{},"children":["two shares"],"key":null},{"type":"Text","props":{"center":true},"children":["centered"],"key":null}]}]}
        ]}]
        """)
        let renderer = ImageRenderer(content: ViewTreeView(tree: tree, host: host(Calls())).frame(width: 560).background(.white).environment(\.colorScheme, .light))
        let image = try #require(renderer.cgImage)
        #expect(image.width == 560 && image.height > 300)
        if let path = ProcessInfo.processInfo.environment["STORY_VIEW_IMAGE"] {
            let destination = try #require(CGImageDestinationCreateWithURL(URL(filePath: path) as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            #expect(CGImageDestinationFinalize(destination))
        }
    }
}
