import { mergeBodyIntent } from "./node-intent.ts";
import { mergeChildren } from "./node-children.ts";
import type { NodeChildScope, NodeIntent } from "@ovst/merge-protocol";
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

/** Bound one contiguous change in base coordinates. When repeated bytes
 * permit several placements, include all of them in the changed interval. */
function changedSpan(base: Uint8Array, edited: Uint8Array) {
  const limit = Math.min(base.length, edited.length);
  let prefix = 0, suffix = 0;
  while (prefix < limit && base[prefix] === edited[prefix]) prefix++;
  while (suffix < limit && base[base.length - 1 - suffix] === edited[edited.length - 1 - suffix]) suffix++;
  // A whole-line insertion or deletion shares the newline on either side.
  // Prefer complete lines if they account for the entire shorter version.
  if (prefix + suffix > limit) {
    const linesBefore = base.lastIndexOf(10, prefix - 1) + 1;
    let linesAfter = suffix;
    const atLineStart = (bytes: Uint8Array) => bytes.length === linesAfter || bytes[bytes.length - linesAfter - 1] === 10;
    while (linesAfter && !(atLineStart(base) && atLineStart(edited))) linesAfter--;
    if (linesBefore + linesAfter >= limit) {
      prefix = linesBefore;
      suffix = linesAfter;
    }
  }
  return { edited, start: Math.min(prefix, limit - suffix), end: base.length - Math.min(suffix, limit - prefix) };
}

/** Several edits can bracket another writer's change. Only align lines by
 * position if each changed line still has a distinguishing prefix across
 * all three versions. A moved or repeated prefix cannot identify a line. */
function interleavedLines(base: Uint8Array, left: Uint8Array, right: Uint8Array) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // Bound the extra allocation for highly fragmented pages.
  const limit = 16384;
  const linesOf = (bytes: Uint8Array) => decoder.decode(bytes).split("\n", limit + 1);
  const before = linesOf(base), a = linesOf(left), b = linesOf(right);
  if (before.length > limit || before.length !== a.length || before.length !== b.length) return;
  const prefixes = new Set<string>();
  const output: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const line = before[i]!, x = a[i]!, y = b[i]!;
    if (x !== line && y !== line && x !== y) return;
    output.push(x === line ? y : x);
    if (x === line && y === line) continue;
    let n = 0;
    while (n < line.length && line[n] === x[n] && line[n] === y[n]) n++;
    if (n && /[\uD800-\uDBFF]/.test(line.charAt(n - 1))) n--;
    const prefix = line.slice(0, n);
    if (!prefix.trim() || prefixes.has(prefix)) return;
    prefixes.add(prefix);
  }
  // Sorted neighbours suffice to detect any other line with the prefix.
  for (const lines of [before, a, b]) {
    const sorted = lines.slice().sort();
    for (const prefix of prefixes) {
      let low = 0, high = sorted.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (sorted[mid]! < prefix) low = mid + 1;
        else high = mid;
      }
      if (sorted[low + 1]?.startsWith(prefix)) return;
    }
  }
  return new TextEncoder().encode(output.join("\n"));
}

// A longest common prefix can silently substitute an identical neighbour
// for a moved block. Compare whole base lines even for an insertion inside
// a line (zero deleted bytes). A shared line cannot prove two occurrences.
function shareBaseLine(base: Uint8Array, a: { start: number; end: number }, b: typeof a) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function* lines({ start, end }: typeof a) {
    let pos = start ? base.lastIndexOf(10, start - 1) + 1 : 0;
    do {
      const newline = base.indexOf(10, pos);
      const stop = newline < 0 ? base.length : newline;
      if (stop > pos) yield decoder.decode(base.subarray(pos, stop));
      pos = stop + 1;
    } while (pos < end);
  }
  const [small, large] = a.end - a.start <= b.end - b.start ? [a, b] : [b, a];
  const seen = new Set(lines(small));
  for (const line of lines(large)) if (seen.has(line)) return true;
  return false;
}

/** Join the two versions only at a newline guaranteed unchanged on both
 * sides. No decoding, line ending conversion or choice of repeated occurrence. */
