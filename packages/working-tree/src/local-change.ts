import { decodeBase64, decodeCanonicalCBOR, decodeNodeUpdateRequest, encodeCanonicalCBOR, executeNodeUpdate,
  prepareNodeUpdates, type NodeOperation } from "@ovst/protocol";
import {prepareEntryActions, prepareEntryTransfer, type EntryActions, type EntryTransfer} from "./entry-transfer.ts";
import { applySourceChange, applySourceEdits, canonicalCBORHash, composeSourceEdits, type PlainSourceEdit, type SourceEdit, type SourceMove } from "@ovst/protocol";
import { verifyNodeBundle, decodeTreeSnapshotJSON, encodeTreeSnapshotJSON, verifyTreeSnapshotGraph, decodeProtocolDirectory, decodeProtocolPage, encodeProtocolPage, isProtocolContentKind, parsePage, samePage, protocolObjectReferences, type ProtocolObjectKind,
  encodeProtocolDirectory, hashObject, decodeCandidateUpdateJSON, entryTimeOf, stampedEntry, encodeCandidateUpdateJSON, encodeBase64, encodeAuthoredCandidateIntent,
  type TreeSnapshot, type TreeSnapshotJSON, type AuthoredUpdateIntent, type CandidateUpdate, type CandidateUpdateJSON, type ObjectEnvelopeJSON, type ObjectDeltaJSON, type SourceOperation } from "@ovst/protocol";

/**
 * A queued record's update: the wire element, except that each object keeps
 * its hash beside its bytes and both lists are always present, so publication
 * can match objects to snapshots. `wireUpdate` gives the element as sent.
 */
export type LocalUpdate = AuthoredUpdateIntent & {
  objects: ObjectEnvelopeJSON[]; deltas: ObjectDeltaJSON[];
  /** Explicit operations survive the JSON journal, including tagged page values. */
  nodeEditor?: { operations: string; checksum: string };
};
export function localUpdate(update: CandidateUpdate): LocalUpdate {
  const { deltas } = encodeCandidateUpdateJSON(update);
  const { change, at, candidate, trace, resolves, ifCurrent } = update;
  return { change, at, candidate, trace, resolves, ...(ifCurrent !== undefined ? { ifCurrent } : {}),
    objects: update.objects.map(({ hash, bytes }) => ({ hash, bytes: encodeBase64(bytes) })), deltas: deltas ?? [] };
}
export function wireUpdate(update: LocalUpdate): CandidateUpdateJSON {
  if (update.nodeEditor) throw new Error("Editor operations require node publication");
  const { objects, deltas, ...intent } = update;
  return { ...encodeAuthoredCandidateIntent(intent), ...(objects.length ? { objects: objects.map(object => object.bytes) } : {}), ...(deltas.length ? { deltas } : {}) } as CandidateUpdateJSON;
}
export function decodeLocalUpdate(update: LocalUpdate): CandidateUpdate {
  return decodeCandidateUpdateJSON(wireUpdate(update));
}

export type LocalChangeBasis = { kind: "accepted"; root: string; update: string } | { kind: "authored"; change: string };
/** One editor generation of a coalesced intent: its moves and edits against
 * the source the previous generation produced, and the source it produced. */
export interface SourceGeneration { edits: SourceEdit[]; moves?: SourceMove[]; source: string }
/** `edits` always take the basis to `source` in one step. `generations`, when
 * present, is the same change as the editor captured it, one generation after
 * another, ending at `source`; plain generations may coalesce into one frame. */
export interface SourceIntent {
  basis: { tree: string; path: string; revision: string; source: string };
  edits: SourceEdit[];
  moves?: SourceMove[];
  source: string;
  generations?: SourceGeneration[];
}
export interface SourcePageCreation { document: {tree: string; path: string}; removals: string[] }
/** What a source record remembers of its editor capture: enough to serve the
 * document's hidden candidate and recognize an exact retry, never the bytes. */
export interface SourceDocumentCapture { path: string; basisRevision: string; intentDigest: string }
/** Records keep hashes, the wire element, and a capture summary; undo is an
 * ordinary edit and no document source or editor transaction is retained. */
export interface LocalChange {
  /** Folder scan with node roots. Its local identity never goes on the wire. */
  nodeSnapshot?: true;
  creation?: SourcePageCreation;
  change: string; tree: string; basis: LocalChangeBasis; graph: TreeSnapshotJSON;
  sourcePath: string | null; document: SourceDocumentCapture | null; entryTransfer?: EntryTransfer; entryActions?: EntryActions; candidate: TreeSnapshotJSON; update: LocalUpdate;
}
export interface StoredSnapshot { root: string; objects: string[] }
export type StoredLocalChange = Omit<LocalChange, "graph" | "candidate" | "update"> & {
  graph: StoredSnapshot; candidate: StoredSnapshot; update: LocalUpdate; updateObjects: string[];
};
/** Schema 4 stores the wire element verbatim with its frame chain. */
export interface ChangeLogJournal { schema: 4; tree: string; records: StoredLocalChange[] }
export function sourceIntentDigest(intent: SourceIntent): string { return canonicalCBORHash(intent); }
/** Durable platform objects addressable by canonical wire hash. Source queues
 * keep only admission-created objects when this shared store is supplied. */
