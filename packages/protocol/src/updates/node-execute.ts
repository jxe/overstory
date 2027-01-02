import { NodeBindings, type Material as Result } from "./node-bindings.ts";
import { decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, encodeNodeDirectory, encodeNodeProperties, encodeNodeRoot, type ProtocolEntry, type ProtocolNode } from "../node-objects.ts";
import { changedNodeObjects, walkNodeObjects, type NodeGraphChanges } from "../node-graph.ts";
import { hashObject } from "../objects.ts";
import type { ProtocolPage } from "../pages.ts";
import { editNodeField } from "./node-fields.ts";
import { resolveNodeSupply, type NodeEntryValue } from "./node-supply.ts";
import type { NodeAddress, NodeUpdate } from "./node-update.ts";

export type NodeState = { root: string; objects: ReadonlyMap<string, Uint8Array> };
/** A graph read as it is needed. `load` is asked only for objects the graph holds. */
export type NodeSource = { root: string; load: (hash: string) => Promise<Uint8Array> };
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
  modified: number, read: (hash: string) => Promise<Uint8Array>, store: (bytes: Uint8Array) => string) => Promise<ProtocolNode>;

/** Evaluate one decoded change in isolation. Only the graph reachable after
 * each operation can supply the next one. The input graph is never mutated. */
export async function executeNodeUpdate(basis: NodeState | null, update: NodeUpdate, editRow?: EditRow,
  results = new NodeBindings(), alternativeText?: (address: NodeAddress) => Promise<string>) {
  const source = basis && { root: basis.root, load: async (hash: string) => {
    const bytes = basis.objects.get(hash);
    if (!bytes) throw new Error("Incomplete basis");
    return bytes;
  } };
  const { root, changes } = await executeNodeChange(source, update, editRow, results, alternativeText);
  const objects = await walkNodeObjects(root, async hash => changes.reached.get(hash) ?? source!.load(hash));
  return { root, objects };
}

