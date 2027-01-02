import Foundation
import Testing
@testable import OverstoryWorkspace

/// The repository root, from this file (swift/Packages/OverstoryWorkspace/Tests/OverstoryWorkspaceTests).
private let repositoryRoot = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .appending(path: "../../../../..")
    .standardizedFileURL

private var conformance: URL {
    ProcessInfo.processInfo.environment["STORY_PROTOCOL_FIXTURES"].map { URL(fileURLWithPath: $0) }
        ?? repositoryRoot.appending(path: "docs/overstory-spec/conformance")
}

private func beetleFiles(_ directory: String) throws -> [(name: String, source: String)] {
    let url = repositoryRoot.appending(path: directory)
    return try FileManager.default.contentsOfDirectory(atPath: url.path)
        .filter { $0.hasSuffix(".beetle") }
        .sorted()
        .map { ($0, try String(contentsOf: url.appending(path: $0), encoding: .utf8)) }
}

/// A schema.beetle's tables, read and checked as Story reads them. The TypeScript
/// reference (packages/beetle) runs the same fixtures in tests/unit/tables.test.ts.
@Suite("Schema tables")
struct SchemaTests {
    @Test("The table fixtures and the schemas Story ships check clean")
    func examplesCheckClean() throws {
        let files = try beetleFiles("tests/fixtures/tables")
        #expect(files.count >= 5)
        for file in files {
            #expect(compileCollectionSchema(file.source).diagnostics == [], "\(file.name)")
        }
        for path in ["packages/beetle/examples/supplies/data/schema.beetle", "tests/fixtures/games.beetle",
                     "tools/directory-seed/people/schema.beetle", "tools/directory-seed/trees/schema.beetle"] {
            let source = try String(contentsOf: repositoryRoot.appending(path: path), encoding: .utf8)
            #expect(compileCollectionSchema(source).diagnostics == [], "\(path)")
        }
    }

    @Test("Broken table fixtures report exactly the codes they expect")
    func brokenExamples() throws {
        let files = try beetleFiles("tests/fixtures/tables/invalid")
        #expect(!files.isEmpty)
        let regex = try NSRegularExpression(pattern: "^\\s*// expect: ([a-z-]+)$", options: [.anchorsMatchLines])
        for file in files {
            let range = NSRange(file.source.startIndex..., in: file.source)
            let expected = regex.matches(in: file.source, range: range).map { String(file.source[Range($0.range(at: 1), in: file.source)!]) }.sorted()
            #expect(!expected.isEmpty, "\(file.name)")
            let actual = compileCollectionSchema(file.source).diagnostics.map(\.code).sorted()
            #expect(actual == expected, "\(file.name)")
        }
    }

    @Test("A schema.beetle's views, lets, rules, mutations, state tables and defaults are left out of its tables")
    func beetleSchemaSkipsTheRest() throws {
        let source = """
            // Lists.
            main table List:
              name:  Text
              first: Date = today
              owner: Person (inverse Person.lists[])
              seed:
                Inbox { name: "Inbox" }
              @index(name)

            my table Draft:
              text: Text

            view ByOwner():
              <Rows for={l in List} group={l.owner}>
                <Text>{l.name}</Text>
              </Rows>

            view Names() {
              lists: { name } for={l in List}
            }

            rule canEdit(l: List):
              l.owner == me

            let named(l: List) =
              l.name ?? "Untitled"

            mutation rename(l: List, name: Text):
              l.name = name

            re List:
              ~views([{ label: "All", line: [name] }])
            """
        // A seed row may leave out a defaulted field.
        let result = compileCollectionSchema(source)
        #expect(result.diagnostics == [])
        #expect(result.models.map(\.name).contains("List"))
        #expect(!result.models.map(\.name).contains("Draft"))
        #expect(result.models.first { $0.name == "List" }?.indexes == [["name"]])
    }