export interface ChangeLogObjectStore {
  bytes(hash: string): Promise<Uint8Array | undefined>;
}
const encoder = new TextEncoder();
export const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a).sort(), other = Object.keys(b).sort();
  return keys.length === other.length && keys.every((k, i) => k === other[i] && equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
/** Byte equality without spreading into arrays, which `equal` would walk key by key. */
export const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
export function snapshotJSON(snapshot: TreeSnapshot): TreeSnapshotJSON {
  return encodeTreeSnapshotJSON({ root: snapshot.root, objects: new Map([...snapshot.objects].sort(([a], [b]) => a.localeCompare(b))) });
}

/** Keep preserved occurrences out of an edit's authored footprint. For ordered
 * lineage, compile only the gaps; copies cannot overlap preserved spans. */
function operationEdits(edits: SourceEdit[]): SourceEdit[] {
  return edits.flatMap(edit=>{
    const lineage=edit.lineage??[];
    if(!edit.copies?.length || !lineage.length)return [edit];
    let previous=edit.offset;
    for(const part of lineage){if(part.source[0]<previous)return [edit];previous=part.source[1];}
    const bytes=encoder.encode(edit.replacement),result:SourceEdit[]=[];
    let source=edit.offset,output=0;
    for(const part of [...lineage,{source:[edit.offset+edit.length,edit.offset+edit.length] as [number,number],replacement:[bytes.length,bytes.length] as [number,number]}]) {
      const end=part.replacement[0];
      if(source!==part.source[0]||output!==end) {
        const copies=edit.copies.filter(c=>c.replacement[0]>=output&&c.replacement[1]<=end).map(c=>({...c,replacement:[c.replacement[0]-output,c.replacement[1]-output] as [number,number]}));
        result.push({offset:source,length:part.source[0]-source,replacement:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes.subarray(output,end)),...(copies.length?{copies}:{})});
      }
      source=part.source[1];output=part.replacement[1];
    }
    return result;
  });
}

/** The wire allows this many frames per element and this many operations
 * across them. A trace that would exceed either after compaction is dropped
 * to snapshot semantics: exact bytes stay authoritative. */
const TRACE_FRAME_LIMIT = 64, TRACE_OPERATION_LIMIT = 1024;

function validText(value: unknown, decoder: TextDecoder): value is string {
  return typeof value === "string" && decoder.decode(encoder.encode(value)) === value;
}
function validEdits(edits: unknown, decoder: TextDecoder): edits is SourceEdit[] {
  return Array.isArray(edits) && edits.every(e => validText(e.replacement, decoder) && (e.expected === undefined || validText(e.expected, decoder)));
}

/** A copy out of a page, which a source change states by snapshot. */
class PageCopy extends Error {}

/** Builds only the exact authored candidate, never a merge with the current
 * tree. A multi-generation intent yields one frame per generation, each from
 * the root the previous generation produced, with operation keys
 * `edit-<frame>-<index>`; `compact` (default) then merges adjacent frames of
 * plain edits (`compactTrace`). Only the final candidate's objects travel; the
 * authority reproduces intermediate roots by executing the frames. */
