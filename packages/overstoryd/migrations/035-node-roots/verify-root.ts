import { checkLogicalTables, compileLogicalSchema, plainTables, applyRowChanges, EMPTY_COLLECTION_STATE } from "@ovst/collection-schema";
import { decodeChildLog, decodeNodeRoot, decodeNodeDirectory, walkNodeObjects, type ProtocolNode } from "@ovst/protocol";

/** Read the reset graph by following its own references. The initial log
 * must describe every surviving child exactly once, with no predecessor. */
export async function verifyRoot(root: string, load: (hash: string) => Promise<Uint8Array>) {
  const objects = await walkNodeObjects(root, load);
  async function typed(schemaHash: string, log?: string) {
    const schema = compileLogicalSchema(objects.get(schemaHash)!);
    let state = EMPTY_COLLECTION_STATE;
    if (log !== undefined) {
      const head = decodeChildLog(objects.get(log)!);
      if (head.previous !== null || !("changes" in head)) throw new Error("Invalid initial child log");
      const changes = head.changes.map(({ table, key, child }) => ({ model: table, key, row: child }));
      state = applyRowChanges(schema, state, changes, null).state;
      if (head.children !== state.rows || head.childrenHash !== state.lthash.hash()) throw new Error("Child hash or count mismatch");
    }
    if (checkLogicalTables(schema, plainTables(schema, state)).length) throw new Error("Invalid converted children");
  }
  async function visit(node: ProtocolNode) {
    if (node.schema) return typed(node.schema, node.children);
    if (!node.children) return;
    const directory = decodeNodeDirectory(objects.get(node.children)!);
    for (const child of Object.values(directory)) {
      if (!("tree" in child || "file" in child)) await visit(child);
    }
  }
  await visit(decodeNodeRoot(objects.get(root)!));
  return new Set(objects.keys());
}
