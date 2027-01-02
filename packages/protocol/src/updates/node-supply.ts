import { hashObject } from "../objects.ts";
import { walkNodeObjects } from "../node-graph.ts";
import { reconstructObject } from "./apply.ts";
import type { SuppliedObject } from "./node-update.ts";

export type NodeEntryValue = ({ node: string } | { file: string }) & { supply?: SuppliedObject[] };

/** Pass only the preceding authored graph, or what reads it, which is called only when the
 * value names an object it doesn't supply. Neither vault contents nor another
 * item in this batch can authorize a delta base. Return only the named graph. */
export async function resolveNodeSupply(value: NodeEntryValue, graph: ReadonlyMap<string, Uint8Array> | (() => Promise<ReadonlyMap<string, Uint8Array>>)) {
  const reachable = async (hash: string) => (typeof graph === "function" ? await graph() : graph).get(hash);
  const supplied = new Map<string, Uint8Array>();
  for (const item of value.supply ?? []) {
    let bytes: Uint8Array;
    if ("bytes" in item) bytes = item.bytes;
    else {
      const base = await reachable(item.base);
      if (!base || hashObject(base) !== item.base) throw new Error("Missing or corrupt delta base");
      bytes = reconstructObject(base, item.instructions.map(i => "insert" in i ? i :
        { copy: { offset: i.copy[0], length: i.copy[1] } }));
    }
    const hash = hashObject(bytes);
    if (supplied.has(hash)) throw new Error("Duplicate supplied object");
    supplied.set(hash, bytes);
  }
  async function load(hash: string) {
    const bytes = supplied.get(hash) ?? await reachable(hash);
    if (!bytes) throw new Error("Missing object " + hash);
    return bytes;
  }
  if ("node" in value) return check(await walkNodeObjects(value.node, load));
  const bytes = await load(value.file);
  if (hashObject(bytes) !== value.file) throw new Error("Corrupt file");
  return check(new Map([[value.file, bytes]]));

  function check(objects: Map<string, Uint8Array>) {
    for (const key of supplied.keys()) if (!objects.has(key)) throw new Error("Unreferenced supplied object");
    return objects;
  }
}
