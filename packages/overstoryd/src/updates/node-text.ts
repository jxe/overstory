import type { NodeIntent } from "@ovst/merge-protocol";
import type { BindingRecord } from "@ovst/protocol";

type Range = [number, number];
type Splice = { start: number; end: number; size: number };
type Edit = NodeIntent["bodies"][number]["peer"][number];
type Window = { visible: Range; authored: Range };

export function fragment(text: string, [start, end]: Range) {
  const bytes = Buffer.from(text);
  if (start < 0 || end < start || end > bytes.length) throw new Error("Invalid decision range");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start, end));
}

// Trim only equal outer bytes, stopping at UTF-8 boundaries. Used when a
// reorder or snapshot provides no single pair of corresponding intervals.
export function differingWindow(left: string, right: string): Window {
  const a = Buffer.from(left), b = Buffer.from(right);
  const limit = Math.min(a.length, b.length);
  const continuation = (byte: number | undefined) => byte !== undefined && (byte & 192) === 128;
  let start = 0, tail = 0;
  while (start < limit && a[start] === b[start]) start++;
  while (start && continuation(a[start])) start--;
  while (tail < limit - start && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  while (tail && continuation(a[a.length - tail])) tail--;
  return { visible: [start, a.length - tail], authored: [start, b.length - tail] };
}

function splice([a, b]: Range, { start, end, size }: Splice): Range {
  const delta = size - (end - start);
  if (end <= a) return [a + delta, b + delta];
  if (start >= b) return [a, b];
  return [Math.min(a, start), Math.max(start + size, b + delta)];
}

// Move coordinates name the destination after the cut. Follow an entire
// occurrence, including an insertion point strictly inside a moved block.
function advance(range: Range, edit: Edit): Range | undefined {
  if ("size" in edit) return splice(range, edit);
  const [a, b] = range;
  const { start, end, offset } = edit;
  if (start <= a && b <= end && (a !== b || (start < a && a < end))) {
    return [offset + a - start, offset + b - start];
  }
  if (start < b && end > a) return;
  return splice(splice(range, { start, end, size: 0 }), { start: offset, end: offset, size: end - start });
}

export function textWindow(left: string, right: string, path: string[], intent?: NodeIntent): Window {
  const body = intent?.bodies.find(item => JSON.stringify(item.path) === JSON.stringify(path));
  const incoming = body?.incoming[0];
  if (!body || body.prefix.length || body.incoming.length !== 1 || !incoming || !("size" in incoming)) {
    return differingWindow(left, right);
  }
  const { start, end, size } = incoming;
  let visible: Range = [start, end];
  const authored: Range = [start, start + size];
  for (const edit of body.peer) {
    const [a, b] = visible;
    // A competing insertion at exactly the same gap presents both inserts.
    if ("size" in edit && a === b && edit.start === a && edit.end === a) {
      visible = [a, a + edit.size];
      continue;
    }
    // A larger peer deletion needs the surrounding authored bytes too.
    if ("size" in edit && edit.start < b && edit.end > a && (edit.start < a || edit.end > b)) {
      return differingWindow(left, right);
    }
    const next = advance(visible, edit);
    if (!next) return differingWindow(left, right);
    visible = next;
  }
  if (fragment(left, visible) === fragment(right, authored)) return differingWindow(left, right);
  return { visible, authored };
}

// Ordinary edits outside a decision only move its coordinates. A hidden
// continuation can extend the draft at either edge as the writer types.
export function continuedRange(range: Range, path: string[], edits: BindingRecord["edits"], hidden = false) {
  const key = JSON.stringify(path);
  for (const edit of edits) {
    const here = JSON.stringify(edit.path) === key;
    if ("move" in edit) {
      const { start, end, offset, to } = edit.move;
      const there = JSON.stringify(to) === key;
      if (hidden && (here || there)) return;
      if (here && there) {
        const next = advance(range, edit.move);
        if (!next) return;
        range = next;
      } else if (here) range = splice(range, { start, end, size: 0 });
      else if (there) range = splice(range, { start: offset, end: offset, size: end - start });
    } else if (here) {
      if (!("start" in edit)) return;
      if (hidden) {
        if (edit.start < range[0] || edit.end > range[1]) return;
        range = [range[0], range[1] + edit.size - (edit.end - edit.start)];
      } else range = splice(range, edit);
    }
  }
  return range;
}
