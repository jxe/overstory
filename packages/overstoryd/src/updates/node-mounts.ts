import { decodeNodeDirectory, decodeNodeRoot, encodeNodeDirectory, encodeNodeRoot, hashObject, prepareNodeUpdates,
  type NodeDirectory, type ProtocolNode, type AcceptedUpdate } from "@ovst/protocol";
import type { ObjectStore } from "@ovst/object-store";
import { encodeNodeEntry } from "./node-history.ts";

/** Stage only the changed directory chain. Refuse to displace local content.
 * Publishing the resulting head is the caller's configuration transaction. */
export async function stageMounts(vault: ObjectStore, head: AcceptedUpdate, previous: string,
  before: Record<string, string>, after: Record<string, string>, time: number) {
  const removed = Object.entries(before).filter(([path, id]) => after[path] !== id);
  const added = Object.entries(after).filter(([path, id]) => before[path] !== id);
  if (!removed.length && !added.length) return null;
  if (head.conflicted) throw new Error("Resolve the parent's conflicts before changing mounts");
  const generated = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array) => {
    const hash = hashObject(bytes);
    generated.set(hash, bytes);
    return hash;
  };
  async function edit(node: ProtocolNode, path: string[], tree: string, remove: boolean): Promise<ProtocolNode> {
    const name = path[0];
    if (!name || node.schema) throw new Error("Invalid mount parent");
    const entries: NodeDirectory = Object.assign(Object.create(null), node.children
      ? decodeNodeDirectory(generated.get(node.children) ?? await vault.read(node.children)) : {});
    const item = entries[name];
    if (path.length > 1) {
      if (item && ("tree" in item || "file" in item)) throw new Error("Mount parent is not a node");
      const child = await edit(item ?? { meta: { created: time, modified: time } }, path.slice(1), tree, remove);
      if (!child.children && !child.id && !child.properties) delete entries[name];
      else entries[name] = child;
    } else if (remove) {
      if (!item || !("tree" in item) || item.tree !== tree) throw new Error("Inconsistent mount");
      delete entries[name];
    } else {
      if (item) throw new Error("Mount would displace existing content");
      entries[name] = { tree };
    }
    const next = { ...node, meta: { ...node.meta, modified: time } };
    if (Object.keys(entries).length) next.children = put(encodeNodeDirectory(entries));
    else delete next.children;
    return next;
  }
  let node = decodeNodeRoot(await vault.read(head.root));
  for (const [path, id] of removed) node = await edit(node, path.split("/"), id, true);
  for (const [path, id] of added) node = await edit(node, path.split("/"), id, false);
  const root = put(encodeNodeRoot(node));
  const update = prepareNodeUpdates(head.tree, head.id, [{ authoredAt: new Date(time).toISOString(),
    operations: [{ kind: "replace", at: {}, value: { node: root } }] }]).updates[0]!;
  const hash = put(encodeNodeEntry({ tree: head.tree, root, previous, authoredRoot: root, update, decisions: [] }));
  await vault.store(Array.from(generated, ([hash, bytes]) => ({ hash, bytes })));
  return { tree: head.tree, root, previousRoot: head.root, change: update.changeId,
    entry: { hash, conflicted: false }, entryChanges: { set: [], removed: [], collections: [] } };
}
