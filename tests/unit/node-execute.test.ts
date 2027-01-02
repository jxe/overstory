import { expect, test } from "bun:test";
import { executeNodeChange, executeNodeUpdate, decodeNodeRoot, decodeNodeDirectory, decodeNodeProperties, encodeNodeRoot, hashObject, type NodeOperation } from "@ovst/protocol";

const authoredAt = "2026-12-12T00:00:00.000Z";
const update = (...operations: NodeOperation[]) => ({ authoredAt, operations });
const path = (name: string) => ({ path: [name] });
function create(name: string, text: string): NodeOperation {
  const bytes = new TextEncoder().encode(text);
  return { kind: "create", at: path(name), value: { file: hashObject(bytes), supply: [{ bytes }] } };
}
async function activate() {
  const bytes = encodeNodeRoot({ meta: { created: 0, modified: 0 } });
  return executeNodeUpdate(null, update({ kind: "create", at: {}, value: { node: hashObject(bytes), supply: [{ bytes }] } }));
}
function file(state: Awaited<ReturnType<typeof activate>>, name: string) {
  const root = decodeNodeRoot(state.objects.get(state.root)!);
  const entry = decodeNodeDirectory(state.objects.get(root.children!)!)[name]!;
  if (!("file" in entry)) throw new Error("Expected file");
  return new TextDecoder().decode(state.objects.get(entry.file));
}

test("move a particular occurrence, then edit its result without changing the other copy", async () => {
  const basis = await executeNodeUpdate(await activate(), update(create("a", "draft or draft"), create("b", "café")));
  const moved = await executeNodeUpdate(basis, update(
    { kind: "move", from: { ...path("a"), range: [9, 14] }, to: { ...path("b"), edge: "after" } },
    { kind: "replace", at: { operation: 0, range: [0, 1] }, value: "D" },
    { kind: "copy", from: path("b"), to: path("c") },
    { kind: "move", from: { operation: 2 }, to: path("d") },
    { kind: "remove", at: path("b") },
  ));
  expect(file(moved, "a")).toBe("draft or ");
  expect(file(moved, "d")).toBe("caféDraft");
  expect(file(basis, "a")).toBe("draft or draft");
  await expect(executeNodeUpdate(basis, update(
    { kind: "remove", at: path("a") },
    { kind: "replace", at: { ...path("b"), range: [4, 5] }, value: "" },
  ))).rejects.toThrow("UTF-8");
  expect(file(basis, "a")).toBe("draft or draft");
});

test("first, replaced, reordered and last members preserve presence and null", async () => {
  const tag = (member: string) => ({ field: "tags", member });
  const state = await executeNodeUpdate(await activate(), update(
    { kind: "create", at: { field: "blank" }, value: null },
    { kind: "create", at: tag("a") }, { kind: "create", at: tag("b") },
    { kind: "replace", at: tag("a"), value: "c" },
    { kind: "reorder", at: tag("b"), after: null },
  ));
  function props(s: typeof state) {
    const root = decodeNodeRoot(s.objects.get(s.root)!);
    return decodeNodeProperties(s.objects.get(root.properties!)!).properties;
  }
  expect(props(state)).toEqual([["blank", null], ["tags", ["b", "c"]]]);
  const empty = await executeNodeUpdate(state, update({ kind: "remove", at: tag("b") }, { kind: "remove", at: tag("c") }));
  expect(props(empty)).toEqual([["blank", null], ["tags", []]]);
  await expect(executeNodeUpdate(state, update({ kind: "reorder", at: tag("b"), after: null }))).rejects.toThrow("nothing");
});

test("a deleted file cannot supply a later operation just because it is in the vault", async () => {
  const basis = await executeNodeUpdate(await activate(), update(create("a", "hidden")));
  const file = hashObject(new TextEncoder().encode("hidden"));
  await expect(executeNodeUpdate(basis, update(
    { kind: "remove", at: path("a") }, { kind: "create", at: path("b"), value: { file } },
  ))).rejects.toThrow("Missing object");
});