export function prepareSourceChange(input: {
  change?: string; tree: string; basis: LocalChangeBasis; graph: TreeSnapshot;
  sourcePath: string; intent: SourceIntent; compact?: boolean;
  /** When the edit was made (RFC 3339 UTC); now when omitted. */
  at?: string;
}): LocalChange & {document: SourceDocumentCapture; sourcePath: string} {
  const { tree, sourcePath, intent, graph } = input;
  const at = input.at ?? new Date().toISOString(), atMs = entryTimeOf(at);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (intent.basis.tree !== tree || typeof intent.basis.revision !== "string" || !intent.basis.revision ||
      typeof intent.basis.path !== "string" || !validText(intent.basis.source, decoder) || typeof intent.source !== "string" ||
      !validEdits(intent.edits, decoder) || !(intent.edits.length || intent.moves?.length) ||
      applySourceChange(intent.basis.source, intent.edits, intent.moves) !== intent.source ||
      (intent.generations !== undefined && (!Array.isArray(intent.generations) || intent.generations.some(g => !validEdits(g.edits, decoder) || typeof g.source !== "string")))) throw new Error("Invalid source intent");
  validateSourceIntent(intent);
  // A generation that changed nothing states nothing; the rest chain exactly.
  let generations: SourceGeneration[] = (intent.generations ?? [{ edits: intent.edits, ...(intent.moves ? { moves: intent.moves } : {}), source: intent.source }]).filter(g => g.edits.length || g.moves?.length);
  if (!generations.length) throw new Error("Invalid source intent");
  let boundarySource = intent.basis.source;
  for (const generation of generations) {
    const bytes = encoder.encode(boundarySource);
    for (const edit of [...generation.edits, ...(generation.moves ?? []).flatMap(m => [{ offset: m.source[0], length: m.source[1] - m.source[0] }, { offset: m.anchor[0], length: m.anchor[1] - m.anchor[0] }])])
      for (const offset of [edit.offset, edit.offset + edit.length])
        if (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)
          throw new Error("Source range splits a UTF-8 scalar");
    boundarySource = generation.source;
  }
  // Preserve the validated generation chain's exact result while avoiding a
  // complete intermediate tree per plain edit. Copies/lineage keep their frames.
  if (input.compact !== false && generations.length > 1 && generations.every(g => !g.moves?.length &&
    g.edits.every(e => !e.lineage?.length && !e.copies?.length))) {
    const edits = composeSourceEdits(generations.map(g => g.edits));
    if (edits.length && applySourceEdits(intent.basis.source, edits) === intent.source)
      generations = [{ edits, source: intent.source }];
  }

  const parts = sourcePath.slice(1).split("/");
  if (!sourcePath.startsWith("/") || parts.some(p => !p || p === "." || p === ".." || /[\\\0]/.test(p) || p.normalize("NFC") !== p)) throw new Error("Invalid source path");
  verifyTreeSnapshotGraph(graph, "sparse-files");
  const objects = new Map(graph.objects);
  let file = "", bodyStart = 0;
  // A directory's first body, added by this generation: where and what.
  type AddedBody = {parentPath: string; parent: string; value: {file: string} | {page: string}};
  let addedBody: AddedBody | undefined;
  function replace(hash: string, depth: number, previous: string, source: string): string {
    const bytes = objects.get(hash);
    if (!bytes) throw new Error("Missing directory basis");
    const directory = decodeProtocolDirectory(bytes), entry = directory.entries.find(e => e.name === parts[depth]);
    if (!entry && depth === parts.length - 1 && parts[depth] === "_index.md" && previous === "") {
      // Markdown is a page unless its front matter doesn't parse (data model §9).
      const page = parsePage(encoder.encode(source));
      const produced = page ? encodeProtocolPage(page) : encoder.encode(source), object = hashObject(produced);
      objects.set(object, produced);
      addedBody = {parentPath: depth === 0 ? "/" : "/" + parts.slice(0, depth).join("/"), parent: hash, value: page ? {page: object} : {file: object}};
      directory.entries.push(stampedEntry(page ? "page" : "file", "_index.md", object, undefined, atMs));
      directory.entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      const next = encodeProtocolDirectory(directory), root = hashObject(next); objects.set(root, next); return root;
    }
    if (!entry) throw new Error("Source path is not in basis");
    if (depth === parts.length - 1 && entry.page) {
      // A page's source is the file it reads as; edits of its body are
      // stated over the body, and any other change is a snapshot.
      const basis = objects.get(entry.page), before = parsePage(encoder.encode(previous));
      if (!basis || !before || !samePage(before, decodeProtocolPage(basis))) throw new Error("Source bytes do not match basis");
      const after = parsePage(encoder.encode(source)), index = directory.entries.indexOf(entry);
      if (!after) {
        // Frontmatter that no longer parses leaves a file (directory format §3).
        const produced = encoder.encode(source), hash = hashObject(produced);
        objects.set(hash, produced); directory.entries[index] = stampedEntry("file", entry.name, hash, entry, atMs);
      } else {
        const produced = encodeProtocolPage(after), hash = hashObject(produced);
        objects.set(hash, produced);
        if (samePage({ ...after, body: before.body }, before)) { file = entry.page; bodyStart = encoder.encode(previous).length - before.body.length; }
        directory.entries[index] = stampedEntry("page", entry.name, hash, entry, atMs);
      }
    } else if (depth === parts.length - 1) {
      if (!entry.file || !objects.has(entry.file) || !bytesEqual(objects.get(entry.file)!, encoder.encode(previous))) throw new Error("Source bytes do not match basis");
      file = entry.file;
      const produced = encoder.encode(source), hash = hashObject(produced);
      objects.set(hash, produced);
      directory.entries[directory.entries.indexOf(entry)] = stampedEntry("file", entry.name, hash, entry, atMs);
    } else {
      if (!entry.directory) throw new Error("Source path crosses a file or tree boundary");
      entry.directory = replace(entry.directory, depth + 1, previous, source);
    }
    const next = encodeProtocolDirectory(directory), root = hashObject(next); objects.set(root, next); return root;
  }
  const change = input.change ?? crypto.randomUUID();
  /** A copy's source as an operation states it: the material, and the range
   * over that material (a page's body when the source document is a page).
   * Throws `PageCopy` for a copy out of a page's front matter. */
  function copySource(copy: NonNullable<SourceEdit["copies"]>[number], file: string, bodyStart: number): {material: {kind: "basis"; path: string; object: string}; range: [number, number]} {
    const over = (start: number): [number, number] => {
      if (copy.source[0] < start) throw new PageCopy();
      return [copy.source[0] - start, copy.source[1] - start];
    };
    if (!copy.document) return {material: {kind: "basis", path: sourcePath, object: file}, range: over(bodyStart)};
    const {path, source} = copy.document, parts = path.slice(1).split("/");
    if (!path.startsWith("/") || parts.some(p => !p || p === "." || p === "..")) throw Error("Invalid copy path");
    // Other documents are untouched by this record, so their basis object is
    // the same in every frame's `before` tree.
    let hash = graph.root;
    for (const [index, part] of parts.entries()) {
      const entry = decodeProtocolDirectory(graph.objects.get(hash)!).entries.find(e => e.name === part);
      if (index === parts.length - 1) {
        if (entry?.page) {
          const bytes = encoder.encode(source), page = parsePage(bytes), stored = graph.objects.get(entry.page);
          if (!page || !stored || !samePage(page, decodeProtocolPage(stored))) throw Error("Copy source changed or crosses a tree boundary");
          return {material: {kind: "basis", path, object: entry.page}, range: over(bytes.length - page.body.length)};
        }
        if (!entry?.file || !graph.objects.has(entry.file) || decoder.decode(graph.objects.get(entry.file)!) !== source) throw Error("Copy source changed or crosses a tree boundary");
        return {material: {kind: "basis", path, object: entry.file}, range: copy.source};
      }
      if (!entry?.directory) throw Error("Copy source crosses a tree boundary");
      hash = entry.directory;
    }
    throw Error("Invalid copy path");
  }
  let frames: SourceFrame[] = [], evidence = true;
  const sources = new Map<string, string>([[graph.root, intent.basis.source]]);
  let previousRoot = graph.root, previousSource = intent.basis.source;
  for (const [frame, generation] of generations.entries()) {
    file = ""; bodyStart = 0; addedBody = undefined;
    const root = replace(previousRoot, 0, previousSource, generation.source);
    // A page's body starts after its frontmatter; edits there are stated over
    // the body; anything that touches the frontmatter is a snapshot.
    if (file && bodyStart && (generation.edits.some(e => e.offset < bodyStart || e.lineage?.some(part => part.source[0] < bodyStart) ||
        e.copies?.some(copy => !copy.document && copy.source[0] < bodyStart)) ||
        generation.moves?.some(m => m.source[0] < bodyStart || m.anchor[0] < bodyStart))) file = "";
    const shift = (range: [number, number]): [number, number] => [range[0] - bodyStart, range[1] - bodyStart];
    sources.set(root, generation.source);
    const sourceBytes = encoder.encode(previousSource);
    // Moves precede the frame's edits, which address basis bytes wherever the
    // moves put them (`arrangeSources`).
    const moves: SourceOperation[] = file ? (generation.moves ?? []).map((move, i) => ({
      key: `move-${frame}-${i}`, kind: "moveSource" as const,
      source: { material: { kind: "basis" as const, path: sourcePath, object: file }, range: shift(move.source) },
      at: { material: { kind: "basis" as const, path: sourcePath, object: file }, range: shift(move.anchor) }, side: move.side,
    })) : [];
    let operations: SourceOperation[] = [];
    try { operations = [...moves, ...operationEdits(generation.edits).flatMap((edit, i) => {
      for (const offset of [edit.offset, edit.offset + edit.length]) if (offset < sourceBytes.length && (sourceBytes[offset]! & 0xc0) === 0x80) throw new Error("Source range splits a UTF-8 scalar");
      if (!file) return [];
      const key = `edit-${frame}-${i}`;
      if(edit.length===0 && edit.copies?.length===1 && edit.copies[0]!.replacement[0]===0 && edit.copies[0]!.replacement[1]===encoder.encode(edit.replacement).length) {
        return [{key:`copy-${frame}-${i}-0`,kind:"copySource",source:copySource(edit.copies[0]!, file, bodyStart),at:{material:{kind:"basis",path:sourcePath,object:file},range:shift([edit.offset,edit.offset])},side:"before"} as SourceOperation];
      }
      const operation:SourceOperation = { kind: "editSource", key, source: { material: { kind: "basis", path: sourcePath, object: file }, range: shift([edit.offset, edit.offset + edit.length]) }, text: edit.replacement, ...(edit.lineage ? {lineage: edit.lineage.map(part => ({source: {material: {kind: "basis" as const, path: sourcePath, object: file}, range: shift(part.source)}, range: part.replacement}))} : {}) };
      const result:SourceOperation[]=[operation];
      for(const [j,copy] of (edit.copies??[]).entries()) {
        const target={material:{kind:"operation" as const,change,operation:key},range:copy.replacement};
        result.push({key:`copy-${frame}-${i}-${j}`,kind:"copySource",source:copySource(copy, file, bodyStart),at:target,side:"before"});
        result.push({key:`copy-placeholder-${frame}-${i}-${j}`,kind:"editSource",source:target,text:""});
      }
      return result;
    })]; } catch (error) {
      // A copy out of a page's front matter is stated by a snapshot.
      if (!(error instanceof PageCopy)) throw error;
    }
    // Assigned inside replace(), so read it through its declared type.
    const added = addedBody as AddedBody | undefined;
    if (!file && added)
      operations = [{key: `add-${frame}`, kind: "addEntry", destination: {parent: {material: {kind: "basis", path: added.parentPath, object: added.parent}}, name: "_index.md"}, value: added.value}];
    // A generation without operations cannot be a frame; the whole record is
    // then a snapshot.
    if (!operations.length) evidence = false;
    frames.push({ before: previousRoot, after: root, operations });
    previousRoot = root; previousSource = generation.source;
  }
  const root = previousRoot, reachable = new Set<string>();
  function visit(hash: string, kind: ProtocolObjectKind) {
    if (reachable.has(hash)) return;
    reachable.add(hash);
    if (!isProtocolContentKind(kind)) for (const child of protocolObjectReferences(kind, objects.get(hash)!)) visit(child.hash, child.kind);
  }
  visit(root, "directory");
  const candidate = verifyTreeSnapshotGraph({ root, objects: new Map([...objects].filter(([hash]) => reachable.has(hash))) }, "sparse-files");
  if (evidence && input.compact !== false) {
    // A compacted frame is proven against the generation sources it spans
    // before it replaces the chain; otherwise the chain stays.
    const compacted = compactTrace(frames);
    if (compacted.every(frame => reproduces(frame, sourcePath, sources))) frames = compacted;
  }
  if (frames.length > TRACE_FRAME_LIMIT || frames.reduce((total, frame) => total + frame.operations.length, 0) > TRACE_OPERATION_LIMIT) evidence = false;
  const update = localUpdate({ candidate: root, change, at,
    trace: evidence && frames.length ? frames : null, resolves: [],
    objects: [...candidate.objects].filter(([hash]) => !graph.objects.has(hash)).sort(([a], [b]) => a.localeCompare(b)).map(([hash, bytes]) => ({ hash, bytes })), deltas: [] });
  decodeLocalUpdate(update);
  const document: SourceDocumentCapture = { path: intent.basis.path, basisRevision: intent.basis.revision, intentDigest: sourceIntentDigest(intent) };
  return JSON.parse(JSON.stringify({ change, tree, basis: input.basis, graph: snapshotJSON(graph), sourcePath, document, candidate: snapshotJSON(candidate), update }));
}

