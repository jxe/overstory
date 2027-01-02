// Connections with fields of their own (spec 2.1, Connections): what a pair holds, read and
// written from either end, in memory and in SQLite, and how stores and the tree keep it.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutOf, logicalFromRows, rowsFromLogical, setupSql, validateRow, type RowsByTable } from "@ovst/beetle/tables";
import { applyRowOperations, changedCollectionRows, checkLogicalTables, compileCollectionSchemas, compileLogicalSchema, encodeCollection, loadCollection, mergeCollectionRows, validateRow as validateStored } from "@ovst/collection-schema";
import { editedLogical } from "@ovst/beetle";
import { logicalRowKey, type LogicalRow as TreeRow } from "@ovst/protocol";
import { CollectionDatabase } from "../../packages/overstoryd/src/collection-databases.ts";
import { checkView, compileProgram, compileSchema, Evaluator, formatView, runMutation, Store, StoreSchema } from "@ovst/beetle";
import { SQLiteStore, SQLiteWriteStore } from "@ovst/beetle/sqlite";

const SCHEMA = `table Guide:
  name:    Text
  editors: unordered Person[] (inverse Person.editableGuides[]):
    since: Date = today  // when they joined
    roles: Text[]
  tags:    ordered Tag[] (inverse Tag.guides[]):
    weight: Int
    note:   Text?
  see:     unordered Guide[] (inverse Guide.seenFrom[])

table Tag:
  name: Text
`;
const APP = `import schema.beetle

view Editors(g: Guide):
  {
    editors: [
      {                                               | each (person, pair) in g.editors
        id: person.id                                 |   where pair.since > "2020-01-01"
        since: pair.since                             |   sort by pair.since
        roles: pair.roles
      }
    ]
    recent: count((p, pair) in g.editors where pair.since > "2025-01-01")
    tags: [
      { name, weight: pair.weight, note: pair.note }  | each (t, pair) in g.tags
    ]
  }

view Mine(who: Person):
  {
    guides: [
      { name, since: pair.since }  | each (g, pair) in who.editableGuides
    ]
  }

view All:
  {
    guides: [
      { name, tag: t.name, weight: pair.weight }  | each g in Guide, (t, pair) in g.tags
    ]                                             |   sort by pair.weight
  }

view Drawn(g: Guide):
  <Column>
    <Text>{person.id} since {pair.since}</Text>  | each (person, pair) in g.editors
  </Column>

mutation setEditors(g: Guide, people: Person[]):
  g.editors = people

mutation addEditor(g: Guide, person: Person, since: Date?):
  if since != null:
    person in g.editors with since: since
  if since = null:
    person in g.editors

mutation removeEditor(g: Guide, person: Person):
  not person in g.editors

mutation restart(g: Guide):
  each (person, pair) in g.editors where pair.since < "2025-01-01":
    pair.since = today

mutation setTags(g: Guide, tags: Tag[]):
  g.tags = tags

mutation addTag(g: Guide, t: Tag, weight: Int):
  t in g.tags with weight: weight

mutation addTagBare(g: Guide, t: Tag):
  g.name = "changed"
  t in g.tags

mutation fromTag(g: Guide, t: Tag, weight: Int):
  g in t.guides with weight: weight

mutation both(g: Guide, person: Person):
  person in g.editors
  not person in g.editors

mutation dropAndKeep(g: Guide, person: Person):
  g.editors = ^g.editors - person
  each (p, pair) in g.editors where p = person:
    pair.since = today
`;
const A = "tr_alice", B = "tr_bob", C = "tr_cara";
const files: Record<string, string> = { "/schema.beetle": SCHEMA, "/app.beetle": APP };
const program = compileProgram(APP, { path: "/app.beetle", read: (p) => files[p] });
const compiled = compileSchema(SCHEMA);
const layout = layoutOf(compiled, { store: "database" });
const T = "2026-01-01T00:00:00.000Z";
const times = { created: T, modified: T };

