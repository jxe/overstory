// Fields a schema gives Person (spec 2.1, Fields on Person): kept in the tree as a table of their
// own, and read and written as the person's, in memory and in SQLite.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { layoutOf, setupSql, type RowsByTable } from "@ovst/beetle/tables";
import { compileProgram, compileSchema, Evaluator, formatView, runMutation, Store, StoreSchema, type ViewNode } from "@ovst/beetle";
import { SQLiteStore, SQLiteWriteStore } from "@ovst/beetle/sqlite";
import { ALICE, BOB, CARA, evalFiles, PEOPLE, people, peopleRows } from "../support/beetle-eval-vectors.ts";

const source = evalFiles()[PEOPLE]!;
const program = compileProgram(source, { path: PEOPLE, read: () => undefined });
const schema = program.checker.schemas.get(PEOPLE)!.result;
const person = (id: string) => people[id] ?? null;

function database(rows: RowsByTable): Database {
  const db = new Database(":memory:");
  db.exec(setupSql(layoutOf(schema, { store: "host" }), "sqlite"));
  for (const table of layoutOf(schema, { store: "host" })) {
    for (const row of rows[table.name] ?? []) {
      const names = Object.keys(row);
      db.query(`insert into "${table.name}" (${names.map((n) => `"${n}"`).join(", ")}) values (${names.map(() => "?").join(", ")})`)
        .run(...(names.map((n) => (Array.isArray(row[n]) ? JSON.stringify(row[n]) : row[n])) as never[]));
    }
  }
  return db;
}

const text = (n: ViewNode | string): string => (typeof n === "string" ? n : n.children.map(text).join(""));
const all = (tree: Array<ViewNode | string>): ViewNode[] => tree.flatMap((n) => (typeof n === "string" ? [] : [n, ...all(n.children)]));

for (const kind of ["memory", "sqlite"] as const) {
  describe(`fields on Person, in ${kind}`, () => {
    const evaluator = (me: string | null, rows = peopleRows()) => {
      if (kind === "memory") return new Evaluator(program, { [PEOPLE]: rows }, { me, person });
      const db = database(rows);
      return new Evaluator(program, new Map<string, Store>([[PEOPLE, new SQLiteStore(new StoreSchema(schema), db, person)]]), { me, person });
    };
    const run = (me: string | null, name: string, input: unknown) => {
      const before = evaluator(me);
      const store = [...before.stores.values()][0]!;
      const out = runMutation(before, name, input, { mutationID: "m-1", ...(kind === "sqlite" ? { writeTo: (s) => new SQLiteWriteStore(s, (store as never as { database: Database }).database) } : {}) });
      return { rows: out.rows[PEOPLE]!, writes: out.writes };
    };
    const own = (rows: RowsByTable, id: string) => rows.People!.find((r) => r.id === id);
    const page = (id: string) => evaluator(ALICE).view("for:Person", { for: JSON.stringify([["id", id]]) }) as Array<ViewNode | string>;

    test("a person is drawn with them, whoever they are, and with the first values when they have none", () => {
      const alice = all(page(ALICE));
      expect(alice.filter((n) => n.type === "Text").map(text)).toEqual(["Ali", "Blue"]);
      expect(alice.filter((n) => n.type === "Link").map(text)).toEqual(["Red", "Bob"]);
      expect(page(BOB).map(text)).toEqual(["Bob is a Member, 0 languages, leads 0"]);
      expect(page(CARA).map(text)).toEqual(["Cara is a Member, 0 languages, leads 1"]);
    });

    test("they read from the far end as people", () => {
      const home = all(evaluator(BOB).view("", {}) as Array<ViewNode | string>);
      expect(home.filter((n) => n.type === "Row").map(text)).toEqual(["RedCaraAli0 fans", "BlueAlice2 fansYou too"]);
      expect(home.filter((n) => n.type === "Text").slice(-2).map(text)).toEqual(["Bob", "Cara"]);
    });

    test("writing one makes the person's row, with the other fields at their first values", () => {
      const { rows, writes } = run(CARA, "setNickname", { p: CARA, name: "Cee" });
      expect(own(rows, CARA)).toMatchObject({ id: CARA, nickname: "Cee", role: "Member" });
      expect(writes).toEqual({ People: [CARA] });
      expect(own(run(BOB, "join", { p: BOB, t: "T2" }).rows, BOB)).toMatchObject({ role: "Editor", team: "T2" });
      expect(own(run(CARA, "speak", { p: CARA, language: "pt" }).rows, CARA)).toMatchObject({ languages: ["pt"], role: "Member" });
      expect(own(run(ALICE, "speak", { p: ALICE, language: "pt" }).rows, ALICE)).toMatchObject({ languages: ["en", "fr", "pt"] });
    });

    test("a connection is written from either end, and makes the rows it needs", () => {
      const starred = run(CARA, "star", { p: CARA, t: "T1", on: true }).rows;
      expect(starred.People_starred!.map((r) => `${r.person} ${r.team}`).sort()).toEqual([`${ALICE} T2`, `${BOB} T2`, `${CARA} T1`]);
      expect(own(starred, CARA)).toMatchObject({ role: "Member" });
      expect(run(BOB, "star", { p: BOB, t: "T2", on: false }).rows.People_starred!.map((r) => r.person)).toEqual([ALICE]);
      const followed = run(CARA, "follow", { p: BOB }).rows;
      expect(followed.People_follows!.map((r) => `${r.person} ${r.follows}`).sort()).toEqual([`${BOB} ${ALICE}`, `${CARA} ${BOB}`]);
    });
  });
}