/** `edits` must take the basis to `source`; each generation must reproduce
 * the next exactly and the chain must end at `source`. */
export function validateSourceIntent(intent: SourceIntent): void {
  if (applySourceChange(intent.basis.source, intent.edits, intent.moves) !== intent.source) throw Error("Invalid source intent");
  let previous = intent.basis.source;
  for (const generation of intent.generations ?? []) {
    if (applySourceChange(previous, generation.edits, generation.moves) !== generation.source) throw Error("Invalid source generation");
    previous = generation.source;
  }
  if (intent.generations && previous !== intent.source) throw Error("Source generations do not end at the candidate");
}

/** One tree-root to tree-root step of a record's evidence, as the wire carries it. */
export interface SourceFrame { before: string; after: string; operations: SourceOperation[] }

/** A frame is plain when every operation is a lineage-free `editSource` over
 * `basis` material of one path with a range: what `composeSourceEdits` handles. */
function plainEdits(frame: SourceFrame): { path: string; object: string; edits: PlainSourceEdit[] } | null {
  let path: string | undefined, object: string | undefined;
  const edits: PlainSourceEdit[] = [];
  for (const operation of frame.operations) {
    if (operation.kind !== "editSource" || operation.lineage?.length || operation.source.material.kind !== "basis" || operation.source.within?.length || !operation.source.range) return null;
    const material = operation.source.material;
    if ((path !== undefined && path !== material.path) || (object !== undefined && object !== material.object)) return null;
    path = material.path; object = material.object;
    edits.push({ offset: operation.source.range[0], length: operation.source.range[1] - operation.source.range[0], replacement: operation.text });
  }
  if (path === undefined || object === undefined) return null;
  return { path, object, edits: edits.sort((a, b) => a.offset - b.offset) };
}

