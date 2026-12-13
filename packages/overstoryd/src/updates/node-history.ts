import type { ObjectStore } from "@ovst/object-store";
import { canonicalCBORHash, decodeCanonicalCBOR, decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot,
  encodeCanonicalCBOR, hashObject, nodeAuthoredOperation, pageValueJSON, type SubmittedNodeUpdate } from "@ovst/protocol";

type Scope = { path: string[]; property: string };
type Value = { absent: true } | { value: unknown };
type Source = { changeId: string; operation: number | null };
export type PropertyDecision = {
  id: string; kind: "property"; affected: [{ path?: string[] }]; property: string; selected: string;
  alternatives: { id: string; revision: string; value: Value; contributions: Source[] }[];
  dependencies: string[];
};
type Entry = {
  tree: string; root: string; previous: string | null; authoredRoot: string; update: SubmittedNodeUpdate;
  decisions: PropertyDecision[];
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

export async function propertyValue(root: string, scope: Scope, read: (hash: string) => Promise<Uint8Array>): Promise<Value> {
  let node = decodeNodeRoot(await read(root));
  for (const name of scope.path) {
    if (!node.children || node.schema) return { absent: true };
    const entry = decodeNodeDirectory(await read(node.children))[name];
    if (!entry || "tree" in entry || "file" in entry) return { absent: true };
    node = entry;
  }
  if (!node.properties) return { absent: true };
  const pair = decodeNodeProperties(await read(node.properties), node.id).properties.find(([name]) => name === scope.property);
  return pair ? { value: pageValueJSON(pair[1]) } : { absent: true };
}

function source(update: SubmittedNodeUpdate, scope: Scope): Source {
  const index = update.operations.findLastIndex(op => "at" in op && !op.at.row && op.at.field === scope.property &&
    JSON.stringify(op.at.path ?? []) === JSON.stringify(scope.path));
  return { changeId: update.changeId, operation: index < 0 ? null : index };
}

export async function propertyDecision(vault: ObjectStore, current: Entry, scope: Scope, update: SubmittedNodeUpdate,
  proposed: Value): Promise<PropertyDecision> {
  const read = (hash: string) => vault.read(hash);
  const visible = await propertyValue(current.root, scope, read);
  const digest = canonicalCBORHash(visible);
  if (digest === canonicalCBORHash(proposed)) throw new Error("False property decision");
  let origin = current;
  while (origin.previous) {
    const previous = await readNodeEntry(vault, origin.previous, current.tree);
    if (canonicalCBORHash(await propertyValue(previous.root, scope, read)) !== digest) break;
    origin = previous;
  }
  const id = canonicalCBORHash([current.tree, scope, current.update.changeId, update.changeId]);
  function alternative(value: Value, from: SubmittedNodeUpdate, index: number) {
    const contributions = [source(from, scope)];
    return { id: canonicalCBORHash([id, index]), revision: canonicalCBORHash([value, contributions]), value, contributions };
  }
  const selected = alternative(visible, origin.update, 0);
  return { id, kind: "property", property: scope.property, affected: [scope.path.length ? { path: scope.path } : {}],
    selected: selected.id, alternatives: [selected, alternative(proposed, update, 1)], dependencies: [] };
}
