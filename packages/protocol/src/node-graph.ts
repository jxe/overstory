import { decodeCanonicalCBOR } from "./model/cbor.ts";
import { decodeChildLog } from "./model/collection.ts";
import { normalizeTreePath } from "./model/logical-path.ts";
import { decodeNodeRoot, decodeNodeDirectory, decodeNodeProperties, type ProtocolNode } from "./node-objects.ts";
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
