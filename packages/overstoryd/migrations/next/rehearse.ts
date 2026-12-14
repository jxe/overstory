import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { scanNodePlacement, writeNodePlacement } from "@ovst/fs";
import { CollectionProjections } from "@ovst/story-sync/state";
import { canonicalCBORHash } from "@ovst/protocol";
import { HostDaemon } from "../../src/overstoryd.ts";
import { rehearseHost } from "./run.ts";

/** No listener or remote services. Print a reproducible inventory digest
 * instead of identifiers or page contents from a restored backup. */
export async function rehearseOffline(fixture: string) {
  const report = await rehearseHost(fixture, async (root, plans) => {
    const host = await HostDaemon.open(root, undefined, undefined, { nodeRoots: true });
    const db = new Database(join(root, "overstoryd.sqlite3"), { readonly: true });
    try {
      for (const plan of plans) {
        const commits = host.acceptedUpdates(plan.id);
        const snapshot = await host.snapshotForRoot(plan.id, plan.root);
        if (commits.length !== 1 || commits[0]!.root !== plan.root || !snapshot) {
          throw new Error("Cold start did not recover the converted head");
        }
        const directory = join(root, "placement");
        const rows = db.query("SELECT path, tree_id FROM mounts WHERE parent_tree = ? AND tree_id IN (SELECT id FROM trees)").all(plan.id) as
          Array<{ path: string; tree_id: string }>;
        const expected = new Map(rows.map(row => ["/" + row.path, row.tree_id]));
        for (const form of [{ kind: "files", format: "jsonl" }, { kind: "sqlite" }] as const) {
          const projections = new CollectionProjections({ form: () => form });
          try {
            const mounts = await writeNodePlacement(directory, snapshot, projections.writeNode.bind(projections));
            if (!isDeepStrictEqual(mounts, expected)) throw new Error("Mounted children differ from stored boundaries");
            const fresh = new CollectionProjections({ form: () => form });
            const scan = await scanNodePlacement(directory, Date.now(), fresh.readNode.bind(fresh), snapshot);
            if (scan.issues.length || scan.root !== plan.root) throw new Error("Placement round trip differs for " + form.kind);
          } finally { await rm(directory, { recursive: true, force: true }); }
        }
      }
    } finally { db.close(); await host[Symbol.asyncDispose](); }
  });
  return { previousCommits: report.previousCommits, trees: report.trees.length, inventory: canonicalCBORHash(report.trees) };
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Expected a restored, stopped schema-34 data directory");
  console.log(JSON.stringify(await rehearseOffline(process.argv[2]!)));
}
