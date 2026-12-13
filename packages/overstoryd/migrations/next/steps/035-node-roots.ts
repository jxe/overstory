import type { Database } from "bun:sqlite";
import type { MigrationStep } from "../../tools/batch.ts";
import { assertHostData } from "../../../src/schema.ts";

export type Head = { id: string; ref: string; ordinal: number; accepted_at: number };
export type Plan = Head & { root: string; entry: string; change: string };

export function heads(db: Database): Head[] {
  const rows = db.query(`
    SELECT t.id, t.ref, u.ordinal, u.root, u.accepted_at, u.conflicted
    FROM trees t LEFT JOIN accepted_updates u ON u.ordinal = (
      SELECT ordinal FROM accepted_updates WHERE tree_id = t.id ORDER BY ordinal DESC LIMIT 1
    ) ORDER BY t.id`).all() as (Head & { root: string; conflicted: number })[];
  for (const row of rows) {
    if (!row.ordinal || row.root !== row.ref) throw new Error("Missing or inconsistent head for " + row.id);
    if (row.conflicted) throw new Error("Unresolved conflicts in " + row.id);
  }
  return rows.map(({ id, ref, ordinal, accepted_at }) => ({ id, ref, ordinal, accepted_at }));
}

/** Only the rehearsal runner invokes this, on its own disposable database. */
export function nodeRoots(plans: readonly Plan[]): MigrationStep {
  return {
    from: 34,
    name: "035-node-roots",
    run(db) {
      const current = heads(db);
      const planned = new Map(plans.map(plan => [plan.id, plan]));
      if (current.length !== planned.size || plans.length !== planned.size) throw new Error("Tree inventory changed");
      for (const head of current) {
        const plan = planned.get(head.id);
        if (!plan || head.ordinal !== plan.ordinal || head.ref !== plan.ref || head.accepted_at !== plan.accepted_at) {
          throw new Error("Stale migration plan for " + head.id);
        }
      }
      db.run("DELETE FROM document_versions");
      db.run("DELETE FROM accepted_updates");
      db.run(`CREATE TABLE node_changes (
        tree_id TEXT NOT NULL REFERENCES trees(id),
        change_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL REFERENCES accepted_updates(ordinal),
        outcome TEXT NOT NULL CHECK(outcome IN ('accepted','unchanged')),
        evidence BLOB,
        bindings BLOB,
        merged INTEGER NOT NULL DEFAULT 0,
        authored_root TEXT NOT NULL,
        PRIMARY KEY (tree_id, change_id)
      )`);
      const insert = db.prepare(`INSERT INTO accepted_updates
        (tree_id, root, accepted_at, change_id, entry) VALUES (?, ?, ?, ?, ?)`);
      const update = db.prepare("UPDATE trees SET ref = ? WHERE id = ?");
      // The root node now owns the page ID as well as its property reference.
      const profile = db.prepare("UPDATE profile_facts SET index_hash = ? WHERE tree_id = ?");
      for (const plan of plans) {
        insert.run(plan.id, plan.root, plan.accepted_at, plan.change, plan.entry);
        db.run("INSERT INTO node_changes (tree_id, change_id, ordinal, outcome, authored_root) VALUES (?, ?, last_insert_rowid(), 'accepted', ?)",
          [plan.id, plan.change, plan.root]);
        update.run(plan.root, plan.id);
        profile.run(plan.root, plan.id);
      }
      return [`${plans.length} trees restarted at one commit each`];
    },
    verify(db) {
      assertHostData(db);
      const rows = heads(db);
      if (rows.length !== plans.length || db.query("SELECT 1 FROM document_versions LIMIT 1").get()) {
        throw new Error("Unexpected tree count or surviving document history");
      }
      const commits = db.prepare("SELECT root, previous_ordinal, entry, change_id FROM accepted_updates WHERE tree_id = ?");
      for (const plan of plans) {
        const history = commits.all(plan.id) as { root: string; previous_ordinal: number | null; entry: string; change_id: string }[];
        const first = history[0];
        if (history.length !== 1 || !first || first.previous_ordinal !== null || first.root !== plan.root ||
            first.entry !== plan.entry || first.change_id !== plan.change) throw new Error("Invalid reset for " + plan.id);
      }
    },
  };
}
