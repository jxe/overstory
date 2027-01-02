import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { modelLayer } from "@ovst/beetle/tables";
import { checkView, compileSchema, formatPage, formatView, parseView, viewBlocks, withoutBroken, type ElementPlan } from "@ovst/beetle";
import type { Expr } from "../../packages/beetle/src/ast.ts";
import { exampleFiles, beetleVectors } from "../support/beetle-vectors.ts";

const files = exampleFiles();
const read = (path: string) => files[path];
const check = (path: string) => checkView(files[path]!, { path, read });
const sources = (dir: string) => Object.keys(files).filter((p) => p.startsWith(dir));

describe("beetle examples", () => {
  for (const path of [...sources("/supplies/"), ...sources("/games/")]) {
    test(`${path} checks clean`, () => {
      expect(check(path).diagnostics).toEqual([]);
    });
  }
});

// A file without `// expect:` lines is a helper the others use, and checks clean.
describe("beetle broken examples", () => {
  for (const path of sources("/invalid/")) {
    test(`${path} reports exactly what it expects, at or after each expect`, () => {
      const lines = files[path]!.split("\n");
      const expected = lines
        .flatMap((line, i) => {
          const m = /^\s*\/\/ expect: ([a-z-]+)$/.exec(line);
          if (!m) return [];
          // The diagnostic is on the next line that isn't another expect comment.
          let at = i + 1;
          while (/^\s*\/\/ expect:/.test(lines[at] ?? "")) at += 1;
          return [`${at + 1} ${m[1]}`];
        })
        .sort();
      const own = check(path).diagnostics.filter((d) => !d.path);
      expect(own.map((d) => d.code).sort()).toEqual(expected.map((e) => e.split(" ")[1]!).sort());
      for (const d of own) expect(expected.some((e) => e.endsWith(" " + d.code) && Number(e.split(" ")[0]) <= d.line)).toBe(true);
    });
  }
});

describe("beetle schemas", () => {
  test("Supplies' schema.beetle checks clean and keeps its defaults out of the tables", () => {
    const beetle = compileSchema(files["/supplies/data/schema.beetle"]!);
    expect(beetle.diagnostics).toEqual([]);
    expect(beetle.defaults).toEqual({ "List.contributors": { first: expect.objectContaining({ kind: "name", name: "today" }) } });
  });

  test("defaults, state tables and the schema's own views leave the data layer alone", () => {
    const base = "main table Note:\n  text: Text\n";
    const more = "main table Note:\n  text: Text = \"\"  // a default\n\nmy table Pin:\n  note: Note\n\nview Recent():\n  <Rows for={n in Note}>\n    <Text>{n.text}</Text>\n  </Rows>\n";
    expect(modelLayer(compileSchema(more))).toEqual(modelLayer(compileSchema(base)));
  });

  test("data tables belong in schema.beetle", () => {
    const result = checkView("table Note:\n  text: Text\n", { path: "/Notes.beetle" });
    expect(result.diagnostics.map((d) => d.code)).toEqual(["data-table-outside-schema"]);
  });

  test("a schema.beetle checks its own tables, and its views read them", () => {
    const result = checkView(files["/supplies/data/schema.beetle"]!, { path: "/supplies/data/schema.beetle", read });
    expect(result.diagnostics).toEqual([]);
    expect(result.views.map((v) => v.name)).toEqual(["ByOwner"]);
    expect(result.views[0]!.plan).toMatchObject({ type: "Section", for: [{ name: "owner", source: { path: { model: "List" }, fields: ["owner"] } }] });
    const broken = checkView("table A:\n  b: B\n", { path: "/schema.beetle" });
    expect(broken.diagnostics.map((d) => d.code)).toEqual(["unknown-type"]);
  });
});

