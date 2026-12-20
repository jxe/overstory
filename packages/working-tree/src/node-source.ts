import { canonicalCBORHash, decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, decodeTreeSnapshotJSON,
  parsePage, samePage, type NodeAddress, type NodeOperation, type ProtocolEntry, type TreeSnapshot } from "@ovst/protocol";
import { prepareNodeEditorChange, sourceIntentDigest, validateSourceIntent, type LocalChangeBasis, type SourceIntent } from "./local-change.ts";

type Span = [number, number];
const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

function documentAt(graph: TreeSnapshot, path: string, source: string) {
  if (!path.startsWith("/")) throw Error("Expected logical document path");
  const parts = path === "/" ? [] : path.slice(1).split("/");
  const address: NodeAddress = parts.length ? { path: parts } : {};
  let node: ProtocolEntry = decodeNodeRoot(graph.objects.get(graph.root)!);
  for (const name of parts) {
    if (!name || !("children" in node) || !node.children) throw Error("Missing document");
    const entries = decodeNodeDirectory(graph.objects.get(node.children)!);
    if (!Object.hasOwn(entries, name)) throw Error("Missing child");
    node = entries[name]!;
  }
  if ("tree" in node) throw Error("Cannot edit across mounts");
  if ("file" in node) {
    if (decoder.decode(graph.objects.get(node.file)!) !== source) throw Error("File source mismatch");
    return { address, file: true, prefix: 0 };
  }
  const page = parsePage(utf8.encode(source));
  if (!page || !samePage(page, node.properties ? decodeNodeProperties(graph.objects.get(node.properties)!, node.id)
    : { type: "page", id: node.id, properties: [], body: new Uint8Array() })) throw Error("Page source mismatch");
  return { address, file: false, prefix: utf8.encode(source).length - page.body.length };
}

/** Convert simultaneous UTF-8 selections to sequential operations. Keep each
 * generation's coordinates separate, even when the aggregate diff is empty. */
