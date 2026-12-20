import { NodeBindings, type Material as Result } from "./node-bindings.ts";
import { decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, encodeNodeDirectory, encodeNodeProperties, encodeNodeRoot, type ProtocolEntry, type ProtocolNode } from "../node-objects.ts";
import { walkNodeObjects } from "../node-graph.ts";
import { hashObject } from "../objects.ts";
import type { ProtocolPage } from "../pages.ts";
import { editNodeField } from "./node-fields.ts";
import { resolveNodeSupply, type NodeEntryValue } from "./node-supply.ts";
import type { NodeAddress, NodeUpdate } from "./node-update.ts";

export type NodeState = { root: string; objects: ReadonlyMap<string, Uint8Array> };
export { NodeBindings, type BindingRecord } from "./node-bindings.ts";
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function under(path: string[], prefix: string[]) {
  return prefix.length <= path.length && prefix.every((name, i) => name === path[i]);
}
function node(entry?: ProtocolEntry): ProtocolNode {
  if (!entry || "tree" in entry || "file" in entry) throw new Error("Expected node");
  return entry;
}

export type EditRow = (entry: ProtocolNode, op: Extract<import("./node-update.ts").NodeOperation, { at: unknown }>,
  modified: number, read: (hash: string) => Uint8Array, store: (bytes: Uint8Array) => string) => Promise<ProtocolNode>;

/** Evaluate one decoded change in isolation. Only the graph reachable after
 * each operation can supply the next one. The input graph is never mutated. */