/** Merges runs of adjacent plain frames over one path into one frame each, by
 * `composeSourceEdits`: the merged frame runs from the first frame's `before`
 * to the last frame's `after`, names the path's object in the first frame, and
 * keys its operations `edit-<k>-<i>` where `k` is the first frame's index in
 * `frames`. A run that ends at the root it started from changed nothing and
 * yields no frame. Frames with lineage, copies or operation material are kept
 * as they are, so a claim always stays in the frame whose basis it was
 * captured against (docs/overstory-spec/6.1-working-trees.md). The same rule runs in the Swift queue and in
 * overstoryd's `composeFrames`; `docs/overstory-spec/conformance/source-admission-queue.json` holds the
 * shared vectors. */
export function compactTrace(frames: readonly SourceFrame[]): SourceFrame[] {
  const result: SourceFrame[] = [];
  let index = 0;
  while (index < frames.length) {
    const first = plainEdits(frames[index]!);
    if (!first) { result.push(frames[index]!); index++; continue; }
    let end = index + 1;
    const generations = [first.edits];
    while (end < frames.length) {
      const next = plainEdits(frames[end]!);
      if (!next || next.path !== first.path) break;
      generations.push(next.edits); end++;
    }
    const before = frames[index]!.before, after = frames[end - 1]!.after;
    if (end - index === 1) result.push(frames[index]!);
    else if (before === after) { /* a plain run back to its start states nothing */ }
    else {
      const operations: SourceOperation[] = composeSourceEdits(generations).map((edit, i) => ({ key: `edit-${index}-${i}`, kind: "editSource",
        source: { material: { kind: "basis", path: first.path, object: first.object }, range: [edit.offset, edit.offset + edit.length] }, text: edit.replacement }));
      if (operations.length) result.push({ before, after, operations }); else result.push(...frames.slice(index, end));
    }
    index = end;
  }
  return result;
}

