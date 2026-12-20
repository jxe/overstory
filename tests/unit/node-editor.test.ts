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