function rows(): RowsByTable {
  return {
    Guide: [{ id: "g1", name: "One", ...times }, { id: "g2", name: "Two", ...times }],
    Tag: ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase(), ...times })),
    Guide_editors: [
      { guide: "g1", person: A, since: "2024-05-01", roles: ["lead"], ...times },
      { guide: "g1", person: B, since: "2025-06-01", roles: [], ...times },
      { guide: "g2", person: A, since: "2019-01-01", roles: [], ...times },
    ],
    Guide_tags: [
      { guide: "g1", tag: "b", tags_position: 0, weight: 5, note: null, ...times },
      { guide: "g1", tag: "a", tags_position: 1, weight: 2, note: "x", ...times },
    ],
    Guide_see: [],
  };
}

function database(data: RowsByTable): Database {
  const db = new Database(":memory:", { strict: true });
  db.exec(setupSql(layout, "sqlite"));
  db.exec("pragma foreign_keys = off");
  for (const t of layout) {
    for (const row of data[t.name] ?? []) {
      const names = Object.keys(row);
      const cell = (v: unknown) => (typeof v === "boolean" ? Number(v) : Array.isArray(v) ? JSON.stringify(v) : v);
      db.query(`insert into "${t.name}" (${names.map((n) => `"${n}"`).join(", ")}) values (${names.map(() => "?").join(", ")})`).run(...names.map((n) => cell(row[n])) as never[]);
    }
  }
  return db;
}

const context = { me: A, now: new Date("2026-12-31T10:00:00Z") };
const schema = new StoreSchema(program.checker.schemas.get("/schema.beetle")!.result);
const inMemory = (data = rows()) => new Evaluator(program, new Map([["/schema.beetle", new Store(schema, data)]]), context);
const inSQLite = (data = rows()) => {
  const db = database(data);
  const store = new SQLiteStore(schema, db);
  return { ev: new Evaluator(program, new Map([["/schema.beetle", store]]), context), store, db };
};

