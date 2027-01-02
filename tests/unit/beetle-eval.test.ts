import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { layoutOf, logicalFromRows, rowsFromLogical, setupSql, type LogicalTables, type RowsByTable } from "@ovst/beetle/tables";
import { BeetleError, compileProgram, editedLogical, Evaluator, runMutation, StoreSchema, type ViewNode } from "@ovst/beetle";
import { SQLiteStore, SQLiteWriteStore } from "@ovst/beetle/sqlite";
import { changedCollectionRows, compileLogicalSchema, encodeCollection } from "@ovst/collection-schema";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollectionDatabase } from "../../packages/overstoryd/src/collection-databases.ts";
import { ALICE, beetleEvalVectors, BOB, CARA, evalFiles, gameRows, people, rows, SCHEMA } from "../support/beetle-eval-vectors.ts";

const files = evalFiles();
const read = (path: string) => files[path];
function evaluator(path: string, me: string | null, data = rows()) {
  const program = compileProgram(files[path]!, { path, read });
  expect(program.check.diagnostics).toEqual([]);
  return new Evaluator(program, { [SCHEMA]: data }, { me, now: new Date("2026-11-11T12:00:00Z"), person: (id) => people[id] ?? null });
}

/** Every node of a tree, depth first. */
function nodes(tree: Array<ViewNode | string>): ViewNode[] {
  return tree.flatMap((n) => (typeof n === "string" ? [] : [n, ...nodes(n.children)]));
}
const text = (n: ViewNode | string): string => (typeof n === "string" ? n : n.children.map(text).join(""));

describe("beetle views", () => {
  test("List draws its curators, likes, items in order and their tags", () => {
    const tree = evaluator("/supplies/List.beetle", BOB).view("", { id: "L1" });
    expect(tree).toHaveLength(1);
    expect(tree[0]!.type).toBe("Section");
    expect(text(tree[0]!.children[0]!)).toBe("Rituals");
    const all = nodes(tree);
    // The owner's avatar, drawn from the Avatar view in place.
    expect(all.filter((n) => n.type === "Image").map((n) => (n.props.person as { name: string }).name)).toEqual(["Alice", "Bob", "Cara", "Alice"]);
    expect(all.find((n) => n.type === "Image")!.props.person).toEqual({ row: "Person", key: ALICE, name: "Alice" });
    const like = all.find((n) => n.type === "Button")!;
    expect(text(like).trim()).toBe("👍 1");
    expect(like.props.action).toEqual({ action: "toggleListReaction", from: "/supplies/mutations.beetle", args: { l: { row: "List", key: "L1" } } });
    // One column per item, in the list's order; Walks first.
    const columns = all.filter((n) => n.type === "Section" && n.props.minWidth);
    expect(columns.map((c) => nodes(c.children).find((n) => n.type === "Link")!.props.to)).toEqual(["Practice.beetle?id=P2", "Practice.beetle?id=P1"]);
    expect(columns.map((c) => c.key)).toEqual(['["P2"]', '["P1"]']);
    const tags = all.filter((n) => n.type === "Bullet");
    expect(tags.map((b) => b.props.value)).toEqual([expect.objectContaining({ row: "Tag", name: "warm", color: "#f00" })]);
  });

  test("a missing row draws the fallback, and if hides what doesn't hold", () => {
    expect(evaluator("/supplies/List.beetle", BOB).view("", { id: "nope" }).map(text)).toEqual(["List unavailable"]);
    const anonymous = nodes(evaluator("/supplies/List.beetle", null).view("", { id: "L1" }));
    expect(anonymous.some((n) => n.type === "Button")).toBe(false);
  });

  test("Home lists public lists, most liked first", () => {
    const all = nodes(evaluator("/supplies/Home.beetle", null).view("", {}));
    const cards = all.filter((n) => n.type === "Card");
    expect(cards.map((c) => text(nodes(c.children).find((n) => n.type === "Link")!))).toEqual(["Rituals", "Open"]);
    expect(text(cards[0]!)).toContain("2 practices");
  });

  test("Profile expands by the names an element uses", () => {
    const all = nodes(evaluator("/supplies/Profile.beetle", null).view("", { id: BOB }));
    // One avatar per collaborator, one line per (practice, collaborator) pair.
    const collaborators = all.filter((n) => n.type === "Section" && text(n.children[0] ?? "") === "Collaborators");
    expect(nodes(collaborators).filter((n) => n.type === "Image").map((n) => (n.props.person as { name: string }).name)).toEqual(["Cara"]);
    const lines = all.filter((n) => n.type === "Text" && text(n).includes(" on "));
    expect(lines.map((n) => text(n).trim())).toEqual(["Cara on Walks"]);
    // Rules with two alternatives: lists Bob owns or contributed to.
    const curated = all.find((n) => n.type === "Section" && text(n.children[0] ?? "") === "Lists they curate")!;
    expect(nodes([curated]).filter((n) => n.type === "Link" && n.props.style === "heading").map(text)).toEqual(["Open", "Secret"]);
  });

  test("controls say which parameter a change gives, and an enum's Picker offers its values", () => {
    const all = nodes(evaluator("/supplies/more.beetle", ALICE).view("Controls", { l: "L1" }));
    const of = (type: string) => all.filter((n) => n.type === type).map((n) => n.props);
    const l = { row: "List", key: "L1" };
    expect(of("Text")[0]).toEqual({ editable: true, value: "Rituals", action: { action: "retitle", from: "/supplies/more.beetle", args: { l }, fills: "name" } });
    const [bound, named] = of("Picker");
    expect(bound!.action).toMatchObject({ args: { l }, fills: "visibility" });
    expect((bound!.options as { name: string }[]).map((o) => o.name)).toEqual(["Public", "Private"]);
    expect(bound!.options as unknown[]).toContainEqual(bound!.value);
    expect(named).toMatchObject({ name: "visibility", initial: { enum: "Visibility", name: "Private" }, options: bound!.options });
    expect(of("Form").map((f) => f.action)).toEqual([
      { action: "share", from: "/supplies/more.beetle", args: { l } }, { action: "retitle", from: "/supplies/more.beetle", args: { l } },
    ]);
    expect(of("Count")).toEqual([{ of: 2 }]);
    expect(of("Bullet")).toEqual([{ value: { row: "Person", key: ALICE, name: "Alice" } }]);
  });

  test("a data view answers JSON", () => {
    const ev = evaluator("/supplies/Feeds.beetle", null);
    expect(ev.data("ListsByOwner", { owner: ALICE })).toEqual({
      lists: [{ name: "Rituals", size: 2, owner: { name: "Alice", handle: "alice" }, practices: [{ name: "Gratitude" }, { name: "Walks" }] }],
    });
    expect(ev.data("OnePractice", { id: "P1" })).toEqual({
      practice: [{ name: "Gratitude", about: "Say thanks", authors: [{ name: "Alice" }], lists: 1, tagged: { tags: [{ name: "warm", color: "#f00" }] } }],
    });
  });

  test("records follow paths, hold on conditions and list matches", () => {
    const { lists } = evaluator("/supplies/more.beetle", null).data("Shapes", {}) as { lists: Record<string, unknown>[] };
    expect(lists).toEqual([
      { title: "Open", by: { name: "Bob" }, kind: { name: "Standard" }, firstTag: null, tags: [] },
      { title: "Rituals", by: { name: "Alice" }, kind: { name: "Standard" }, firstTag: { count: 1, name: "Rituals" }, tags: [{ name: "warm", of: { name: "Rituals" }, curator: { handle: "alice" } }] },
      { title: "Secret", by: { name: "Bob" }, kind: { name: "Standard" }, firstTag: null, tags: [] },
    ]);
  });

  test("a List's Sections are its groups, each with its heading and its lines", () => {
    const tree = evaluator(SCHEMA, null).view("ByOwner", {});
    expect(tree[0]!.type).toBe("List");
    const sections = tree[0]!.children as ViewNode[];
    expect(sections.map((s) => [s.type, text(s.children[0]!)])).toEqual([["Section", "Alice"], ["Section", "Bob"]]);
    // Newest first within the group.
    const lines = sections[1]!.children.slice(1) as ViewNode[];
    expect(lines.map((line) => [line.type, text(line.children[1]!)])).toEqual([["Row", "Open"], ["Row", "Secret"]]);
    expect(lines[0]!.children[0]).toMatchObject({ type: "Bullet", props: { value: { enum: "Visibility", name: "Public" } } });
  });

  test("a view's several elements are drawn one below the other, and stay together in another view", () => {
    const tree = evaluator("/supplies/lists.beetle", BOB).view("", { q: "" });
    expect(tree.map((n) => n.type)).toEqual(["Text", "List", "Row"]);
    expect(tree[2]!.children.map((n) => (n as ViewNode).type)).toEqual(["Section", "Text", "Card", "Card", "Card"]);
  });

  test("the rows a let names are followed along a path, each once", () => {
    const at = (q: string) => text(evaluator("/supplies/lists.beetle", BOB).view("", { q })[0]!);
    expect([at(""), at("e"), at("zzz")]).toEqual(["3 lists by 2", "2 lists by 1", "0 lists by 0"]);
  });
});

