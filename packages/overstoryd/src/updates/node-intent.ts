import type { Database } from "bun:sqlite";
import type { NodeIntent, NodeProjection } from "@ovst/merge-protocol";
import { decodeCanonicalCBOR, type BindingRecord, type AcceptedUpdate } from "@ovst/protocol";

type Edit = BindingRecord["edits"][number];
type Body = NodeIntent["bodies"][number];

/** A request has two histories: the peer commits since its base, and
 * its own authored prefix (including retries). For a merged commit replay only its
 * accepted coordinates. Authored coordinates are still used on retry. */
export class NodeIntentHistory {
  private peer?: { root: string; edits: Edit[] } | null;
  private prefix: Edit[] = [];
  private complete = true;

  constructor(private db: Database, private tree: string, private base: AcceptedUpdate | null | undefined) {}

  append(record?: BindingRecord) {
    if (!record || this.prefix.length + record.edits.length > 1024) this.complete = false;
    else this.prefix.push(...record.edits);
  }

  private load(own: Set<string>) {
    if (!this.base) return null;
    const edits: Edit[] = [];
    let root = this.base.root, ordinal = Number(this.base.id), seenOwn = false;
    // This scan may stop at a merge boundary. Never leave a partially
    // consumed cached SQLite iterator for the next submission.
    const statement = this.db.prepare(`SELECT a.ordinal, a.previous_ordinal, a.change_id, a.root, c.bindings, c.merged
      FROM accepted_updates a LEFT JOIN node_changes c ON c.tree_id = a.tree_id AND c.change_id = a.change_id
      WHERE a.tree_id = ? AND a.ordinal > ? ORDER BY a.ordinal LIMIT 1025`);
    try {
      const rows = statement.iterate(this.tree, ordinal) as Iterable<{
        ordinal: number; previous_ordinal: number; change_id: string; root: string; bindings: Uint8Array | null; merged: number;
      }>;
      let count = 0;
      for (const row of rows) {
        if (++count > 1024 || row.previous_ordinal !== ordinal) return null;
        ordinal = row.ordinal;
        if (own.has(row.change_id)) { seenOwn = true; continue; }
        if (seenOwn || !row.bindings) return null;
        const record = decodeCanonicalCBOR(row.bindings) as BindingRecord & { projected?: Edit[] };
        const accepted = row.merged ? record.projected : record.edits;
        if (!accepted || edits.length + accepted.length > 1024) return null;
        edits.push(...accepted);
        root = row.root;
      }
    } finally { statement.finalize(); }
    return { root, edits };
  }

  question(own: Set<string>, record: BindingRecord): NodeIntent | undefined {
    if (!this.base || !this.complete || record.edits.length > 1024) return;
    const bodies = new Map<string, Body>();
    for (const edit of record.edits) {
      if (!("move" in edit || "start" in edit)) continue;
      const { path } = edit;
      bodies.set(JSON.stringify(path), { path, peer: [], prefix: [], incoming: [] });
    }
    if (!bodies.size) return;
    if (this.peer === undefined) this.peer = this.load(own);
    if (!this.peer) return;
    const branches = [["peer", this.peer.edits], ["prefix", this.prefix], ["incoming", record.edits]] as const;
    // Follow both ends, transitively. A later edit can name either the
    // original page or the page that received the occurrence.
    const links = new Map<string, string[][]>();
    for (const [, edits] of branches) for (const edit of edits) {
      if (!("move" in edit)) continue;
      for (const [from, to] of [[edit.path, edit.move.to], [edit.move.to, edit.path]] as const) {
        const key = JSON.stringify(from);
        if (!links.has(key)) links.set(key, []);
        links.get(key)!.push(to);
      }
    }
    for (const key of bodies.keys()) for (const path of links.get(key) ?? []) {
      const target = JSON.stringify(path);
      if (!bodies.has(target)) bodies.set(target, { path, peer: [], prefix: [], incoming: [] });
    }
    function invalidate(parent: string[]) {
      for (const [key, body] of bodies) {
        if (parent.every((name, i) => body.path[i] === name)) bodies.delete(key);
      }
    }
    for (const [key, edits] of branches) {
      for (const [order, edit] of edits.entries()) {
        const path = JSON.stringify(edit.path);
        if (!("move" in edit || "start" in edit)) {
          if ("body" in edit) bodies.delete(path);
          else { invalidate(edit.path); if (edit.to) invalidate(edit.to); }
          continue;
        }
        const body = bodies.get(path);
        if (!body) continue;
        if ("move" in edit) {
          const { start, end, offset, to } = edit.move;
          body[key].push({ start, end, offset, to, order });
        } else {
          const { start, end, size } = edit;
          body[key].push({ start, end, size, order, ...(edit.copy ? { copy: true } : {}) });
        }
      }
    }
    const shared = [...bodies.entries()].filter(([key, body]) => links.has(key) || (body.peer.length && body.incoming.length))
      .map(([, body]) => body);
    for (const body of shared) {
      if (links.get(JSON.stringify(body.path))?.some(path => !bodies.has(JSON.stringify(path)))) return;
    }
    if (shared.length) return { base: this.base.root, peer: this.peer.root, bodies: shared };
  }
}


// Keep the authored bindings for exact retries. On the accepted branch,
// replace only the histories for which the worker supplied a projection.
export function projectedBindings(record: BindingRecord, intent: NodeIntent | undefined, projection: NodeProjection | undefined) {
  const handled = new Set(intent?.bodies.map(body => JSON.stringify(body.path)));
  const projected: Edit[] = [];
  for (const edit of record.edits) {
    if (handled.has(JSON.stringify(edit.path))) {
      if (!projection) return record;
      continue;
    }
    if ("move" in edit && handled.has(JSON.stringify(edit.move.to))) return record;
    projected.push(edit);
  }
  for (const { path, edit } of projection ?? []) {
    if (!handled.has(JSON.stringify(path))) throw new Error("Unexpected projection path");
    if ("offset" in edit) {
      const { start, end, offset, to = path } = edit;
      if (!handled.has(JSON.stringify(to))) throw new Error("Unexpected projection destination");
      projected.push({ path, move: { start, end, offset, to } });
    } else projected.push({ path, ...edit });
  }
  return { ...record, projected };
}