describe("beetle formatting", () => {
  test("a view's several elements keep their order, comments and blank lines", () => {
    const view = "view:\n  // The title.\n  <Text>A</Text>\n\n  // Below it.\n  <Row>             | each l in List\n    <Text>{l.name}</Text>\n  </Row>\n  <Text>None</Text>  | else\n  // The end.\n";
    expect(formatView(formatView(view))).toBe(formatView(view));
    expect(formatView(view).split("\n").filter((line) => !line.includes("|")).join("\n")).toBe(view.split("\n").filter((line) => !line.includes("|")).join("\n"));
    const block = "<Text>A</Text>\n// Below it.\n<Text>B</Text>\n\nview Late:\n  <Text>C</Text>\n";
    expect(formatView(block)).toBe(block);
    expect(parseView(block).file.declarations.map((d) => d.decl.kind)).toEqual(["element", "view"]);
  });

  for (const path of Object.keys(files).filter((p) => p !== "/invalid/syntax.beetle")) {
    test(`${path} is in the conventional form`, () => {
      const format = path.endsWith(".md") ? (text: string) => formatPage(text, formatView) : formatView;
      expect(format(files[path]!)).toBe(files[path]!);
    });
  }

  test("a page's blocks are formatted and its prose kept", () => {
    const page = "# Title\n\nSome *prose*.\n\n```view\nview   Late( ) :\n  <Text   if={ not  page.done }>late</Text>\n```\n";
    expect(formatPage(page, formatView)).toBe("# Title\n\nSome *prose*.\n\n```view\nview Late:\n  <Text>late</Text>  | if not page.done\n```\n");
  });

  test("formatting keeps comments, lines up fields and connections, and wraps long facts", () => {
    const source = [
      "table Tag (list, id):  // why",
      "  name: Text",
      "  color:   Text?",
      "  list: List <-> tags[]",
      "  practices: Practice[] <-> tags[]",
      "",
      "mutation m(l: List, longName: Text):",
      "  if me == null:",
      "    unauthorized",
      "  List(name: longName, about: longName, visibility: Public, kind: Standard, openToEdits: true, owner: me)",
      "",
    ].join("\n");
    expect(formatView(source)).toBe([
      "table Tag (list, id):  // why",
      "  name:      Text",
      "  color:     Text?",
      "  list:      List <-> tags[]",
      "  practices: Practice[] <-> tags[]",
      "",
      "mutation m(l: List, longName: Text):",
      "  if me = null:",
      "    unauthorized",
      "  List(name: longName, about: longName, visibility: Public, kind: Standard, openToEdits: true,",
      "       owner: me)",
      "",
    ].join("\n"));
  });

  test("fields take a colon, and a field may be named seed", () => {
    const source = "main table A:\n  seed: Text\n  name: unique Text\n";
    expect(formatView(source)).toBe(source);
    expect(compileSchema(source).diagnostics).toEqual([]);
    expect(parseView("main table A:\n  name Text\n").diagnostics.map((d) => d.code)).toEqual(["syntax"]);
  });

  test("imports put the file first", () => {
    const source = 'from parts/cards.beetle import Card as PlainCard, Avatar\nimport "data/schema.beetle"\n';
    expect(formatView(source)).toBe("from parts/cards.beetle import Card as PlainCard, Avatar\nimport data/schema.beetle\n");
    expect(parseView('use "data/schema.beetle"\n').diagnostics.map((d) => d.code)).toEqual(["syntax"]);
  });

  test("qualified inverses and page roles preserve the checked model through formatting", () => {
    const source = `main table Game as "games":
  name: Text as "label" as title and path
  notes: Markdown? as body
  authors: unordered Person[] (inverse Person.games[])
  parent: Game? (inverse ordered Game.children[])

table List:
  games: ordered Game[] (inverse Game.lists[])
`;
    const schema = compileSchema(source);
    expect(schema.diagnostics).toEqual([]);
    expect(schema.models.find(model => model.name === "Game")).toMatchObject({ title: "name", path: "name", body: "notes" });
    const formatted = formatView(source);
    expect(formatted).toContain("ordered Game[] (inverse Game.lists[])");
    expect(formatted).toContain('Text as "label" as title and path');
    expect(formatted).toContain('main table Game as "games":');
    expect(modelLayer(compileSchema(formatted))).toEqual(modelLayer(schema));
    for (const invalid of ["Game[] (inverse Game.lists[])", "ordered Game[] (inverse List.lists[])", "ordered Game[] (inverse ordered Game.lists[])"]) {
      expect(parseView(source.replace("ordered Game[] (inverse Game.lists[])", invalid)).diagnostics).not.toEqual([]);
    }
  });

  test("a connection is a field that names its other end", () => {
    const source = [
      "main table List:",
      "  name:  Text",
      "  owner: Person <-> ownedLists[]",
      "  games: ordered Game[] <-> lists[] as array",
      "",
      "table Game:",
      "  name: Text",
      "",
      "connection table Item:",
      "  list: List <-> ordered items[]",
      "  game: Game <-> items[]",
      "",
    ].join("\n");
    expect(formatView(source)).toBe(source);
    const schema = compileSchema(source);
    expect(schema.diagnostics).toEqual([]);
    expect(parseView("A.x <-> B.y[]\n").diagnostics.map((d) => d.code)).toEqual(["syntax"]);
  });

  test("a data view's record stays on one line only when it was written on one", () => {
    const source = "view A(o: Person):{\n  x: [ for={l in List} limit={2} orderBy={l.name}\n // most\n {name, size: count(l.items)}]\n  // note\n\n  y: 1, z: if={ o != null } { a: 2 }\n  by: o.friend{name}, owner: {\n name }}\n";
    const formatted = `view A(o: Person):
  {
    x: [
      // most
      { name, size: count(l.items) }  | each l in List, sort by l.name, limit 2
    ]
    // note

    y: 1
    z: { a: 2 }                       | if o != null
    by: o.friend { name }
    owner: {
      name
    }
  }
`;
    expect(formatView(source)).toBe(formatted);
    expect(formatView(formatted)).toBe(formatted);
    // The forms stored views may still use, attributes after the record and no colon, are read and rewritten.
    expect(formatView("view A(o: Person) {\n  x: { name } orderBy={l.name} for={l in List}\n  z: { a: 2 } if={o != null}\n}\n"))
      .toBe("view A(o: Person):\n  {\n    x: [\n      { name }   | each l in List, sort by l.name\n    ]\n    z: { a: 2 }  | if o != null\n  }\n");
  });

  test("a list's note is beside its record, and may still be beside the whole list", () => {
    const formatted = `view A:
  {
    x: [
      { name, owner: { name } }  | each l in List
    ]
    y: [
      {                          | each l in List
        name
        items: [
          { name }               | each p in l.items
        ]
      }
    ]
  }
`;
    expect(parseView(formatted).diagnostics).toEqual([]);
    expect(formatView(formatted)).toBe(formatted);
    expect(formatView("view A:\n  {\n    x: [{ name, owner: { name } }]  | each l in List\n    y: [{  | each l in List\n      name\n      items: [{ name }]  | each p in l.items\n    }]\n  }\n")).toBe(formatted);
  });

  test("a comma sets a clause off on one line, and may be left out", () => {
    const written = (rows: string, note: string) => `let top = all l in ${rows}\n\nview:\n  <Column>\n    <Card l={l} />  | each l in ${note}\n    <Text>x</Text>  | each a in l.as, b in a.bs, sort by b.name, limit 3\n  </Column>\n`;
    const formatted = written("List where l.n > 1, l.limit = 2, sort by l.n desc, l.name, limit 3", "top");
    expect(formatView(written("List where l.n > 1, l.limit = 2 sort by l.n desc, l.name limit 3", "top"))).toBe(formatted);
    expect(formatView(formatted)).toBe(formatted);
    expect(formatView(written("List,\n  sort by l.n,\n  limit 3", "top,\n                    |   sort by l.n"))).toBe(written("List, sort by l.n, limit 3", "top, sort by l.n"));
  });

  test("the forms a view had before notes are read, and written as notes", () => {
    const source = `rule mine(l: List):
  l.owner = me

view(q: Text):
  <Column>
    <Card l={l}
      for={l in List}
      where={q in l.name, mine(l)}
      orderBy={l.modified desc, l.name}
      limit={20}
      else={<Text>None</Text>}
    />
    <Rows for={l in List} group={l.owner} orderBy={l.name}>
      <Text>{l.name} \\| {l.about}</Text>
    </Rows>
    <Text if={q = ""} else={<Text if={q = "a"}>a</Text>}>b</Text>
  </Column>

mutation tidy(row: List) for List.update:
  for p in row.items where p.name = "":
    not p in row.items
`;
    const formatted = `let mine(l: List) = (l.owner = me)

view(q: Text):
  <Column>
    <Card l={l} />                                     | each l in List
                                                       |   where q in l.name, mine(l)
                                                       |   sort by l.modified desc, l.name
                                                       |   limit 20
    <Text>None</Text>                                  | else
    <Rows group={l.owner}>                             | each l in List, sort by l.name
      <Text>{l.name} \\| {l.about}</Text>
    </Rows>
    <Text else={<Text if={q = "a"}>a</Text>}>b</Text>  | if q = ""
  </Column>

mutation tidy(row: List) as List.update:
  each p in row.items where p.name = "":
    not p in row.items
`;
    expect(formatView(source)).toBe(formatted);
    expect(formatView(formatted)).toBe(formatted);
  });

  test("a source with syntax errors isn't formatted", () => {
    expect(() => formatView("view(:\n  <Text/>\n")).toThrow();
  });
});