describe("moving a line to another Section", () => {
  const path = "/supplies/lists.beetle";
  const lines = (view: string) => nodes(evaluator(path, BOB).view(view, {})).filter((n) => n.type === "Row");
  type Move = { action: string; args: Record<string, { key: unknown }>; fills: string };

  test("a line says what moves it, and only when its conditions can be made so", () => {
    const sections = nodes(evaluator(path, BOB).view("Moving", {})).filter((n) => n.type === "Section");
    const names = [...new Set(lines("Moving").flatMap((n) => (n.props.move as Move | undefined)?.action ?? []))];
    // Not the one whose rows are the section's own, nor the one whose owner is anyone else.
    expect(names).toHaveLength(1);
    expect(sections.filter((s) => s.props.takes).every((s) => Object.keys(s.props.takes as object).join() === names[0])).toBe(true);
    expect(sections.at(-1)!.props.takes).toBeUndefined();
  });

  test("it makes them so for the other section, and no longer for its own", () => {
    const data = rows();
    const move = lines("Moving").find((n) => (n.props.move as Move | undefined)?.args.c?.key === BOB)!.props.move as Move;
    const input = { ...Object.fromEntries(Object.entries(move.args).map(([name, row]) => [name, row.key])), [move.fills]: ALICE };
    const from = input.c, p = input.p;
    expect(from).not.toBe(ALICE);
    const after = runMutation(evaluator(path, BOB, data), move.action, input, { mutationID: "m-move" }).rows[SCHEMA]!;
    const people = after.Practice_authors!.filter((r) => r.practice === p).map((r) => r.person);
    expect(people).toContain(ALICE);
    expect(people).not.toContain(from);
  });
});

