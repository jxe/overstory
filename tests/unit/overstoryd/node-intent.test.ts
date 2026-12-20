import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { encodeCanonicalCBOR, type BindingRecord } from "@ovst/protocol";
import { NodeIntentHistory } from "../../../packages/overstoryd/src/updates/node-intent.ts";

test("an early history boundary releases the SQLite cursor for the next submission", () => {
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE accepted_updates (tree_id, ordinal, previous_ordinal, change_id, root)");
    db.run("CREATE TABLE node_changes (tree_id, change_id, bindings, merged)");
    const path = ["Note"];
    const record: BindingRecord = { edits: [{ path, start: 1, end: 2, size: 2 }], results: [] };
    const bindings = encodeCanonicalCBOR({ results: [], edits: [
      { path: ["Sibling"] }, { path, move: { start: 0, end: 3, offset: 4, to: path } },
    ] });
    for (const ordinal of [2, 3]) {
      db.run("INSERT INTO accepted_updates VALUES ('t', ?, ?, ?, ?)", [ordinal, ordinal - 1, String(ordinal), "root" + ordinal]);
      db.run("INSERT INTO node_changes VALUES ('t', ?, ?, ?)", [String(ordinal), bindings, Number(ordinal === 2)]);
    }
    function read(id: string) {
      const history = new NodeIntentHistory(db, "t", { id, tree: "t", root: "root" + id, previous: null,
        subject: null, acceptedAt: 0, conflicted: false });
      return history.question(new Set(), record);
    }
    expect(read("1")).toBeUndefined();
    expect(read("2")?.bodies[0]?.peer).toEqual([{ start: 0, end: 3, offset: 4, to: path, order: 1 }]);
  } finally { db.close(); }
});
