import type { Database } from "bun:sqlite";
import type { NodeIntent } from "@ovst/merge-protocol";
import { decodeCanonicalCBOR, type BindingRecord, type AcceptedUpdate } from "@ovst/protocol";

type Edit = BindingRecord["edits"][number];
type Body = NodeIntent["bodies"][number];

/** A request has two histories: the peer commits since its base, and
 * its own authored prefix (including retries). A merged commit's authored
 * coordinates do not describe the projection, so stop at that boundary. */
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
        if (seenOwn || row.merged || !row.bindings) return null;
        const record = decodeCanonicalCBOR(row.bindings) as BindingRecord;
        if (edits.length + record.edits.length > 1024) return null;
        edits.push(...record.edits);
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
    // Entry changes invalidate coordinates below that entry only. Creating
    // a sibling must not erase a page's move history.
    function invalidate(parent: string[]) {
      for (const [key, body] of bodies) {
        if (parent.every((name, i) => body.path[i] === name)) bodies.delete(key);
      }
    }
    for (const [key, edits] of [["peer", this.peer.edits], ["prefix", this.prefix], ["incoming", record.edits]] as const) {
      for (const edit of edits) {
        const path = JSON.stringify(edit.path);
        if ("move" in edit && JSON.stringify(edit.move.to) !== path) {
          bodies.delete(path);
          bodies.delete(JSON.stringify(edit.move.to));
          continue;
        }
        if (!("move" in edit || "start" in edit)) {
          if ("body" in edit) bodies.delete(path);
          else { invalidate(edit.path); if (edit.to) invalidate(edit.to); }
          continue;
        }
        const body = bodies.get(path);
        if (!body) continue;
        if ("move" in edit) {
          const { start, end, offset } = edit.move;
          body[key].push({ start, end, offset });
        } else {
          const { start, end, size } = edit;
          body[key].push({ start, end, size, ...(edit.copy ? { copy: true } : {}) });
        }
      }
    }
    const shared = [...bodies.values()].filter(body => body.peer.length && body.incoming.length);
    if (shared.length) return { base: this.base.root, peer: this.peer.root, bodies: shared };
  }
}
