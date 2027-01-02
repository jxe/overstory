import AppKit
import Foundation
import OverstoryWorkspace
import StoryKit
import SwiftUI

// Each step of drawing the games example (`packages/beetle/examples/games`): median and best of
// several runs, in milliseconds. The rows are made up unless a folder of data files is given.

/// `lasting`: repeat for this long instead of `runs` times.
@MainActor
func measure(_ name: String, runs: Int = 9, lasting: Duration? = nil, _ work: () throws -> Void) rethrows {
    var times: [Double] = []
    let began = ContinuousClock.now
    while lasting.map({ ContinuousClock.now - began < $0 }) ?? (times.count < runs) {
        let start = ContinuousClock.now
        try work()
        let spent = ContinuousClock.now - start
        times.append(Double(spent.components.seconds) * 1000 + Double(spent.components.attoseconds) / 1e15)
    }
    report(name, times)
}

func report(_ name: String, _ unsorted: [Double]) {
    let times = unsorted.sorted()
    print(name.padding(toLength: 44, withPad: " ", startingAt: 0), String(format: "median %8.2f   best %8.2f", times[times.count / 2], times[0]))
}

func madeUpRows() -> SchemaRowsByTable {
    let words = "the players stand in a circle and each one names a thing they saw today then the next person adds to it".split(separator: " ")
    let people = (0..<12).map { "tr_person\($0)" }
    let games: [SchemaRow] = (0..<133).map { index in
        let text = (0..<120).map { words[($0 * 7 + index) % words.count] }.joined(separator: " ")
        return ["id": .string("g\(index)"), "name": .string("Game number \(index)"), "status": .string(["Draft", "Playtested", "Polished"][index % 3]),
                "description": .string("## How to play\n\n\(text)\n\n- **One**: \(words[index % words.count])\n- Two"),
                "tags": .array([.string("quick")]), "authors": .array([.string(people[index % 12]), .string(people[(index * 5 + 1) % 12])]),
                "likes": .array((0..<(index % 5)).map { .string(people[$0]) })]
    }
    let lists: [SchemaRow] = (0..<3).map { list in
        ["id": .string("l\(list)"), "name": .string("List \(list)"), "likes": .array([.string(people[list])]),
         "games": .array((0..<30).map { .string("g\($0 * 4 + list)") })]
    }
    return ["Game": games, "List": lists]
}

/// The tree after its first change of `text`, as an answer after a like differs.
/// A page without a like (Authors) has its first text changed.
func changed(_ items: [ViewTreeItem]) -> [ViewTreeItem] {
    var isDone = false
    func hasToggle(_ item: ViewTreeItem) -> Bool {
        if case let .element(element) = item { element.type == "Toggle" || element.children.contains(where: hasToggle) } else { false }
    }
    let hasLike = items.contains(where: hasToggle)
    func visit(_ item: ViewTreeItem) -> ViewTreeItem {
        if !hasLike, !isDone, case .text = item {
            isDone = true
            return .text("99")
        }
        guard !isDone, case var .element(element) = item else { return item }
        if element.type == "Toggle" {
            isDone = true
            element.children = [.text("99")]
            return .element(element)
        }
        element.children = element.children.map(visit)
        return .element(element)
    }
    return items.map(visit)
}

func item(_ node: BeetleNode) -> ViewTreeItem {
    switch node {
    case let .text(text): .text(text)
    case let .element(type, props, children, key): .element(ViewElement(type: type, props: props, children: children.map(item), key: key))
    }
}

/// What the host was asked to draw: what says whether all of a tree has been.
@MainActor
enum Asked {
    static var drawn: Set<String> = []
    static var calls = 0
    /// Whether the last drawing stopped short of the whole tree, as it does past a window or two.
    static var isPartial = false
    static func add(_ name: String) { drawn.insert(name); calls += 1 }
}

/// What `items` ask the host to draw, by the same names. A menu's own is drawn when it opens.
func asks(_ items: [ViewTreeItem]) -> Set<String> {
    items.reduce(into: []) { all, item in
        guard case let .element(element) = item, element.type != "Menu" else { return }
        switch element.type {
        case "Markdown": all.insert("markdown \(element.string("source") ?? "")")
        case "Image": all.insert(ViewValue.person(element.props["person"]).map { "portrait \($0)" } ?? "image \(element.string("src") ?? "")")
        default: break
        }
        all.formUnion(asks(element.children))
    }
}

/// The tree with only the first `limit` of its longest row, as a search leaves it.
func searched(_ items: [ViewTreeItem], limit: Int) -> [ViewTreeItem] {
    let longest = longestList(items)
    func visit(_ item: ViewTreeItem) -> ViewTreeItem {
        guard case var .element(element) = item else { return item }
        element.children = element.children.count == longest ? Array(element.children.prefix(limit)) : element.children.map(visit)
        return .element(element)
    }
    return items.map(visit)
}

