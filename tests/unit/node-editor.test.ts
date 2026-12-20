import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeTreeSnapshotJSON, decodeNodeRoot, encodeNodeDirectory, parsePage, encodeNodeRoot, encodeNodeProperties, hashObject, type TreeSnapshot } from "@ovst/protocol";
import { prepareNodeSourceChange, type SourceIntent, encodeNodeAttempt, nodeAttemptRequest, prepareNodeEditorChange, validateLocalChange } from "@ovst/working-tree";
import { ChangeLog } from "@ovst/working-tree/node";

const tree = "tr_editor";
const at = "2026-12-17T12:00:00.000Z";
function fixture(source: string) {
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; }
  const properties = put(encodeNodeProperties(parsePage(new TextEncoder().encode(source))!)!);
  const timestamp = Date.parse(at);
  const graph: TreeSnapshot = { root: put(encodeNodeRoot({ properties, meta: { created: timestamp, modified: timestamp } })), objects };
  return { graph, tree, at, basis: { kind: "accepted" as const, update: "1", root: graph.root } };
}

test("same-byte moves retain exact intent through the file journal and frozen node attempt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "node-editor-"));
  try {
    const input = fixture("AA");
    const change = await prepareNodeEditorChange({ ...input,
      document: { path: "/", basisRevision: "r1", intentDigest: "move" },
      operations: [{ kind: "move", from: { range: [0, 1] }, to: { range: [1, 2], edge: "after" } }] });
    expect(change.candidate.root).toBe(input.graph.root);
    await new ChangeLog(tree, dir).retain(change);
    const [read] = await new ChangeLog(tree, dir).retained();
    expect(read).toEqual(change);
    const attempt = encodeNodeAttempt(tree, { root: input.graph.root, update: "1" }, [read!.update]);
    const request = nodeAttemptRequest(attempt);
    expect(request.updates[0]!.operations).toEqual([{ kind: "move", from: { range: [0, 1] }, to: { range: [1, 2], edge: "after" } }]);
    expect(() => nodeAttemptRequest({ ...attempt, candidate: "other" })).toThrow();
    await expect(validateLocalChange({ ...change, update: { ...change.update, nodeEditor: { ...change.update.nodeEditor!, checksum: "bad" } } })).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});


async function publish(source: string, patch: Omit<SourceIntent, "basis">) {
  const input = fixture(source);
  const record = await prepareNodeSourceChange({ ...input, intent: { basis: { tree, path: "/", revision: "r", source }, ...patch } });
  await validateLocalChange(record);
  return nodeAttemptRequest(encodeNodeAttempt(tree, { root: input.graph.root, update: "1" }, [record.update])).updates[0]!.operations;
}

test("coalescing preserves the moved occurrence and later UTF-8 edit", async () => {
  const moves = [{ source: [0, 1] as [number,number], anchor: [1, 4] as [number,number], side: "after" as const }];
  const ops = await publish("A☕", { source: "☕B", edits: [{ offset: 0, length: 4, replacement: "☕B" }],
    generations: [{ source: "☕A", moves, edits: [] }, { source: "☕B", edits: [{ offset: 3, length: 1, expected: "A", replacement: "B" }] }] });
  expect(ops).toEqual([{ kind: "move", from: { range: [0,1] }, to: { range: [1,4], edge: "after" } },
    { kind: "replace", at: { range: [3,4] }, value: "B" }]);
});

test("paste reads original selections before deleting them", async () => {
  const ops = await publish("abc", { source: "c!ba", edits: [
    { offset: 0, length: 1, replacement: "c!", copies: [{ source: [2,3], replacement: [0,1] }] },
    { offset: 2, length: 1, replacement: "a", copies: [{ source: [0,1], replacement: [0,1] }] },
  ] });
  expect(ops.filter(o => o.kind === "copy")).toHaveLength(2);
});

test("lineage survives publication and stale edits fail closed", async () => {
  const ops = await publish("abc", { source: "AbC", edits: [
    { offset: 0, length: 3, replacement: "AbC", lineage: [{ source: [1,2], replacement: [1,2] }] }] });
  expect(ops[0]).toMatchObject({ lineage: [{ from: { range: [1,2] }, range: [1,2] }] });
  await expect(publish("abc", { source: "Abc", edits: [{ offset: 0, length: 1, expected: "z", replacement: "A" }] })).rejects.toThrow();
});

test("a front matter reorder and date survive freezing alongside a body edit", async () => {
  const before = "---\nname: Seed\nscore: 1\n---\nA";
  const source = "---\nscore: 2\nname: Seed\ndue: 2026-12-19\n---\nB";
  const operations = await publish(before, { source, edits: [{ offset: 0, length: before.length, replacement: source }] });
  expect(operations.map(op => op.kind)).toEqual(["remove", "replace", "create", "create", "replace"]);
});

test("a cross-page paste and a later move keep their own bases through replay", async () => {
  const input = fixture("A");
  const other = fixture("☕!");
  const objects = new Map([...input.graph.objects, ...other.graph.objects]);
  function put(bytes: Uint8Array) { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; }
  const root = put(encodeNodeRoot({ ...decodeNodeRoot(objects.get(input.graph.root)!),
    children: put(encodeNodeDirectory({ Other: decodeNodeRoot(objects.get(other.graph.root)!) })) }));
  const basis = { ...input.basis, root };
  const paste = (source: string) => prepareNodeSourceChange({ tree, at, graph: { root, objects }, basis,
    intent: { basis: { tree, path: "/", revision: "r", source: "A" }, source: "A☕", edits: [
      { offset: 1, length: 0, replacement: "☕", copies: [
        { document: { path: "/Other", source }, source: [0,3], replacement: [0,3] },
      ] },
    ] } });
  await expect(paste("☕?")).rejects.toThrow();
  const first = await paste("☕!");
  const second = await prepareNodeEditorChange({ tree, at, graph: decodeTreeSnapshotJSON(first.candidate),
    basis: { kind: "authored", change: first.change }, document: { path: "/", basisRevision: "r2", intentDigest: "transfer" },
    operations: [{ kind: "move", from: { path: ["Other"], range: [3,4] }, to: { range: [1,4], edge: "after" } }] });
  await validateLocalChange(second);
  const attempt = encodeNodeAttempt(tree, { root, update: "1" }, [first.update, second.update]);
  const updates = nodeAttemptRequest(attempt).updates;
  expect(updates.map(update => update.operations[0]!.kind)).toEqual(["copy", "move"]);
  expect(updates[0]!.operations[0]).toMatchObject({ from: { path: ["Other"], range: [0,3] } });
  expect(attempt.candidate).toBe(second.candidate.root);
});
