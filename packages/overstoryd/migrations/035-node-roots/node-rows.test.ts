import { expect, test } from "bun:test";
import { decodeNodeDirectory, decodeChildLog, decodeNodeRoot, executeNodeUpdate, type NodeOperation, type NodeState } from "@ovst/protocol";
import { collectionTree, idRow } from "../../../../tests/support/collection-trees.ts";
import { childEditor, validateChildren } from "../../src/updates/node-rows.ts";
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
  games: ordered Game[] <-> lists[]
`, {
    Game: [idRow("a", { name: "Chess" }), idRow("b", { name: "Go" })],
    List: [idRow("f", { name: "Favorites" })],
  });
  return convertRoot(tree.root, tree.objects, 1);
}
async function run(basis: NodeState, ...operations: NodeOperation[]) {
  const next = await executeNodeUpdate(basis, { authoredAt, operations }, childEditor());
  await validateChildren(next);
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