func longestList(_ items: [ViewTreeItem]) -> Int {
    items.reduce(0) { most, item in if case let .element(element) = item { max(most, element.children.count, longestList(element.children)) } else { most } }
}

func milliseconds(_ duration: Duration) -> Double {
    Double(duration.components.seconds) * 1000 + Double(duration.components.attoseconds) / 1e15
}

/// From `change` until `tree` is drawn as far as it is for a reader who doesn't scroll, letting the main thread's other work run in
/// between as an app does: how long it took, and the longest the main thread was held.
/// What `view` may show already, `before`, isn't waited for.
@MainActor
func drawAll(_ view: NSView, _ tree: [ViewTreeItem], after before: [ViewTreeItem] = [], _ change: () -> Void) -> (total: Double, stall: Double) {
    let wanted = asks(tree).subtracting(asks(before)), began = ContinuousClock.now
    Asked.drawn = []
    change()
    view.layoutSubtreeIfNeeded()
    view.displayIfNeeded()
    var finished = ContinuousClock.now
    var stall = milliseconds(finished - began), quiet = 0
    // A list's batches come a frame apart, so ten short turns with nothing drawn are the end.
    while quiet < 10 {
        let calls = Asked.calls, start = ContinuousClock.now
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.004))
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        let end = ContinuousClock.now
        quiet = Asked.calls == calls ? quiet + 1 : 0
        if quiet == 0 { finished = end }
        stall = max(stall, milliseconds(end - start))
        if milliseconds(end - began) > 15_000 { print("    still drawing after 15 s"); break }
    }
    Asked.isPartial = !wanted.isSubset(of: Asked.drawn)
    return (milliseconds(finished - began), stall)
}

func count(_ items: [ViewTreeItem]) -> Int {
    items.reduce(0) { sum, item in if case let .element(element) = item { sum + 1 + count(element.children) } else { sum + 1 } }
}