function independentLines(base: Uint8Array, left: Uint8Array, right: Uint8Array): Uint8Array | undefined {
  const a = changedSpan(base, left), b = changedSpan(base, right);
  const [first, last] = a.start < b.start ? [a, b] : [b, a];
  if (first.end >= last.start) return;
  const newline = base.indexOf(10, first.end);
  if (newline < 0 || newline >= last.start || shareBaseLine(base, first, last)) return;
  const split = newline + 1;
  const front = first.edited.subarray(0, split + first.edited.length - base.length);
  const back = last.edited.subarray(split);
  const result = new Uint8Array(front.length + back.length);
  result.set(front);
  result.set(back, front.length);
  return result;
}

/** Three-way comparison of already validated authored snapshots. */
export async function mergeNodeRoots(base: string, current: string, candidate: string,
  read: (hash: string) => Promise<Uint8Array>, hiddenPaths: string[][] = [], intent?: NodeIntent) {
  // Equal visible and hidden bytes do not settle a decision. Descend through
  // unchanged ancestors so the usual hash shortcuts cannot expose later edits.
  const hiddenBodies = new Set(hiddenPaths.map(path => JSON.stringify(path)));
  const histories = new Map(intent?.bodies.map(body => [JSON.stringify(body.path), body]));
  const transfers = new Set<string>();
  const ancestors = new Set<string>();
  for (const [key, body] of histories) {
    if ([...body.peer, ...body.prefix, ...body.incoming].some(edit => "offset" in edit)) {
      transfers.add(key);
      for (let i = 0; i <= body.path.length; i++) ancestors.add(JSON.stringify(body.path.slice(0, i)));
    }
  }
  for (const path of hiddenPaths) {
    for (let i = 0; i < path.length; i++) ancestors.add(JSON.stringify(path.slice(0, i)));
  }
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
  async function bodyAt(root: string, path: string[]) {
    let node = decodeNodeRoot(await read(root));
    for (const name of path) {
      const entries = await directory(node.children);
      const next = Object.hasOwn(entries, name) && entries[name];
      if (!next || "file" in next || "tree" in next) return;
      node = next;
    }
    return (await page(node.properties)).body;
  }
  async function properties(path: string[], b?: string, l?: string, r?: string) {
    const key = JSON.stringify(path);
    if (!transfers.has(key) && (b === r || l === r || (b === l && !hiddenBodies.has(key)))) return scalar(b, l, r);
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
    const history = histories.get(key);
    async function follow() {
      if (!history || !intent) return;
      const original = await bodyAt(intent.base, path), peer = await bodyAt(intent.peer, path);
      if (!original || !peer) return;
      // Never overwrite intervening work with a recomputed prefix.
      const prior = mergeBodyIntent(original, peer, before.body, history.peer, history.prefix);
      if (!prior || !same(prior, left.body)) return;
      return mergeBodyIntent(original, peer, right.body, history.peer, [...history.prefix, ...history.incoming]);
    }
    // Editing a retained draft must never leak individual lines into the visible version.
    const combined = hiddenBodies.has(JSON.stringify(path)) ? left.body
      : history && (competing || (transfers.has(key) && !same(left.body, right.body))) ? await follow()
      : competing ? independentLines(before.body, left.body, right.body) ?? interleavedLines(before.body, left.body, right.body)
      : scalar(before.body, left.body, right.body);
    if (!combined) nodeProperties.push({ path, property: "" });
    const body = combined ?? left.body;
    const bytes = encodeNodeProperties({ type: "page", properties, body });
    return bytes && put(bytes);
  }
  async function directory(hash?: string): Promise<NodeDirectory> {
    return hash ? decodeNodeDirectory(await read(hash)) : Object.create(null);
  }
  async function children(path: string[], b?: string, l?: string, r?: string): Promise<string | undefined> {
    if (!ancestors.has(JSON.stringify(path)) && (b === r || l === r || b === l)) return scalar(b, l, r);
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
    if (!ancestors.has(JSON.stringify(path)) && (same(b, r) || same(l, r))) return l;
    if (same(b, l) && !ancestors.has(JSON.stringify(path)) && !hiddenBodies.has(JSON.stringify(path))) return r;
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