/** Whether a plain frame's operations take the source at its `before` root to
 * the source at its `after` root; frames of other kinds pass. */
function reproduces(frame: SourceFrame, sourcePath: string, sources: ReadonlyMap<string, string>): boolean {
  const plain = plainEdits(frame);
  if (!plain || plain.path !== sourcePath) return true;
  const before = sources.get(frame.before), after = sources.get(frame.after);
  if (before === undefined || after === undefined) return false;
  try { return applySourceEdits(before, plain.edits) === after; } catch { return false; }
}

/** Page creation adds the branch it introduced with `addEntry`. Its record
 * names that branch and proves that removing it restores the original graph, so
 * the candidate is exactly the basis plus the addition. Undoing a conversion in
 * the editor is a plain source edit. */
export function preparePageCreation(input: {change: string; tree: string; basis: LocalChangeBasis; graph: TreeSnapshot; candidate: TreeSnapshot; creation: SourcePageCreation; at: string}): LocalChange {
  const {change,tree,basis,graph,candidate,creation,at} = input;
  if (creation.document.tree !== tree) throw Error("Invalid creation scope");
  const removed = prepareEntryActions(candidate,{transfers:[],removals:creation.removals},{change,at:entryTimeOf(at)});
  if (removed.candidate.root !== graph.root) throw Error("Creation does not reproduce original graph");
  verifyTreeSnapshotGraph(graph,"sparse-files"); verifyTreeSnapshotGraph(candidate,"sparse-files");
  const operations = creationOperations(creation.removals, graph, candidate);
  const update = localUpdate({change,at,candidate:candidate.root,trace:[{before:graph.root,after:candidate.root,operations}],resolves:[],deltas:[],objects:[...candidate.objects].filter(([hash])=>!graph.objects.has(hash)).sort(([a],[b])=>a.localeCompare(b)).map(([hash,bytes])=>({hash,bytes}))});
  return {change,tree,basis,graph:snapshotJSON(graph),candidate:snapshotJSON(candidate),sourcePath:null,document:null,creation:{document:{...creation.document},removals:[...creation.removals]},update};
}
/** One `addEntry` per created branch, under the basis directory that held it. */
function creationOperations(paths: string[], graph: TreeSnapshot, candidate: TreeSnapshot): SourceOperation[] {
  const walk = (snapshot: TreeSnapshot, parts: string[]) => {
    let hash = snapshot.root;
    for (const part of parts) {
      const next = decodeProtocolDirectory(snapshot.objects.get(hash)!).entries.find(e => e.name === part)?.directory;
      if (!next) throw Error("Page creation parent is not a basis directory");
      hash = next;
    }
    return hash;
  };
  return paths.map((path, index) => {
    const parts = path.slice(1).split("/"), name = parts.pop();
    if (!path.startsWith("/") || !name) throw Error("Invalid page creation path");
    const parent = walk(graph, parts);
    const added = decodeProtocolDirectory(candidate.objects.get(walk(candidate, parts))!).entries.find(e => e.name === name);
    const value = added?.file ? {file: added.file} : added?.page ? {page: added.page} : added?.directory ? {directory: added.directory} : undefined;
    if (!value) throw Error("Page creation entry is not a file, page or directory");
    return {key: `add-${index}`, kind: "addEntry", destination: {parent: {material: {kind: "basis", path: parts.length ? "/" + parts.join("/") : "/", object: parent}}, name}, value};
  });
}
export function prepareEntryChange(input: {
  change?: string; tree: string; basis: LocalChangeBasis; graph: TreeSnapshot; entryTransfer?: EntryTransfer; entryActions?: EntryActions; candidate?: TreeSnapshot;
  /** When the edit was made (RFC 3339 UTC); now when omitted. */
  at?: string;
}): LocalChange {
  const change=input.change ?? crypto.randomUUID();
  if(!!input.entryTransfer === !!input.entryActions)throw Error("Specify one entry intent representation");
  const at=input.at ?? new Date().toISOString();
  const context={change,candidate:input.candidate,at:entryTimeOf(at)};
  const {candidate,operations}=input.entryActions ? prepareEntryActions(input.graph,input.entryActions,context) : prepareEntryTransfer(input.graph,input.entryTransfer!,context);
  if(input.candidate && input.candidate.root!==candidate.root)throw Error("Entry intent does not reproduce candidate");
  const update=localUpdate({change,at,candidate:candidate.root,trace:operations.length?[{before:input.graph.root,after:candidate.root,operations}]:null,resolves:[],deltas:[],objects:[...candidate.objects].filter(([hash])=>!input.graph.objects.has(hash)).sort(([a],[b])=>a.localeCompare(b)).map(([hash,bytes])=>({hash,bytes}))});
  decodeLocalUpdate(update);
  return {change,tree:input.tree,basis:input.basis,graph:snapshotJSON(input.graph),sourcePath:null,document:null,...(input.entryActions ? {entryActions:structuredClone(input.entryActions)} : {entryTransfer:structuredClone(input.entryTransfer)}),candidate:snapshotJSON(candidate),update};
}

