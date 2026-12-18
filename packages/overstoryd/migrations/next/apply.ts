import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ObjectStore } from "@ovst/object-store";
import { canonicalCBORHash, type ObjectHash } from "@ovst/protocol";
import { assertCurrentHostSchema, assertHostData } from "../../src/schema.ts";
import { readNodeEntry } from "../../src/updates/node-history.ts";
import { runBatch, type BatchReport } from "../tools/batch.ts";
import { rehearseHost } from "./run.ts";
import { heads, nodeRoots } from "./steps/035-node-roots.ts";
import { verifyRoot } from "./verify-root.ts";

function finish(db: Database) {
  assertCurrentHostSchema(db, "35");
  assertHostData(db);
}

/** Copy verified bytes first. Until the schema transaction commits the old
 * host can still open every old root, including after an interrupted copy. */
export async function applyReset(directory: string, expectedDigest: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(expectedDigest)) throw new Error("Expected a rehearsal reset digest");
  const db = new Database(join(directory, "overstoryd.sqlite3"), { readwrite: true, create: false });
  try {
    if (db.query("SELECT 1 FROM meta WHERE key='schema_version' AND value='35'").get()) {
      finish(db);
      if (!db.query("SELECT 1 FROM meta WHERE key='reset_035' AND value=?").get(expectedDigest))
        throw new Error("Database already uses another reset");
      return { migrated: false, from: 35, to: 35, steps: [], resetDigest: expectedDigest };
    }
  } finally { db.close(); }

  let applied: BatchReport | undefined;
  const report = await rehearseHost(directory, async (scratch, plans, resets) => {
    const inventory = { from: 34, to: 35, heads: Array.from(resets, ([tree, head]) => ({ tree, ...head })) };
    if (canonicalCBORHash(inventory) !== expectedDigest) throw new Error("Frozen heads differ from rehearsal");
    const source = new ObjectStore(join(scratch, "objects"));
    const destination = new ObjectStore(join(directory, "objects"));
    try {
      source.recover();
      destination.recover();
      for (const plan of plans) {
        const hashes = await verifyRoot(plan.root, hash => source.read(hash));
        hashes.add(plan.entry);
        const objects = [];
        for (const hash of hashes) objects.push({ hash: hash as ObjectHash, bytes: await source.read(hash) });
        await destination.store(objects);
      }
    } finally { source.packs.close(); destination.packs.close(); }

    const reopened = new ObjectStore(join(directory, "objects"));
    try {
      reopened.recover();
      for (const plan of plans) {
        const entry = await readNodeEntry(reopened, plan.entry, plan.id);
        if (entry.root !== plan.root || entry.previous !== null) throw new Error("Incorrect activation");
        await verifyRoot(plan.root, hash => reopened.read(hash));
      }
    } finally { reopened.packs.close(); }

    const step = nodeRoots(plans);
    applied = runBatch(directory, [{ ...step, verify(db) {
      step.verify!(db);
      finish(db);
      for (const row of heads(db)) {
        if (String(row.ordinal) !== resets.get(row.id)?.commitId) throw new Error("Commit ID differs from rehearsal");
      }
      db.run("INSERT INTO meta (key, value) VALUES ('reset_035', ?)", [expectedDigest]);
    } }], finish);
  });
  if (!applied) throw new Error("Missing migration report");
  return { ...applied, resetDigest: expectedDigest, trees: report.trees, previousCommits: report.previousCommits };
}

if (import.meta.main) {
  const [directory, digest, ...extra] = process.argv.slice(2);
  if (!directory || !digest || extra.length) throw new Error("Expected <stopped data root> <rehearsal reset digest>");
  console.log(JSON.stringify(await applyReset(directory, digest)));
}
