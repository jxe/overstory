import Foundation
import ImageIO
import OverstoryWorkspace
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
    private func menu(_ children: String, label: String = "More") throws -> ViewElement {
        try element(#"{"type":"Menu","props":{"label":"\#(label)"},"children":[\#(children)],"key":null}"#)
    }

    @Test("A menu of buttons and links is native, and one with anything else opens a panel")
    func menus() throws {
        let button = #"{"type":"Button","props":{},"children":["Delete"],"key":null}"#, link = #"{"type":"Link","props":{"to":"A"},"children":["Open"],"key":null}"#
        let toggle = #"{"type":"Toggle","props":{"value":true},"children":["On"],"key":null}"#
        func inside(_ type: String, _ children: String) -> String { #"{"type":"\#(type)","props":{},"children":[\#(children)],"key":null}"# }
        #expect(try menu("\(button),\(link)").menuItems?.map(\.text) == ["Delete", "Open"])
        #expect(try menu("\(inside("Column", inside("Row", button) + "," + link))").menuItems?.map(\.text) == ["Delete", "Open"])
        #expect(try menu("").menuItems == [])
        #expect(try menu("\(button),\(toggle)").menuItems == nil)
        #expect(try menu(inside("Column", toggle)).menuItems == nil)
        #expect(try menu(inside("Form", button)).menuItems == nil)
        #expect(try menu(#""Some text",\#(button)"#).menuItems == nil)
        #expect(try menu("", label: "…").menuName == "More")
        #expect(try menu("", label: "Add to list").menuName == "Add to list")
        #expect(try menu("", label: " ... ").isMoreMenu)
        #expect(try !menu("", label: "More…").isMoreMenu)
        // What a menu hides doesn't name the page, and a list with one is still the client's own list.
        let heading = #"{"type":"Text","props":{"style":"heading"},"children":["Hidden"],"key":null}"#
        #expect([ViewTreeItem.element(try menu(heading))].heading == nil)
        #expect(try ViewRows(element(inside("Rows", inside("#row", inside("Menu", button))))).isNative)
    }

    @Test("A page's title is its first heading that isn't a card's or a menu's")
    func pageTitle() throws {
        func text(_ words: String, _ props: String = #""style":"heading""#) -> String { #"{"type":"Text","props":{\#(props)},"children":["\#(words)"],"key":null}"# }
        func inside(_ type: String, _ props: String = "", _ children: String...) -> String {
            #"{"type":"\#(type)","props":{\#(props)},"children":[\#(children.joined(separator: ","))],"key":null}"#
        }
        func titles(_ items: String...) throws -> [String] {
            func marked(_ items: [ViewTreeItem]) -> [String] {
                items.flatMap { item -> [String] in
                    guard case let .element(element) = item else { return [] }
                    return (element.isPageTitle ? [element.text] : []) + marked(element.children)
                }
            }
            return marked(try decode("[\(items.joined(separator: ","))]").titled)
        }
        #expect(try titles(text("Plain", ""), text("Game"), text("Lists")) == ["Game"])
        // Two with the same words are still one title.
        #expect(try titles(text("Game"), text("Game")) == ["Game"])
        #expect(try titles(inside("Column", "", inside("Row", "", inside("Image"), text("Person"))), text("Lists")) == ["Person"])
        #expect(try titles(inside("Column", #""style":"card""#, text("Card")), inside("Menu", "", text("Hidden")), text("Page")) == ["Page"])
        #expect(try titles(inside("Column", #""style":"card""#, text("Card"))) == [])
        #expect(try titles(inside("Card", "", text("Card")), inside("Section", "", text("Page"))) == ["Page"])
        #expect(try titles(text(""), text("Later")) == [""])
    }

    @Test("What a reader chose shows until the view has it")
    @MainActor func pendingValue() async throws {
        let old = JSONValue.string("Draft"), new = JSONValue.string("Tested"), other = JSONValue.string("Polished")
        func host(_ run: @escaping @MainActor @Sendable () async throws -> Void) -> ViewTreeHost {
            ViewTreeHost(run: { _ in try await run() }, open: { _ in }, markdown: { _, _ in AnyView(EmptyView()) }, image: { _, _ in AnyView(EmptyView()) },
                         portrait: { _ in AnyView(EmptyView()) }, personName: { _ in nil }, state: nil)
        }
        let action = ViewAction(name: "set", from: nil, input: [:])
        func give(_ pending: ViewPendingValue, _ value: JSONValue, _ run: @escaping @MainActor @Sendable () async throws -> Void = {}) async {
            await pending.give(value) { await $0.start(action, then: nil, host: host(run)) }
        }

        // The call answers first, and the view follows.
        let pending = ViewPendingValue()
        await give(pending, new) {
            #expect(pending.value == new)
            // An older drawing changes nothing while it runs.
            pending.drawn(old)
            #expect(pending.value == new)
        }
        #expect(pending.value == new && !pending.run.isRunning)
        pending.drawn(new)
        #expect(pending.value == nil)

        // The last of what is chosen meanwhile shows at once, and goes next.
        @MainActor final class Ran { var values: [JSONValue] = [] }
        let ran = Ran()
        await give(pending, new) {
            ran.values.append(new)
            await give(pending, old) { ran.values.append(old) }
            await give(pending, other) { ran.values.append(other) }
            #expect(pending.value == other)
            pending.drawn(new)
            #expect(pending.value == other)
        }
        #expect(ran.values == [new, other] && pending.value == other)
        pending.drawn(other)
        #expect(pending.value == nil)
        // None of it goes after a refusal.
        await give(pending, new) {
            await give(pending, other) { ran.values.append(other) }
            throw ViewActionError(code: "conflict", message: "No")
        }
        #expect(ran.values.count == 2 && pending.value == nil)

        // The view is first.
        await give(pending, new) { pending.drawn(new) }
        #expect(pending.value == nil)

        // Someone else's change comes after.
        await give(pending, new)
        pending.drawn(other)
        #expect(pending.value == nil)

        await give(pending, new) { throw ViewActionError(code: "conflict", message: "No") }
        #expect(pending.value == nil && pending.run.error?.message == "No")

        // A mutation that stores nothing is waited for only so long.
        let brief = ViewPendingValue(patience: .milliseconds(20))
        await give(brief, new)
        #expect(brief.value == new)
        for _ in 0..<200 where brief.value != nil { try await Task.sleep(for: .milliseconds(10)) }
        #expect(brief.value == nil)
    }

    @Test("An icon is the SF Symbol it names, and nothing when there is none")
    func icons() throws {
        func symbol(_ props: String) throws -> String? { try element(#"{"type":"Button","props":{\#(props)},"children":["Delete"],"key":null}"#).symbol }
        #expect(try symbol(#""icon":"trash""#) == "trash")
        #expect(try symbol(#""icon":"no.such.icon""#) == nil)
        #expect(try symbol(#""icon":"""#) == nil)
        #expect(try symbol("") == nil)
        func spoken(_ icon: String) throws -> String { try element(#"{"type":"Toggle","props":{"icon":"\#(icon)"},"children":["12"],"key":null}"#).spokenWithSymbol }
        #expect(try spoken("hand.thumbsup").hasSuffix(", 12"))
        #expect(try spoken("no.such.icon") == "12")
    }

    @Test("A menu with an icon is quiet, and a picker with no words reads as its value")
    func quietControls() throws {
        func menu(_ props: String) throws -> Bool { try element(#"{"type":"Menu","props":{\#(props)},"children":[],"key":null}"#).isQuietMenu }
        #expect(try menu(#""label":"Add to list","icon":"text.badge.plus""#))
        // A count is spoken after its symbol, and titles no panel.
        let count = try element(#"{"type":"Menu","props":{"label":"2","icon":"bookmark","on":true},"children":["Lists"],"key":null}"#)
        #expect(count.spokenWithSymbol.hasSuffix(", 2") && count.panelTitle == nil)
        let number = try element(#"{"type":"Menu","props":{"label":2,"icon":"bookmark","on":true},"children":["Lists"],"key":null}"#)
        #expect(number.isQuietMenu && number.menuName == "2" && number.spokenWithSymbol == count.spokenWithSymbol)
        #expect(try element(#"{"type":"Menu","props":{"label":"Add to list"},"children":[],"key":null}"#).panelTitle == "Add to list")
        // The words stay quiet on a system without the symbol.
        #expect(try menu(#""label":"Add to list","icon":"no.such.icon""#))
        #expect(try !menu(#""label":"Add to list""#))
        #expect(try !menu(#""label":"…","icon":"gear""#))
        func picker(_ children: String) throws -> Bool { try element(#"{"type":"Picker","props":{},"children":[\#(children)],"key":null}"#).readsAsValue }
        #expect(try picker(""))
        #expect(try picker(#"" ""#))
        #expect(try !picker(#""Status""#))
        #expect(try !picker(#"{"type":"Bullet","props":{},"children":[],"key":null}"#))
        #expect(ViewValue.color(.object(["enum": .string("Status"), "name": .string("Draft"), "color": .string("#9aa0aa")])) == "#9aa0aa")
        #expect(ViewValue.color(.object(["enum": .string("Status"), "name": .string("Draft"), "color": .null])) == nil)
        #expect(ViewValue.color(.string("#9aa0aa")) == nil)
    }

    @Test("Words that are only a number are a count")
    func counts() throws {
        func toggle(_ words: String) throws -> ViewElement { try element(#"{"type":"Toggle","props":{"icon":"hand.thumbsup"},"children":[\#(words)],"key":null}"#) }
        func menu(_ label: String) throws -> Int? { try element(#"{"type":"Menu","props":{"label":\#(label),"icon":"bookmark"},"children":["Lists"],"key":null}"#).count }
        #expect(try toggle(#""12""#).count == 12)
        #expect(try toggle(#"" 3 ""#).count == 3)
        #expect(try toggle(#""12 likes""#).count == nil)
        #expect(try toggle("").count == nil)
        // A zero isn't drawn, and is still spoken.
        #expect(try toggle(#""0""#).count == 0)
        #expect(try toggle(#""0""#).spokenWithSymbol.hasSuffix(", 0"))
        #expect(try menu("2") == 2)
        #expect(try menu(#""2""#) == 2)
        #expect(try menu(#""Add to list""#) == nil)
        #expect(try menu(#""Add 2""#) == nil)
        #expect(try menu("2.5") == nil)
    }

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
        // State changes aren't the host's to run, and one it drew doesn't say whose state it is.
        let set: [String: JSONValue] = ["set": .string("q"), "value": .string("")]
        #expect(ViewAction(.object(set)) == nil)
        #expect(ViewStateChange(.object(set)) == nil)
        let owned = set.merging(["in": .object(["instance": .string(""), "name": .string("q"), "kept": .bool(false)])]) { $1 }
        #expect(ViewStateChange(.object(owned))?.key == BeetleStateKey(instance: "", name: "q", isKept: false))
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

    @Test("A schema's own view is found beside its named ones")
    func unnamedView() {
        #expect(PageViewBlocks.hasUnnamedView("main table Game:\n  name: Text\n\nview():\n  <Text>a</Text>\n"))
        #expect(PageViewBlocks.hasUnnamedView("main table Game:\n  name: Text\n\nview:\n  <Text>a</Text>\n"))
        #expect(!PageViewBlocks.hasUnnamedView("main table Game:\n  name: Text\n\nview ByName:\n  <Text>view:</Text>\n"))
        #expect(!PageViewBlocks.hasUnnamedView("main table Game:\n  name: Text\n\nview ByName():\n  <Text>view(</Text>\n"))
        #expect(!PageViewBlocks.hasUnnamedView("main table Game:\n  name: Text\n\nview(tab) for g in Game:\n  <Text>a</Text>\n"))
    }

    @Test("A page's blocks are numbered as the host numbers them")
    func pageBlocks() {
        #expect(PageViewBlocks.names(in: [
            "import lib.beetle\n\n<Column>\n  <Text>a</Text>\n</Column>",
            "view Late():\n  <Text>b</Text>\n\nview For(id: Text):\n  <Text/>\n\nview Data():\n  // rows\n  { a: 1 }\n\nview Inline(): { a: 1 }",
            "view:\n  <Text>c</Text>\n\nview Short:\n  <Text/>\n\nmutation add():\n  let x = 1",
            "// nothing",
            "<Text>\n  d\n</Text>",
            // Elements with nothing but comments between them are one view.
            "<Text>\n  e\n</Text>\n\n// more\n<List>\n  <Row/>\n</List>\n\nview Last:\n  <Text/>\n\n<Text/>",
        ]) == [["#1"], ["Late"], ["#2", "Short"], [], ["#3"], ["#4", "Last", "#5"]])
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
        #expect(try rows(#"{"type":"Link","props":{"to":"@(id:G1)"},"children":["Go"],"key":null}"#).isNative)
        #expect(try rows(#"{"type":"Markdown","props":{"source":"A *b*","lines":2},"children":[],"key":null}"#).isNative)
        #expect(native.isNative && native.groups.count == 1 && native.groups[0].lines.count == 1)
        #expect(native.groups[0].value.map { ViewValue.text($0) } == "Public")
        #expect(try !rows(#"{"type":"Button","props":{},"children":["Go"],"key":null}"#).isNative)
        #expect(try !rows(#""loose text""#).isNative)
        #expect(try rows(#"{"type":"Image","props":{"person":{"row":"Person","key":"tr_a"}},"children":[],"key":null}"#).isNative)
        #expect(try !rows(#"{"type":"Image","props":{"src":"a.png"},"children":[],"key":null}"#).isNative)
        #expect(ViewRows(ViewElement(type: "Rows")).groups == [ViewRows.Group(value: nil, lines: [])])
    }

    @Test("A List's Sections are its groups, and its other lines are together")
    func list() throws {
        let text = { (words: String, style: String) in #"{"type":"Text","props":{"style":"\#(style)"},"children":["\#(words)"],"key":null}"# }
        let row = { (cell: String) in #"{"type":"Row","props":{},"children":[\#(cell)],"key":null}"# }
        let list = { (inside: String) in ViewRows(try element(#"{"type":"List","props":{},"children":[\#(inside)],"key":null}"#)) }
        let section = #"{"type":"Section","props":{},"children":[\#(text("Ann", "heading")),\#(row(text("a", ""))),\#(row(text("b", "")))],"key":null}"#
        let rows = try list("\(row(text("first", ""))),\(section),\(row(text("last", "")))")
        #expect(rows.isNative && rows.groups.map(\.lines.count) == [1, 2, 1])
        #expect(rows.groups.map(\.isHeaded) == [false, true, false])
        #expect(rows.groups[1].heading.count == 1 && rows.groups.allSatisfy { $0.value == nil })
        #expect(try !list(row(#"{"type":"Button","props":{},"children":["Go"],"key":null}"#)).isNative)
        // What it draws when nothing matches.
        let none = try list(text("None", "secondary"))
        #expect(none.groups.count == 1 && none.groups[0].heading.count == 1 && none.groups[0].lines.isEmpty && !none.groups[0].isHeaded)
        #expect(ViewRows(ViewElement(type: "List")).groups.isEmpty)
    }

    @Test("A line moves only to the Sections that take it, and not to its own")
    func moves() throws {
        let section = { (key: String, action: String) in
            #"{"type":"Section","props":{"takes":{"\#(action)":{"row":"Person","key":"\#(key)"}}},"children":[{"type":"Row","props":{"move":{"action":"move:1:1","from":"/a.beetle","args":{"g":{"row":"Guide","key":"g1"}},"fills":"_"}},"children":[],"key":"a"}],"key":"\#(key)"}"#
        }
        let rows = ViewRows(try element(#"{"type":"List","props":{},"children":[\#(section("ann", "move:1:1")),\#(section("bob", "move:1:1")),\#(section("cat", "move:9:9"))],"key":null}"#))
        let line = rows.groups[0].lines[0]
        #expect(rows.move(line, from: 0, to: 1) == ViewAction(name: "move:1:1", from: "/a.beetle", input: ["g": .string("g1"), "_": .string("bob")]))
        #expect(rows.move(line, from: 0, to: 0) == nil && rows.move(line, from: 0, to: 2) == nil && rows.move(line, from: 0, to: 9) == nil)
    }

    @Test("A Card has its own width and place unless its attributes say otherwise")
    func cardFacts() {
        let plain = ViewLayoutFacts(ViewElement(type: "Card"), inRow: true)
        #expect(plain.role == .card && plain.placement == .start && plain.minWidth == 20 && plain.maxWidth == 20)
        let wide = ViewLayoutFacts(ViewElement(type: "Card", props: ["maxWidth": .string("30em"), "stretch": .bool(true)]), inRow: true)
        #expect(wide.placement == .stretch && wide.minWidth == nil && wide.maxWidth == 30)
        #expect(ViewLayoutFacts(ViewElement(type: "Card", props: ["center": .bool(true)]), inRow: true).placement == .center)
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
        // A comment that ends with a period doesn't make the next word a field.
        let second = "// A file.\nimport a.beetle"
        #expect(BeetleSource.tokens(second).contains { second[$0.range] == "import" && $0.kind == .keyword })
        // The line that makes a block add to a table is a word of the language, unlike dots elsewhere.
        let third = "table Person:\n  ...\n  name\n// more ...\n<Text>wait...</Text>"
        #expect(BeetleSource.tokens(third).filter { third[$0.range] == "..." }.map(\.kind) == [.keyword])
        // Words of a note are ordinary ones in a view's text.
        let fourth = "let all1 = all g in G sort by g.name\nview:\n  <Text>by all, each sort</Text>  | each g in all1"
        #expect(BeetleSource.tokens(fourth).filter { $0.kind == .keyword }.map { fourth[$0.range] } == ["let", "all", "in", "sort", "by", "view", "each", "in"])
        // Everything in a note is a token of its own kind, in the note's hue; what it is beside keeps its colors.
        let fifth = "view:\n  <A b={c.d} />  | each g in all1, sort by g.name\n                 |   where g.n > 2\n  <B />"
        let notes = BeetleSource.tokens(fifth).filter(\.isNote)
        #expect(notes.map { String(fifth[$0.range]) } == ["|", "each", "g", "in", "all1", ",", "sort", "by", "g", ".", "name", "|", "where", "g", ".", "n", ">", "2"])
        #expect(notes.filter { $0.kind == .field }.map { String(fifth[$0.range]) } == ["name", "n"])
        #expect(notes.filter(BeetleSource.isStrong).count == 5)
        #expect(BeetleSource.tokens(fifth).filter { !$0.isNote }.map { String(fifth[$0.range]) } == ["view", "A", "b", "B"])
        #expect(String(BeetleSource.highlighted(fifth).characters) == fifth)
    }

    @Test("Notes are found and line up by declaration, and a narrow screen shows their first words")
    func margin() {
        let source = """
        let a = all g in Game
        view(q: "a|b"):
          <Column>  // not | a note
            <Card title="a|b" />  | each g in a
                 |   where g.name = q
            <Text>None \\| here</Text> | else
          </Column>      |   limit 2
        mutation x():
          p in q | r
        <Text>b</Text> | if c
        <Text>d</Text>      | else
        """
        let text = source as NSString
        let margin = BeetleMargin(source)
        #expect(margin.columns.map(\.place) == [31, 16])
        #expect(margin.columns.map { $0.notes.map { $0.word.map(text.substring) } } == [["each", nil, "else", nil], ["if", "else"]])
        func shown(_ selection: Int) -> String {
            let hidden = BeetleMargin.hidden(margin.columns[0], selection: NSRange(location: selection, length: 0))
            return hidden.reversed().reduce(into: NSMutableString(string: text.substring(with: margin.columns[0].range))) { result, range in
                result.deleteCharacters(in: NSRange(location: range.location - margin.columns[0].range.location, length: range.length))
            } as String
        }
        #expect(shown(0) == "    <Card title=\"a|b\" />  each\n    <Text>None \\| here</Text> else\n  </Column>")
        #expect(shown(text.range(of: "where").location).contains("| each g in a\n         |   where g.name = q\n"))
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

    @Test("A refusal about the whole form stays until a value changes")
    func refusalStays() async throws {
        let calls = Calls(), model = ViewFormModel()
        calls.failure = ViewActionError(code: "invalid", message: "Give the list a name")
        model.update(try element(form), host: host(calls))
        model.values["name"] = .string("")
        await model.submit()
        // The text field gives the same text again when Return ends editing.
        model.values["name"] = .string("")
        #expect(model.errorText == "Give the list a name")
        model.values["name"] = .string("S")
        #expect(model.errorText == nil)
    }

    @Test("A menu's button runs its action and then its `then`, and an error stays to be shown")
    func menuButton() async throws {
        let calls = Calls(), run = ViewActionRun()
        let button = try element(#"{"type":"Button","props":{"action":{"action":"do:3:9","from":"/m.beetle","args":{"g":{"row":"Guide","key":"g1"}}},"then":"List"},"children":["Delete"],"key":null}"#)
        let press = ViewPress(button, ViewContext(host: host(calls)))
        #expect(press.isEnabled)
        await press.run(run)
        #expect(calls.actions == [ViewAction(name: "do:3:9", from: "/m.beetle", input: ["g": .string("g1")])])
        #expect(calls.links == ["List"])
        calls.failure = ViewActionError(code: "forbidden", message: "Not yours")
        await press.run(run)
        #expect(run.error?.message == "Not yours" && calls.links.count == 1)
        #expect(!ViewPress(ViewElement(type: "Button"), ViewContext(host: host(calls))).isEnabled)
    }

    @Test("A menu keeps what was typed in its form while it is closed, for that row and code change alike")
    func menuDrafts() throws {
        func form(_ key: String, version: String) throws -> ViewElement {
            try element(#"{"type":"Form","props":{"action":{"action":"createList","from":"/s.beetle","version":"\#(version)","args":{"game":{"row":"Game","key":"\#(key)"}}}},"children":[],"key":null}"#)
        }
        let drafts = ViewFormDrafts()
        drafts.form(try form("p1", version: "a")).values["name"] = .string("Tri")
        #expect(drafts.form(try form("p1", version: "b")).values == ["name": .string("Tri")])
        #expect(drafts.form(try form("p2", version: "a")).values.isEmpty)
    }

    #if os(macOS)
    @Test("A view drawn with a host made anew draws only what changed, and calls the newest host")
    func heldHost() throws {
        @MainActor final class Counted { var drawn: [String] = []; var opened: [String] = [] }
        let counted = Counted()
        func host(_ name: String) -> ViewTreeHost {
            ViewTreeHost(run: { _ in }, open: { counted.opened.append("\(name) \($0)") },
                         markdown: { source, _ in counted.drawn.append(source); return AnyView(Text(source)) },
                         image: { _, _ in AnyView(EmptyView()) }, portrait: { _ in AnyView(EmptyView()) }, personName: { _ in nil })
        }
        func tree(_ last: String) -> [ViewTreeItem] {
            ["A", "B", last].enumerated().map { .element(ViewElement(type: "Markdown", props: ["source": .string($1)], key: "\($0)")) }
        }
        let view = NSHostingView(rootView: ViewTreeView(tree: tree("C"), host: host("first")))
        view.frame = CGRect(x: 0, y: 0, width: 300, height: 300)
        view.layoutSubtreeIfNeeded()
        #expect(Set(counted.drawn) == ["A", "B", "C"])
        counted.drawn = []
        view.rootView = ViewTreeView(tree: tree("D"), host: host("second"))
        view.layoutSubtreeIfNeeded()
        #expect(Set(counted.drawn) == ["D"])
        let held = ViewHeldHost(), kept = held.host(as: host("first"))
        _ = held.host(as: host("second"))
        kept.open("link")
        #expect(counted.opened == ["second link"])
    }

    @Test("A minimum width holds where there is room, and shrinks to what is offered where there isn't")
    func minimumWidthShrinks() {
        func width(_ view: some View, in offered: CGFloat) -> CGFloat {
            NSHostingController(rootView: view).sizeThatFits(in: CGSize(width: offered, height: 1000)).width
        }
        // A card as the games' are, `minWidth` and `maxWidth` alike, and one with only a minimum.
        func card(_ maximum: CGFloat?) -> some View {
            ViewWidthBounds(minimum: 320, maximum: maximum) { Text("Card").frame(maxWidth: maximum == nil ? nil : .infinity, alignment: .leading) }
        }
        for maximum in [320, nil] as [CGFloat?] {
            #expect(width(card(maximum), in: 900) == 320)
            #expect(width(card(maximum), in: 200) == 200)
            // In a row, two sit side by side where they fit, and else one to a line, no wider than it.
            let row = ViewRowLayout(spacing: 8, fills: false) { card(maximum); card(maximum) }
            #expect(width(row, in: 900) == 648)
            #expect(width(row, in: 400) == 320)
            #expect(width(row, in: 200) == 200)
            let column = ViewColumnLayout(spacing: 8, fills: false) { card(maximum); Text("A") }
            #expect(width(column, in: 900) == 320)
            #expect(width(column, in: 200) == 200)
        }
    }

    @Test("A fixed width's content is measured at that width only")
    func fixedWidthMeasuresOnce() {
        final class Widths: @unchecked Sendable { var asked: Set<CGFloat?> = [] }
        struct Measured: Layout {
            let widths: Widths
            func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
                widths.asked.insert(proposal.width)
                return subviews[0].sizeThatFits(proposal)
            }
            func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
                subviews[0].place(at: bounds.origin, proposal: proposal)
            }
        }
        func asked(_ maximum: CGFloat?) -> Set<CGFloat?> {
            let widths = Widths()
            // A row first asks each card for the width it would like.
            let view = NSHostingView(rootView: ViewRowLayout(spacing: 8, fills: true) {
                ViewWidthBounds(minimum: 320, maximum: maximum) { Measured(widths: widths) { Text("Card") } }
            })
            view.frame = CGRect(x: 0, y: 0, width: 900, height: 300)
            view.layoutSubtreeIfNeeded()
            return widths.asked
        }
        #expect(asked(320) == [320])
        #expect(asked(500).contains(nil))
    }

    /// Set STORY_MENU_IMAGE to a path to look at the panel.
    @Test("A menu's panel is as tall as its content, up to a limit it scrolls past")
    func menuPanel() throws {
        func panel(_ count: Int) throws -> NSHostingView<some View> {
            let toggles = (0..<count).map { #"{"type":"Toggle","props":{"value":true,"action":{"action":"do:3:9","fills":"_","args":{}}},"children":["List \#($0)"],"key":"\#($0)"}"# }
            let menu = try element(#"{"type":"Menu","props":{"label":"Add"},"children":[\#((toggles + [form]).joined(separator: ","))],"key":null}"#)
            return NSHostingView(rootView: ViewMenuPanel(element: menu, context: ViewContext(host: host(Calls()))).background(.white).environment(\.colorScheme, .light))
        }
        let few = try panel(3), many = try panel(60)
        #expect(few.fittingSize.height > 80 && few.fittingSize.height < 250)
        #expect(many.fittingSize.height == 420)
        for (view, suffix) in [(few, "few"), (many, "many")] {
            guard let path = ProcessInfo.processInfo.environment["STORY_MENU_IMAGE"] else { return }
            view.frame = CGRect(origin: .zero, size: view.fittingSize)
            view.layoutSubtreeIfNeeded()
            let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            try bitmap.representation(using: .png, properties: [:])?.write(to: URL(filePath: "\(path)-\(suffix).png"))
        }
    }
    #endif

    /// Set STORY_VIEW_IMAGE to a path to look at the drawing.
    @Test("The element types draw")
    func draws() throws {
        let tree = try decode("""
        [{"type":"Column","props":{"padding":"large","spacing":"large"},"key":null,"children":[
          {"type":"Row","props":{"stretch":true},"key":null,"children":[
            {"type":"Text","props":{"style":"heading"},"children":["Practices"],"key":null},
            {"type":"Column","props":{"grow":true},"children":[],"key":null},
            {"type":"Button","props":{"action":{"action":"like","from":null,"args":{}}},"children":["👍 3"],"key":null},
            {"type":"Menu","props":{"label":"Add to list"},"children":[{"type":"Toggle","props":{"value":true},"children":["A"],"key":null}],"key":null},
            {"type":"Menu","props":{"label":"…"},"children":[{"type":"Button","props":{},"children":["Delete"],"key":null}],"key":null}]},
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
          {"type":"List","props":{},"key":null,"children":[
            {"type":"Section","props":{},"key":"Ann","children":[{"type":"Text","props":{"style":"heading"},"children":["Ann"],"key":null},{"type":"Row","props":{},"key":"Dawn","children":[{"type":"Bullet","props":{"value":{"enum":"V","name":"Public","color":"#2e9e6b"}},"children":[],"key":null},{"type":"Text","props":{},"children":["Dawn"],"key":null}]},{"type":"Row","props":{},"key":"Dusk","children":[{"type":"Bullet","props":{"value":{"enum":"V","name":"Public","color":"#9aa0aa"}},"children":[],"key":null},{"type":"Text","props":{},"children":["Dusk"],"key":null}]}]},
            {"type":"Section","props":{},"key":"Bob","children":[{"type":"Text","props":{"style":"heading"},"children":["Bob"],"key":null},{"type":"Row","props":{},"key":"Noon","children":[{"type":"Bullet","props":{"value":{"enum":"V","name":"Public","color":"#2e9e6b"}},"children":[],"key":null},{"type":"Text","props":{},"children":["Noon"],"key":null}]}]}]},
          {"type":"Section","props":{},"key":"A section","children":[{"type":"Text","props":{"style":"heading"},"children":["A section"],"key":null},{"type":"Text","props":{},"children":["More space around it."],"key":null}]},
          {"type":"Row","props":{},"key":null,"children":[
            {"type":"Card","props":{},"key":"Short","children":[{"type":"Text","props":{"style":"heading"},"children":["Short"],"key":null},{"type":"Text","props":{},"children":["As wide as any other"],"key":null}]},
            {"type":"Card","props":{},"key":"Second","children":[{"type":"Text","props":{"style":"heading"},"children":["Second"],"key":null},{"type":"Text","props":{},"children":["As wide as any other"],"key":null}]}]},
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

@MainActor
@Suite("Views drawn on this device")
struct LocalViewsTests {
    private nonisolated static let files = [
        "/app/Search.beetle": """
        // Search.
        import schema.beetle
        from calls.beetle import like

        view():
          state q = ""
          keep big = false

          <Column>
            <Text style="heading">Games</Text>
            <TextField value={q} />
            <Toggle value={big}>Big</Toggle>
            <Button action={set(q, "")}>Clear</Button>
            <Text for={g in Game} where={lower(q) in lower(g.name)} orderBy={g.name}>{g.name}{big ? "!" : ""}</Text>
            <Button for={g in Game} action={like(g: g)} orderBy={g.name} limit={1}>Like</Button>
          </Column>

        view Plain():
          <Text>plain</Text>
        """,
        "/app/calls.beetle": "import schema.beetle\n\nmutation like(g: Game):\n  g.name = \"liked\"\n",
        "/app/schema.beetle": "main table Game:\n  name: Text\n",
    ]

    private func load(_ names: [String] = [""]) async throws -> LocalViewSource? {
        try await LocalViewSource.load(path: "/app/Search.beetle", names: names, context: BeetleContext(me: nil), read: { Self.files[$0] }, rows: { folder in
            guard folder == "/app" else { throw WorkspaceCollectionError.notCollection }
            let at = JSONValue.string("2026-11-01T00:00:00.000Z")
            return WorkspaceCollectionRows(schema: compileCollectionSchema(Self.files["/app/schema.beetle"]!), rows: ["Game": ["Go", "Chess"].map {
                ["id": .string($0), "name": .string($0), "created": at, "modified": at]
            }])
        })
    }

    @Test("Reading again keeps what hasn't changed")
    func reread() async throws {
        var files = Self.files
        func load(after previous: LocalViewSource?, revision: String?, name: String = "Go") async throws -> LocalViewSource {
            let files = files
            return try #require(try await LocalViewSource.load(path: "/app/Search.beetle", names: [""], context: BeetleContext(me: nil), previous: previous, read: { files[$0] }, rows: { _ in
                let at = JSONValue.string("2026-11-01T00:00:00.000Z")
                var rows = WorkspaceCollectionRows(schema: compileCollectionSchema(files["/app/schema.beetle"]!),
                                                   rows: ["Game": [["id": .string("g"), "name": .string(name), "created": at, "modified": at]]])
                rows.revision = revision
                return rows
            }))
        }
        let first = try await load(after: nil, revision: "1")
        #expect(first.isChanged)
        let same = try await load(after: first, revision: "1")
        #expect(!same.isChanged)
        // Rows that don't say what they are may have changed.
        #expect(try await load(after: same, revision: nil).isChanged)
        let renamed = try await load(after: same, revision: "2", name: "Chess")
        #expect(renamed.isChanged)
        #expect(try await renamed.draw("", input: [:], state: [:]).tree != same.draw("", input: [:], state: [:]).tree)
        files["/app/Search.beetle"]! += "\nview More():\n  <Text>more</Text>\n"
        let edited = try await load(after: renamed, revision: "2", name: "Chess")
        #expect(edited.isChanged && edited.draws("More"))
        // A nearer schema that wasn't there before counts as well.
        files["/schema.beetle"] = files["/app/schema.beetle"]
        files["/app/schema.beetle"] = nil
        files["/app/Search.beetle"] = "view:\n  <Text>{count(Game)}</Text>\n"
        let moved = try await LocalViewSource.load(path: "/app/Search.beetle", names: [""], context: BeetleContext(me: nil), previous: edited, read: { [files] in files[$0] }, rows: { [files] _ in
            WorkspaceCollectionRows(schema: compileCollectionSchema(files["/schema.beetle"]!), rows: ["Game": []])
        })
        #expect(moved?.isChanged == true)
    }

    @Test("A long list is drawn a batch at a time, and what is drawn stays")
    func batches() {
        let ids = (0..<50).map(String.init)
        var batches = ViewBatches(), counts: [Int] = []
        while counts.last != 50, counts.count < 10 {
            counts.append(batches.count(of: ids))
            batches.advance(past: ids)
        }
        #expect(counts == [16, 28, 40, 50])
        var settled = batches
        settled.advance(past: ids)
        #expect(settled == batches)
        // Another order, and one more, draw at once; a short list forgets.
        #expect(batches.count(of: ids.reversed() + ["new"]) == 51)
        batches.advance(past: Array(ids.prefix(3)))
        #expect(batches.count(of: ids) == 16)
        #expect(ViewBatches().count(of: Array(ids.prefix(16))) == 16)
        // A list let go of and made again starts as far as it had come.
        #expect(ViewBatches(of: ids, after: Set(ids.prefix(40))).count(of: ids) == 50)
        #expect(ViewBatches(of: ids, after: []).count(of: ids) == 16)
        // There is room for the rest meanwhile.
        #expect(ViewFlowItem.room(for: 10, after: [500, 40, 60] + Array(repeating: 50, count: 10), spacing: 8) == 580)
        #expect(ViewFlowItem.room(for: 10, after: [50, 50], spacing: 8, perLine: 4) == 174)
        #expect(ViewFlowItem.room(for: 0, after: [50], spacing: 8) == 0)
    }

    private func defaults(_ name: String) throws -> UserDefaults {
        let defaults = try #require(UserDefaults(suiteName: name))
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    private func elements(_ views: LocalViews) -> [ViewElement] {
        guard case let .element(column)? = views.trees[""]?.first else { return [] }
        return column.elements
    }

    private func texts(_ views: LocalViews) -> [String] { elements(views).filter { $0.type == "Text" }.map(\.text) }

    private func settled(_ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(done())
    }

    @Test("A change to state draws the view again, and a kept one is there next time")
    func state() async throws {
        let defaults = try defaults("LocalViewsTests.state")
        let source = try #require(try await load())
        let views = LocalViews(defaults: defaults)
        views.show(source, names: ["", "Plain"], spot: "here")
        try await settled { texts(views) == ["Games", "Chess", "Go"] }
        #expect(views.trees[""]?.heading == "Games")
        try await settled { views.trees["Plain"] != nil }

        let state = views.state(of: "")
        let search = try #require(BeetleStateKey(elements(views).first { $0.type == "TextField" }?.props["state"]))
        let big = try #require(BeetleStateKey(elements(views).first { $0.type == "Toggle" }?.props["state"]))
        for typed in ["x", "", "C", "CH"] { state.set(search, to: .string(typed)) }
        try await settled { texts(views) == ["Games", "Chess"] }
        state.set(big, to: .bool(true))
        try await settled { texts(views) == ["Games", "Chess!"] }
        let clear = try #require(elements(views).compactMap { ViewStateChange($0.props["action"]) }.first)
        state.set(clear.key, to: clear.value)
        try await settled { texts(views) == ["Games", "Chess!", "Go!"] }

        let next = LocalViews(defaults: defaults)
        #expect(next.state(of: "").values.isEmpty)
        next.show(source, names: [""], spot: "here")
        #expect(next.state(of: "").values == [big: .bool(true)])
        let elsewhere = LocalViews(defaults: defaults)
        elsewhere.show(source, names: [""], spot: "there")
        #expect(elsewhere.state(of: "").values.isEmpty)
        next.show(nil, names: [""], spot: "here")
        #expect(next.trees.isEmpty)
    }

    @Test("A page's unnamed view takes the page's query, a person among it")
    func pageInput() async throws {
        let page = "```view\nview(person: Person?):\n  <Column>\n    <Text if={person = null}>Everyone</Text>\n    <Text if={person != null}>{person.name}</Text>\n  </Column>\n```\n"
        let source = try await LocalViewSource.load(path: "/authors.md", source: page, names: ["#1"], context: BeetleContext(me: nil, people: ["tr_a": ["name": .string("Ann")]]),
                                                    read: { _ in nil }, rows: { _ in throw CancellationError() })
        let views = LocalViews(defaults: try defaults("LocalViewsTests.pageInput"))
        func texts() -> [String] {
            guard case let .element(column)? = views.trees["#1"]?.first else { return [] }
            return column.children.compactMap { if case let .element(text) = $0, case let .text(value)? = text.children.first { value } else { nil } }
        }
        views.show(source, names: ["#1"], input: ViewAddress(query: nil).input, spot: "page")
        try await settled { texts() == ["Everyone"] }
        views.show(source, names: ["#1"], input: ViewAddress(query: "person=tr_a").input, spot: "page?person=tr_a")
        try await settled { texts() == ["Ann"] }
    }

    private static let searches = """
    ```view
    view(person: Text?):
      state q = ""
      state done = true
      keep big = false

      <Column>
        <TextField do={q = _} />
        <Toggle do={done = _}>Done</Toggle>
        <Toggle do={big = _}>Big</Toggle>
        <Text>{q} {done} {big} {person}</Text>
      </Column>
    ```

    ```view
    view():
      state q = "all"
      state n = 1

      <Column>
        <TextField do={q = _} />
        <Text>{q} {n}</Text>
      </Column>
    ```

    """

    @Test("What a reader changes is in the page's address, and opening the address shows it")
    func addressedState() async throws {
        let source = try await LocalViewSource.load(path: "/a.md", source: Self.searches, names: ["#1", "#2"], context: BeetleContext(me: nil),
                                                    read: { _ in nil }, rows: { _ in throw CancellationError() })
        let defaults = try defaults("LocalViewsTests.addressedState")
        func opened(_ query: String?, place: UUID = UUID()) -> LocalViews {
            let views = LocalViews(defaults: defaults)
            views.show(source, names: ["#1", "#2"], input: ViewAddress(query: query).input, query: query, spot: "page", place: place)
            return views
        }
        func text(_ views: LocalViews, _ name: String) -> String? {
            guard case let .element(column)? = views.trees[name]?.first else { return nil }
            return column.elements.first { $0.type == "Text" }?.text
        }
        func key(_ name: String, isKept: Bool = false) -> BeetleStateKey { BeetleStateKey(instance: "", name: name, isKept: isKept) }

        let views = opened("person=ann&n=x")
        var query: String? = "unset"
        views.queryChanged = { query = $0 }
        try await settled { text(views, "#1") == " true false ann" && text(views, "#2") == "all 1" }
        #expect(query == "unset")
        views.state(of: "#1").set(key("big", isKept: true), to: .bool(true))
        try await settled { text(views, "#1") == " true true ann" }
        #expect(query == "unset")

        // Both views have a `q`, so they share it. What isn't at its first value is written, in order.
        for typed in ["a", "a&", "a&b +é"] { views.state(of: "#1").set(key("q"), to: .string(typed)) }
        try await settled { text(views, "#2") == "a&b +é 1" }
        #expect(text(views, "#1") == "a&b +é true true ann")
        #expect(query == "person=ann&q=a%26b%20%2B%C3%A9")
        views.state(of: "#1").set(key("done"), to: .bool(false))
        try await settled { query == "person=ann&q=a%26b%20%2B%C3%A9&done=false" }

        // The data changing, or the same place shown again, keeps what was typed.
        views.show(source, names: ["#1", "#2"], input: ViewAddress(query: "person=ann&n=x").input, query: "person=ann&n=x", spot: "page", place: nil)
        try await settled { text(views, "#2") == "all 1" }
        let again = opened(query)
        // Kept values belong to the address without its state.
        try await settled { text(again, "#1") == "a&b +é false true ann" && text(again, "#2") == "a&b +é 1" }

        // Changed in the other view, and back to that one's first value.
        again.queryChanged = { query = $0 }
        again.state(of: "#2").set(key("q"), to: .string("z"))
        try await settled { text(again, "#1") == "z false true ann" }
        #expect(query == "person=ann&q=z&done=false")
        again.state(of: "#2").set(key("q"), to: .string("all"))
        try await settled { text(again, "#1") == " false true ann" }
        #expect(query == "person=ann&done=false")
    }

    @Test("State that keeps its place is the same when the page's data changes")
    func samePlace() async throws {
        let source = try await LocalViewSource.load(path: "/a.md", source: Self.searches, names: ["#1", "#2"], context: BeetleContext(me: nil),
                                                    read: { _ in nil }, rows: { _ in throw CancellationError() })
        let views = LocalViews(defaults: try defaults("LocalViewsTests.samePlace")), place = UUID()
        func show(_ place: UUID) { views.show(source, names: ["#1", "#2"], spot: "page", place: place) }
        var query: String?
        views.queryChanged = { query = $0 }
        show(place)
        views.state(of: "#1").set(BeetleStateKey(instance: "", name: "q", isKept: false), to: .string("x"))
        try await settled { query == "q=x" }
        show(place)
        #expect(!views.state(of: "#1").values.isEmpty)
        show(UUID())
        #expect(views.state(of: "#1").values.isEmpty)
    }

    @Test("A row is drawn by the schema's view for it, until none matches")
    func rowPage() async throws {
        func load(_ schema: String, _ status: String) async throws -> LocalViewSource? {
            try await LocalViewSource.load(path: "/app/schema.beetle", names: ["for:Game"], context: BeetleContext(me: nil), read: { $0 == "/app/schema.beetle" ? schema : nil }, rows: { _ in
                let at = JSONValue.string("2026-11-01T00:00:00.000Z")
                return WorkspaceCollectionRows(schema: compileCollectionSchema(schema), rows: ["Game": [["id": .string("g"), "name": .string("Go"), "status": .string(status), "created": at, "modified": at]]])
            })
        }
        let tables = "main table Game:\n  name: Text\n  status: Text\n"
        let schema = tables + "\nview(tab) for g in Game where g.status = \"open\":\n  <Text>{g.name} {tab}</Text>\n"
        let views = LocalViews(defaults: try defaults("LocalViewsTests.rowPage"))
        func show(_ source: LocalViewSource?) { views.show(source, names: ["for:Game"], input: ["for": [#"[["id","g"]]"#], "tab": ["log"]], spot: "here") }
        show(try await load(schema, "open"))
        try await settled { views.trees["for:Game"] == [.element(ViewElement(type: "Text", props: [:], children: [.text("Go log")], key: nil))] }
        #expect(views.unmatched.isEmpty)
        show(try await load(schema, "done"))
        try await settled { views.unmatched == ["for:Game"] && views.trees.isEmpty }
        show(try await load(schema.replacing("open", with: "done"), "done"))
        try await settled { views.unmatched.isEmpty && !views.trees.isEmpty }
        show(try await load(tables, "done"))
        try await settled { views.unmatched == ["for:Game"] && views.trees.isEmpty }
        show(nil)
        #expect(views.unmatched.isEmpty)
    }

    @Test("A panel and a footer each have a state of their own, in the page's address")
    func panelAndFooterState() async throws {
        let schema = """
        main table Game:
          name: Text as title
          about: Markdown? as body

        panel for g in Game:
          state open = false

          <Toggle do={open = _}>Open</Toggle>
          <Text>{g.name} {open}</Text>

        footer for g in Game:
          state q = ""
          state open = true

          <TextField do={q = _} />
          <Text>{q} {open}</Text>

        """
        let at = JSONValue.string("2026-11-01T00:00:00.000Z")
        let source = try #require(try await LocalViewSource.load(path: "/app/schema.beetle", names: ["for:Game"], context: BeetleContext(me: nil),
            read: { $0 == "/app/schema.beetle" ? schema : nil }, rows: { _ in
                WorkspaceCollectionRows(schema: compileCollectionSchema(schema), rows: ["Game": [["id": .string("g"), "name": .string("Go"), "created": at, "modified": at]]])
            }))
        let defaults = try defaults("LocalViewsTests.panelAndFooterState")
        func opened(_ query: String?) -> LocalViews {
            let views = LocalViews(defaults: defaults)
            views.show(source, names: ["for:Game"], input: ViewAddress(query: query).input.merging(["for": [#"[["id","g"]]"#]]) { $1 }, query: query, spot: "g", place: UUID())
            return views
        }
        func parts(_ views: LocalViews) -> (panel: [ViewElement], footer: [ViewElement]) {
            let page = views.trees["for:Game"]?.rowPage
            func elements(_ items: [ViewTreeItem]?) -> [ViewElement] { (items ?? []).compactMap { if case let .element(element) = $0 { element } else { nil } } }
            return (elements(page?.panel), elements(page?.footer))
        }
        func texts(_ views: LocalViews) -> [String] { [parts(views).panel, parts(views).footer].map { $0.first { $0.type == "Text" }?.text ?? "" } }
        let views = opened(nil)
        var query: String?
        views.queryChanged = { query = $0 }
        try await settled { texts(views) == ["Go false", " true"] }
        let open = try #require(BeetleStateKey(parts(views).panel.first { $0.type == "Toggle" }?.props["state"]))
        let search = try #require(BeetleStateKey(parts(views).footer.first { $0.type == "TextField" }?.props["state"]))
        views.state(of: "for:Game").set(search, to: .string("x"))
        try await settled { texts(views) == ["Go false", "x true"] }
        try await settled { query?.contains("q=x") == true }
        views.state(of: "for:Game").set(open, to: .bool(true))
        try await settled { texts(views) == ["Go true", "x true"] }
        let again = opened(query)
        try await settled { texts(again) == ["Go true", "x true"] }
    }

    @Test("A mutation call carries the code version the host gives its file")
    func versions() async throws {
        let views = LocalViews(defaults: try defaults("LocalViewsTests.versions"))
        views.show(try await load(), names: [""], spot: "here")
        try await settled { !elements(views).isEmpty }
        let call = try #require(elements(views).compactMap { ViewAction($0.props["action"]) }.first)
        #expect(call == ViewAction(name: "like", from: "/app/calls.beetle", version: "sha256:61b8fc2b9bbc2afd96b98a73975255f52beef85fa9fc4a5ee74806c721075ef0", input: ["g": .string("Chess")]))
    }

    @Test("A one-line change shows at once, and is undone if the host refuses it")
    func shownFirst() async throws {
        func load(_ name: String) async throws -> LocalViewSource? {
            try await LocalViewSource.load(path: "/a.beetle", names: [""], context: BeetleContext(me: nil), read: {
                ["/a.beetle": "import schema.beetle\n\nview():\n  <Column>\n    <Text for={g in Game}>{g.name}</Text>\n    <TextField for={g in Game} do={g.name = _} />\n  </Column>\n",
                 "/schema.beetle": "main table Game:\n  name: Text\n"][$0]
            }, rows: { _ in
                let at = JSONValue.string("2026-11-01T00:00:00.000Z")
                return WorkspaceCollectionRows(schema: compileCollectionSchema("main table Game:\n  name: Text\n"), rows: ["Game": [["id": .string("g"), "name": .string(name), "created": at, "modified": at]]])
            })
        }
        let views = LocalViews(defaults: try defaults("LocalViewsTests.shownFirst"), patience: .milliseconds(300))
        func show(_ name: String) async throws { views.show(try await load(name), names: [""], spot: "here") }
        try await show("Go")
        try await settled { texts(views) == ["Go"] }
        let rename = try #require(elements(views).compactMap { ViewAction($0.props["action"]) }.first)
        func give(_ name: String) -> ViewAction { rename.giving(["_": .string(name)]) }

        await #expect(throws: ViewActionError.self) {
            try await views.run(give("Chess")) {
                try await settled { texts(views) == ["Chess"] }
                throw ViewActionError(code: "forbidden", message: "No")
            }
        }
        try await settled { texts(views) == ["Go"] }

        // It stays until the rows have it, and what they say after that stands.
        try await views.run(give("Chess")) {}
        try await views.run(give("Shogi")) {}
        try await settled { texts(views) == ["Shogi"] }
        try await show("Chess")
        await views.drawn()
        #expect(texts(views) == ["Shogi"])
        try await show("Shogi")
        await views.drawn()
        try await Task.sleep(for: .milliseconds(50))
        try await show("Hex")
        try await settled { texts(views) == ["Hex"] }

        // Rows that never come don't hold it for good.
        try await views.run(give("Chess")) {}
        try await settled { texts(views) == ["Chess"] }
        try await settled { texts(views) == ["Hex"] }
    }

    @Test("A view this device can't draw is left to the host")
    func unsupported() async throws {
        #expect(try await load(["Missing"]) == nil)
        let found = try await LocalViewSource.load(path: "/a.beetle", source: "view():\n  state x = 0\n  on key \"a\" → set(x, 1)\n\n  <Text>{x}</Text>\n", names: [""],
                                                   context: BeetleContext(me: nil), read: { _ in nil }, rows: { _ in throw WorkspaceCollectionError.notCollection })
        #expect(found == nil)
    }
}