/** A folder retains the exact scan and basis before the coordinator chooses a request. */
export function prepareNodeScan(tree: string, basis: LocalChangeBasis, graph: TreeSnapshot, candidate: TreeSnapshot,
  at: string, change: string = crypto.randomUUID()): LocalChange {
  const encoded = snapshotJSON(candidate);
  const objects = encoded.objects.filter(object => !graph.objects.has(object.hash));
  return { tree, change, basis, graph: snapshotJSON(graph), candidate: encoded, nodeSnapshot: true,
    sourcePath: null, document: null, update: { change, at, candidate: candidate.root, trace: null, resolves: [], objects, deltas: [] } };
}

export function nodeEditorOperations(update: LocalUpdate): NodeOperation[] {
  if (!update.nodeEditor) throw new Error("Missing captured operations");
  return decodeCanonicalCBOR(decodeBase64(update.nodeEditor.operations), { tags: [0, 1004] }) as NodeOperation[];
}

/** Admit one sequential edit, including transfers touching several pages.
 * The same executor checks admission and restart. Publication only supplies
 * the accepted basis and derives change IDs for the exact retained chain. */
export async function prepareNodeEditorChange(input: {
  tree: string; basis: LocalChangeBasis; graph: TreeSnapshot; operations: NodeOperation[];
  document: SourceDocumentCapture; at?: string; change?: string;
}): Promise<LocalChange> {
  const { tree, basis, graph, document } = input;
  const at = input.at ?? new Date().toISOString(), change = input.change ?? crypto.randomUUID();
  if (!document.path || !document.basisRevision || !document.intentDigest || !input.operations.length ||
      (basis.kind === "accepted" && basis.root !== graph.root)) throw new Error("Invalid editor basis");
  const operations = encodeBase64(encodeCanonicalCBOR(input.operations));
  const copy = decodeCanonicalCBOR(decodeBase64(operations), { tags: [0, 1004] }) as NodeOperation[];
  const request = prepareNodeUpdates(tree, basis.kind === "accepted" ? basis.update : basis.change, [{ authoredAt: at, operations: copy }]);
  const update = decodeNodeUpdateRequest(tree, request, "cbor").updates[0]!;
  const candidate = await executeNodeUpdate(graph, update);
  const { nodeSnapshot: _, ...record } = prepareNodeScan(tree, basis, graph, candidate, at, change);
  const checksum = canonicalCBORHash([tree, change, basis, graph.root, candidate.root, at, document, operations]);
  return { ...record, document, sourcePath: document.path, update: { ...record.update, nodeEditor: { operations, checksum } } };
}

/** Structural integrity of one record: hash-checked graphs, a wire element
 * naming this candidate and change, update objects drawn from the candidate. */