describe("beetle parsing", () => {
  test("expressions follow the spec's precedence", () => {
    const written = (line: string) => formatView(`let r(a, b, c) =\n  ${line}\n  c\n`).split("\n")[1]!.trim();
    const shape = (line: string): string => {
      const decl = parseView(`rule r(a, b, c):\n  ${line}\n`).file.declarations[0]!.decl;
      const first = decl.kind === "rule" ? decl.body[0]! : null;
      const go = (e: Expr): string => e.kind === "binary" ? `(${go(e.left)} ${e.operator} ${go(e.right)})` : e.kind === "unary" ? `(${e.operator} ${go(e.operand)})`
        : e.kind === "name" ? e.name : e.kind === "literal" ? String(e.value) : e.kind;
      return first?.kind === "condition" ? go(first.condition) : "";
    };
    // Loosest first: or, and, not, comparison, in, ??, +, *.
    expect(shape("a or b and not c = 1 + 2 * 3 ?? 4")).toBe("(a or (b and (not (c == ((1 + (2 * 3)) ?? 4)))))");
    expect(shape("not a in b = c")).toBe("(not ((a in b) == c))");
    expect(written("(a or b) and c")).toBe("(a or b) and c");
    expect(written("(a = b) in c and (not a) = b")).toBe("(a = b) in c and (not a) = b");
    // Older spellings are written as they are now.
    expect(written("a in b.x and b.y excludes a == c")).toBe("a in b.x and (not a in b.y) = c");
    expect(written("a ∉ b.z")).toBe("a ∉ b.z");
  });

  test("a header's `:` ends its line, and old forms say what to write", () => {
    const codes = (text: string) => parseView(text).diagnostics.map((d) => d.message);
    expect(codes("view(): <Text/>\n")[0]).toContain("Nothing follows ':'");
    expect(codes("model List:\n  name Text\n")[0]).toContain("Write `table`");
    expect(codes("r(a): a == 1\n")[0]).toContain("let r(…) =");
  });

  test("element text collapses whitespace; spans are 1-based", () => {
    const { file, diagnostics } = parseView("view():\n  <Text>\n    {a}  and\n    {b}\n  </Text>\n");
    expect(diagnostics).toEqual([]);
    const decl = file.declarations[0]!.decl;
    if (decl.kind !== "view") throw new Error("expected a view");
    const child = decl.body!.children![0]!;
    expect(child.kind).toBe("text");
    if (child.kind === "text") expect(child.parts.map((p) => (typeof p === "string" ? p : "{}"))).toEqual(["{}", " and ", "{}"]);
    expect(decl.body!.span).toMatchObject({ line: 2, column: 3, endLine: 5, endColumn: 10 });
  });

  test("a view without parameters leaves out its ()", () => {
    const short = "view:\n  <Text>a</Text>\n\nview Late:\n  <Text>b</Text>\n\nview Data:\n  {\n    a: 1\n  }\n";
    const { file, diagnostics } = parseView(short);
    expect(diagnostics).toEqual([]);
    expect(file.declarations.map((d) => d.decl.kind === "view" && [d.decl.name, d.decl.params])).toEqual([[null, []], ["Late", []], ["Data", []]]);
    expect(formatView(short)).toBe(short);
    expect(formatView(short.replaceAll(/^(view.*):$/gm, "$1():"))).toBe(short);
    expect(parseView("mutation go:\n  let x = 1\n").diagnostics[0]!.message).toBe("Expected '('");
  });

  test("a broken declaration doesn't hide the next", () => {
    const { file, diagnostics } = parseView("view(:\n  <Text/>\n\nview Ok():\n  <Text/>\n");
    expect(diagnostics.map((d) => [d.line, d.code])).toEqual([[1, "syntax"]]);
    expect(file.declarations.map((d) => d.decl.kind)).toEqual(["view"]);
  });

  test("a page without its broken declarations keeps its lines and numbers", () => {
    const page = "# A\n\n```view\nimport x.beetle\n\n<Text>{b\n</Text>\n```\n\n```view\n<Text>c</Text>\n\nview Late():\n  <Text/>\n```\n";
    const { text, broken } = withoutBroken(page, [{ code: "syntax", message: "No", line: 7, column: 1 }, { code: "x", message: "Bad", line: 14, column: 3 }]);
    expect(text).toBe("# A\n\n```view\nimport x.beetle\n\n<Text/>\n\n```\n\n```view\n<Text>c</Text>\n\n\n\n```\n");
    expect([...broken].map(([name, d]) => [name, d.line])).toEqual([["#1", 4], ["Late", 4]]);
  });

  test("an element of its own closes in the first column", () => {
    const text = "<Column>\n  <Text>a</Text>\n</Column>\n\nview Late:\n  <Text>b</Text>\n";
    const { file, diagnostics } = parseView(text);
    expect(diagnostics).toEqual([]);
    expect(file.declarations.map((d) => d.decl.kind)).toEqual(["element", "view"]);
    expect(formatView(text)).toBe(text);
    expect(parseView("<Image\n  src=\"a\"\n/>\n").diagnostics).toEqual([]);
  });

  test("view blocks are found by their info string, with their page lines", () => {
    const blocks = viewBlocks("# A\n\n```js\nx\n```\n\n```view\n<Text/>\n```\n");
    expect(blocks).toEqual([{ text: "<Text/>", indent: 0, line: 8 }]);
  });

  test("a view block in a list item is read without the item's indentation", () => {
    const page = "- a\n  ```view\n  <Column>\n    <Text/>\n  </Column>\n  ```\n";
    expect(viewBlocks(page)).toEqual([{ text: "<Column>\n  <Text/>\n</Column>", indent: 2, line: 3 }]);
    expect(formatPage(page, (text) => text + "\n")).toBe(page);
  });
});