export async function prepareNodeSourceChange(input: {
  tree: string; basis: LocalChangeBasis; graph: TreeSnapshot; intent: SourceIntent; at?: string; change?: string;
}) {
  const { graph, intent } = input;
  const { path, revision, tree } = intent.basis;
  if (tree !== input.tree) throw Error("Wrong source tree");
  validateSourceIntent(intent);
  let source = intent.basis.source;
  const { address, file } = documentAt(graph, path, source);
  const operations: NodeOperation[] = [];
  for (const generation of intent.generations ?? [intent]) {
    const before = file ? null : parsePage(utf8.encode(source));
    const after = file ? null : parsePage(utf8.encode(generation.source));
    if (!file && (!before || !after || before.id !== after.id)) throw Error("Invalid page or changed page ID");
    const prefix = before ? utf8.encode(source).length - before.body.length : 0;
    const old = new Map(before?.properties), next = new Map(after?.properties);
    // A replacement keeps its position. Retain the longest prefix of the
    // desired order already in sequence, then append the remaining fields.
    const order = [...next.keys()], keep = new Set<string>();
    for (const field of old.keys()) if (order[keep.size] === field) keep.add(field);
    for (const field of old.keys()) if (!keep.has(field)) operations.push({ kind: "remove", at: { ...address, field } });
    for (const [field, value] of next) {
      if (!keep.has(field) || canonicalCBORHash(old.get(field)) !== canonicalCBORHash(value))
        operations.push({ kind: keep.has(field) ? "replace" : "create", at: { ...address, field }, value });
    }

    // Each cut and insertion remaps the remaining basis selections.
    const cuts: { start: number; end: number; landing: number }[] = [];
    function locate([a, b]: Span): Span {
      a -= prefix; b -= prefix;
      if (a < 0) throw Error("Material selection crosses page header");
      for (const { start, end, landing } of cuts) {
        const n = end - start;
        if (a >= start && b <= end) { a += landing - start; b += landing - start; continue; }
        if (a >= end) { a -= n; b -= n; }
        if (a >= landing) { a += n; b += n; }
      }
      return [a, b];
    }
    for (const move of generation.moves ?? []) {
      const [start, end] = locate(move.source), anchor = locate(move.anchor);
      const target = anchor[move.side === "after" ? 1 : 0];
      operations.push({ kind: "move", from: { ...address, range: [start, end] }, to: { ...address, range: anchor, edge: move.side } });
      cuts.push({ start, end, landing: target >= end ? target - (end - start) : target });
    }

    const edits = generation.edits;
    const paste = edits.some(edit => edit.copies?.length);
    if (paste && (cuts.length || edits.some(edit => edit.lineage?.length))) throw Error("Separate copies from moves and lineage");
    let delta = utf8.encode(generation.source).length - utf8.encode(source).length;
    const header = after ? utf8.encode(generation.source).length - after.body.length : 0;
    const replacements = edits.slice().reverse().map(edit => {
      const bytes = utf8.encode(edit.replacement);
      delta -= bytes.length - edit.length;
      const skip = Math.max(0, header - edit.offset - delta);
      if ((skip || edit.offset < prefix) && (paste || edit.lineage?.length)) throw Error("Header evidence");
      const range = locate([Math.max(prefix, edit.offset), Math.max(prefix, edit.offset + edit.length)]);
      return { edit, range, bytes: bytes.slice(skip) };
    }).sort((a,b) => b.range[0] - a.range[0]);
    // In a paste, insert everything before deleting any selection. Each
    // insertion splits the original material, which remains addressable.
    const inserted: { at: number; length: number }[] = [];
    for (const { edit, range, bytes } of replacements) {
      if (!paste) {
        const lineage = edit.lineage?.map(item => ({ from: { ...address, range: locate(item.source) }, range: item.replacement }));
        if (bytes.length || range[0] !== range[1]) operations.push({ kind: "replace", at: { ...address, range },
          value: decoder.decode(bytes), ...(lineage?.length ? { lineage } : {}) });
        continue;
      }
      const at = range[0], point: NodeAddress = { ...address, range: [at, at] };
      function insert(start: number, end: number) {
        if (end <= start) return;
        operations.push({ kind: "replace", at: point, value: decoder.decode(bytes.slice(start, end)) });
        inserted.push({ at, length: end - start });
      }
      let right = bytes.length;
      for (const copy of [...edit.copies ?? []].reverse()) {
        insert(copy.replacement[1], right);
        right = copy.replacement[0];
        const external = copy.document && copy.document.path !== path
          ? documentAt(graph, copy.document.path, copy.document.source) : undefined;
        if (!external && copy.document && copy.document.source !== source) throw Error("Stale copy");
        const [a,b] = copy.source.map(n => n - (external?.prefix ?? prefix)) as Span;
        if (a < 0 || b <= a) throw Error("Invalid copy range");
        const spans: Span[] = [[a,b]];
        if (!external) for (const { at: pos, length } of inserted) {
          for (let i = spans.length - 1; i >= 0; i--) {
            const [l,r] = spans[i]!;
            if (pos <= l) spans[i] = [l + length, r + length];
            else if (pos < r) spans.splice(i, 1, [l,pos], [pos + length,r + length]);
          }
        }
        let shift = 0;
        for (const [l,r] of spans.reverse()) {
          const offset = !external && l >= at ? shift : 0;
          operations.push({ kind: "copy", from: { ...external?.address ?? address, range: [l + offset,r + offset] },
            to: { ...point, edge: "before" } });
          shift += r - l;
        }
        inserted.push({ at, length: shift });
      }
      insert(0, right);
    }
    if (paste) {
      let shift = 0;
      for (const { range: [a,b], bytes } of replacements.reverse()) {
        shift += bytes.length;
        if (b > a) operations.push({ kind: "replace", at: { ...address, range: [a + shift,b + shift] }, value: "" });
        shift -= b - a;
      }
    }
    source = generation.source;
  }
  const record = await prepareNodeEditorChange({ ...input, operations,
    document: { path, basisRevision: revision, intentDigest: sourceIntentDigest(intent) } });
  documentAt(decodeTreeSnapshotJSON(record.candidate), path, intent.source);
  return record;
}
