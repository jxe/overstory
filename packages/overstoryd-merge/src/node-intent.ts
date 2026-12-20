import type { NodeIntent, NodeProjection } from "@ovst/merge-protocol";
import { locatePieces, ProvenanceRefusal } from "@ovst/protocol";
import type { Piece } from "./intent-model.ts";
import { applyPieceEdits, intersect, overlap, pieceEdits, pieceLength, pieceSlice, replacePieces, type PieceEdit } from "./pieces.ts";

type Body = NodeIntent["bodies"][number];
type Edits = Body["peer"];
type Pages = Map<string, Piece[]>;
type Bytes = Map<string, Uint8Array>;
const piece = (origin: string, length: number): Piece =>
  ({ origin, start: 0, length, object: origin, offset: 0 });

function sequence(bodies: Body[], branch: "peer" | "prefix" | "incoming") {
  return bodies.flatMap(({ path, [branch]: edits }) => edits.map(edit => ({ path, edit })))
    .sort((a, b) => (a.edit.order ?? 0) - (b.edit.order ?? 0));
}

// All documents in a transfer share an origin space. Branch-local
// insertions (including copies) have fresh identities, even for equal bytes.
function replay(base: Pages, edits: NodeProjection, bytes: Bytes, side: string, sources: Bytes) {
  const pages = new Map(base);
  for (const [i, { path, edit }] of edits.entries()) {
    const key = JSON.stringify(path), pieces = pages.get(key);
    const { start, end } = edit;
    if (!pieces || end < start || end > pieceLength(pieces)) return;
    if ("offset" in edit) {
      const carried = pieceSlice(pieces, start, end);
      pages.set(key, replacePieces(pieces, start, end));
      const to = JSON.stringify(edit.to ?? path), target = pages.get(to);
      if (!target || edit.offset > pieceLength(target)) return;
      pages.set(to, replacePieces(target, edit.offset, edit.offset, carried));
    } else {
      const origin = (edit.copy ? "copy:" : "") + side + i;
      pages.set(key, replacePieces(pieces, start, end, [piece(origin, edit.size)]));
    }
  }
  for (const [key, pieces] of pages) {
    const value = bytes.get(key);
    if (!value || pieceLength(pieces) !== value.length) return;
    const object = side + key;
    sources.set(object, value);
    let offset = 0;
    for (const p of pieces) {
      const original = sources.get(p.origin);
      if (original && !Buffer.from(value.subarray(offset, offset + p.length))
        .equals(original.subarray(p.start, p.start + p.length))) return;
      offset += p.length;
    }
    offset = 0;
    pages.set(key, pieces.map(p => {
      const located = { ...p, object, offset };
      offset += p.length;
      return located;
    }));
  }
  return pages;
}

// A replacement must still be contiguous and ordered. An insertion needs
// both neighbours adjacent. Locate the occurrence across the whole transfer.
function locate(pages: Pages, source: string, base: Piece[], edit: PieceEdit) {
  const [start, end] = edit.range;
  // A page boundary belongs to its page, including when the adjacent
  // occurrence has moved into another document.
  if (start === end && (start === 0 || start === pieceLength(base))) {
    const target = pages.get(source)!;
    const at = start === 0 ? 0 : pieceLength(target);
    const edge = start === 0 ? target[0] : target.at(-1);
    if (edge && !edge.origin.startsWith("base")) return;
    return { key: source, edit: { ...edit, range: [at, at] as [number, number] } };
  }
  const a = Math.max(0, start - Number(start === end));
  const b = Math.min(pieceLength(base), end + Number(start === end));
  if (a === b) return;
  for (const [key, pieces] of pages) {
    if (!pieces.some(p => p.origin === base[0]?.origin && p.start <= a && a < p.start + p.length)) continue;
    try {
      const [lo, hi] = locatePieces(pieces, base, [a, b]);
      const span = pieceSlice(pieces, lo, hi);
      if (span.length !== 1 || span[0]!.start !== a) return;
      return { key, edit: { ...edit, range: [lo + start - a, hi - (b - end)] as [number, number] } };
    } catch (error) {
      if (error instanceof ProvenanceRefusal) return;
      throw error;
    }
  }
}

function combine(base: Pages, peer: Pages, authored: Pages, peerMoves: boolean, authorMoves: boolean) {
  if (peerMoves && authorMoves) return;
  const result = new Map<string, Piece[]>();
  if (!peerMoves && !authorMoves) {
    for (const [key, original] of base) {
      const a = pieceEdits(original, peer.get(key)!), b = pieceEdits(original, authored.get(key)!);
      for (const edit of [...a, ...b]) {
        if (edit.range[0] === edit.range[1] && edit.pieces.every(p => p.origin.startsWith("copy:"))) edit.attachment = true;
      }
      if (a.some(x => b.some(y => overlap(x, y)))) return;
      result.set(key, applyPieceEdits(original, [...a, ...b]));
    }
    return result;
  }
  const [arranged, edited] = peerMoves ? [peer, authored] : [authored, peer];
  const pending = new Map<string, PieceEdit[]>();
  for (const [key, original] of base) {
    for (const edit of pieceEdits(original, edited.get(key)!)) {
      const target = locate(arranged, key, original, edit);
      if (!target) return;
      if (!pending.has(target.key)) pending.set(target.key, []);
      pending.get(target.key)!.push(target.edit);
    }
  }
  for (const [key, pieces] of arranged) result.set(key, applyPieceEdits(pieces, pending.get(key) ?? []));
  return result;
}

