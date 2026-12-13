import { mergeChildren } from "./node-children.ts";
import type { NodeChildScope } from "@ovst/merge-protocol";
import { canonicalCBORHash, decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, encodeNodeDirectory,
  encodeNodeProperties, encodeNodeRoot, hashObject, type NodeDirectory, type PageProperty,
  type ProtocolEntry, type ProtocolNode } from "@ovst/protocol";
import { MergeRefusal } from "@ovst/merge-protocol";

function same(a: unknown, b: unknown) {
  return a === b || (a !== undefined && b !== undefined && canonicalCBORHash(a) === canonicalCBORHash(b));
}
function conflict(): never { throw new MergeRefusal("unsupported", "Competing node changes require a retained decision"); }
function scalar<T>(base: T, current: T, candidate: T): T {
  if (same(base, candidate) || same(current, candidate)) return current;
  if (same(base, current)) return candidate;
  return conflict();
}

/** Three-way comparison of already validated authored snapshots. Refuse
 * ambiguous edits until the worker can retain their alternative origins. */
export async function mergeNodeRoots(base: string, current: string, candidate: string,
  read: (hash: string) => Promise<Uint8Array>) {
  const nodeFiles: { path: string[]; file: true }[] = [];
  const nodeChildren: NodeChildScope[] = [];
  const nodeProperties: { path: string[]; property: string }[] = [];
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  async function page(hash?: string) {
    return hash ? decodeNodeProperties(await read(hash)) : { properties: [], body: new Uint8Array() };
  }
  async function properties(path: string[], b?: string, l?: string, r?: string) {
    if (b === l || b === r || l === r) return scalar(b, l, r);
    const [before, left, right] = await Promise.all([page(b), page(l), page(r)]);
    const old = new Map(before.properties), a = new Map(left.properties), c = new Map(right.properties);
    const properties: PageProperty[] = [];
    for (const key of new Set([...a.keys(), ...c.keys()])) {
      const prior = old.get(key), current = a.get(key), proposed = c.get(key);
      const competing = !same(prior, current) && !same(prior, proposed) && !same(current, proposed);
      if (competing) nodeProperties.push({ path, property: key });
      const value = competing ? current : scalar(prior, current, proposed);
      if (value !== undefined) properties.push([key, value]);
    }
    const competing = !same(before.body, left.body) && !same(before.body, right.body) && !same(left.body, right.body);
    if (competing) nodeProperties.push({ path, property: "" });
    const body = competing ? left.body : scalar(before.body, left.body, right.body);
    const bytes = encodeNodeProperties({ type: "page", properties, body });
    return bytes && put(bytes);
  }
  async function directory(hash?: string): Promise<NodeDirectory> {
    return hash ? decodeNodeDirectory(await read(hash)) : Object.create(null);
  }
  async function children(path: string[], b?: string, l?: string, r?: string): Promise<string | undefined> {
    if (b === l || b === r || l === r) return scalar(b, l, r);
    const [before, left, right] = await Promise.all([directory(b), directory(l), directory(r)]);
    const entries: NodeDirectory = Object.create(null);
    const get = (map: NodeDirectory, key: string) => Object.hasOwn(map, key) ? map[key] : undefined;
    for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const child = await merge([...path, name], get(before, name), get(left, name), get(right, name));
      if (child) entries[name] = child;
    }
    return Object.keys(entries).length ? put(encodeNodeDirectory(entries)) : undefined;
  }
  async function merge(path: string[], b?: ProtocolEntry, l?: ProtocolEntry, r?: ProtocolEntry): Promise<ProtocolEntry | undefined> {
    if (same(b, r) || same(l, r)) return l;
    if (same(b, l)) return r;
    if ((!b || "file" in b) && (!l || "file" in l) && (!r || "file" in r) &&
        l?.file !== r?.file && l?.file !== b?.file && r?.file !== b?.file) {
      nodeFiles.push({ path, file: true });
      if (!l || !r) return l;
      return { file: l.file, meta: { ...l.meta, created: b?.meta.created ?? Math.min(l.meta.created, r.meta.created),
        modified: Math.max(l.meta.modified, r.meta.modified) } };
    }
    if (!l || !r || "tree" in l || "tree" in r || (b && "tree" in b)) return conflict();
    const style = scalar(b?.meta.style, l.meta.style, r.meta.style);
    const meta = { created: b?.meta.created ?? Math.min(l.meta.created, r.meta.created),
      modified: Math.max(l.meta.modified, r.meta.modified), ...(style ? { style } : {}) };
    if ("file" in l || "file" in r || (b && "file" in b)) {
      if (!("file" in l && "file" in r) || (b && !("file" in b))) return conflict();
      const file = scalar(b?.file, l.file, r.file);
      return file ? { file, meta } : conflict();
    }
    const output: ProtocolNode = { meta };
    const id = scalar(b?.id, l.id, r.id);
    if (id) output.id = id;
    const props = await properties(path, b?.properties, l.properties, r.properties);
    if (props) output.properties = props;
    const schema = scalar(b?.schema, l.schema, r.schema);
    if (schema) output.schema = schema;
    const content = schema && b?.schema === schema && l.schema === schema && r.schema === schema &&
      l.children !== r.children && b.children !== l.children && b.children !== r.children
      ? await mergeChildren(schema, path, [b.children, l.children, r.children], read, put, nodeChildren)
      : schema || b?.schema ? scalar(b?.children, l.children, r.children) :
      await children(path, b?.children, l.children, r.children);
    if (content) output.children = content;
    return output;
  }
  const merged = await merge([], decodeNodeRoot(await read(base)), decodeNodeRoot(await read(current)), decodeNodeRoot(await read(candidate)));
  if (!merged || "tree" in merged || "file" in merged) return conflict();
  const root = put(encodeNodeRoot(merged));
  return { root, objects, nodeProperties, nodeChildren, nodeFiles };
}
