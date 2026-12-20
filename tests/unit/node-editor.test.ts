import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeNodeRoot, encodeNodeProperties, hashObject, type TreeSnapshot } from "@ovst/protocol";
import { encodeNodeAttempt, nodeAttemptRequest, prepareNodeEditorChange, validateLocalChange } from "@ovst/working-tree";
import { ChangeLog } from "@ovst/working-tree/node";

const tree = "tr_editor";
const at = "2026-12-17T12:00:00.000Z";
function fixture(source: string) {
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; }
  const properties = put(encodeNodeProperties({ type: "page", properties: [], body: new TextEncoder().encode(source) })!);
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

import { prepareNodeSourceChange, type SourceIntent } from "@ovst/working-tree";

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