function evaluate(original: Bytes, peer: Bytes, authored: Bytes, left: NodeProjection, right: NodeProjection) {
  const base: Pages = new Map(), sources: Bytes = new Map();
  for (const [key, bytes] of original) {
    const id = "base" + key;
    sources.set(id, bytes);
    base.set(key, bytes.length ? [piece(id, bytes.length)] : []);
  }
  const a = replay(base, left, peer, "left", sources);
  const b = replay(base, right, authored, "right", sources);
  if (!a || !b) return;
  const moved = (edits: NodeProjection) => edits.some(({ edit }) => "offset" in edit);
  const pages = combine(base, a, b, moved(left), moved(right));
  if (!pages) return;
  const bytes: Bytes = new Map();
  for (const [key, pieces] of pages) bytes.set(key, Buffer.concat(pieces.map(p =>
    sources.get(p.object)!.subarray(p.offset, p.offset + p.length))));
  return { pages, bytes };
}

export function mergeBodyIntent(before: Uint8Array, peer: Uint8Array, authored: Uint8Array,
  peerEdits: Edits, authoredEdits: Edits): Uint8Array | undefined {
  const page = (bytes: Uint8Array) => new Map([["[]", bytes]]);
  const ops = (edits: Edits) => edits.map(edit => ({ path: [], edit }));
  return evaluate(page(before), page(peer), page(authored), ops(peerEdits), ops(authoredEdits))?.bytes.get("[]");
}

export async function mergePageIntent(intent: NodeIntent, basis: string, current: string, candidate: string,
  read: (root: string, path: string[]) => Promise<Uint8Array | undefined>) {
  const load = async (root: string) => {
    const pages: Bytes = new Map();
    for (const { path } of intent.bodies) {
      const bytes = await read(root, path);
      if (bytes) pages.set(JSON.stringify(path), bytes);
    }
    return pages;
  };
  const original = await load(intent.base), peer = await load(intent.peer);
  if (original.size !== intent.bodies.length) return;
  const left = sequence(intent.bodies, "peer"), prefix = sequence(intent.bodies, "prefix");
  const prior = evaluate(original, peer, await load(basis), left, prefix);
  if (!prior) return;
  for (const { path } of intent.bodies) {
    const visible = await read(current, path);
    if (!visible || !Buffer.from(visible).equals(prior.bytes.get(JSON.stringify(path))!)) return;
  }
  const incoming = sequence(intent.bodies, "incoming");
  const next = evaluate(original, peer, await load(candidate), left, [...prefix, ...incoming]);
  if (!next) return;
  return { bytes: next.bytes, projection: project(prior.pages, next.pages, incoming.some(op => "offset" in op.edit)) };
}

// Encode the accepted transition relative to the previous visible head.
// Walk each destination left to right. A carried piece may come from any
// still-unplaced suffix. Unmatched bytes must be new authored insertions.
function project(before: Pages, after: Pages, moved: boolean): NodeProjection | undefined {
  const work = new Map(before), cursors = new Map<string, number>();
  const out: NodeProjection = [];
  if (!moved) {
    for (const [key, pieces] of after) {
      for (const edit of pieceEdits(before.get(key)!, pieces).reverse()) {
        const [start, end] = edit.range;
        const copy = edit.pieces.length && edit.pieces.every(p => p.origin.startsWith("copy:"));
        out.push({ path: JSON.parse(key), edit: { start, end, size: pieceLength(edit.pieces), ...(copy ? { copy: true } : {}) } });
      }
    }
    return out;
  }
  function find(want: Piece) {
    for (const [key, pieces] of work) {
      let pos = 0;
      for (const p of pieces) {
        const shared = intersect(p, want);
        if (shared && shared[0] === want.start) return { key, start: pos + want.start - p.start, length: shared[1] - want.start };
        pos += p.length;
      }
    }
  }
  for (const [key, pieces] of after) {
    const path = JSON.parse(key) as string[];
    let offset = 0;
    for (const piece of pieces) {
      let want = piece;
      while (want.length) {
        if (out.length > 1024) return;
        const found = find(want);
        if (!found) {
          if (!want.origin.startsWith("right") && !want.origin.startsWith("copy:right")) return;
          out.push({ path, edit: { start: offset, end: offset, size: want.length,
            ...(want.origin.startsWith("copy:") ? { copy: true } : {}) } });
          work.set(key, replacePieces(work.get(key)!, offset, offset, [want]));
          offset += want.length;
          break;
        }
        const { key: source, start, length } = found;
        if (start < (cursors.get(source) ?? 0)) return;
        if (key !== source || start !== offset) {
          const end = start + length;
          const selected = pieceSlice(work.get(source)!, start, end);
          work.set(source, replacePieces(work.get(source)!, start, end));
          work.set(key, replacePieces(work.get(key)!, offset, offset, selected));
          out.push({ path: JSON.parse(source), edit: { start, end, offset, to: path } });
        }
        offset += length;
        cursors.set(key, offset);
        want = { ...want, start: want.start + length, length: want.length - length, offset: want.offset + length };
      }
    }
    cursors.set(key, offset);
  }
  for (const [key, pieces] of work) {
    const start = cursors.get(key)!, end = pieceLength(pieces);
    if (start < end) out.push({ path: JSON.parse(key), edit: { start, end, size: 0 } });
  }
  return out;
}