describe("what a schema may give Person", () => {
  const codes = (text: string) => compileSchema(text).diagnostics.map((d) => d.code);
  const team = "table Team:\n  name: Text\n  lead: Person (inverse Person.leads[])\n\n";

  test("a field starts empty, as many, or with a value; the profile's own fields are taken", () => {
    expect(codes("table Person:\n  ...\n  nickname: Text?\n  tags: Text[]\n  admin: Bool = false\n")).toEqual([]);
    expect(codes("table Person:\n  ...\n  nickname: Text\n")).toEqual(["person-field"]);
    expect(codes("table Person:\n  ...\n  bio: Markdown?\n")).toEqual(["reserved-field"]);
    expect(codes(team + "table Person:\n  ...\n  leads: Int?\n")).toEqual(["duplicate-field"]);
    expect(codes("table Person:\n  nickname: Text?\n")).toEqual(["reserved-model"]);
    expect(codes("table Person (nickname):\n  ...\n  nickname: Text?\n")).toEqual(["reserved-model"]);
    expect(codes("table People:\n  name: Text\n\ntable Person:\n  ...\n  nickname: Text?\n")[0]).toBe("reserved-model");
  });

  test("a table called People is an ordinary one when Person has no fields of its own", () => {
    const plain = compileSchema("table People:\n  name: Text\n");
    expect(plain.diagnostics).toEqual([]);
    expect(layoutOf(plain).find((t) => t.name === "People")).toMatchObject({ columns: [{ name: "id", type: "text" }, { name: "name" }, {}, {}] });
    expect(layoutOf(plain)[0]!.people).toBeUndefined();
  });

  test("storage and indexes go in the same blocks", () => {
    const stored = compileSchema(team + 'table Person as "members":\n  ...\n  nickname: Text?\n\n  index nickname\n\ntable Person:\n  ...\n  nickname as "nick"\n');
    expect(stored.diagnostics).toEqual([]);
    const table = layoutOf(stored).find((t) => t.people)!;
    expect([table.name, table.columns.map((c) => c.name), table.indexes]).toEqual(["members", ["id", "nick", "created", "modified"], [["nick"]]]);
  });

  test("the formatter keeps the blocks", () => expect(formatView(formatView(source))).toBe(formatView(source)));

  test("a mutation can't write what comes from the profile, or from other rows", () => {
    const check = (line: string) => compileProgram(`${team}table Person:\n  ...\n  nickname: Text?\n\nmutation m(p: Person, t: Team):\n  ${line}\n`, { path: PEOPLE, read: () => undefined }).check.diagnostics.map((d) => d.code);
    expect(check('p.nickname = "x"')).toEqual([]);
    expect(check('p.name = "x"')).toEqual(["not-writable"]);
    expect(check("p.leads = [t]")).toEqual(["not-writable"]);
    expect(check('p.nope = "x"')).toEqual(["unknown-field"]);
  });
});