function find(plan: ElementPlan | null, type: string): ElementPlan[] {
  if (!plan) return [];
  return [...(plan.type === type ? [plan] : []), ...(plan.children ?? []).flatMap((c) => find(c, type)), ...find(plan.else ?? null, type)];
}

describe("beetle plans", () => {
  test("Profile: a person by id, their practices, and collaborators joined through p", () => {
    const [view] = check("/supplies/Profile.beetle").views;
    expect(view!.params).toEqual([{ name: "id", type: "Text", arity: "one" }]);
    const plan = view!.plan!;
    expect(plan.for).toEqual([{ name: "person", source: { model: "Person" } }]);
    expect(plan.where).toEqual([{ op: "==", args: [{ path: { name: "person" }, fields: ["id"] }, { param: "id" }] }]);
    expect(plan.children!.slice(0, 2).map((c) => c.reads)).toEqual([[{ path: { name: "person" }, fields: ["name"] }], [{ path: { name: "person" }, fields: ["handle"] }]]);
    const avatars = find(plan, "Avatar");
    // p joins without multiplying the avatar: it appears once per collaborator.
    expect(avatars[0]!.expandsBy).toEqual(["other"]);
    expect(avatars[0]!.draws).toMatchObject({ view: "Avatar", from: "/supplies/parts/cards.beetle", args: { person: { name: "other" } } });
    // The Text that shows both names expands by both.
    expect(find(plan, "Text").find((t) => t.for)!.expandsBy).toEqual(["p", "other"]);
    // A rule is expanded in place; its two declarations are alternatives.
    const curated = find(plan, "ListCard").find((c) => c.orderBy)!;
    expect(curated.where).toEqual([{
      op: "or",
      args: [
        { op: "==", args: [{ path: { name: "l" }, fields: ["owner"] }, { name: "person" }] },
        { op: "in", args: [{ name: "person" }, { path: { name: "l" }, fields: ["contributors"] }] },
      ],
    }]);
  });

  test("Home: an enum value by name, ordered by a count and cut by the host", () => {
    const plan = check("/supplies/Home.beetle").views[0]!.plan!;
    expect(plan).toMatchObject({
      type: "ListCard",
      where: [{ op: "==", args: [{ path: { name: "l" }, fields: ["visibility"] }, { enum: "Visibility", value: "Public" }] }],
      orderBy: [{ value: { call: "count", args: [{ path: { name: "l" }, fields: ["reactions"] }] }, desc: true }],
      limit: { value: 12 },
    });
  });

  test("Practices: conditions and orderings that read state go to the client", () => {
    const view = check("/supplies/Practices.beetle").views[0]!;
    expect(view.state).toEqual([{ name: "q", kind: "state" }, { name: "sortBy", kind: "keep" }]);
    const card = view.plan!;
    expect(card.where).toBeUndefined();
    expect(card.clientWhere).toHaveLength(1);
    expect(card.clientOrderBy).toHaveLength(1);
    expect(card.for).toEqual([{ name: "p", source: { model: "Practice" } }]);
  });

  test("List: if on an element without for, split between host and client", () => {
    const plan = check("/supplies/List.beetle").views[0]!.plan!;
    expect(find(plan, "Button")[0]!.if).toHaveLength(2);
    expect(find(plan, "Row").find((r) => r.clientIf)!.clientIf).toEqual([{ state: "showTags" }]);
  });

  test("Timer: a state table is read on the client, and its mutation writes it", () => {
    const result = check("/supplies/Timer.beetle");
    expect(result.views[0]!.events).toEqual(["every 1s"]);
    expect(result.mutations[0]!.writes).toEqual([{ op: "insert", table: "Lap", fields: ["at", "label"] }]);
  });

  test("Feeds: a data view's plan follows its record", () => {
    const [byOwner] = check("/supplies/Feeds.beetle").views;
    expect(byOwner!.plan).toBeNull();
    const lists = byOwner!.data!.entries[0]!;
    expect(lists).toMatchObject({
      key: "lists",
      for: [{ name: "l", source: { model: "List" } }],
      where: [{ op: "==", args: [{ path: { name: "l" }, fields: ["owner"] }, { param: "owner" }] }],
      orderBy: [{ value: { path: { name: "l" }, fields: ["modified"] }, desc: true }],
      limit: { value: 20 },
    });
    expect("record" in lists && lists.record!.entries.map((e) => e.key)).toEqual(["name", "size", "owner", "practices"]);
    expect("record" in lists && lists.record!.entries[2]).toEqual({ key: "owner", field: "owner", record: { entries: [{ key: "name", field: "name" }, { key: "handle", field: "handle" }] } });
  });

  test("a page's blocks: unnamed views are #n, named ones keep their names", () => {
    expect(check("/supplies/Today.md").views.map((v) => v.name)).toEqual(["#1", "Late"]);
  });
});

