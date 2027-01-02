import { decodeCanonicalCBOR } from "./model/cbor.ts";
import { decodeChildLog } from "./model/collection.ts";
import { normalizeTreePath } from "./model/logical-path.ts";
import { decodeNodeRoot, decodeNodeDirectory, decodeNodeProperties, type ProtocolEntry, type ProtocolNode } from "./node-objects.ts";
import { hashObject, type TreeSnapshot } from "./objects.ts";
import { decodeSparseSnapshotBundle } from "./snapshots.ts";

type Load = (hash: string) => Promise<Uint8Array>;

/** With a path, collect its proof and the selected node's immediate content.
 * Without one, walk all descendants, stopping at mounts and SQLite snapshots. */
export async function walkNodeObjects(root: string, load: Load, path?: string, typed?: (node: ProtocolNode, rest: string[]) => void): Promise<Map<string, Uint8Array>> {
  const objects = new Map<string, Uint8Array>();
  async function read(hash: string) {
    const known = objects.get(hash);
    if (known) return known;
    const bytes = await load(hash);
    if (hashObject(bytes) !== hash) throw new Error("Corrupt object " + hash);
    objects.set(hash, bytes);
    return bytes;
  }
  const full = path === undefined;
  const expanded = new Set<string>();
  async function content(node: ProtocolNode) {
    if (node.properties) decodeNodeProperties(await read(node.properties), node.id);
    if (node.schema) {
      await read(node.schema);
      let at: string | null = node.children ?? null;
      while (at && !expanded.has("log:" + at)) {
        expanded.add("log:" + at);
        const log = decodeChildLog(await read(at));
        if (!full) break;
        if ("snapshot" in log) {
          await read(log.snapshot);
          break;
        }
        at = log.previous;
      }
    } else if (node.children && !expanded.has(node.children)) {
      expanded.add(node.children);
      const entries = decodeNodeDirectory(await read(node.children));
      if (full) for (const entry of Object.values(entries)) {
        if ("tree" in entry) continue;
        if ("file" in entry) await read(entry.file);
        else await content(entry);
      }
    }
  }
  let node = decodeNodeRoot(await read(root));
  const parts = normalizeTreePath(path ?? "/").split("/").filter(Boolean);
  if (parts.at(-1) === "_index.md") parts.pop();
  else if (parts.at(-1)?.endsWith(".md")) parts[parts.length - 1] = parts.at(-1)!.slice(0, -3);
  for (const [i, name] of parts.entries()) {
    if (node.schema) {
      typed?.(node, parts.slice(i));
      break;
    }
    if (!node.children) return objects;
    const entry = decodeNodeDirectory(await read(node.children))[name];
    if (!entry || "tree" in entry) return objects;
    if ("file" in entry) {
      if (i === parts.length - 1) await read(entry.file);
      return objects;
    }
    node = entry;
  }
  await content(node);
  return objects;
}

/** How one node graph differs from another, found without reading what they share. */
export type NodeGraphChanges = {
  /** Objects the new graph holds that the old one doesn't hold in any place that changed.
   * An object copied from a place that didn't change can be listed, though both hold it. */
  added: Map<string, Uint8Array>;
  /** Every object of the new graph in a place that changed. */
  reached: Map<string, Uint8Array>;
  /** The directory or page content each new one takes the place of: a good base for a delta. */
  replaced: Map<string, string>;
  /** Mounts in the places that changed, by path. */
  mounts: { before: Map<string, string>; after: Map<string, string> };
  /** Typed nodes of the new graph whose schema or children changed. */
  typed: ProtocolNode[];
};

/** Compare two graphs from their roots, going down only where their hashes differ, and check
 * each object that is new in its place. Without `from`, everything in the new graph is new. */