export async function executeNodeUpdate(basis: NodeState | null, update: NodeUpdate, editRow?: EditRow,
  results = new NodeBindings(), alternativeText?: (address: NodeAddress) => Promise<string>) {
  if (update.resolves?.length) throw new Error("Resolution requires retained decisions");
  const time = Date.parse(update.authoredAt);
  let objects = new Map<string, Uint8Array>();
  function read(hash: string) {
    const bytes = objects.get(hash);
    if (!bytes) throw new Error("Missing object " + hash);
    return bytes;
  }
  function store(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  if (basis) objects = await walkNodeObjects(basis.root, async h => {
    const bytes = basis.objects.get(h);
    if (!bytes) throw new Error("Incomplete basis");
    return bytes;
  });
  let root = basis ? decodeNodeRoot(read(basis.root)) : undefined;
  function children(parent: ProtocolNode) {
    if (parent.schema) throw new Error("Typed children require a row address");
    return Object.assign(Object.create(null), parent.children ? decodeNodeDirectory(read(parent.children)) : {}) as Record<string, ProtocolEntry>;
  }
  function get(path: string[]) {
    let entry: ProtocolEntry | undefined = root;
    for (const name of path) entry = children(node(entry))[name];
    if (entry && "tree" in entry) throw new Error("Cannot edit a mount");
    return entry;
  }
  function put(path: string[], entry?: ProtocolEntry) {
    if (!path.length) { root = node(entry); return; }
    const parentPath = path.slice(0, -1);
    const parent = { ...node(get(parentPath)) };
    const entries = children(parent);
    const name = path.at(-1)!;
    if (entry) entries[name] = entry;
    else delete entries[name];
    if (Object.keys(entries).length) parent.children = store(encodeNodeDirectory(entries));
    else delete parent.children;
    put(parentPath, parent);
  }
  function locate(address: NodeAddress): Result {
    const previous = results.locate(address);
    if (previous.range) {
      if (address.path || "field" in address) throw new Error("Expected text selector");
      const [start, end] = previous.range;
      if (!address.range) return { ...previous };
      const [a, b] = address.range;
      if (start + b > end) throw new Error("Outside result");
      return { path: previous.path, range: [start + a, start + b] };
    }
    return { path: [...previous.path, ...address.path ?? []], range: address.range };
  }
  function page(entry: ProtocolNode): ProtocolPage {
    return entry.properties ? decodeNodeProperties(read(entry.properties), entry.id) :
      { type: "page", properties: [], body: new Uint8Array() };
  }
  function writePage(path: string[], entry: ProtocolNode, value: ProtocolPage, modified: number) {
    const next = { ...entry, meta: { ...entry.meta, modified } };
    const bytes = encodeNodeProperties(value);
    if (bytes) next.properties = store(bytes);
    else delete next.properties;
    put(path, next);
  }
  function select(location: Result) {
    const { path } = location;
    const entry = get(path);
    const bytes = entry && "file" in entry ? read(entry.file) : page(node(entry)).body;
    return sliceText(path, bytes, location.range);
  }
  async function sourceText(address: NodeAddress) {
    if (!address.commitId) return select(locate(address));
    if (!alternativeText || address.path || address.row || "field" in address) throw new Error("Expected text alternative");
    return sliceText([], encoder.encode(await alternativeText(address)), address.range);
  }
  function sliceText(path: string[], bytes: Uint8Array, range?: [number, number]) {
    const [start, end] = range ?? [0, bytes.length];
    if (end > bytes.length) throw new Error("Outside text");
    utf8.decode(bytes);
    for (const i of [start, end]) if ((bytes[i]! & 192) === 128) throw new Error("Split UTF-8 scalar");
    return { path, start, end, selected: bytes.slice(start, end) };
  }
  function splice(path: string[], start: number, end: number, insert: Uint8Array, kind: "replace" | "copy" | "move" = "replace"): Result {
    const entry = get(path);
    const bytes = entry && "file" in entry ? read(entry.file) : page(node(entry)).body;
    const body = Buffer.concat([bytes.subarray(0, start), insert, bytes.subarray(end)]);
    if (entry && "file" in entry) put(path, { file: store(body), meta: { ...entry.meta, modified: time } });
    else writePage(path, node(entry), { ...page(node(entry)), body }, time);
    if (kind !== "move") results.edit({ path, start, end, size: insert.length, ...(kind === "copy" ? { copy: true } : {}) });
    return { path, range: [start, start + insert.length] };
  }
  function invalidate(path: string[], to?: string[]) {
    results.edit(to ? { path, to } : { path });
  }
  for (const [index, op] of update.operations.entries()) {
    if ("from" in op) {
      const destination = locate(op.to);
      const to = destination.path;
      if (op.to.edge) {
        if (op.kind === "move" && op.from.commitId) throw new Error("Cannot cut a retained alternative");
        const text = await sourceText(op.from), target = select(destination);
        const from = text.path;
        let offset = op.to.edge === "before" ? target.start : target.end;
        if (op.kind === "move") {
          if (under(from, to) && from.length === to.length) {
            if (offset > text.start && offset < text.end) throw new Error("Move into selection");
            if (offset >= text.end) offset -= text.selected.length;
          }
          results.edit({ path: from, move: { start: text.start, end: text.end, to, offset } });
          splice(from, text.start, text.end, new Uint8Array(), "move");
        }
        results.set(index, splice(to, offset, offset, text.selected, op.kind));
      } else {
        const source = locate(op.from);
        const from = source.path;
        const entry = get(from);
        if (!entry || "tree" in entry || !from.length || source.range || destination.range ||
          get(to) || under(to, from)) throw new Error("Invalid entry transfer");
        if (op.kind === "move") {
          invalidate(from, to);
          put(from);
        }
        put(to, op.kind === "move" ? entry : { ...entry, meta: { ...entry.meta, created: time, modified: time } });
        results.set(index, { path: to });
      }
    } else {
      const location = locate(op.at);
      const { path } = location;
      const current = get(path);
      if (op.at.row) {
        if (!editRow) throw new Error("Requires typed schema");
        put(path, await editRow(node(current), op, op.authoredAt ? Date.parse(op.authoredAt) : time, read, store));
      } else if ("field" in op.at) {
        const entry = node(current);
        if (op.at.field === "") results.edit({ path, body: true });
        writePage(path, entry, editNodeField(page(entry), op), op.authoredAt ? Date.parse(op.authoredAt) : time);
      } else if (location.range) {
        if (op.kind !== "replace" || typeof op.value !== "string") throw new Error("Expected text replacement");
        const target = select(location);
        const bytes = encoder.encode(op.value);
        for (const part of op.lineage ?? []) {
          const [a, b] = part.range;
          const source = await sourceText(part.from);
          if (b > bytes.length || !Buffer.from(bytes.subarray(a, b)).equals(source.selected)) throw new Error("Invalid lineage");
        }
        results.set(index, splice(path, target.start, target.end, bytes));
      } else if (op.kind === "remove") {
        if (!current || !path.length) throw new Error("Expected existing entry");
        invalidate(path);
        put(path);
      } else {
        if (op.kind === "reorder" || (op.kind === "create") === !!current) throw new Error("Wrong entry presence");
        const value = op.value as NodeEntryValue;
        for (const [hash, bytes] of await resolveNodeSupply(value, objects)) objects.set(hash, bytes);
        const supplied = "node" in value ? decodeNodeRoot(read(value.node)) : { file: value.file, meta: { created: time, modified: time } };
        if (!path.length && supplied.meta.modified > time) throw new Error("Future snapshot");
        const created = current && "meta" in current ? current.meta.created : time;
        invalidate(path);
        put(path, path.length ? { ...supplied, meta: { ...supplied.meta, created, modified: time } } : supplied);
        if (path.length) results.set(index, { path });
      }
    }
    const hash = store(encodeNodeRoot(node(root)));
    objects = await walkNodeObjects(hash, async h => read(h));
  }
  return { root: store(encodeNodeRoot(node(root))), objects };
}