describe("beetle imports", () => {
  const at = (text: string) => checkView(text, { path: "/supplies/renamed.beetle", read });
  const schema = "from data/schema.beetle import List as Shelf, Visibility as Seen\n\n";

  test("a table imported under another name is usable by it", () => {
    const result = at(schema + `rule mine(s: Shelf):
  s.owner == me

view Shelves(s: Shelf?):
  <Text for={l in Shelf} where={l.visibility == Public, mine(l)}>{l.name} {count(Shelf)} {count(Seen)}</Text>

view Data(id):
  { shelves: [for={l in Shelf} where={l.id == id} { name }] }

mutation make(name: Text, seen: Seen):
  Shelf(name: name, visibility: seen, kind: Standard, openToEdits: false, owner: me)
`);
    expect(result.diagnostics).toEqual([]);
    expect(result.mutations[0]!.writes).toEqual([expect.objectContaining({ op: "insert", table: "List" })]);
  });

  test("a name the file binds or declares shadows the imported one", () => {
    expect(at(schema + "view V():\n  <Text for={Shelf in Practice}>{Shelf.name}</Text>\n").diagnostics).toEqual([]);
    expect(at("from data/schema.beetle import Missing as Shelf\n").diagnostics.map((d) => d.code)).toEqual(["unknown-pick"]);
  });

  test("a renamed table of a used file reaches the file that draws its view", () => {
    const with2 = (p: string) => p === "/supplies/shelf.beetle" ? schema + "view Count():\n  <Text>{count(Shelf)}</Text>\n" : read(p);
    const result = checkView("import shelf.beetle\n\nview():\n  <Count />\n", { path: "/supplies/x.beetle", read: with2 });
    expect(result.diagnostics).toEqual([]);
  });
});