export async function validateLocalChange(record: LocalChange): Promise<void> {
  if (!record.change || record.update.change !== record.change || record.update.candidate !== record.candidate.root) throw new Error("Wire element does not name its record");
  const graph = decodeTreeSnapshotJSON(record.graph), candidate = decodeTreeSnapshotJSON(record.candidate);
  if (new Set(record.graph.objects.map(o => o.hash)).size !== record.graph.objects.length ||
      new Set(record.candidate.objects.map(o => o.hash)).size !== record.candidate.objects.length) throw new Error("Duplicate snapshot object");
  if (record.update.nodeEditor) {
    if (!record.document) throw new Error("Missing editor capture");
    const replay = await prepareNodeEditorChange({ tree: record.tree, basis: record.basis, graph,
      document: record.document, operations: nodeEditorOperations(record.update), at: record.update.at, change: record.change });
    if (!equal(replay, record)) throw new Error("Invalid retained editor change");
    return;
  }
  if (record.nodeSnapshot === true) {
    await verifyNodeBundle(graph.root, graph.objects);
    await verifyNodeBundle(candidate.root, candidate.objects);
    const scan = prepareNodeScan(record.tree, record.basis, graph, candidate, record.update.at, record.change);
    if (!equal(scan, record) || !Number.isFinite(Date.parse(record.update.at)) ||
        new Date(record.update.at).toISOString() !== record.update.at) throw new Error("Invalid retained node scan");
    return;
  }
  verifyTreeSnapshotGraph(graph, "sparse-files"); verifyTreeSnapshotGraph(candidate, "sparse-files");
  for (const object of decodeLocalUpdate(record.update).objects) {
    const present = candidate.objects.get(object.hash);
    if (graph.objects.has(object.hash) || !present || !bytesEqual(present, object.bytes)) throw new Error("Update object is not a new candidate object");
  }
  if ((record.document === null) !== (record.sourcePath === null)) throw new Error("Incomplete source intent");
  if (record.creation) {
    if (record.creation.document.tree !== record.tree || record.entryActions || record.entryTransfer) throw new Error("Invalid page creation");
    const removed = prepareEntryActions(candidate,{transfers:[],removals:record.creation.removals},{change:record.change,at:entryTimeOf(record.update.at)});
    if (removed.candidate.root !== graph.root) throw new Error("Creation does not reproduce original graph");
  }
  if (record.entryTransfer && record.entryActions) throw new Error("Multiple entry intent representations");
}

/** Every record in `added` extends the one chain of unsettled records in
 * `pending`: its basis is the newest of them (any basis when there are none).
 * A journal from an earlier build that already holds sibling branches is not
 * checked; its branches publish one after another. */
export function requireOneChain(added: readonly LocalChange[], pending: readonly LocalChange[]): void {
  const chain = [...pending];
  if (chain.some((record, i) => i > 0 && (record.basis.kind !== "authored" || record.basis.change !== chain[i - 1]!.change))) return;
  for (const record of added) {
    const tip = chain.at(-1);
    if (tip && (record.basis.kind !== "authored" || record.basis.change !== tip.change)) {
      throw new Error("A local change must extend the one chain of unsettled changes");
    }
    chain.push(record);
  }
}

/** Validate a chain of records. `checked` names records whose own structure was already
 * validated (a log validates each record once, when it first reads or retains it); their
 * place in the chain is still checked. */
export async function validateLocalChanges(records: LocalChange[], tree: string, checked: ReadonlySet<string> = new Set()): Promise<void> {
  const prior = new Map<string, LocalChange>();
  for (const record of records) {
    if (record.tree !== tree || prior.has(record.change)) throw new Error("Invalid queue scope or duplicate identity");
    if (!checked.has(record.change)) await validateLocalChange(record);
    if (record.basis.kind === "accepted") {
      if (!record.basis.update || record.basis.root !== record.graph.root) throw new Error("Accepted basis does not match graph");
    } else if (record.basis.kind !== "authored" || !equal(prior.get(record.basis.change)?.candidate, record.graph)) throw new Error("Missing or altered authored basis");
    prior.set(record.change, record);
  }
}

/** The request that publishes `through`: its chain of records back to an
 * accepted basis, oldest first. A settled record repeats without objects or
 * deltas. The change log and a preview of an unretained change both use it. */
export function localChangeRequest(records: readonly LocalChange[], through: string, settled: ReadonlySet<string> = new Set()): { base: { root: string; update: string }; request: { base: string; updates: LocalUpdate[] } } {
  const byChange = new Map(records.map(record => [record.change, record])), updates: LocalUpdate[] = [];
  let current = through;
  for (;;) {
    const record = byChange.get(current); if (!record) throw new Error("Missing authored dependency");
    updates.unshift(settled.has(current) ? { ...record.update, objects: [], deltas: [] } : record.update);
    if (record.basis.kind === "accepted") return { base: { root: record.basis.root, update: record.basis.update }, request: { base: record.basis.update, updates } };
    current = record.basis.change;
  }
}