/** A mutation's rows afterwards, the same in both stores, without times. */
function after(name: string, input: unknown, data = rows()): RowsByTable {
  const plain = (out: RowsByTable) => Object.fromEntries(Object.entries(out).map(([t, list]) => [t, list.map(({ created: _c, modified: _m, ...r }) => ({ ...r }))]));
  const memory = runMutation(inMemory(data), name, input, { mutationID: "m" });
  const { ev, db } = inSQLite(data);
  db.exec("begin");
  const sql = runMutation(ev, name, input, { mutationID: "m", writeTo: (store) => new SQLiteWriteStore(store, db) });
  const first = plain(memory.rows["/schema.beetle"]!), second = plain(sql.rows["/schema.beetle"]!);
  const shape = (r: RowsByTable) => Object.fromEntries(Object.entries(r).map(([t, list]) => [t, list.map((x) => ({ ...(t === "Guide_editors" ? { roles: [] } : {}), ...(t === "Guide_tags" ? { note: null } : {}), ...x }))]));
  expect(shape(second)).toEqual(shape(first));
  return shape(first);
}
function failure(name: string, input: unknown): string {
  const run = (ev: Evaluator, options = {}) => {
    try {
      runMutation(ev, name, input, { mutationID: "m", ...options });
      return "ok";
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  const first = run(inMemory());
  const { ev, db } = inSQLite();
  db.exec("begin");
  expect(run(ev, { writeTo: (store: Store) => new SQLiteWriteStore(store, db) })).toBe(first);
  return first;
}
const editors = (r: RowsByTable, guide = "g1") => Object.fromEntries(r.Guide_editors!.filter((x) => x.guide === guide).map((x) => [x.person, x.since]));
const tags = (r: RowsByTable) => r.Guide_tags!.filter((x) => x.guide === "g1").sort((a, b) => Number(a.tags_position) - Number(b.tags_position)).map((x) => `${x.tag}:${x.weight}`);

describe("connections with fields", () => {
  test("the examples check, and format to themselves", () => {
    expect(compiled.diagnostics).toEqual([]);
    expect(program.check.diagnostics).toEqual([]);
    expect(formatView(SCHEMA)).toBe(SCHEMA);
    expect(formatView(APP)).toBe(APP);
    expect(program.check.mutations.find((m) => m.name === "restart")!.writes).toEqual([{ op: "update", table: "Guide", fields: ["editors"] }]);
  });

  test("a pair's fields read from either end, filter and order, the same in memory and in SQLite", () => {
    const expected = {
      editors: [{ id: A, since: "2024-05-01", roles: ["lead"] }, { id: B, since: "2025-06-01", roles: [] }],
      recent: 1,
      tags: [{ name: "B", weight: 5, note: null }, { name: "A", weight: 2, note: "x" }],
    };
    expect(inMemory().data("Editors", { g: "g1" })).toEqual(expected);
    const { ev, store } = inSQLite();
    expect(ev.data("Editors", { g: "g1" })).toEqual(expected);
    expect(store.statements).toHaveLength(1);
    for (const e of [inMemory(), inSQLite().ev]) {
      expect(e.data("Mine", { who: A })).toEqual({ guides: [{ name: "One", since: "2024-05-01" }, { name: "Two", since: "2019-01-01" }] });
      expect(e.data("All", {})).toEqual({ guides: [{ name: "One", tag: "A", weight: 2 }, { name: "One", tag: "B", weight: 5 }] });
      expect(JSON.stringify(e.view("Drawn", { g: "g1" }))).toContain("tr_bob since 2025-06-01");
    }
  });

  test("assigning keeps the fields of members that stay, and gives new ones the defaults", () => {
    expect(editors(after("setEditors", { g: "g1", people: [A, C] }))).toEqual({ [A]: "2024-05-01", [C]: "2026-12-31" });
    const ordered = after("setTags", { g: "g1", tags: ["a", "b"] });
    expect(tags(ordered)).toEqual(["a:2", "b:5"]);
  });

  test("a fact updates a member's fields, or adds it, last when ordered", () => {
    expect(editors(after("addEditor", { g: "g1", person: A, since: "2026-02-02" }))).toEqual({ [A]: "2026-02-02", [B]: "2025-06-01" });
    expect(editors(after("addEditor", { g: "g1", person: A, since: null }))).toEqual({ [A]: "2024-05-01", [B]: "2025-06-01" });
    expect(editors(after("addEditor", { g: "g1", person: C, since: null }))[C]).toBe("2026-12-31");
    expect(tags(after("addTag", { g: "g1", t: "c", weight: 9 }))).toEqual(["b:5", "a:2", "c:9"]);
    expect(tags(after("fromTag", { g: "g1", t: "c", weight: 9 }))).toEqual(["b:5", "a:2", "c:9"]);
    expect(tags(after("fromTag", { g: "g1", t: "b", weight: 9 }))).toEqual(["b:9", "a:2"]);
    expect(editors(after("removeEditor", { g: "g1", person: A }))).toEqual({ [B]: "2025-06-01" });
    expect(editors(after("removeEditor", { g: "g1", person: C }, rows()))).toEqual({ [A]: "2024-05-01", [B]: "2025-06-01" });
    expect(editors(after("restart", { g: "g1" }))).toEqual({ [A]: "2026-12-31", [B]: "2025-06-01" });
  });

  test("a new member without a required field is invalid, and facts that disagree are a conflict", () => {
    expect(failure("setTags", { g: "g1", tags: ["a", "b", "c"] })).toBe("invalid");
    expect(failure("addTagBare", { g: "g1", t: "c" })).toBe("invalid");
    expect(failure("addTagBare", { g: "g1", t: "b" })).toBe("ok");
    expect(failure("both", { g: "g1", person: C })).toBe("conflict");
    expect(failure("dropAndKeep", { g: "g1", person: A })).toBe("conflict");
  });

  test("the tree and data files hold each member with its fields", () => {
    const logical = logicalFromRows(compiled, layout, rows(), { now: 0 });
    expect(logical.Guide![0]!.fields).toEqual({
      name: "One",
      editors: [{ key: A, fields: { since: "2024-05-01", roles: ["lead"] } }, { key: B, fields: { since: "2025-06-01" } }],
      tags: [{ key: "b", fields: { weight: 5 } }, { key: "a", fields: { weight: 2, note: "x" } }],
    });
    for (const store of ["database", "files"] as const) {
      const to = layoutOf(compiled, { store });
      const stored = rowsFromLogical(compiled, to, logical);
      expect(logicalFromRows(compiled, to, stored, { now: 0 })).toEqual(logical);
      for (const t of to) if (store === "files") for (const row of stored[t.name] ?? []) expect(validateRow(t, row)).toEqual([]);
      if (store === "files") expect(stored.Guide![0]!.editors).toEqual([{ person: A, since: "2024-05-01", roles: ["lead"] }, { person: B, since: "2025-06-01" }]);
    }
  });

  test("what a connection can't declare or say is reported", () => {
    const codes = (source: string) => compileSchema(source).diagnostics.map((d) => d.code);
    const table = (fields: string) => `table Guide:\n  name: Text\n  editors: unordered Person[] (inverse Person.guides[]):\n${fields}`;
    expect(codes(table("    who: Person\n"))).toEqual(["connection-fields"]);
    expect(codes(table("    a: unique Text\n"))).toEqual(["connection-fields"]);
    expect(codes(table("    a: Text as path\n"))).toEqual(["connection-fields"]);
    expect(codes(table("    id: Text\n"))).toEqual(["reserved-field"]);
    expect(codes(table("    a: Text\n    a: Int\n"))).toEqual(["duplicate-field"]);
    expect(codes(table("    person: Text\n"))).toEqual(["duplicate-column"]);
    expect(codes("table Guide:\n  owner: Person (inverse Person.guides[]):\n    since: Date\n")).toEqual(["connection-fields"]);
    const app = (body: string) => checkView(`import schema.beetle\n\n${body}\n`, { path: "/x.beetle", read: (p) => files[p] }).diagnostics.map((d) => d.code);
    expect(app("view A(g: Guide):\n  { x: [for={(p, pair) in Guide} { name }] }")).toEqual(["pair-source"]);
    expect(app("view A(g: Guide):\n  { x: [for={(p, pair) in g.editors} { who: pair }] }")).toEqual(["pair-value"]);
    expect(app("view A(g: Guide):\n  { x: [for={(p, pair) in g.editors} { who: pair.when }] }")).toEqual(["unknown-field"]);
    expect(app("view A(g: Guide):\n  { x: [for={(p, pair) in g.see} { name }] }")).toEqual([]);
    expect(app("mutation a(g: Guide, p: Person):\n  g.editors(p, when: today)")).toEqual(["unknown-field"]);
    expect(app("mutation a(g: Guide, t: Tag):\n  g.editors(t)")).toEqual(["type-mismatch"]);
    expect(app("mutation a(g: Guide, p: Person):\n  not g.editors(p, since: today)")).toEqual(["fact-argument"]);
    expect(app("mutation a(g: Guide, p: Person):\n  g.name(p)")).toEqual(["not-a-connection"]);
  });

  const logicalSchema = compileLogicalSchema(SCHEMA);
  const guide = logicalSchema.models.find((m) => m.name === "Guide")!;
  const g1 = JSON.stringify([["id", "g1"]]);

  for (const [name, input] of [
    ["setEditors", { g: "g1", people: [A, C] }],
    ["addEditor", { g: "g1", person: A, since: "2026-02-02" }],
    ["addEditor", { g: "g1", person: C, since: null }],
    ["removeEditor", { g: "g1", person: A }],
    ["restart", { g: "g1" }],
    ["setTags", { g: "g1", tags: ["a", "b"] }],
    ["fromTag", { g: "g1", t: "c", weight: 9 }],
    ["fromTag", { g: "g1", t: "b", weight: 9 }],
  ] as const) {
    test(`${name} ${JSON.stringify(input)} reaches the log and the host's database as the same rows`, async () => {
      const logical = (data: RowsByTable) => logicalFromRows(schema.result, schema.layout, data, { now: 1 });
      const outcome = runMutation(inMemory(), name, input, { mutationID: "m" });
      const whole = logical(outcome.rows["/schema.beetle"]!);
      const { before: from, after: to } = outcome.changed["/schema.beetle"]!;
      const touched = editedLogical(from, to, to.edits(), 1);
      const fieldsOf = (row: TreeRow | undefined) => ({ key: row?.key, fields: row?.fields });
      expect(fieldsOf(touched.after.Guide!.find((r) => logicalRowKey(r) === g1) as TreeRow)).toEqual(fieldsOf(whole.Guide!.find((r) => logicalRowKey(r) === g1) as TreeRow));

      const before = encodeCollection(logicalSchema, logical(rows()));
      const after = encodeCollection(logicalSchema, whole, before.state);
      const objects = new Map([...before.objects, ...after.objects]);
      const load = async (hash: string) => objects.get(hash as never)!;
      expect((await loadCollection(logicalSchema, after.reference, load)).tables.Guide!.map((r) => r.fields)).toEqual(whole.Guide!.map((r) => r.fields));
      const changes = await changedCollectionRows(logicalSchema, before.reference, after.reference, load);
      expect(Object.keys(changes)).toEqual(["Guide"]);
      const settled = (data: RowsByTable) => rowsFromLogical(schema.result, schema.layout, logical(data));
      const dir = mkdtempSync(join(tmpdir(), "beetle-connections-"));
      try {
        const caught = CollectionDatabase.withRows(join(dir, "a"), schema.layout, settled(rows()), "s");
        caught.database.transaction(() => caught.writeChanges(caught.database, schema, changes))();
        const fresh = CollectionDatabase.withRows(join(dir, "b"), schema.layout, settled(outcome.rows["/schema.beetle"]!), "s");
        const dump = (d: CollectionDatabase) => ["Guide_editors", "Guide_tags"].map((t) => d.database.query(`select * from "${t}" order by 1, 2`).all().map(({ created: _c, modified: _m, ...r }: any) => r));
        expect(dump(caught)).toEqual(dump(fresh));
        caught.close();
        fresh.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  /** Guide g1's row with these members. */
  const row = (editors: unknown[], more: Record<string, unknown> = {}, modified = 1): TreeRow => ({ key: [["id", "g1"]], fields: { name: "One", ...(editors.length ? { editors } : {}), ...more }, created: 0, modified }) as never;
  const ed = (key: string, since: string, roles?: string[]) => ({ key, fields: { since, ...(roles ? { roles } : {}) } });

  test("rows are checked member by member", () => {
    const codes = (r: TreeRow) => checkLogicalTables(logicalSchema, { Guide: [r] } as never).map((d) => `${d.code} ${d.path}`);
    expect(codes(row([ed(A, "2024-01-01"), ed(B, "2024-01-01")]))).toEqual([]);
    expect(codes(row([A]))).toEqual(["type-mismatch /fields/editors/0"]);
    expect(codes(row([{ key: A, fields: {} }]))).toEqual(["missing-member /fields/editors/0/fields/since"]);
    expect(codes(row([{ key: A, fields: { since: "2024-01-01", x: 1 } }]))).toEqual(["unknown-member /fields/editors/0/fields/x"]);
    expect(codes(row([ed(A, "2024-01-01"), ed(A, "2025-01-01")]))).toEqual(["type-mismatch /fields/editors"]);
    expect(codes(row([ed(B, "2024-01-01"), ed(A, "2025-01-01")]))).toEqual(["type-mismatch /fields/editors"]);
    expect(codes(row([], { tags: [{ key: "zz", fields: { weight: 1 } }] }))).toEqual(["unknown-row /fields/tags/0/key"]);
    const files = compileCollectionSchemas(SCHEMA).tables.find((t) => t.model === "Guide")!;
    const stored = (editors: unknown) => validateStored(files, { id: "g1", name: "One", editors, tags: [] }).map((d) => `${d.code} ${d.path}`);
    expect(stored([{ person: A, since: "2024-01-01" }])).toEqual([]);
    expect(stored([{ person: A }])).toEqual(["missing-member /editors/0/since"]);
  });

  test("operations name a member by its key", () => {
    const at = 5;
    const apply = (op: Record<string, unknown>, start = row([ed(A, "2024-01-01")], { tags: [{ key: "a", fields: { weight: 1 } }, { key: "b", fields: { weight: 2 } }] })) =>
      (applyRowOperations(logicalSchema, { Guide: [start] } as never, [{ key: "", model: "Guide", row: g1, ...op } as never], at).Guide![0] as TreeRow).fields;
    expect(apply({ kind: "disconnect", field: "editors", member: A }).editors).toBeUndefined();
    expect(() => apply({ kind: "connect", field: "editors", member: A })).toThrow("already present");
    expect(apply({ kind: "move", field: "tags", member: "b", after: null }).tags).toEqual([{ key: "b", fields: { weight: 2 } }, { key: "a", fields: { weight: 1 } }]);
  });

  test("two changes to a connection merge by member, then by field", () => {
    const base = row([ed(A, "2024-01-01", ["x"]), ed(B, "2024-01-01")]);
    const merge = (candidate: TreeRow, current: TreeRow) => {
      const map = (r: TreeRow) => new Map([[g1, r]]);
      const result = mergeCollectionRows(guide, map(base), map(candidate), map(current));
      return { editors: result.rows.get(g1)!.fields.editors, conflicts: result.conflicts.map((c) => c.field) };
    };
    // One changes Alice's date and the other her roles; one adds Cara, the other drops Bob.
    expect(merge(row([ed(A, "2025-01-01", ["x"]), ed(B, "2024-01-01"), ed(C, "2026-01-01")]), row([ed(A, "2024-01-01", ["x", "y"])])))
      .toEqual({ editors: [ed(A, "2025-01-01", ["x", "y"]), ed(C, "2026-01-01")], conflicts: [] });
    const ours = row([ed(A, "2025-01-01", ["x"]), ed(B, "2024-01-01")]);
    expect(merge(row([ed(A, "2026-01-01", ["x"]), ed(B, "2024-01-01")]), ours)).toEqual({ editors: ours.fields.editors, conflicts: ["editors"] });
    expect(merge(row([ed(B, "2024-01-01")]), ours)).toEqual({ editors: ours.fields.editors, conflicts: ["editors"] });
  });
});

// Stored schemas still use these spellings; they are read until the last one is converted.
test("an older connection table reads as link rows and is written by its far ends", () => {
  const source = readFileSync(join(import.meta.dir, "../fixtures/tables/older-spellings.beetle"), "utf8");
  const app = `import schema.beetle

view Names(l: List):
  { items: [for={p in l.items.practice} { name }], first: [for={i in l.items} limit={1} { name: i.practice.name }] }

mutation reorder(l: List, practices: Practice[]):
  l.items = practices

mutation add(l: List, p: Practice):
  Item(list: l, practice: p)
`;
  const older = compileProgram(app, { path: "/app.beetle", read: (p) => (p === "/schema.beetle" ? source : undefined) });
  expect(older.check.diagnostics).toEqual([]);
  const data: RowsByTable = {
    List: [{ id: "l", name: "L", about: null, visibility: "Public", kind: "Standard", openToEdits: false, owner: A, ...times }],
    Practice: ["p", "q", "r"].map((id) => ({ id, name: id, about: null, ...times })),
    Item: [{ list: "l", practice: "q", items_position: 0, ...times }, { list: "l", practice: "p", items_position: 1, ...times }],
  };
  const ev = new Evaluator(older, { "/schema.beetle": data }, context);
  expect(ev.data("Names", { l: "l" })).toEqual({ items: [{ name: "q" }, { name: "p" }], first: [{ name: "q" }] });
  const items = (name: string, input: unknown) => runMutation(ev, name, input, { mutationID: "m" }).rows["/schema.beetle"]!.Item!
    .sort((a, b) => Number(a.items_position) - Number(b.items_position)).map((i) => i.practice);
  expect(items("reorder", { l: "l", practices: ["p", "r"] })).toEqual(["p", "r"]);
  expect(items("add", { l: "l", p: "r" })).toEqual(["q", "p", "r"]);
});