describe("beetle mutations", () => {
  test("a call's unnamed arguments come first, and none is given twice", () => {
    const codes = (call: string) => checkView(`import data/schema.beetle

mutation a(p: Practice, n: Int):
  p.name = "x"

view(id):
  <Button action={a(${call})} for={p in Practice} where={p.id == id}>Go</Button>
`, { path: "/supplies/args.beetle", read }).diagnostics.map((d) => d.code);
    expect(codes("p, 2")).toEqual([]);
    expect(codes("p, n: 2")).toEqual([]);
    expect(codes("n: 2, p: p")).toEqual([]);
    expect(codes("n: 2, p")).toEqual(["arguments"]);
    expect(codes("p, 2, p: p")).toEqual(["arguments"]);
  });

  const mutations = Object.fromEntries(check("/supplies/mutations.beetle").mutations.map((m) => [m.name, m]));

  test("all 13 Supplies mutations, plus the shared step", () => {
    expect(Object.keys(mutations).filter((n) => n !== "recordContributor")).toHaveLength(13);
  });

  test("a fact about a connection updates its field; one giving a whole key is an upsert, one without it a new row", () => {
    expect(mutations.toggleListReaction!.writes).toEqual([{ op: "update", table: "List", fields: ["reactions"] }]);
    const schema = "table List:\n  name: Text\n\ntable Item (list, slot):\n  list: List (inverse List.items[])\n  slot: Int\n  note: Text\n";
    const keyed = (fact: string) => checkView(`import schema.beetle\n\nmutation m(l: List):\n  ${fact}\n`, { path: "/m.beetle", read: (path) => (path === "/schema.beetle" ? schema : undefined) });
    expect(keyed('Item(list: l, slot: 1, note: "x")').mutations[0]!.writes).toEqual([{ op: "upsert", table: "Item", fields: ["list", "note", "slot"] }]);
    expect(keyed("not Item(list: l)").mutations[0]!.writes).toEqual([{ op: "delete", table: "Item" }]);
    expect(keyed('Item(list: l, note: "x")').diagnostics.map((d) => d.code)).toEqual(["fact-key"]);
    expect(mutations.createListTag!.writes).toEqual([{ op: "insert", table: "Tag", fields: ["color", "list", "name"] }]);
  });

  test("writes include what called mutations add; field lines are updates", () => {
    expect(mutations.setListPractice!.writes).toEqual([
      { op: "update", table: "List", fields: ["contributors", "items"] },
    ]);
    expect(mutations.reorderList!.writes).toEqual([{ op: "update", table: "List", fields: ["contributors", "items"] }]);
    expect(mutations.reorderList!.params).toEqual([
      { name: "l", type: "List", arity: "one" },
      { name: "practices", type: "Practice", arity: "many" },
    ]);
  });

  test("let names and public errors are part of the result", () => {
    expect(mutations.createPractice!.lets).toEqual([{ name: "practice", table: "Practice" }]);
    expect(mutations.createPractice!.errors).toEqual(["forbidden"]);
    expect(mutations.toggleListReaction!.errors).toEqual(["missing"]);
  });
});

