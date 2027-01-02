import { expect, test } from "bun:test";
import { decodeNodeDirectory, decodeChildLog, decodeNodeRoot, hashObject, changedNodeObjects, executeNodeUpdate, type NodeOperation, type NodeState } from "@ovst/protocol";
import { collectionTree, idRow } from "../../../../tests/support/collection-trees.ts";
import { childEditor, validateChildren } from "../../src/updates/node-rows.ts";
import { mergeChildren } from "../../../overstoryd-merge/src/node-children.ts";
import { convertRoot } from "./convert-root.ts";

const authoredAt = "2026-12-13T00:00:00.000Z";
const row = { table: "List", key: JSON.stringify([["id", "f"]]) };
const at = (member: string) => ({ path: ["items"], row, field: "games", member });
function fixture() {
  const tree = collectionTree(`main table Game:
  name: Text
  lists: List[]

table List:
  name: Text
  games: ordered Game[] (inverse Game.lists[])
`, {
    Game: [idRow("a", { name: "Chess" }), idRow("b", { name: "Go" })],
    List: [idRow("f", { name: "Favorites" })],
  });
  return convertRoot(tree.root, tree.objects, 1);
}
async function run(basis: NodeState, ...operations: NodeOperation[]) {
  const next = await executeNodeUpdate(basis, { authoredAt, operations }, childEditor());
  const load = async (hash: string) => next.objects.get(hash)!;
  await validateChildren((await changedNodeObjects(undefined, next.root, load)).typed, load);
  return next;
}
function log(state: NodeState) {
  const root = decodeNodeRoot(state.objects.get(state.root)!);
  const node = decodeNodeDirectory(state.objects.get(root.children!)!).items!;
  if (!("children" in node)) throw new Error("Expected typed node");
  const entry = decodeChildLog(state.objects.get(node.children!)!);
  if (!("changes" in entry)) throw new Error("Expected changes");
  return { ...entry, hash: node.children };
}

test("typed membership uses one log entry per update and omits the empty list", async () => {
  const basis = fixture();
  const pair = await run(basis, { kind: "create", at: at("a") }, { kind: "create", at: at("b") },
    { kind: "reorder", at: at("b"), after: null });
  const entry = log(pair);
  expect(log(basis).hash).toBe(entry.previous!);
  expect(entry.changes).toHaveLength(1);
  expect(entry.changes[0]!.child!.fields.games).toEqual(["b", "a"]);
  const reordered = await run(pair, { kind: "reorder", at: at("b"), after: "a" });
  expect(log(reordered).changes[0]!.child!.fields.games).toEqual(["a", "b"]);
  const empty = await run(pair, { kind: "remove", at: at("a") }, { kind: "remove", at: at("b") });
  expect(log(empty).changes[0]!.child!.fields).toEqual({ name: "Favorites" });
  for (const after of ["b", "missing", null]) {
    await expect(run(pair, { kind: "reorder", at: at("b"), after })).rejects.toThrow("reorder");
  }
  await expect(run(pair, { kind: "create", at: at("missing") })).rejects.toThrow("Invalid typed children");
});

test("required fields are checked against the final authored state", async () => {
  const basis = fixture();
  const address = { path: ["items"], row, field: "name" };
  const remove = { kind: "remove", at: address } as const;
  await expect(run(basis, remove)).rejects.toThrow("Invalid typed children");
  const result = await run(basis, remove, { kind: "create", at: address, value: "New" });
  expect(log(result).changes[0]!.child!.fields.name).toBe("New");
});

test("direct and inverse membership change the same pair and deleting a game removes its edges", async () => {
  const basis = fixture();
  const game = { path: ["items"], row: { table: "Game", key: JSON.stringify([["id", "a"]]) } };
  const reverse = { ...game, field: "lists", member: "f" };
  const direct = await run(basis, { kind: "create", at: at("a") });
  const inverse = await run(basis, { kind: "create", at: reverse });
  expect(inverse.root).toBe(direct.root);
  expect((await run(direct, { kind: "remove", at: reverse })).root)
    .toBe((await run(direct, { kind: "remove", at: at("a") })).root);
  const deleted = await run(inverse, { kind: "remove", at: game });
  expect(log(deleted).changes.map(c => c.child?.fields ?? null)).toEqual([null, { name: "Favorites" }]);
});

