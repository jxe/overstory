import { hashObject } from "../objects.ts";
import { walkNodeObjects } from "../node-graph.ts";
import { reconstructObject } from "./apply.ts";
import type { SuppliedObject } from "./node-update.ts";

export type NodeEntryValue = ({ node: string } | { file: string }) & { supply?: SuppliedObject[] };

/** Pass only the preceding authored graph. Neither vault contents nor another
 * item in this batch can authorize a delta base. Return only the named graph. */
export async function resolveNodeSupply(value: NodeEntryValue, reachable: ReadonlyMap<string, Uint8Array>) {
  const supplied = new Map<string, Uint8Array>();
  for (const item of value.supply ?? []) {
    let bytes: Uint8Array;
    if ("bytes" in item) bytes = item.bytes;
    else {
      const base = reachable.get(item.base);
      if (!base || hashObject(base) !== item.base) throw new Error("Missing or corrupt delta base");
      bytes = reconstructObject(base, item.instructions.map(i => "insert" in i ? i :
        { copy: { offset: i.copy[0], length: i.copy[1] } }));
    }
    const hash = hashObject(bytes);
    if (supplied.has(hash)) throw new Error("Duplicate supplied object");
    supplied.set(hash, bytes);
  }
  async function load(hash: string) {
    const bytes = supplied.get(hash) ?? reachable.get(hash);
    if (!bytes) throw new Error("Missing object " + hash);
    return bytes;
  }
  const graph = new Map<string, Uint8Array>();
  if ("node" in value) return check(await walkNodeObjects(value.node, load));
  const bytes = await load(value.file);
  if (hashObject(bytes) !== value.file) throw new Error("Corrupt file");
  graph.set(value.file, bytes);
  return check(graph);

  function check(objects: Map<string, Uint8Array>) {
    for (const key of supplied.keys()) if (!objects.has(key)) throw new Error("Unreferenced supplied object");
    return objects;
  }
}