describe("beetle conformance vectors", () => {
  test("docs/overstory-spec/conformance/beetle.json is current", () => {
    const stored = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/overstory-spec/conformance/beetle.json"), "utf8"));
    expect(stored).toEqual(JSON.parse(JSON.stringify(beetleVectors())));
  });
});

describe("beetle schema limits and presentation", () => {

  test("a file over the token limit is rejected", () => {
    const source = "table Wide:\n" + Array.from({ length: 33_000 }, (_, i) => `  f${i}: Text\n`).join("");
    expect(parseView(source).diagnostics.map((d) => d.code)).toEqual(["limit"]);
  });

  test("a block that starts with ... adds fields and storage to a table", () => {
    const first = [
      "main table Game:", "  name:   Text as title", "  authors: unordered Person[] (inverse Person.games[])", "",
      "enum Status:", "  Draft", "  Done", "", "",
    ].join("\n");
    const whole = compileSchema(first + 'table Game as "games":\n  ...\n  status: Status (inverse Status.games[])\n  authors as array "author_ids"\n\n  index status\n\nenum Status:\n  ...\n  Draft as "draft"\n  Late\n');
    expect(whole.diagnostics).toEqual([]);
    const game = whole.models.find((m) => m.name === "Game")!;
    expect(game.fields.map((f) => f.name)).toEqual(["name", "authors", "status"]);
    expect(whole.connections.map((c) => [c.a.field, c.array ?? null])).toEqual([["authors", "author_ids"], ["status", null]]);
    expect(whole.models.find((m) => m.name === "Status")!.schemaRows.map((r) => [r.name, r.stored ?? null])).toEqual([["Draft", "draft"], ["Done", null], ["Late", null]]);
    const codes = (more: string) => compileSchema(first + more).diagnostics.map((d) => d.code);
    expect(codes('table Game:\n  ...\n  nope as "x"\n')).toEqual(["unknown-field"]);
    expect(codes("table Game:\n  ...\n  name: Text\n")).toEqual(["duplicate-field"]);
    expect(codes("enum Game:\n  ...\n  Chess\n")).toEqual(["table-addition"]);
    expect(codes("table Game (name):\n  ...\n  year: Int?\n")).toEqual(["table-addition"]);
    expect(codes("table Shelf:\n  ...\n  name: Text\n")).toEqual(["table-addition"]);
    // Without the line it is a second declaration, and the line goes first.
    expect(codes("table Game:\n  year: Int?\n")).toEqual(["duplicate-model"]);
    expect(parseView("table Game:\n  year: Int?\n  ...\n").diagnostics.map((d) => d.line)).toEqual([3]);
    // The older spelling is read, and written the new way.
    expect(formatView(first + 're Game:\n  name as "x"\n\nre Status:\n  Draft as "d"\n')).toContain('table Game:\n  ...\n  name as "x"\n\nenum Status:\n  ...\n  Draft as "d"\n');
  });

  test("~views keeps names with attributes, paths and quoted mentions", () => {
    const source = [
      "main table Game:",
      "  name:   Text",
      "  status: Status <-> games[]",
      "",
      "enum Status:",
      "  color: Text?",
      "  Draft",
      '  "In review" { color: "#bd861a" }',
      "",
      "table Game:",
      "  ...",
      '  ~views([{ label: "By game", line: [status ~bullet, name, name ~label("title")], sort: modified }])',
      "",
    ].join("\n");
    expect(formatView(source)).toBe(source);
    const schema = compileSchema(source);
    expect(schema.diagnostics).toEqual([]);
    const game = schema.models.find((m) => m.name === "Game")!;
    expect(JSON.stringify(game)).toContain('"bullet"');
    // A value's color is data, which the list views read as its color.
    const status = schema.models.find((m) => m.name === "Status")!;
    expect(status.schemaRows.map((r) => [r.name, r.color ?? null])).toEqual([["Draft", null], ["In review", "#bd861a"]]);
  });

  test("a color is a field, not an attribute; only ~views is left of ~", () => {
    const schema = compileSchema([
      "main table Tag:",
      "  color: Text ~color",
      "  name:  Text ~label(\"Name\")",
      "",
      "enum Status:",
      '  Draft ~color("#9aa0aa")',
      "",
    ].join("\n"));
    expect(schema.diagnostics.filter((d) => d.code === "presentation-attribute").map((d) => d.line)).toEqual([2, 3, 6]);
    const tag = compileSchema("main table Tag:\n  color: Text\n");
    expect(tag.models.find((m) => m.name === "Tag")!.fields.find((f) => f.name === "color")!.color).toBe(true);
  });
});

