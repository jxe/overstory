import { type ProtocolClient, type TreeConfigKind, type TreeConfigValues, type NodeOperation,
  encodeNodeRoot, encodeNodeDirectory, type NodeDirectory, treeConfigurationID, hasNodeRoot, readTreeConfigGraph, treeConfigSources, prepareNodeUpdates, hashObject,
  directoryStamper, decodeProtocolDirectory, entryTimeOf, snapshotTreeConfig } from "@ovst/protocol";

/** Edit a configuration the host holds, as one of its tree's administrators. */
export async function editRemoteTreeConfig(wire: ProtocolClient, tree: string, change: (values: TreeConfigValues) => TreeConfigValues): Promise<void> {
  const { tree: descriptor, snapshot } = await wire.treeConfiguration(tree);
  // The host knows the tree's kind; the files a configuration holds show it.
  let current: TreeConfigValues | undefined;
  for (const kind of ["tree", "group", "person"] satisfies TreeConfigKind[]) {
    try { const { sources: _sources, ...values } = readTreeConfigGraph(snapshot, kind, tree); current = values; break; } catch { /* another kind */ }
  }
  if (!current) throw new Error(`The configuration of ${tree} is not readable`);
  const at = new Date().toISOString();
  if (hasNodeRoot(snapshot.root, snapshot.objects)) {
    // Compare semantic renderings so editing mounts leaves access rules,
    // comments and optional files byte-for-byte intact.
    const before = treeConfigSources(current);
    const after = treeConfigSources(change(current));
    const operations: NodeOperation[] = [];
    for (const name of ["access.yaml", "mounts.yaml"] as const) {
      if (before[name] === after[name]) continue;
      const bytes = new TextEncoder().encode(after[name]!);
      operations.push({ kind: "replace", at: { path: [name] },
        value: { file: hashObject(bytes), supply: [{ bytes }] } });
    }
    if (operations.length) await wire.submitNodeUpdates(descriptor.id, prepareNodeUpdates(descriptor.id, descriptor.update,
      [{ authoredAt: at, onlyIfHeadIs: descriptor.update, operations }]));
    return;
  }
  const stamp = directoryStamper(decodeProtocolDirectory(snapshot.objects.get(snapshot.root)!), entryTimeOf(at));
  await wire.submitUpdate(descriptor.id, descriptor.update, snapshotTreeConfig(change(current), stamp), { ifCurrent: descriptor.update, at });
}

/** Select the format from the parent tree’s configuration before
 * declaring anything. A failed write must never trigger a second format. */
export async function declareConfiguredTree(wire: ProtocolClient, parent: string, tree: string, values: TreeConfigValues) {
  const { snapshot } = await wire.treeConfiguration(parent);
  const time = Date.now();
  if (!hasNodeRoot(snapshot.root, snapshot.objects)) {
    await wire.declareTree(tree, snapshotTreeConfig(values, directoryStamper(undefined, time)));
    return;
  }
  const meta = { created: time, modified: time };
  const entries: NodeDirectory = {};
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  for (const [name, text] of Object.entries(treeConfigSources(values))) {
    entries[name] = { file: put(new TextEncoder().encode(text)), meta };
  }
  const node = put(encodeNodeRoot({ meta, children: put(encodeNodeDirectory(entries)) }));
  const supply = Array.from(objects.values(), bytes => ({ bytes }));
  await wire.submitNodeUpdates(tree + ";overstory-config", prepareNodeUpdates(treeConfigurationID(tree), null, [{
    authoredAt: new Date(time).toISOString(), operations: [{ kind: "create", at: {}, value: { node, supply } }],
  }]));
}