test("a connection's own fields go with its members, from either end", async () => {
  const tree = collectionTree(`table Guide:
  name: Text
  tags: ordered Tag[] (inverse Tag.guides[]):
    since: Date
    note:  Text?

table Tag:
  name: Text
`, { Guide: [idRow("g", { name: "One" })], Tag: [idRow("a", { name: "A" }), idRow("b", { name: "B" })] });
  const basis = convertRoot(tree.root, tree.objects, 1);
  const from = (member: unknown) => ({ path: ["items"], row: { table: "Guide", key: JSON.stringify([["id", "g"]]) }, field: "tags", member }) as never;
  const back = (tag: string, member: unknown) => ({ path: ["items"], row: { table: "Tag", key: JSON.stringify([["id", tag]]) }, field: "guides", member }) as never;
  const since = (value: string) => ({ since: value });
  const tags = (state: NodeState) => JSON.parse(JSON.stringify(log(state).changes.find(c => c.table === "Guide")!.child!.fields.tags ?? null));
  const both = await run(basis, { kind: "create", at: from({ key: "a", fields: since("2026-01-01") }) }, { kind: "create", at: back("b", { key: "g", fields: since("2026-02-01") }) });
  const tagged = (value: string) => ({ tag: 1004, value });
  expect(tags(both)).toEqual([{ key: "a", fields: since(tagged("2026-01-01") as never) }, { key: "b", fields: since(tagged("2026-02-01") as never) }]);
  // A member is named by its key, whatever its fields are now.
  const moved = await run(both, { kind: "reorder", at: from("b"), after: null }, { kind: "replace", at: back("a", "g"), value: { key: "g", fields: { ...since("2026-03-01"), note: "x" } } as never });
  expect(tags(moved)).toEqual([{ key: "b", fields: since(tagged("2026-02-01") as never) }, { key: "a", fields: { ...since(tagged("2026-03-01") as never), note: "x" } }]);
  expect(tags(await run(both, { kind: "remove", at: from("a") }, { kind: "remove", at: back("b", "g") }))).toBeNull();
  await expect(run(both, { kind: "create", at: from("a") })).rejects.toThrow("presence");
  await expect(run(basis, { kind: "create", at: from("a") })).rejects.toThrow("Invalid typed children");
  const deleted = await run(both, { kind: "remove", at: { path: ["items"], row: { table: "Tag", key: JSON.stringify([["id", "a"]]) } } });
  expect(tags(deleted)).toEqual([{ key: "b", fields: since(tagged("2026-02-01") as never) }]);
});

test("two changes to one row's Markdown merge by lines, and only overlapping ones conflict", async () => {
  const source = "table Guide:\n  name: Text\n  about: Markdown?\n";
  const tree = collectionTree(source, { Guide: [idRow("g", { name: "One", about: "First\n\nSecond\n\nThird\n" })] });
  const basis = convertRoot(tree.root, tree.objects, 1);
  const key = JSON.stringify([["id", "g"]]);
  const write = (field: string, value: string) => run(basis, { kind: "replace", at: { path: ["items"], row: { table: "Guide", key }, field }, value });
  const merge = async (left: NodeState, right: NodeState) => {
    const objects = new Map([...basis.objects, ...left.objects, ...right.objects]);
    const node = decodeNodeDirectory(objects.get(decodeNodeRoot(objects.get(basis.root)!).children!)!).items as { schema: string };
    const decisions: unknown[] = [];
    const merged = await mergeChildren(node.schema, ["items"], [basis, left, right].map(state => log(state).hash),
      async hash => objects.get(hash)!, bytes => { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; }, decisions as never);
    const entry = decodeChildLog(objects.get(merged!)!) as { changes: { child: { fields: Record<string, unknown> } }[] };
    return { about: entry.changes[0]!.child.fields.about, decisions };
  };
  const first = await write("about", "First, changed\n\nSecond\n\nThird\n"), third = await write("about", "First\n\nSecond\n\nThird, changed\n");
  for (const [left, right] of [[first, third], [third, first]] as const) {
    expect(await merge(left, right)).toEqual({ about: "First, changed\n\nSecond\n\nThird, changed\n", decisions: [] });
  }
  const other = await merge(first, await write("about", "Another first\n\nSecond\n\nThird\n"));
  expect(other).toEqual({ about: "First, changed\n\nSecond\n\nThird\n", decisions: [{ path: ["items"], child: { table: "Guide", key, field: "about" } }] });
});