describe("beetle editor support", () => {
  const editors = join(import.meta.dir, "../../packages/beetle/editors");
  test("Zed's queries are the tree-sitter grammar's", () => {
    const queries = join(editors, "tree-sitter-beetle/queries");
    for (const name of readdirSync(queries)) {
      expect(readFileSync(join(editors, "zed/languages/beetle", name), "utf8")).toBe(readFileSync(join(queries, name), "utf8"));
    }
  });

  test("Zed colors a note as it does other code, under names of its own", () => {
    const patterns = (text: string) => text.slice(text.indexOf("(comment)"));
    const main = readFileSync(join(editors, "zed/languages/beetle/highlights.scm"), "utf8");
    const notes = readFileSync(join(editors, "zed/languages/beetle-notes/highlights.scm"), "utf8");
    expect(patterns(notes)).toBe(patterns(main).replace(/(?<!")@([a-z]+)(?:\.[a-z]+)*/g, "@$1.margin"));
  });

  test("the TextMate grammars are JSON with the scopes the extension names", () => {
    const grammar = JSON.parse(readFileSync(join(editors, "vscode/syntaxes/beetle.tmLanguage.json"), "utf8"));
    expect(grammar.scopeName).toBe("source.beetle");
    const markdown = JSON.parse(readFileSync(join(editors, "vscode/syntaxes/beetle-markdown.tmLanguage.json"), "utf8"));
    expect(markdown.scopeName).toBe("markdown.beetle.codeblock");
  });
});

test("a page's code version covers its view blocks, not its prose (§6)", async () => {
  const { codeVersion } = await import("@ovst/beetle");
  const page = (prose: string) => `# Today\n\n${prose}\n\n\`\`\`view\n<Text>hi</Text>\n\`\`\`\n`;
  const version = (text: string) => codeVersion(new Map([["/Today.md", text], ["/List.beetle", "view():\n  <Text>x</Text>\n"]]));
  expect(await version(page("one"))).toBe(await version(page("two")));
  expect(await version(page("one"))).not.toBe(await version(page("one").replace("hi", "ho")));
});