    @Test("A block that starts with ... adds to the table or enum declared elsewhere")
    func additions() throws {
        let first = """
            main table Game:
              name:   Text as title
              authors: unordered Person[] (inverse Person.games[])

            enum Status:
              Draft
              Done


            """
        let whole = compileCollectionSchema(first + """
            table Game as "games":
              ...
              status: Status (inverse Status.games[])
              authors as array "author_ids"

              index status

            enum Status:
              ...
              Draft as "draft"
              Late
            """)
        #expect(whole.diagnostics == [])
        #expect(whole.models.first { $0.name == "Game" }?.fields.map(\.name) == ["name", "authors", "status"])
        #expect(whole.connections.map(\.a.field) == ["authors", "status"] && whole.connections.map(\.array) == ["author_ids", nil])
        let status = try #require(whole.models.first { $0.name == "Status" })
        #expect(status.schemaRows.map(\.name) == ["Draft", "Done", "Late"] && status.schemaRows.map(\.stored) == ["draft", nil, nil])
        func codes(_ more: String) -> [String] { compileCollectionSchema(first + more).diagnostics.map(\.code) }
        #expect(codes("table Game:\n  ...\n  name\n") == [])
        #expect(codes("table Game:\n  ...\n  nope as \"x\"\n") == ["unknown-field"])
        #expect(codes("table Game:\n  ...\n  name: Text\n") == ["duplicate-field"])
        #expect(codes("enum Game:\n  ...\n  Chess\n") == ["table-addition"])
        #expect(codes("table Game (name):\n  ...\n  year: Int?\n") == ["table-addition"])
        #expect(codes("main table Game:\n  ...\n  year: Int?\n") == ["table-addition"])
        #expect(codes("table Shelf:\n  ...\n  game: Game (inverse Game.shelves[])\n") == ["table-addition"])
        // Without the line it is a second declaration, and the line goes first.
        #expect(codes("table Game:\n  year: Int?\n") == ["duplicate-model"])
        #expect(compileCollectionSchema("table Game:\n  year: Int?\n  ...\n").diagnostics.map(\.line) == [3])
    }

    @Test("A schema's own fields of Person are kept in a table of people")
    func personFields() throws {
        func codes(_ text: String) -> [String] { compileCollectionSchema(text).diagnostics.map(\.code) }
        let team = "table Team:\n  name: Text\n  lead: Person (inverse Person.leads[])\n\n"
        #expect(codes("table Person:\n  ...\n  nickname: Text?\n  tags: Text[]\n  admin: Bool = false\n") == [])
        #expect(codes("table Person:\n  ...\n  nickname: Text\n") == ["person-field"])
        #expect(codes("table Person:\n  ...\n  bio: Markdown?\n") == ["reserved-field"])
        #expect(codes(team + "table Person:\n  ...\n  leads: Int?\n") == ["duplicate-field"])
        #expect(codes("table Person:\n  nickname: Text?\n") == ["reserved-model"])
        #expect(codes("table Person (nickname):\n  ...\n  nickname: Text?\n") == ["reserved-model"])
        #expect(codes("table People:\n  name: Text\n\ntable Person:\n  ...\n  nickname: Text?\n").first == "reserved-model")

        let stored = compileCollectionSchema(team + "table Person as \"members\":\n  ...\n  nickname: Text?\n\n  index nickname\n\ntable Person:\n  ...\n  nickname as \"nick\"\n")
        #expect(stored.diagnostics == [])
        let table = try #require(try schemaLayout(stored).first { $0.stores == "People" })
        #expect(table.name == "members" && table.columns.map(\.name) == ["id", "nick", "created", "modified"] && table.columns[0].profile && table.indexes == [["nick"]])

        let plain = compileCollectionSchema("table People:\n  name: Text\n")
        #expect(plain.diagnostics == [] && plain.models.allSatisfy { !$0.people })
        #expect(try schemaLayout(plain).first?.columns.first?.profile == false)
    }