let example = URL(filePath: #filePath).appending(path: "../../../../../../packages/beetle/examples/games").standardizedFileURL
func text(_ path: String) throws -> String { try String(contentsOf: example.appending(path: path), encoding: .utf8) }

let schemaText = try text("games/schema.beetle")
var rows = madeUpRows()
var arguments = Array(CommandLine.arguments.dropFirst())
/// `--profile <label>`: only repeat that page's first display, for a profiler to watch.
var profiled: String?
if let option = arguments.firstIndex(of: "--profile") {
    guard option + 1 < arguments.count else { fatalError("--profile needs a page's label, such as \"All games\"") }
    profiled = arguments[option + 1]
    arguments.removeSubrange(option...(option + 1))
}
if let path = arguments.first {
    let folder = URL(filePath: path)
    for table in ["Game", "List"] {
        let lines = try String(contentsOf: folder.appending(path: "\(table).jsonl"), encoding: .utf8).split(whereSeparator: \.isNewline)
        rows[table] = try lines.map { try JSONDecoder().decode(SchemaRow.self, from: Data($0.utf8)) }
    }
}
let pages = ["/_index.md", "/all-games.md", "/all-lists.md", "/authors.md"]
let schemaPath = "/games/schema.beetle"
// Real rows name other people: give each of them a name too, as the app has.
let inRows = Set(rows.values.joined().flatMap { row in
    ["authors", "likes"].flatMap { field -> [String] in
        if case let .array(ids)? = row[field] { ids.compactMap(\.stringValue) } else { [] }
    }
}).subtracting((0..<12).map { "tr_person\($0)" }).sorted()
let people = (0..<12).map { ("tr_person\($0)", ["name": JSONValue.string("Person \($0)")]) }
    + inRows.enumerated().map { ($1, ["name": JSONValue.string("Person \($0 + 12)")]) }
let context = BeetleContext(me: "tr_person0", people: Dictionary(uniqueKeysWithValues: people))

measure("compile schema") { _ = compileCollectionSchema(schemaText, nodeSchema: true) }
let collection = WorkspaceCollectionRows(schema: compileCollectionSchema(schemaText, nodeSchema: true), rows: rows)
if let problem = collection.schema.diagnostics.first { fatalError("\(problem)") }
measure("rows as views read them") { _ = try! beetleRows(collection) }
let tables = try beetleRows(collection)

// Made anew for each drawing, as the app does. Its functions hold something new too: to SwiftUI,
// functions that hold nothing are the same each time.
var host: ViewTreeHost {
    let drawing = NSObject()
    func asked(_ name: String) { withExtendedLifetime(drawing) { Asked.add(name) } }
    return ViewTreeHost(
        run: { _ in withExtendedLifetime(drawing) {} }, open: { _ in withExtendedLifetime(drawing) {} },
        markdown: { source, lines in asked("markdown \(source)"); return AnyView(Text(ViewMarkdown.text(source)).lineLimit(lines)) },
        image: { source, _ in asked("image \(source)"); return AnyView(Color.clear.frame(width: 20, height: 20)) },
        portrait: { person in asked("portrait \(person)"); return AnyView(Circle().frame(width: 20, height: 20)) },
        personName: { _ in nil })
}
_ = NSApplication.shared
setvbuf(stdout, nil, _IOLBF, 0)

@MainActor
func bench(_ label: String, path: String, name: String, input: [String: JSONValue] = [:]) throws {
    if let profiled, profiled != label { return }
    print("\n\(label)")
    var files: BeetleFiles = [schemaPath: schemaText]
    if path != schemaPath { files[path] = try text(String(path.dropFirst())) }
    measure("  find files needed") { _ = try! BeetleViews.missing(path: path, files: files, absent: ["/schema.beetle"]) }
    measure("  read source") { _ = try! BeetleViews(path: path, files: files) }
    let views = try BeetleViews(path: path, files: files)
    func draw() throws -> [ViewTreeItem] { try views.draw(name, input: input, rows: [schemaPath: tables], context: context, bindsState: true).map(item) }
    measure("  evaluate") { _ = try! draw() }
    let tree = try draw(), next = changed(tree)
    print("  \(count(tree)) items")
    measure("  compare two drawings") { precondition(tree != next) }
    func show(_ tree: [ViewTreeItem]) -> AnyView { AnyView(ScrollView { ViewTreeView(tree: tree, host: host).frame(maxWidth: 960) }) }
    func window(_ view: NSView) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 800), styleMask: .titled, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        return window
    }
    func displayFirst() {
        let view = NSHostingView(rootView: show(tree)), shown = window(view)
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
        shown.contentView = nil
    }
    if profiled != nil {
        print("  profiling for 10 s, pid \(getpid())")
        fflush(stdout)
        measure("  first display", lasting: .seconds(10)) { autoreleasepool { displayFirst() } }
        return
    }
    measure("  first display", runs: 5) { displayFirst() }
    var all: [(total: Double, stall: Double)] = []
    for _ in 0..<5 {
        var shown: NSWindow?
        let view = NSHostingView(rootView: AnyView(EmptyView()))
        all.append(drawAll(view, tree) { view.rootView = show(tree); shown = window(view) })
        shown?.contentView = nil
    }
    report(Asked.isPartial ? "  drawn to a window past what shows" : "  all of it drawn", all.map(\.total))
    report("    longest the main thread was held", all.map(\.stall))
    let view = NSHostingView(rootView: show(tree)), shown = window(view)
    view.layoutSubtreeIfNeeded()
    var isNext = false
    measure("  display a like") {
        isNext.toggle()
        view.rootView = show(isNext ? next : tree)
        view.layoutSubtreeIfNeeded()
        view.displayIfNeeded()
    }
    // As in the app, where the reader has seen the list before liking something in it.
    _ = drawAll(view, tree, after: tree) { view.rootView = show(tree) }
    var likes: [(total: Double, stall: Double)] = [], asked = 0
    for turn in 0..<10 {
        let calls = Asked.calls
        likes.append(drawAll(view, tree, after: tree) { view.rootView = show(turn.isMultiple(of: 2) ? next : tree) })
        asked = max(asked, Asked.calls - calls)
    }
    report("  a like, what is near drawn before", likes.map(\.total))
    report("    longest the main thread was held", likes.map(\.stall))
    print("    at most \(asked) texts and images drawn again")
    if longestList(tree) > 100 {
        print("  one character typed in search, all drawn before")
        _ = drawAll(view, tree, after: tree) { view.rootView = show(tree) }
        let few = searched(tree, limit: 5)
        var toFew: [(total: Double, stall: Double)] = [], toAll = toFew
        for _ in 0..<5 {
            toFew.append(drawAll(view, few, after: tree) { view.rootView = show(few) })
            toAll.append(drawAll(view, tree, after: few) { view.rootView = show(tree) })
        }
        report("    to 5 cards", toFew.map(\.total))
        report("      longest the main thread was held", toFew.map(\.stall))
        report("    back to all, all drawn", toAll.map(\.total))
        report("      longest the main thread was held", toAll.map(\.stall))
    }
    shown.contentView = nil
}

try bench("A game's page", path: schemaPath, name: "for:Game", input: ["for": .string("[[\"id\",\(JSONValue.string(rows["Game"]![0]["id"]?.stringValue ?? "").quoted)]]")])
try bench("Games home, popular games", path: pages[0], name: "#3")
try bench("All games", path: pages[1], name: "#1")
try bench("Authors", path: pages[3], name: "#1")
try bench("The games folder, a list written from its schema", path: schemaPath, name: "")

if profiled == nil {
    print("\nSource")
    measure("  color schema.beetle") { _ = BeetleSource.highlighted(schemaText) }
}

extension JSONValue {
    var quoted: String { String(decoding: try! JSONEncoder().encode(self), as: UTF8.self) }
}
