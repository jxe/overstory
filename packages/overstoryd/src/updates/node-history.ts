import { compileLogicalSchema, loadChildState, plainTables } from "@ovst/collection-schema";
import type { NodeChildScope } from "@ovst/merge-protocol";
import type { ObjectStore } from "@ovst/object-store";
import { canonicalCBORHash, logicalRowKey, type Hash, decodeCanonicalCBOR, decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot,
  encodeCanonicalCBOR, hashObject, nodeAuthoredOperation, pageValueJSON, type SubmittedNodeUpdate } from "@ovst/protocol";

type Scope = { path: string[]; property: string } | NodeChildScope;
type Value = { absent: true } | { value: unknown };
type Source = { changeId: string; operation: number | null };
export type NodeDecision = {
  id: string; kind: "property" | "field" | "typed-node"; affected: [{ path?: string[] }]; property?: string; child?: NonNullable<NodeChildScope["child"]>; selected: string;
  alternatives: { id: string; revision: string; value: Value; contributions: Source[] }[];
  dependencies: string[];
};
type Entry = {
  tree: string; root: string; previous: string | null; authoredRoot: string; update: SubmittedNodeUpdate;
  decisions: NodeDecision[];
};

export function encodeNodeEntry(entry: Entry) {
  const update = { ...entry.update, operations: entry.update.operations.map(nodeAuthoredOperation) };
  return encodeCanonicalCBOR({ format: "overstory-node-entry/1", ...entry, update });
}

export async function readNodeEntry(vault: ObjectStore, hash: string, tree: string): Promise<Entry> {
  const bytes = await vault.read(hash);
  const entry = decodeCanonicalCBOR(bytes, { tags: [0, 1004] }) as Entry & { format: string };
  if (hashObject(bytes) !== hash || entry.format !== "overstory-node-entry/1" || entry.tree !== tree ||
    !entry.update.changeId || !Array.isArray(entry.decisions)) throw new Error("Invalid node history");
  return entry;
}

export async function decisionValue(root: string, scope: Scope, read: (hash: string) => Promise<Uint8Array>): Promise<Value> {
  let node = decodeNodeRoot(await read(root));
  for (const name of scope.path) {
    if (!node.children || node.schema) return { absent: true };
    const entry = decodeNodeDirectory(await read(node.children))[name];
    if (!entry || "tree" in entry || "file" in entry) return { absent: true };
    node = entry;
  }
  if ("child" in scope) {
    if (!node.schema) return { absent: true };
    const schema = compileLogicalSchema(await read(node.schema));
    const state = await loadChildState(schema, node.children as Hash | undefined, read);
    const tables = plainTables(schema, state);
    if (!scope.child) return { value: tables };
    const { table, key, field } = scope.child;
    const row = tables[table]?.find(r => logicalRowKey(r) === key);
    if (!row || (field !== null && !Object.hasOwn(row.fields, field))) return { absent: true };
    return { value: field === null ? row : row.fields[field] };
  }
  if (!node.properties) return { absent: true };
  const pair = decodeNodeProperties(await read(node.properties), node.id).properties.find(([name]) => name === scope.property);
  return pair ? { value: pageValueJSON(pair[1]) } : { absent: true };
}

function source(update: SubmittedNodeUpdate, scope: Scope): Source {
  const index = update.operations.findLastIndex(op => {
    if (!("at" in op) || JSON.stringify(op.at.path ?? []) !== JSON.stringify(scope.path)) return false;
    if ("property" in scope) return !op.at.row && op.at.field === scope.property;
    const { row, field } = op.at;
    return !!row && (!scope.child || (scope.child.table === row.table && scope.child.key === row.key &&
      (field === undefined || field === scope.child.field)));
  });
  return { changeId: update.changeId, operation: index < 0 ? null : index };
}

export async function nodeDecision(vault: ObjectStore, current: Entry, scope: Scope, update: SubmittedNodeUpdate,
  proposed: Value): Promise<NodeDecision> {
  const read = (hash: string) => vault.read(hash);
  const visible = await decisionValue(current.root, scope, read);
  const digest = canonicalCBORHash(visible);
  if (digest === canonicalCBORHash(proposed)) throw new Error("False decision");
  let origin = current;
  while (origin.previous) {
    const previous = await readNodeEntry(vault, origin.previous, current.tree);
    if (canonicalCBORHash(await decisionValue(previous.root, scope, read)) !== digest) break;
    origin = previous;
  }
  const id = canonicalCBORHash([current.tree, scope, current.update.changeId, update.changeId]);
  function alternative(value: Value, from: SubmittedNodeUpdate, index: number) {
    const contributions = [source(from, scope)];
    return { id: canonicalCBORHash([id, index]), revision: canonicalCBORHash([value, contributions]), value, contributions };
  }
  const selected = alternative(visible, origin.update, 0);
  const target = "property" in scope ? { kind: "property" as const, property: scope.property }
    : scope.child ? { kind: "field" as const, child: scope.child } : { kind: "typed-node" as const };
  return { id, ...target, affected: [scope.path.length ? { path: scope.path } : {}],
    selected: selected.id, alternatives: [selected, alternative(proposed, update, 1)], dependencies: [] };
}