    @Test("Collection schemas lay out the columns and keys the shared vectors give")
    func collectionSchemaVectors() throws {
        let data = try Data(contentsOf: conformance.appending(path: "collection-schemas.json"))
        let fixture = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let schemas = try #require(fixture["schemas"] as? [[String: Any]])
        for schema in schemas {
            let name = schema["name"] as? String ?? ""
            let result = compileCollectionSchema(try #require(schema["source"] as? String))
            if let accept = schema["accept"] as? [String: Any] {
                #expect(result.diagnostics == [], "\(name)")
                let tables = try schemaLayout(result, store: .files)
                #expect(tables.count == 1, "\(name)")
                #expect(tables.first?.columns.map(\.name) == accept["columns"] as? [String], "\(name)")
                #expect(tables.first?.primaryKey == accept["primaryKey"] as? [String], "\(name)")
            } else if let reject = schema["reject"] as? [String: Any], let code = reject["code"] as? String {
                if code == "collection-tables" {
                    #expect(result.diagnostics == [], "\(name)")
                    #expect(try schemaLayout(result, store: .files).count != 1, "\(name)")
                    continue
                }
                let first = try #require(result.diagnostics.first, "\(name)")
                #expect(first.code == code, "\(name)")
                if let line = reject["line"] as? Int { #expect(first.line == line, "\(name)") }
                if let column = reject["column"] as? Int { #expect(first.column == column, "\(name)") }
            }
        }
    }

    @Test("Person columns take profile ids and contact: placeholders, as the shared vectors' values say")
    func personValueVectors() throws {
        let data = try Data(contentsOf: conformance.appending(path: "collection-schemas.json"))
        let fixture = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let schemas = try #require(fixture["schemas"] as? [[String: Any]])
        var checked = 0
        for schema in schemas {
            let result = compileCollectionSchema(try #require(schema["source"] as? String))
            guard schema["accept"] != nil, let table = try schemaLayout(result, store: .files).first else { continue }
            let people = table.columns.filter(\.profile)
            guard !people.isEmpty else { continue }
            for item in schema["values"] as? [[String: Any]] ?? [] {
                let value = try #require(item["value"] as? [String: Any])
                let paths = (item["diagnostics"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
                for column in people {
                    guard let stored = value[column.name] else { continue }
                    let items: [Any] = column.array ? try #require(stored as? [Any]) : [stored]
                    for (index, element) in items.enumerated() {
                        let path = column.array ? "/\(column.name)/\(index)" : "/\(column.name)"
                        var one = column
                        one.array = false
                        let fits = (element as? String).map { schemaFitsColumn(.string($0), one) } ?? false
                        #expect(fits == !paths.contains(path), "\(path) of \(value)")
                        checked += 1
                    }
                }
            }
        }
        #expect(checked >= 8)
        #expect(schemaPersonPlaceholderKey(.string("contact:Bo_2")) == "Bo_2")
        #expect(schemaPersonPlaceholderKey(.string("tr_abc")) == nil)
    }

    @Test("Resolution: a connection table is keyed by its ends; 1:n is a column, n:m a join table")
    func resolution() throws {
        let rating = compileCollectionSchema("table Game:\n  name: Text\n\nconnection table Rating:\n  person: Person (inverse Person.ratings[])\n  game: Game (inverse Game.ratings[])\n  stars: Number\n")
        #expect(rating.diagnostics == [])
        #expect(rating.models.first { $0.name == "Rating" }?.key == ["person", "game"])
        let storage = compileCollectionSchema("table Episode:\n  title: Text\n  series: Series (inverse Series.episodes[])\n\ntable Series:\n  title: Text\n\ntable Game:\n  name: Text\n  authors: unordered Person[] (inverse Person.games[])\n")
        #expect(storage.connections.map(\.storage) == [.column(on: "Episode", field: "series"), .array(on: "Game", field: "authors")])
        let tables = try schemaLayout(storage)
        #expect(tables.map(\.name) == ["Episode", "Series", "Game", "Game_authors"])
    }

    @Test("re blocks annotate, header keys key, and one table is main")
    func layers() {
        let result = compileCollectionSchema("main table Tag (list, id):\n  name: Text\n  list: List (inverse List.tags[])\n\ntable List:\n  name: Text\n\nenum Status:\n  A\n  B\n\nre Status:\n  A @stored(\"a\")\n")
        #expect(result.diagnostics == [])
        let tag = result.models.first { $0.name == "Tag" }
        #expect(tag?.main == true)
        #expect(tag?.key == ["list", "id"])
        #expect(result.models.first { $0.name == "Status" }?.schemaRows.first?.stored == "a")
        #expect(compileCollectionSchema("table A:\n  name: Text ~label(\"Name\")\n").diagnostics.map(\.code).contains("presentation-attribute"))
    }

    @Test("Limits and syntax errors carry positions")
    func syntaxErrors() {
        let broken = parseSchema("table Book:\n  title: Text\n  author: ?\n")
        #expect(broken.file == nil)
        #expect(broken.diagnostics.first?.code == "syntax")
        #expect(broken.diagnostics.first?.line == 3)
        let deep = String(repeating: "[", count: 40) + String(repeating: "]", count: 40)
        #expect(parseSchema("table A:\n  name: Text\n  ~views(\(deep))\n").diagnostics.first?.code == "limit")
        #expect(parseSchema(String(repeating: "x", count: 1_100_000)).diagnostics.first?.code == "limit")
    }
}

@Test("Converted schema lists keep membership on the declared side")
func nodeListStorage() throws {
    for modifier in ["ordered", "unordered"] {
        let schema = compileCollectionSchema("""
        main table Game:
          name: Text
        table List:
          name: Text
          games: \(modifier) Game[] (inverse Game.lists[])
        """, nodeSchema: true)
        try #require(schema.diagnostics.isEmpty, "\(schema.diagnostics)")
        let layout = try schemaLayout(schema, store: .files)
        let list = try #require(layout.first { $0.stores == "List" })
        #expect(list.columns.contains { $0.name == "games" && $0.array })
        #expect(layout.count == 2)
    }
}

/// Lists of practices: an ordered connection with fields of its own, in an existing database's names.
private let listsWithFields = """
    table Practice as "practices":
      name: Text as "title"

    table List:
      name: Text
      kind: Kind (inverse Kind.lists[]) = Plain
      items: ordered Practice[] (inverse Practice.lists[]):
        note: Text?
        since: Date = today
        tags: Text[]
      index name, created

    enum Kind:
      Plain as "plain"
      Special

    re List as "lists":
      items.since as "added_on"
      items as "list_practices" (items as "practice_id", lists as "list_id", position as "place")
    """

@Test("A connection's own fields are read, laid out and turned into rows and back")
func connectionFields() throws {
    let schema = compileCollectionSchema(listsWithFields)
    try #require(schema.diagnostics == [])
    #expect(schema.models.first { $0.name == "List" }?.indexes == [["name", "created"]])
    #expect(schema.models.first { $0.name == "Kind" }?.schemaRows.map(\.stored) == ["plain", nil])
    let database = try schemaLayout(schema, store: .database)
    #expect(database.map(\.name) == ["practices", "lists", "list_practices"])
    let join = try #require(database.last)
    #expect(join.columns.map(\.name) == ["list_id", "practice_id", "place", "note", "added_on", "tags", "created", "modified"])

    func member(_ key: String, _ fields: [String: JSONValue]) -> JSONValue { .object(["key": .string(key), "fields": .object(fields)]) }
    func row(_ id: String, _ fields: [String: JSONValue]) -> SchemaLogicalRow {
        SchemaLogicalRow(key: [SchemaKeyPart(name: "id", value: .string(id))], fields: fields, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-02T00:00:00.000Z")
    }
    let items: [JSONValue] = [
        member("q", ["since": .string("2026-12-31"), "tags": .array([.string("a"), .string("b")])]),
        member("p", ["since": .string("2026-12-30"), "note": .string("first")]),
    ]
    let tables: SchemaLogicalTables = [
        "Practice": [row("p", ["name": .string("P")]), row("q", ["name": .string("Q")])],
        "List": [row("l", ["name": .string("L"), "kind": .string("Plain"), "items": .array(items)])],
    ]
    for store in [SchemaStore.database, .files] {
        let layout = try schemaLayout(schema, store: store)
        let rows = try schemaRowsFromLogical(schema, layout: layout, tables: tables)
        #expect(try schemaLogicalFromRows(schema, layout: layout, rows: rows, now: "") == tables)
    }
    let files = try schemaLayout(schema, store: .files)
    let rows = try schemaRowsFromLogical(schema, layout: files, tables: tables)
    #expect(try checkRows(schema, rows).isEmpty)

    // A pair is named by its key, from a bare key or a whole member.
    let key = #"[["id","l"]]"#
    let moved = try applyRowEdits(schema, rows, [.move(table: "List", row: key, field: "items", member: .string("p"), after: nil, at: nil)])
    #expect(moved["lists"]?.first?["items"] == .array([items[1], items[0]]))
    let removed = try applyRowEdits(schema, rows, [.disconnect(table: "List", row: key, field: "items", member: member("q", [:]), at: nil)])
    #expect(removed["lists"]?.first?["items"] == .array([items[1]]))
    #expect(throws: RowEditError.self) {
        try applyRowEdits(schema, rows, [.connect(table: "List", row: key, field: "items", member: member("p", ["since": .string("2027-01-01")]), at: nil)])
    }
    let bare = try applyRowEdits(schema, removed, [.connect(table: "List", row: key, field: "items", member: .string("q"), at: nil)])
    #expect(try checkRows(schema, bare).map(\.code) == ["bad-value"]) // `since` is required, and a row edit adds no defaults
}

@Test("Storage words and connection fields in the wrong place are reported")
func misplacedStorage() {
    func codes(_ source: String) -> [String] { compileCollectionSchema(source).diagnostics.map(\.code) }
    let tables = "table A:\n  name: Text\n  bs: unordered B[] (inverse B.as[])\n\ntable B:\n  name: Text\n"
    #expect(codes(tables + "\nre A:\n  bs as array \"b_ids\"\n") == [])
    #expect(codes(tables + "\nre B:\n  as as array \"a_ids\"\n") == ["invalid-array"])
    #expect(codes(tables + "\nre A:\n  bs as \"t\" (nope as \"x\")\n") == ["invalid-join-column"])
    #expect(codes(tables.replacingOccurrences(of: "unordered ", with: "")) == ["syntax"])
    #expect(codes("table A:\n  name: Text\n  b: B (inverse B.as[]):\n    since: Date\n\ntable B:\n  name: Text\n") == ["connection-fields"])
    #expect(codes("enum E:\n  A as \"x\"\n  B as \"x\"\n") == ["duplicate-stored"])
}

@Test("Deleting a row takes it out of the rows that hold it, and its connections with it")
func deletingARow() throws {
    let schema = compileCollectionSchema("""
        main table Game:
          name: Text
          after: Game? (inverse Game.sequels[])
          likes: unordered Person[] (inverse Person.likedGames[])

        table List:
          name: Text
          games: ordered Game[] (inverse Game.lists[])

        table Review:
          game: Game (inverse Game.reviews[])
          text: Text
        """, nodeSchema: true)
    try #require(schema.diagnostics == [])
    let layout = try schemaLayout(schema, store: .files)
    func row(_ id: String, _ fields: [String: JSONValue]) -> SchemaLogicalRow {
        SchemaLogicalRow(key: [SchemaKeyPart(name: "id", value: .string(id))], fields: fields, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-02T00:00:00.000Z")
    }
    let tables: SchemaLogicalTables = [
        "Game": [row("a", ["name": .string("A"), "likes": .array([.string("tr_x")])]), row("b", ["name": .string("B"), "after": .string("a")]), row("c", ["name": .string("C")])],
        "List": [row("l", ["name": .string("L"), "games": .array([.string("b"), .string("a")])]), row("m", ["name": .string("M"), "games": .array([.string("b")])])],
        "Review": [row("r", ["game": .string("c"), "text": .string("Good")])],
    ]
    let collection = WorkspaceCollectionRows(schema: schema, rows: try schemaRowsFromLogical(schema, layout: layout, tables: tables))
    let at = "2027-01-02T00:00:00.000Z"
    let deletion = try RowDeletion(of: #"[["id","a"]]"#, in: "Game", from: collection, at: at)
    #expect(deletion.releases == [.init(table: "Game", count: 1), .init(table: "List", count: 1)])
    #expect(deletion.deletes == [])
    let left = try applyRowEdits(schema, collection.rows, deletion.edits)
    #expect(try checkRows(schema, left).isEmpty)
    #expect(left["Game"]?.map { $0["id"] } == [.string("b"), .string("c")])
    #expect(left["List"]?.map { $0["games"] } == [.array([.string("b")]), .array([.string("b")])])
    // The plain deletion alone is what the host refuses.
    #expect(try !checkRows(schema, applyRowEdits(schema, collection.rows, [.delete(table: "Game", row: #"[["id","a"]]"#)])).isEmpty)
    // A review can't be without its game.
    #expect { try RowDeletion(of: #"[["id","c"]]"#, in: "Game", from: collection, at: at) } throws: { ($0 as? RowEditError)?.message.contains("Review") == true }
    #expect(throws: RowEditError.self) { try RowDeletion(of: #"[["id","gone"]]"#, in: "Game", from: collection, at: at) }
}

@Test("A schema's own mutation for deleting a row is found")
func deletingMutation() throws {
    let source = """
        main table Game:
          name: Text

        mutation rename(g: Game, name: Text):
          g.name = name

        mutation remove(g: Game) as Game.delete:
          not g
        """
    let views = try BeetleViews(path: "/schema.beetle", files: ["/schema.beetle": source])
    let found = try #require(try views.rowAction("delete", of: "Game"))
    #expect(found.name == "remove" && found.parameters == ["g"])
    #expect(try views.rowAction("edit", of: "Game") == nil)
}