/** The same, reading only what the change touches, and answering with what it changed. */
export async function executeNodeChange(basis: NodeSource | null, update: NodeUpdate, editRow?: EditRow,
  results = new NodeBindings(), alternativeText?: (address: NodeAddress) => Promise<string>): Promise<{ root: string; changes: NodeGraphChanges }> {
  if (update.resolves?.length) throw new Error("Resolution requires retained decisions");
  const time = Date.parse(update.authoredAt);
  let objects = new Map<string, Uint8Array>();
  let changes: NodeGraphChanges | undefined;
  async function read(hash: string) {
    const bytes = objects.get(hash) ?? await basis?.load(hash);
    if (!bytes) throw new Error("Missing object " + hash);
    return bytes;
  }
  function store(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  let root = basis ? decodeNodeRoot(await read(basis.root)) : undefined;
  async function children(parent: ProtocolNode) {
    if (parent.schema) throw new Error("Typed children require a row address");
    return Object.assign(Object.create(null), parent.children ? decodeNodeDirectory(await read(parent.children)) : {}) as Record<string, ProtocolEntry>;
  }
  async function get(path: string[]) {
    let entry: ProtocolEntry | undefined = root;
    for (const name of path) entry = (await children(node(entry)))[name];
    if (entry && "tree" in entry) throw new Error("Cannot edit a mount");
    return entry;
  }
  async function put(path: string[], entry?: ProtocolEntry): Promise<void> {
    if (!path.length) { root = node(entry); return; }
    const parentPath = path.slice(0, -1);
    const parent = { ...node(await get(parentPath)) };
    const entries = await children(parent);
    const name = path.at(-1)!;
    if (entry) entries[name] = entry;
    else delete entries[name];
    if (Object.keys(entries).length) parent.children = store(encodeNodeDirectory(entries));
    else delete parent.children;
    await put(parentPath, parent);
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
  async function page(entry: ProtocolNode): Promise<ProtocolPage> {
    return entry.properties ? decodeNodeProperties(await read(entry.properties), entry.id) :
      { type: "page", properties: [], body: new Uint8Array() };
  }
  async function writePage(path: string[], entry: ProtocolNode, value: ProtocolPage, modified: number) {
    const next = { ...entry, meta: { ...entry.meta, modified } };
    const bytes = encodeNodeProperties(value);
    if (bytes) next.properties = store(bytes);
    else delete next.properties;
    await put(path, next);
  }
  async function select(location: Result) {
    const { path } = location;
    const entry = await get(path);
    const bytes = entry && "file" in entry ? await read(entry.file) : (await page(node(entry))).body;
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
  async function splice(path: string[], start: number, end: number, insert: Uint8Array, kind: "replace" | "copy" | "move" = "replace"): Promise<Result> {
    const entry = await get(path);
    const bytes = entry && "file" in entry ? await read(entry.file) : (await page(node(entry))).body;
    const body = Buffer.concat([bytes.subarray(0, start), insert, bytes.subarray(end)]);
    if (entry && "file" in entry) await put(path, { file: store(body), meta: { ...entry.meta, modified: time } });
    else await writePage(path, node(entry), { ...await page(node(entry)), body }, time);
    if (kind !== "move") results.edit({ path, start, end, size: insert.length, ...(kind === "copy" ? { copy: true } : {}) });
    return { path, range: [start, start + insert.length] };
  }
  /** The graph as the operations so far left it, for a value that takes objects from it. */
  async function reachable() {
    return root ? walkNodeObjects(store(encodeNodeRoot(root)), read) : new Map<string, Uint8Array>();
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
        const text = await sourceText(op.from), target = await select(destination);
        const from = text.path;
        let offset = op.to.edge === "before" ? target.start : target.end;
        if (op.kind === "move") {
          if (under(from, to) && from.length === to.length) {
            if (offset > text.start && offset < text.end) throw new Error("Move into selection");
            if (offset >= text.end) offset -= text.selected.length;
          }
          results.edit({ path: from, move: { start: text.start, end: text.end, to, offset } });
          await splice(from, text.start, text.end, new Uint8Array(), "move");
        }
        results.set(index, await splice(to, offset, offset, text.selected, op.kind));
      } else {
        const source = locate(op.from);
        const from = source.path;
        const entry = await get(from);
        if (!entry || "tree" in entry || !from.length || source.range || destination.range ||
          await get(to) || under(to, from)) throw new Error("Invalid entry transfer");
        if (op.kind === "move") {
          invalidate(from, to);
          await put(from);
        }
        await put(to, op.kind === "move" ? entry : { ...entry, meta: { ...entry.meta, created: time, modified: time } });
        results.set(index, { path: to });
      }
    } else {
      const location = locate(op.at);
      const { path } = location;
      const current = await get(path);
      if (op.at.row) {
        if (!editRow) throw new Error("Requires typed schema");
        await put(path, await editRow(node(current), op, op.authoredAt ? Date.parse(op.authoredAt) : time, read, store));
      } else if ("field" in op.at) {
        const entry = node(current);
        if (op.at.field === "") results.edit({ path, body: true });
        await writePage(path, entry, editNodeField(await page(entry), op), op.authoredAt ? Date.parse(op.authoredAt) : time);
      } else if (location.range) {
        if (op.kind !== "replace" || typeof op.value !== "string") throw new Error("Expected text replacement");
        const target = await select(location);
        const bytes = encoder.encode(op.value);
        for (const part of op.lineage ?? []) {
          const [a, b] = part.range;
          const source = await sourceText(part.from);
          if (b > bytes.length || !Buffer.from(bytes.subarray(a, b)).equals(source.selected)) throw new Error("Invalid lineage");
        }
        results.set(index, await splice(path, target.start, target.end, bytes));
      } else if (op.kind === "remove") {
        if (!current || !path.length) throw new Error("Expected existing entry");
        invalidate(path);
        await put(path);
      } else {
        if (op.kind === "reorder" || (op.kind === "create") === !!current) throw new Error("Wrong entry presence");
        const value = op.value as NodeEntryValue;
        for (const [hash, bytes] of await resolveNodeSupply(value, reachable)) objects.set(hash, bytes);
        const supplied = "node" in value ? decodeNodeRoot(await read(value.node)) : { file: value.file, meta: { created: time, modified: time } };
        if (!path.length && supplied.meta.modified > time) throw new Error("Future snapshot");
        const created = current && "meta" in current ? current.meta.created : time;
        invalidate(path);
        await put(path, path.length ? { ...supplied, meta: { ...supplied.meta, created, modified: time } } : supplied);
        if (path.length) results.set(index, { path });
      }
    }
    const hash = store(encodeNodeRoot(node(root)));
    changes = await changedNodeObjects(basis?.root, hash, read);
    objects = new Map(changes.reached);
  }
  const hash = store(encodeNodeRoot(node(root)));
  return { root: hash, changes: changes ?? await changedNodeObjects(basis?.root, hash, read) };
}