describe("beetle mutations", () => {
  const mutate = (me: string | null, name: string, input: unknown, data = rows()) =>
    runMutation(evaluator("/supplies/mutations.beetle", me, data), name, input, { mutationID: "m-1" });
  const failure = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof BeetleError) return [error.code, error.message];
      throw error;
    }
    return null;
  };

  test("toggleListReaction removes a like and adds one", () => {
    const off = mutate(BOB, "toggleListReaction", { l: "L1" });
    expect(off.rows[SCHEMA]!.List_reactions).toEqual([]);
    expect(off.writes).toEqual({ List_reactions: [{ list: "L1", person: BOB }] });
    const on = mutate(ALICE, "toggleListReaction", { l: "L1" });
    expect(on.rows[SCHEMA]!.List_reactions!.map((r) => [r.person, r.emoji]).sort()).toEqual([[ALICE, "👍"], [BOB, "👍"]]);
  });

  test("a new row's missing values are named by the parameters that could have given them", () => {
    let error: unknown;
    try { mutate(ALICE, "createList", { name: "Mine" }); } catch (thrown) { error = thrown; }
    expect(error).toMatchObject({ code: "invalid", message: "List requires visibility", fields: { visibility: "Required" } });
  });

  test("public errors come first and write nothing", () => {
    expect(failure(() => mutate(null, "toggleListReaction", { l: "L1" }))).toEqual(["unauthorized", "Sign in to do this"]);
    expect(failure(() => mutate(ALICE, "toggleListReaction", { l: "L2" }))).toEqual(["missing", "Only public lists can be liked"]);
    expect(failure(() => mutate(BOB, "renameList", { l: "L1", name: "Mine" }))).toEqual(["forbidden", "Only the owner can rename this list"]);
    expect(failure(() => mutate(BOB, "renameList", { l: "nope", name: "x" }))?.[0]).toBe("missing");
    expect(failure(() => mutate(ALICE, "setListSharing", { l: "L1", visibility: "Everyone", openToEdits: true }))?.[0]).toBe("invalid");
  });

  test("createList makes a row whose id comes from the mutation identity", () => {
    const a = mutate(ALICE, "createList", { name: "New", visibility: "Private" });
    const b = mutate(ALICE, "createList", { name: "New", visibility: "Private" });
    const made = a.rows[SCHEMA]!.List!.find((l) => l.name === "New")!;
    expect(made).toMatchObject({ owner: ALICE, visibility: "Private", kind: "Standard", openToEdits: false });
    expect(made.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5/);
    expect(b.rows[SCHEMA]!.List!.find((l) => l.name === "New")!.id).toBe(made.id);
  });

  test("setListPractice appends an item and records a contributor with the default date", () => {
    const out = mutate(BOB, "setListPractice", { l: "L3", p: "P1", included: true });
    const items = out.rows[SCHEMA]!.List_items!.filter((i) => i.list === "L3").sort((x, y) => Number(x.items_position) - Number(y.items_position));
    expect(items.map((i) => i.practice)).toEqual(["P3", "P1"]);
    // Bob owns L3: no contribution.
    expect(out.rows[SCHEMA]!.List_contributors).toEqual([]);
    const cara = mutate(CARA, "setListPractice", { l: "L3", p: "P2", included: true });
    expect(cara.rows[SCHEMA]!.List_contributors).toEqual([expect.objectContaining({ list: "L3", person: CARA, first: "2026-11-11", last: "2026-11-11" })]);
    expect(failure(() => mutate(CARA, "setListPractice", { l: "L1", p: "P3", included: true }))?.[0]).toBe("forbidden");
  });

  test("games: a list is made, empty or holding a game, renamed, and gains and loses games", () => {
    const path = "/games/games/schema.beetle";
    const game = (me: string | null, name: string, input: unknown) => {
      const program = compileProgram(files[path]!, { path, read });
      return runMutation(new Evaluator(program, { [path]: gameRows() }, { me, now: new Date("2026-11-11T12:00:00Z") }), name, input, { mutationID: "m-1" }).rows[path]!;
    };
    const on = (out: RowsByTable, list: unknown) => out.List_games!.filter((r) => r.list === list).sort((x, y) => Number(x.games_position) - Number(y.games_position)).map((r) => r.game);
    const made = (out: RowsByTable) => out.List!.find((l) => l.name === "New")!.id;
    const empty = game(ALICE, "createList", { name: "New" });
    expect(on(empty, made(empty))).toEqual([]);
    const held = game(ALICE, "createList", { name: "New", game: "G3" });
    expect(on(held, made(held))).toEqual(["G3"]);
    expect(on(held, "L1")).toEqual(["G2", "G1"]);
    // The game's page puts it on lists from a menu, whose toggles are facts.
    const program = compileProgram(files[path]!, { path, read });
    const page = nodes(new Evaluator(program, { [path]: gameRows() }, { me: ALICE, now: new Date("2026-11-11T12:00:00Z") }).view("for:Game", { for: '[["id","G3"]]' }));
    const toggle = page.find((n) => n.type === "Toggle" && !n.props.icon)!.props as { value: boolean; action: { action: string; fills: string } };
    expect(toggle.value).toBe(false);
    expect(on(game(ALICE, toggle.action.action, { l: "L1", g: "G3", [toggle.action.fills]: true }), "L1")).toEqual(["G2", "G1", "G3"]);
    expect(on(game(ALICE, toggle.action.action, { l: "L1", g: "G2", [toggle.action.fills]: false }), "L1")).toEqual(["G1"]);
    // A game's page is its own name and text, with the schema's panel between them; a list's also has its games below.
    const draw = (handle: string, key: string) => new Evaluator(program, { [path]: gameRows() }, { me: ALICE, now: new Date("2026-11-11T12:00:00Z") }).view(handle, { for: JSON.stringify([["id", key]]) });
    const g3 = gameRows().Game!.find((g) => g.id === "G3")!;
    const [shown, ...more] = draw("for:Game", "G3");
    expect(more).toEqual([]);
    expect(shown).toMatchObject({ type: "#page", props: { title: g3.name, body: g3.description ?? "", fields: { title: "name", body: "description" } }, children: [{ type: "#panel", props: {} }] });
    expect((draw("for:List", "L1")[0]!.children as ViewNode[]).map((c) => c.type)).toEqual(["#panel", "#footer"]);
    expect(failure(() => game(null, "createList", { name: "New" }))?.[0]).toBe("unauthorized");
    expect(failure(() => game(ALICE, "createList", { name: "" }))?.[0]).toBe("invalid");
  });

  test("facts: asked and made so in the same words", () => {
    const schema = `main table Game:
  name: Text
  tags: Text[]

table Pick (game, person):
  game: Game (inverse Game.picks[])
  person: Person (inverse Person.picks[])
  note: Text = "none"

mutation pick(g: Game, on: Bool):
  Pick(game: g, person: me) = on

mutation note(g: Game):
  if Pick(game: g, person: me, note: "none"):
    Pick(game: g, person: me, note: "seen")
  if not Pick(game: g, person: me):
    new Pick(game: g, person: me)

mutation again(g: Game):
  new Pick(game: g, person: me)

mutation tag(g: Game, t: Text, on: Bool):
  t in g.tags = on

mutation swap(g: Game):
  not "a" in g.tags
  "b" in g.tags

mutation clash(g: Game):
  "a" in g.tags
  not "a" in g.tags

mutation drop(g: Game):
  not g

view():
  <Column>
    <Text for={g in Game} where={not Pick(game: g, person: me)}>{g.name} unpicked</Text>
    <Text for={g in Game} where={Pick(game: g, person: me), not "a" in g.tags = false}>{g.name} picked</Text>
  </Column>
`;
    const path = "/x/schema.beetle";
    const at = { created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z" };
    const data = (): RowsByTable => ({ Game: [{ id: "G1", name: "Go", tags: ["a"], ...at }, { id: "G2", name: "Hex", tags: [], ...at }], Pick: [{ game: "G1", person: ALICE, note: "none", ...at }] });
    const program = compileProgram(schema, { path, read: () => undefined });
    expect(program.check.diagnostics).toEqual([]);
    const ev = () => new Evaluator(program, { [path]: data() }, { me: ALICE, now: new Date("2026-11-11T12:00:00Z") });
    const run = (name: string, input: unknown) => runMutation(ev(), name, input, { mutationID: "m-1" }).rows[path] ?? data();
    const picks = (rows: RowsByTable) => rows.Pick!.map((r) => [r.game, r.note]);
    const tags = (rows: RowsByTable) => rows.Game!.find((r) => r.id === "G1")!.tags;
    expect(nodes(ev().view("", {})).filter((n) => n.type === "Text").map(text)).toEqual(["Hex unpicked", "Go picked"]);
    expect(picks(run("pick", { g: "G2", on: true }))).toEqual([["G1", "none"], ["G2", "none"]]);
    expect(picks(run("pick", { g: "G1", on: true }))).toEqual([["G1", "none"]]);
    expect(picks(run("pick", { g: "G1", on: false }))).toEqual([]);
    expect(picks(run("note", { g: "G1" }))).toEqual([["G1", "seen"]]);
    expect(picks(run("note", { g: "G2" }))).toEqual([["G1", "none"], ["G2", "none"]]);
    expect(failure(() => run("again", { g: "G1" }))?.[0]).toBe("conflict");
    expect(tags(run("tag", { g: "G1", t: "b", on: true }))).toEqual(["a", "b"]);
    expect(tags(run("tag", { g: "G1", t: "a", on: true }))).toEqual(["a"]);
    expect(tags(run("swap", { g: "G1" }))).toEqual(["b"]);
    expect(failure(() => run("clash", { g: "G1" }))?.[0]).toBe("conflict");
    expect(run("drop", { g: "G2" }).Game!.map((r) => r.id)).toEqual(["G1"]);
  });

  test("an action that is a fact runs as a mutation of one line, and a control shows what makes its fact so", () => {
    const path = "/supplies/controls.beetle";
    const all = nodes(evaluator(path, ALICE).view("", { l: "L1" }));
    const calls = all.filter((n) => n.props.action).map((n) => n.props as { action: { action: string; args: Record<string, unknown>; fills?: string }; value?: unknown });
    const find = (type: string, label: string) => all.find((n) => n.type === type && text(n).trim() === label)!.props as (typeof calls)[number];
    // State is set where it is held.
    expect(find("Button", "Shout").action).toEqual({ set: "q", value: "!" } as never);
    // A fact's parameters are the names it uses, and the blank is one of them.
    const walks = find("Toggle", "Walks");
    expect(walks).toMatchObject({ value: true, action: { from: path, args: { l: { row: "List", key: "L1" }, p: { row: "Practice", key: "P2" } }, fills: "_" } });
    const run = (me: string, action: { action: string; args: Record<string, unknown> }, given: Record<string, unknown> = {}) => {
      const input = Object.fromEntries(Object.entries({ ...action.args, ...given }).map(([k, v]) => [k, (v as { key?: unknown } | null)?.key ?? v]));
      const program = compileProgram(files[path]!, { path, read });
      return runMutation(new Evaluator(program, { [SCHEMA]: rows() }, { me, now: new Date("2026-11-11T12:00:00Z") }), action.action, input, { mutationID: "m-1" }).rows[SCHEMA]!;
    };
    const items = (out: RowsByTable) => out.List_items!.filter((i) => i.list === "L1").map((i) => i.practice);
    expect(items(run(ALICE, walks.action, { _: false }))).toEqual(["P1"]);
    expect(items(run(ALICE, find("Button", "Remove Walks").action))).toEqual(["P1"]);
    // Through mutations: of the same file, of another, and with the blank inside an argument.
    const [named, renamed, trimmed] = calls.filter((p) => p.value === "Rituals");
    expect(named!.action.fills).toBe("_");
    expect(renamed!.action).toMatchObject({ action: "renameList", from: "/supplies/mutations.beetle", fills: "name" });
    expect(trimmed!.action.fills).toBe("_");
    expect(run(ALICE, trimmed!.action, { _: " Mine " }).List!.find((l) => l.id === "L1")!.name).toBe("Mine");
    expect(failure(() => run(BOB, trimmed!.action, { _: "x" }))?.[0]).toBe("forbidden");
    expect(run(BOB, named!.action, { _: "Ours" }).List!.find((l) => l.id === "L1")!.name).toBe("Ours");
    const pinned = all.filter((n) => n.props.action && (n.props.action as { action: string }).action === "pin").map((n) => n.props.value);
    expect(pinned).toEqual(all.filter((n) => n.type === "Toggle").slice(0, 3).map((n) => n.props.value));
    // ^ reads the rows from before, as every line does.
    const reacted = (out: RowsByTable) => out.List_reactions!.filter((r) => r.list === "L1").map((r) => r.person);
    const like = find("Button", "Like").action;
    expect(reacted(run(CARA, like))).not.toEqual(reacted(rows()));
    const drop = find("Button", "Delete").action;
    expect(failure(() => run(ALICE, drop))?.[1]).toBe("List is still referred to by Tag");
    expect(run(ALICE, { ...drop, args: { l: "L3" } }).List!.map((l) => l.id)).toEqual(["L1", "L2"]);
    expect(all.filter((n) => n.type === "Text").map(text)).toContain("Open");
    expect(all.filter((n) => n.type === "Text" && text(n) === "Same")).toHaveLength(1);
    expect(all.filter((n) => n.type === "Text" && text(n) === "Empty")).toEqual([]);
  });

  test("reorderList writes the connection as a whole, in order", () => {
    const out = mutate(ALICE, "reorderList", { l: "L1", practices: ["P1", "P3", "P2"] });
    const items = out.rows[SCHEMA]!.List_items!.filter((i) => i.list === "L1").sort((x, y) => Number(x.items_position) - Number(y.items_position));
    expect(items.map((i) => i.practice)).toEqual(["P1", "P3", "P2"]);
  });

  test("tags: a join row is added, and deleting a tag takes its taggings", () => {
    const tagged = mutate(ALICE, "setPracticeTag", { l: "L1", p: "P2", t: { list: "L1", id: "T1" }, included: true });
    expect(tagged.rows[SCHEMA]!.Tag_practices!.map((r) => r.practice).sort()).toEqual(["P1", "P2"]);
    const gone = mutate(ALICE, "deleteListTag", { l: "L1", t: { list: "L1", id: "T1" } });
    expect(gone.rows[SCHEMA]!.Tag).toEqual([]);
    expect(gone.rows[SCHEMA]!.Tag_practices).toEqual([]);
    expect(failure(() => mutate(ALICE, "setPracticeTag", { l: "L1", p: "P3", t: { list: "L1", id: "T1" }, included: true }))?.[0]).toBe("invalid");
  });

  test("createPractice names its new row with let and adds it to a list", () => {
    const out = mutate(BOB, "createPractice", { name: "Songs", about: "Sing", addToList: "L3" });
    const practice = out.rows[SCHEMA]!.Practice!.find((p) => p.name === "Songs")!;
    expect(out.rows[SCHEMA]!.Practice_authors!.filter((a) => a.practice === practice.id).map((a) => a.person)).toEqual([BOB]);
    expect(out.rows[SCHEMA]!.List_items!.filter((i) => i.list === "L3").map((i) => i.practice).sort()).toEqual(["P3", practice.id].sort());
  });

  test("duplicateList copies the items into a new list's connection", () => {
    const out = mutate(BOB, "duplicateList", { original: "L1" });
    const copy = out.rows[SCHEMA]!.List!.find((l) => l.name === "Copy of Rituals")!;
    const items = out.rows[SCHEMA]!.List_items!.filter((i) => i.list === copy.id).sort((x, y) => Number(x.items_position) - Number(y.items_position));
    expect(items.map((i) => i.practice)).toEqual(["P2", "P1"]);
  });

  test("facts that can't both hold are a conflict; for blocks hold per match", () => {
    const more = (name: string, input: unknown) => runMutation(evaluator("/supplies/more.beetle", ALICE), name, input, { mutationID: "m-2" });
    expect(failure(() => more("clash", { l: "L1", m: "L1" }))?.[0]).toBe("conflict");
    expect(failure(() => more("existsAndNot", { l: "L1", p: "P1" }))?.[0]).toBe("conflict");
    const renamed = more("renameAll", { owner: BOB, prefix: "Bob's " });
    expect(renamed.rows[SCHEMA]!.List!.map((l) => l.name)).toEqual(["Rituals", "Bob's Secret", "Bob's Open"]);
    expect(renamed.writes).toEqual({ List: ["L2", "L3"] });
  });

  test("the rows afterwards read back as logical tables", () => {
    const ev = evaluator("/supplies/mutations.beetle", BOB);
    const { result, layout } = ev.stores.get(SCHEMA)!.schema;
    const out = mutate(BOB, "setListPractice", { l: "L3", p: "P1", included: true });
    const after = logicalFromRows(result, layout, out.rows[SCHEMA]!, { now: 1 });
    expect(after.List!.find((l) => l.key[0]![1] === "L3")!.fields.items).toEqual(["P3", "P1"]);
    // And back to the same rows.
    const again = rowsFromLogical(result, layout, after);
    expect(again.List_items!.filter((i) => i.list === "L3").map((i) => [i.practice, i.items_position])).toEqual([["P3", 0], ["P1", 1]]);
  });
});