test("null is a list element, and destinations must be vacant with existing parents", async () => {
  const at = { field: "members", member: null };
  const state = await executeNodeUpdate(await activate(), update({ kind: "create", at }, create("a", "a")));
  const next = await executeNodeUpdate(state, update({ kind: "remove", at }));
  const root = decodeNodeRoot(next.objects.get(next.root)!);
  expect(decodeNodeProperties(next.objects.get(root.properties!)!).properties).toEqual([["members", []]]);
  await expect(executeNodeUpdate(state, update(create("a", "b")))).rejects.toThrow("presence");
  await expect(executeNodeUpdate(state, update({ kind: "move", from: path("a"), to: { path: ["missing", "b"] } }))).rejects.toThrow("Expected node");
});

test("lineage must match bytes, and transfer ranges follow moved entry results", async () => {
  const state = await executeNodeUpdate(await activate(), update(create("a", "café"), create("b", "")));
  const edit = (value: string): NodeOperation => ({
    kind: "replace", at: { ...path("b"), range: [0, 0] }, value,
    lineage: [{ from: path("a"), range: [0, 5] }],
  });
  await expect(executeNodeUpdate(state, update(edit("other")))).rejects.toThrow("lineage");
  const result = await executeNodeUpdate(state, update(edit("café"),
    { kind: "move", from: { operation: 0, range: [3, 5] }, to: { ...path("a"), edge: "before" } }));
  expect(file(result, "a")).toBe("écafé");
  expect(file(result, "b")).toBe("caf");
});

test("an earlier result travels with a text move, but a copy has its own identity", async () => {
  const { NodeBindings } = await import("@ovst/protocol");
  const bindings = new NodeBindings();
  const first = hashObject(new Uint8Array([1])) as import("@ovst/protocol").Hash;
  const second = hashObject(new Uint8Array([2]));
  const basis = await executeNodeUpdate(await activate(), update(create("a", "draft "), create("b", "é")));
  const insert = await executeNodeUpdate(basis, update({
    kind: "replace", at: { ...path("a"), range: [6, 6] }, value: "draft",
  }), undefined, bindings);
  const origin = bindings.finish(first);
  const from = { changeId: first, operation: 0 };
  const moved = await executeNodeUpdate(insert, update(
    { kind: "copy", from, to: { ...path("b"), edge: "after" } },
    { kind: "move", from, to: { ...path("b"), edge: "after" } },
  ), undefined, bindings);
  const transfer = bindings.finish(second);
  const resumed = new NodeBindings();
  resumed.replay(first, origin);
  resumed.replay(second, transfer);
  const edited = await executeNodeUpdate(moved, update({
    kind: "replace", at: { ...from, range: [0, 1] }, value: "D",
  }), undefined, resumed);
  expect(file(edited, "a")).toBe("draft ");
  expect(file(edited, "b")).toBe("édraftDraft");
  expect(origin.results).toEqual([[0, { path: ["a"], range: [6, 11] }]]);
});

test("a value can't take an object the tree doesn't hold", async () => {
  const state = await executeNodeUpdate(await activate(), update(create("a", "mine")));
  const secret = new TextEncoder().encode("another tree's");
  const asked: string[] = [];
  const load = async (hash: string) => {
    asked.push(hash);
    return hash === hashObject(secret) ? secret : state.objects.get(hash)!;
  };
  await expect(executeNodeChange({ root: state.root, load }, update(
    { kind: "create", at: path("b"), value: { file: hashObject(secret) } }))).rejects.toThrow("Missing object");
  expect(asked).not.toContain(hashObject(secret));
  const mine = hashObject(new TextEncoder().encode("mine"));
  const copied = await executeNodeChange({ root: state.root, load }, update({ kind: "create", at: path("b"), value: { file: mine } }));
  expect(copied.changes.reached.has(mine)).toBe(true);
});