export async function changedNodeObjects(from: string | undefined, to: string, load: Load): Promise<NodeGraphChanges> {
  const reached = new Map<string, Uint8Array>();
  const left = new Set<string>();
  const mounts = { before: new Map<string, string>(), after: new Map<string, string>() };
  const typed: ProtocolNode[] = [];
  const replaced = new Map<string, string>();
  /** Directories and logs already walked whole, with no mounts in them. */
  const walked = new Set<string>();
  async function read(hash: string) {
    const known = reached.get(hash);
    if (known) return known;
    const bytes = await load(hash);
    if (hashObject(bytes) !== hash) throw new Error("Corrupt object " + hash);
    reached.set(hash, bytes);
    return bytes;
  }
  const old = async (hash: string) => { left.add(hash); return load(hash); };
  /** What an old node held: names only, but for the directories and logs that lead to more. */
  async function leave(entry: ProtocolEntry, path: string): Promise<void> {
    if ("tree" in entry) { mounts.before.set(path, entry.tree); return; }
    if ("file" in entry) { left.add(entry.file); return; }
    if (entry.properties) left.add(entry.properties);
    if (entry.schema) {
      left.add(entry.schema);
      await leaveLog(entry.children);
    } else if (entry.children && !walked.has("left:" + entry.children)) {
      const held = mounts.before.size;
      for (const [name, child] of Object.entries(decodeNodeDirectory(await old(entry.children)))) await leave(child, join(path, name));
      if (mounts.before.size === held) walked.add("left:" + entry.children);
    }
  }
  async function leaveLog(head: string | undefined) {
    for (let at = head ?? null; at && !left.has(at);) {
      const log = decodeChildLog(await old(at));
      if ("snapshot" in log) { left.add(log.snapshot); return; }
      at = log.previous;
    }
  }
  async function enter(before: ProtocolEntry | undefined, after: ProtocolEntry, path: string): Promise<void> {
    if ("tree" in after) {
      if (before && "tree" in before && before.tree === after.tree) return;
      mounts.after.set(path, after.tree);
      if (before) await leave(before, path);
      return;
    }
    if ("file" in after) {
      if (before && "file" in before && before.file === after.file) return;
      await read(after.file);
      if (before) await leave(before, path);
      return;
    }
    if (before && ("tree" in before || "file" in before)) { await leave(before, path); before = undefined; }
    const was = before as ProtocolNode | undefined;
    if (was?.properties !== after.properties || was?.id !== after.id) {
      if (was?.properties) left.add(was.properties);
      if (was?.properties && after.properties) replaced.set(after.properties, was.properties);
      if (after.properties) decodeNodeProperties(await read(after.properties), after.id);
    }
    if (was?.schema === after.schema && was?.children === after.children) return;
    if (after.schema) {
      typed.push(after);
      if (was?.schema !== after.schema) await read(after.schema);
      const basis = was?.schema ? was.children : undefined;
      let met = false;
      for (let at = after.children ?? null; at && !walked.has("log:" + at);) {
        if (at === basis) { met = true; break; }
        walked.add("log:" + at);
        const log = decodeChildLog(await read(at));
        if ("snapshot" in log) { await read(log.snapshot); break; }
        at = log.previous;
      }
      if (was?.schema) {
        if (was.schema !== after.schema) left.add(was.schema);
        if (!met) await leaveLog(was.children);
      } else if (was?.children) await leave({ children: was.children, meta: was.meta }, path);
      return;
    }
    if (was?.schema) { left.add(was.schema); await leaveLog(was.children); }
    const basis = was?.schema ? undefined : was?.children;
    if (!after.children) {
      if (basis) await leave({ children: basis, meta: after.meta }, path);
      return;
    }
    if (!basis && walked.has(after.children)) return;
    const entries = decodeNodeDirectory(await read(after.children));
    const earlier = basis ? decodeNodeDirectory(await old(basis)) : {};
    if (basis) replaced.set(after.children, basis);
    const held = mounts.after.size;
    for (const [name, child] of Object.entries(entries)) {
      await enter(Object.hasOwn(earlier, name) ? earlier[name] : undefined, child, join(path, name));
    }
    for (const [name, child] of Object.entries(earlier)) if (!Object.hasOwn(entries, name)) await leave(child, join(path, name));
    if (!basis && mounts.after.size === held) walked.add(after.children);
  }
  if (from !== to) {
    const after = decodeNodeRoot(await read(to));
    await enter(from === undefined ? undefined : decodeNodeRoot(await old(from)), after, "");
  }
  const added = new Map([...reached].filter(([hash]) => !left.has(hash)));
  return { added, reached, replaced, mounts, typed };
}

function join(path: string, name: string) {
  return path ? path + "/" + name : name;
}

/** A sparse path bundle and a complete snapshot share the same object envelope.
 * The requested scope determines precisely which hashes must be supplied. */
export async function decodeNodeBundle(root: string, bytes: Uint8Array, path?: string): Promise<TreeSnapshot> {
  return verifyNodeBundle(root, decodeSparseSnapshotBundle(bytes), path);
}

/** During the format transition the authenticated root bytes select the
 * graph grammar. Never retry a failed validation under another grammar. */
export function hasNodeRoot(root: string, objects: Map<string, Uint8Array>): boolean {
  const bytes = objects.get(root);
  if (!bytes) throw new Error("Bundle does not hold its root");
  const value = decodeCanonicalCBOR(bytes);
  return !!value && typeof value === "object" && Object.hasOwn(value, "meta");
}

export async function verifyNodeBundle(root: string, objects: Map<string, Uint8Array>, path?: string, typed?: (node: ProtocolNode, rest: string[]) => void): Promise<TreeSnapshot> {
  const reached = await walkNodeObjects(root, async hash => {
    const value = objects.get(hash);
    if (!value) throw new Error("Missing object " + hash);
    return value;
  }, path, typed);
  if (reached.size !== objects.size) throw new Error("Unreachable bundle objects");
  return { root, objects };
}