describe("beetle over SQLite", () => {
  /** Supplies' rows written to a SQLite file in the database layout. */
  function database(data: RowsByTable, source = files[SCHEMA]!): Database {
    const program = compileProgram(source, { path: SCHEMA, read });
    const result = program.checker.schemas.get(SCHEMA)!.result;
    const db = new Database(":memory:", { strict: true });
    const layout = layoutOf(result, { store: "database" });
    db.exec(setupSql(layout, "sqlite"));
    for (const table of layout) {
      for (const row of data[table.name] ?? []) {
        const columns = Object.keys(row);
        db.query(`insert into "${table.name}" (${columns.map((c) => `"${c}"`).join(", ")}) values (${columns.map(() => "?").join(", ")})`)
          .run(...columns.map((c) => (typeof row[c] === "boolean" ? (row[c] ? 1 : 0) : row[c] ?? null)) as never[]);
      }
    }
    return db;
  }

  for (const backend of ["memory", "sqlite"]) {
    test(`${backend} validates required membership fields after defaults and preserves retained members`, () => {
      const path = "/supplies/edit.beetle";
      const source = `import data/schema.beetle
mutation reorder(l: List, practices: Practice[]):
  l.items = practices
mutation add(l: List, p: Practice):
  l.items(p, reason: "explicit")
`;
      for (const suffix of ["", ' = "default"']) {
        const schema = files[SCHEMA]!.replace("(inverse Practice.lists[])", "(inverse Practice.lists[]):\n    reason: Text" + suffix);
        const program = compileProgram(source, { path, read: (file) => file === SCHEMA ? schema : read(file) });
        expect(program.check.diagnostics).toEqual([]);
        const data = rows();
        for (const item of data.List_items!) item.reason = item.practice;
        const db = database(data, schema);
        const run = (name: string, input: unknown) => {
          const ev = new Evaluator(program, { [SCHEMA]: data }, { me: ALICE });
          const outcome = runMutation(ev, name, input, {
            mutationID: "m",
            writeTo: backend === "sqlite" ? store => new SQLiteWriteStore(store, db) : undefined,
          });
          return outcome.changed[SCHEMA]!.after.rowsOf("List_items").filter(row => row.data.list === "L1")
            .map(row => [row.data.items_position, row.data.practice, row.data.reason]).sort();
        };
        try {
          const original = db.query("select * from List_items order by list, practice").all();
          db.exec("begin");
          const change = () => run("reorder", { l: "L1", practices: ["P1", "P3"] });
          if (suffix) {
            expect(change()).toEqual([[0, "P1", "P1"], [1, "P3", "default"]]);
          } else {
            expect(change).toThrow(expect.objectContaining({ code: "invalid" }));
          }
          db.exec("rollback");
          expect(db.query("select * from List_items order by list, practice").all()).toEqual(original);
          db.exec("begin");
          expect(run("add", { l: "L1", p: "P3" })).toEqual([[0, "P2", "P2"], [1, "P1", "P1"], [2, "P3", "explicit"]]);
          db.exec("rollback");
        } finally {
          db.close();
        }
      }
    });
  }

  function both(path: string, me: string | null) {
    const memory = evaluator(path, me);
    const program = compileProgram(files[path]!, { path, read });
    const person = (id: string) => people[id] ?? null;
    const store = new SQLiteStore(new StoreSchema(program.checker.schemas.get(SCHEMA)!.result), database(rows()), person);
    const sqlite = new Evaluator(program, new Map([[SCHEMA, store]]), { me, now: new Date("2026-11-11T12:00:00Z"), person });
    return { memory, sqlite, store };
  }

  /** Views that read more than once: each of two groups on its own, after the read that finds the groups, and a view drawn with two searches. */
  const more: Record<string, number> = { [`${SCHEMA}?ByOwner`]: 3, "/supplies/lists.beetle?": 5 };
  const cases: Array<[string, string | null, string, Record<string, unknown>, boolean]> = [
    ["/supplies/List.beetle", BOB, "", { id: "L1" }, false],
    ["/supplies/List.beetle", BOB, "", { id: "nope" }, false],
    ["/supplies/List.beetle", null, "", { id: "L1" }, false],
    ["/supplies/Home.beetle", null, "", {}, false],
    ["/supplies/Profile.beetle", null, "", { id: BOB }, false],
    ["/supplies/Feeds.beetle", null, "ListsByOwner", { owner: ALICE }, true],
    ["/supplies/Feeds.beetle", null, "OnePractice", { id: "P1" }, true],
    [SCHEMA, null, "ByOwner", {}, false],
    ["/supplies/lists.beetle", BOB, "", { q: "" }, false],
    ["/supplies/lists.beetle", BOB, "Writers", {}, false],
    ["/supplies/lists.beetle", BOB, "Data", {}, true],
    ["/supplies/controls.beetle", ALICE, "", { l: "L1" }, false],
    ["/supplies/more.beetle", null, "SameOwner", {}, true],
    ["/supplies/more.beetle", null, "Owners", {}, false],
    ["/supplies/more.beetle", null, "Shapes", {}, true],
    ["/supplies/more.beetle", BOB, "Conditions", { who: BOB, since: "2026-11-01T12:00:00.000Z", names: ["Open", "Rituals"], minimum: 6 }, true],
    ["/supplies/more.beetle", null, "Conditions", { who: CARA, since: "2026-11-01", names: [], minimum: 7 }, true],
    ["/supplies/more.beetle", ALICE, "Conditions", { who: ALICE, since: "2027", names: ["Secret"], minimum: 0 }, true],
  ];
  for (const [path, me, name, input, data] of cases) {
    test(`${path}${name ? `?view=${name}` : ""} ${JSON.stringify(input)} answers the same from SQLite`, () => {
      const { memory, sqlite } = both(path, me);
      if (data) expect(sqlite.data(name, input)).toEqual(memory.data(name, input));
      else expect(sqlite.view(name, input)).toEqual(memory.view(name, input));
    });
  }

  test("a view reads in one statement: its inputs, its people, its tables and every relationship it follows from them", () => {
    for (const [path, me, name, input, data] of cases) {
      const { sqlite, store } = both(path, me);
      if (data) sqlite.data(name, input); else sqlite.view(name, input);
      expect([path, name, store.statements.length]).toEqual([path, name, more[`${path}?${name}`] ?? 1]);
    }
  });

  test("a for narrowed by an outer row's fields is read inside the outer row's statement, with its ordering and limit", () => {
    const { sqlite, store } = both("/supplies/more.beetle", null);
    expect(sqlite.data("SameOwner", {})).toEqual({ lists: [
      { name: "Open", others: [{ name: "Secret" }] },
      { name: "Rituals", others: [] },
      { name: "Secret", others: [{ name: "Open" }] },
    ] });
    expect(store.statements).toHaveLength(1);
    expect(store.statements[0]!.sql).toContain('order by ("r0c0k"."name" is null), "r0c0k"."name", "r0c0k"."id" limit 1');
  });

  test("conditions are stated in SQL where the translation is exact", () => {
    const { sqlite, store } = both("/supplies/more.beetle", BOB);
    sqlite.data("Conditions", { who: BOB, since: "2026-11-01T12:00:00.000Z", names: ["Open", "Rituals"], minimum: 6 });
    expect(store.statements).toHaveLength(1);
    const sql = store.statements[0]!.sql;
    for (const fragment of [
      `("q"."owner" is 'tr_bob')`,
      `not (("q"."owner" is 'tr_bob'))`,
      `"q"."visibility" is 'Public'`,
      `coalesce("q"."modified" > '2026-11-01T12:00:00.000Z', 0)`,
      `from json_each('["Open","Rituals"]')`,
      `(coalesce("q"."name", '') || coalesce('!', ''))`,
      `coalesce(length("q"."name") >= 6, 0)`,
      `exists (select 1 from "Practice_authors" as "q_1" where "q_1"."practice" is "q"."id" and "q_1"."person" is 'tr_bob')`,
      `coalesce("q"."openToEdits", 0) != 0`,
      `limit 1`,
    ]) expect(sql).toContain(fragment);
  });

  test("many reads at once go in batches a statement can hold, and each answers its later read", () => {
    const { store } = both("/supplies/List.beetle", null);
    const keys = Array.from({ length: 150 }, (_, i) => (i % 3 === 0 ? "L1" : `missing-${i}`));
    store.prefetch(keys.map((key) => ({ kind: "find" as const, model: "Practice", key: key === "L1" ? "P1" : key })));
    expect(store.statements).toHaveLength(2);
    expect(store.find("Practice", "P1")?.data.name).toBe("Gratitude");
    expect(store.find("Practice", "missing-1")).toBeNull();
    expect(store.statements).toHaveLength(2);
  });

  test("a for over a table reads only the rows its conditions keep", () => {
    const { sqlite, store } = both("/supplies/List.beetle", BOB);
    sqlite.view("", { id: "L1" });
    const lists = store.statements.filter((s) => s.sql.includes('from "List"'));
    expect(lists.every((s) => s.sql.includes(`from "List" as "q" where ("q"."id" is 'L1')`))).toBe(true);
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((s) => s.sql.includes("where"))).toBe(true);
  });

  test("a for whose conditions and ordering are all on the row's columns reads only what its limit keeps", () => {
    const { sqlite, store } = both("/supplies/Feeds.beetle", null);
    sqlite.data("ListsByOwner", { owner: ALICE });
    expect(store.statements[0]!.sql).toContain(`from (select * from "List" as "q" where ("q"."owner" is 'tr_alice') order by ("modified" is null) desc, "modified" desc, "id" limit 20) as "r0"`);
  });

  /** The logical rows that differ between two sets of logical tables, by model and key. */
  function changes(before: LogicalTables, after: LogicalTables): Record<string, [unknown, unknown]> {
    const out: Record<string, [unknown, unknown]> = {};
    const index = (tables: LogicalTables) => new Map(Object.entries(tables).flatMap(([model, list]) => list.map((row) => [`${model} ${JSON.stringify(row.key)}`, row] as const)));
    const b = index(before), a = index(after);
    for (const key of new Set([...b.keys(), ...a.keys()])) {
      const x = b.get(key) ?? null, y = a.get(key) ?? null;
      if (JSON.stringify(x) !== JSON.stringify(y)) out[key] = [x, y];
    }
    return out;
  }

  const mutations: Array<[string, string, string, unknown]> = [
    ["/supplies/mutations.beetle", BOB, "toggleListReaction", { l: "L1" }],
    ["/supplies/mutations.beetle", ALICE, "toggleListReaction", { l: "L1" }],
    ["/supplies/mutations.beetle", ALICE, "createList", { name: "New", visibility: "Private" }],
    ["/supplies/mutations.beetle", ALICE, "renameList", { l: "L1", name: "Mine" }],
    ["/supplies/mutations.beetle", BOB, "setListPractice", { l: "L3", p: "P1", included: true }],
    ["/supplies/mutations.beetle", CARA, "setListPractice", { l: "L3", p: "P2", included: true }],
    ["/supplies/mutations.beetle", BOB, "setListPractice", { l: "L3", p: "P3", included: false }],
    ["/supplies/mutations.beetle", ALICE, "reorderList", { l: "L1", practices: ["P1", "P3", "P2"] }],
    ["/supplies/mutations.beetle", ALICE, "setPracticeTag", { l: "L1", p: "P2", t: { list: "L1", id: "T1" }, included: true }],
    ["/supplies/mutations.beetle", ALICE, "deleteListTag", { l: "L1", t: { list: "L1", id: "T1" } }],
    ["/supplies/mutations.beetle", BOB, "createPractice", { name: "Songs", about: "Sing", addToList: "L3" }],
    ["/supplies/mutations.beetle", BOB, "duplicateList", { original: "L1" }],
    ["/supplies/more.beetle", ALICE, "renameAll", { owner: BOB, prefix: "Bob's " }],
  ];
  for (const [path, me, name, input] of mutations) {
    test(`${name} ${JSON.stringify(input)} as ${me}: the touched rows give the same logical changes as whole collections`, () => {
      const whole = runMutation(evaluator(path, me), name, input, { mutationID: "m-1" });
      const { result, layout } = evaluator(path, me).stores.get(SCHEMA)!.schema;
      const expected = changes(logicalFromRows(result, layout, rows(), { now: 1 }), logicalFromRows(result, layout, whole.rows[SCHEMA]!, { now: 1 }));
      expect(Object.keys(expected).length).toBeGreaterThan(0);
      const { sqlite, store } = both(path, me);
      const outcome = runMutation(sqlite, name, input, { mutationID: "m-1" });
      const { before, after } = outcome.changed[SCHEMA]!;
      expect(before).toBe(store);
      const touched = editedLogical(before, after, after.edits(), 1);
      expect(changes(touched.before, touched.after)).toEqual(expected);
      // The SQLite rows themselves are as they were.
      expect(store.data()).toEqual(new SQLiteStore(store.schema, database(rows()), store.personFields).data());
    });
  }

  for (const [path, me, name, input] of mutations) {
    test(`${name} ${JSON.stringify(input)} as ${me}: writes as a SQL transaction give what the in-memory writes give`, () => {
      const whole = runMutation(evaluator(path, me), name, input, { mutationID: "m-1" });
      const { result, layout } = evaluator(path, me).stores.get(SCHEMA)!.schema;
      const expected = changes(logicalFromRows(result, layout, rows(), { now: 1 }), logicalFromRows(result, layout, whole.rows[SCHEMA]!, { now: 1 }));
      const dir = mkdtempSync(join(tmpdir(), "beetle-write-"));
      try {
        // The rows in a file, read on one connection and written in a transaction on another.
        const file = join(dir, "store.sqlite3");
        const reader = database(rows());
        reader.exec("pragma journal_mode = wal");
        reader.exec(`vacuum into '${file}'`);
        const reading = new Database(file, { strict: true });
        reading.exec("pragma journal_mode = wal");
        const write = new Database(file, { strict: true });
        write.exec("pragma foreign_keys = off");
        write.exec("begin immediate");
        const program = compileProgram(files[path]!, { path, read });
        const person = (id: string) => people[id] ?? null;
        const store = new SQLiteStore(new StoreSchema(program.checker.schemas.get(SCHEMA)!.result), reading, person);
        const ev = new Evaluator(program, new Map([[SCHEMA, store]]), { me, now: new Date("2026-11-11T12:00:00Z"), person });
        const outcome = runMutation(ev, name, input, { mutationID: "m-1", writeTo: (s) => new SQLiteWriteStore(s, write) });
        const { before, after } = outcome.changed[SCHEMA]!;
        expect(after).toBeInstanceOf(SQLiteWriteStore);
        expect(outcome.writes).toEqual(whole.writes);
        expect(outcome.deleted).toEqual(whole.deleted);
        const touched = editedLogical(before, after, after.edits(), 1);
        expect(changes(touched.before, touched.after)).toEqual(expected);
        // Inside the transaction the rows are the mutation's; outside, as they were until it commits.
        const logical = (data: RowsByTable) => logicalFromRows(result, layout, data, { now: 1 });
        const all = (s: typeof store | typeof after) => Object.fromEntries(layout.map((t) => [t.name, s.rowsOf(t.name).map((r) => ({ ...r.data }))]));
        // (A new row holds the database's insert time until the host writes its stamped one.)
        const untimed = (tables: LogicalTables) => Object.fromEntries(Object.entries(tables).map(([m, list]) => [m, list.map(({ key, fields }) => ({ key, fields }))]));
        expect(untimed(logical(after.data()))).toEqual(untimed(logical(whole.rows[SCHEMA]!)));
        expect(logical(all(store))).toEqual(logical(rows()));
        write.exec("commit");
        // (A store keeps what it read; a new one reads the committed rows.)
        expect(untimed(logical(all(new SQLiteStore(store.schema, reading, person))))).toEqual(untimed(logical(whole.rows[SCHEMA]!)));
        reading.close();
        write.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  for (const [path, me, name, input] of mutations) {
    test(`${name} ${JSON.stringify(input)} as ${me}: a database moved by the changed rows equals one built afresh`, async () => {
      const outcome = runMutation(evaluator(path, me), name, input, { mutationID: "m-1" });
      const logicalSchema = compileLogicalSchema(files[SCHEMA]!);
      const schema = new StoreSchema(logicalSchema.result);
      // Rows as the tree holds them, with every row's times.
      const settled = (data: RowsByTable) => rowsFromLogical(schema.result, schema.layout, logicalFromRows(schema.result, schema.layout, data, { now: 1 }));
      const encode = (data: RowsByTable) => encodeCollection(logicalSchema, logicalFromRows(schema.result, schema.layout, data, { now: 1 }));
      const before = encode(rows());
      const after = encodeCollection(logicalSchema, logicalFromRows(schema.result, schema.layout, outcome.rows[SCHEMA]!, { now: 1 }), before.state);
      const objects = new Map([...before.objects, ...after.objects]);
      const read: string[] = [];
      const load = async (hash: string) => { read.push(hash); return objects.get(hash as never)!; };
      const changes = await changedCollectionRows(logicalSchema, before.reference, after.reference, load);
      expect(Object.keys(changes).length).toBeGreaterThan(0);
      // Only the new log entry is read.
      expect(read).toEqual([after.reference.log]);
      const dir = mkdtempSync(join(tmpdir(), "beetle-copy-"));
      try {
        const layout = schema.layout;
        const caught = CollectionDatabase.withRows(join(dir, "a"), layout, settled(rows()), "s");
        caught.database.transaction(() => caught.writeChanges(caught.database, schema, changes))();
        const fresh = CollectionDatabase.withRows(join(dir, "b"), layout, settled(outcome.rows[SCHEMA]!), "s");
        const dump = (m: CollectionDatabase) => Object.fromEntries(layout.map((t) => [t.name, m.database.query(`select * from "${t.name}" order by ${t.primaryKey.map((k) => `"${k}"`).join(", ")}`).all()]));
        expect(dump(caught)).toEqual(dump(fresh));
        caught.close();
        fresh.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test("docs/overstory-spec/conformance/beetle-eval.json is current", async () => {
  const stored = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/overstory-spec/conformance/beetle-eval.json"), "utf8"));
  expect(stored).toEqual(JSON.parse(JSON.stringify(await beetleEvalVectors())));
});
