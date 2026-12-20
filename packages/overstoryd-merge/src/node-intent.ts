import type { NodeIntent } from "@ovst/merge-protocol";
import { locatePieces, ProvenanceRefusal } from "@ovst/protocol";
import type { Piece } from "./intent-model.ts";
import { applyPieceEdits, overlap, pieceEdits, pieceLength, pieceSlice, replacePieces } from "./pieces.ts";

type Body = NodeIntent["bodies"][number];
type Edits = Body["peer"];
const piece = (origin: string, length: number): Piece =>
  ({ origin, start: 0, length, object: origin, offset: 0 });

// Reuse the intent engine's origin coordinates. Cutting carries the original
// pieces. Every insertion (including a copy) gets a distinct occurrence.
function replay(base: Piece[], edits: Edits, bytes: Uint8Array, side: string) {
  let pieces = base;
  for (const [i, edit] of edits.entries()) {
    const { start, end } = edit;
    if (end < start || end > pieceLength(pieces)) return;
    if ("offset" in edit) {
      const carried = pieceSlice(pieces, start, end);
      pieces = replacePieces(pieces, start, end);
      if (edit.offset > pieceLength(pieces)) return;
      pieces = replacePieces(pieces, edit.offset, edit.offset, carried);
    } else {
      pieces = replacePieces(pieces, start, end, [piece((edit.copy ? "copy:" : "") + side + i, edit.size)]);
    }
  }
  if (pieceLength(pieces) !== bytes.length) return;
  let offset = 0;
  return pieces.map(p => {
    const located = { ...p, object: side, offset };
    offset += p.length;
    return located;
  });
}

/** Project changes from the unmoved side onto their exact occurrences.
 * Never reinterpret a failed lookup as permission to match by spelling. */
export function mergeBodyIntent(before: Uint8Array, peer: Uint8Array, authored: Uint8Array,
  peerEdits: Edits, authoredEdits: Edits): Uint8Array | undefined {
  const base = before.length ? [piece("base", before.length)] : [];
  const left = replay(base, peerEdits, peer, "left");
  const right = replay(base, authoredEdits, authored, "right");
  if (!left || !right) return;
  const moved = (edits: Edits) => edits.some(e => "offset" in e);
  const sources: Record<string, Uint8Array> = { base: before, left: peer, right: authored };
  function bytes(p: Piece) { return sources[p.object]!.subarray(p.offset, p.offset + p.length); }
  for (const p of [...left, ...right]) {
    if (p.origin === "base" && !Buffer.from(bytes(p)).equals(before.subarray(p.start, p.start + p.length))) return;
  }
  let result: Piece[];
  if (!moved(peerEdits) && !moved(authoredEdits)) {
    const a = pieceEdits(base, left), b = pieceEdits(base, right);
    // A copy immediately before a replaced range attaches to its edge.
    // It does not contend for the first byte of the original.
    for (const edit of [...a, ...b]) {
      if (edit.range[0] === edit.range[1] && edit.pieces.every(p => p.origin.startsWith("copy:"))) {
        edit.attachment = true;
      }
    }
    if (a.some(x => b.some(y => overlap(x, y)))) return;
    result = applyPieceEdits(base, [...a, ...b]);
  } else {
    if (moved(peerEdits) && moved(authoredEdits)) return;
    const [arranged, edited] = moved(peerEdits) ? [left, right] : [right, left];
    const projected = [];
    try {
      for (const edit of pieceEdits(base, edited)) {
        const [start, end] = edit.range;
        const range = locatePieces(arranged, base, edit.range);
        // A replacement cannot straddle a rearrangement. An insertion needs
        // its two neighbours still adjacent, including at a cut boundary.
        const a = Math.max(0, start - Number(start === end));
        const b = Math.min(before.length, end + Number(start === end));
        const [lo, hi] = locatePieces(arranged, base, [a, b]);
        const span = pieceSlice(arranged, lo, hi);
        if (span.length !== 1 || span[0]!.start !== a) return;
        projected.push({ ...edit, range });
      }
    } catch (error) {
      if (error instanceof ProvenanceRefusal) return;
      throw error;
    }
    result = applyPieceEdits(arranged, projected);
  }
  return Buffer.concat(result.map(bytes));
}
