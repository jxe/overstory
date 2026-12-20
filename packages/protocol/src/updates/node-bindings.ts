import type { NodeAddress } from "./node-update.ts";

export type Material = { path: string[]; range?: [number, number] };
export type BindingEdit =
  | { path: string[]; to?: string[] }
  | { path: string[]; start: number; end: number; size: number; copy?: true }
  | { path: string[]; body: true }
  | { path: string[]; move: { start: number; end: number; to: string[]; offset: number } };
export type BindingRecord = { edits: BindingEdit[]; results: [number, Material][] };

/** Replay positions rather than searching for text, which can occur twice.
 * A replacement overlapping a result makes that result unavailable. */
function advance<K>(results: Map<K, Material>, edit: BindingEdit) {
  if ("move" in edit) {
    // Both ends were selected before the move. Offset is the destination
    // after cutting the source. Carry complete occurrences through the cut.
    const { start, end, to, offset } = edit.move;
    const carried = new Map<K, Material>();
    for (const [key, result] of results) {
      if (!result.range || result.path.length !== edit.path.length ||
          !edit.path.every((name, i) => result.path[i] === name)) continue;
      const [a, b] = result.range;
      if (start <= a && a < b && b <= end) {
        carried.set(key, { path: to, range: [offset + a - start, offset + b - start] });
        results.delete(key);
      }
    }
    advance(results, { path: edit.path, start, end, size: 0 });
    advance(results, { path: to, start: offset, end: offset, size: end - start });
    for (const [key, result] of carried) results.set(key, result);
    return;
  }
  for (const [key, result] of results) {
    if (!edit.path.every((name, i) => result.path[i] === name)) continue;
    if ("start" in edit || "body" in edit) {
      if (!result.range || edit.path.length !== result.path.length) continue;
      if ("body" in edit) { results.delete(key); continue; }
      const [a, b] = result.range;
      const delta = edit.size - (edit.end - edit.start);
      if (edit.end <= a) result.range = [a + delta, b + delta];
      else if (edit.start < b) results.delete(key);
    } else if (edit.to) result.path = [...edit.to, ...result.path.slice(edit.path.length)];
    else results.delete(key);
  }
}

export class NodeBindings {
  private earlier = new Map<string, Material>();
  private current = new Map<number, Material>();
  private edits: BindingEdit[] = [];

  locate(address: NodeAddress) {
    if (address.commitId) throw new Error("Requires a retained alternative");
    if (address.operation === undefined) return { path: [] } as Material;
    const result = address.changeId ? this.earlier.get(address.changeId + "/" + address.operation)
      : this.current.get(address.operation);
    if (!result) throw new Error("Missing operation result");
    return result;
  }

  edit(edit: BindingEdit) {
    this.edits.push(edit);
    advance(this.current, edit);
    advance(this.earlier, edit);
  }

  set(index: number, result: Material) { this.current.set(index, result); }

  finish(changeId: string): BindingRecord {
    const record = { edits: this.edits, results: structuredClone([...this.current]) };
    for (const [index, result] of this.current) this.earlier.set(changeId + "/" + index, result);
    this.current = new Map();
    this.edits = [];
    return record;
  }

  replay(changeId: string, record: BindingRecord) {
    for (const edit of record.edits) advance(this.earlier, edit);
    for (const [index, result] of record.results) this.earlier.set(changeId + "/" + index, structuredClone(result));
  }

  reset() { this.earlier.clear(); }
}
