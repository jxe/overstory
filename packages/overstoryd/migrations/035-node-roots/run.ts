import { isDeepStrictEqual } from "node:util";
import { readStoredProfile, storedProfileOf } from "../../src/profile.ts";
import { Database } from "bun:sqlite";
import { cp, copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ObjectStore } from "@ovst/object-store";
import { encodeNodeEntry, readNodeEntry } from "../../src/updates/node-history.ts";
import { encodeTreeSnapshotJSON, type TreeSnapshot, readNodeProfile, prepareNodeUpdates, decodeNodeUpdateRequest, executeNodeUpdate, hashObject } from "@ovst/protocol";
import { assertCurrentHostSchema, assertHostData } from "../../src/schema.ts";
import { runBatch } from "../tools/batch.ts";
import { verifyRoot } from "./verify-root.ts";
import { convertRoot } from "./convert-root.ts";
import { heads, nodeRoots, type Plan } from "./steps/035-node-roots.ts";

export type RecoveryBases = ReadonlyMap<string, { commitId: string; root: string }>;
type ResetHead = { behind?: { commitId: string; root: string; snapshot: ReturnType<typeof encodeTreeSnapshotJSON> }; previousRoot: string; previousCommit: string; root: string; commitId: string };

/** Input is a stopped schema-34 fixture. Only the temporary copy is migrated.
 * The current host cannot open schema 35. Do not expose a cutover mode here. */
export async function rehearseHost(fixture: string, exercise?: (root: string, plans: readonly Plan[], resets: ReadonlyMap<string, ResetHead>) => Promise<void>, bases: RecoveryBases = new Map(), allowBehind = false) {
  const scratch = await mkdtemp(join(tmpdir(), "arbor-schema35-"));
  const database = join(scratch, "overstoryd.sqlite3");
  try {
    // A restored WAL-mode database can lack both sidecars. SQLite must
    // initialize them on the copy, without writing to the backup.
    const original = join(fixture, "overstoryd.sqlite3");
    await copyFile(original, database);
    for (const suffix of ["-wal", "-journal"]) {
      try { await copyFile(original + suffix, database + suffix); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const source = new Database(database, { readwrite: true, create: false });
    try {
      assertCurrentHostSchema(source, "34");
      assertHostData(source);
      source.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
    } finally { source.close(); }
    // Opening a pack index can write to it, even for an object read.
    await cp(join(fixture, "objects"), join(scratch, "source"), { recursive: true });
    const old = new ObjectStore(join(scratch, "source"));
    const store = new ObjectStore(join(scratch, "objects"));
    const plans: Plan[] = [];
    const expected = new Set<string>();
    const db = new Database(database, { readonly: true });
    const behind = new Map<string, NonNullable<ResetHead["behind"]>>();
    let previousCommits: number;
    try {
      old.recover();
      previousCommits = (db.query("SELECT count(*) AS n FROM accepted_updates").get() as { n: number }).n;
      const inventory = heads(db);
      for (const [tree, base] of bases) {
        const head = inventory.find(item => item.id === tree);
        const row = db.query("SELECT ordinal, root, accepted_at, conflicted FROM accepted_updates WHERE tree_id = ? AND ordinal = ?")
          .get(tree, base.commitId) as { ordinal: number; root: string; accepted_at: number; conflicted: number } | null;
        if (!row || !head || String(row.ordinal) !== base.commitId || row.root !== base.root || row.conflicted || row.ordinal > head.ordinal)
          throw new Error("Unknown or conflicted recovery basis for " + tree);
        if (row.ordinal === head.ordinal) continue;
        if (!allowBehind) throw new Error("Sync the placement to the frozen host head before conversion: " + tree);
        const prior = await old.completeSnapshot(row.root);
        const graph = convertRoot(row.root, prior.objects, row.accepted_at);
        behind.set(tree, { commitId: base.commitId, root: row.root, snapshot: encodeTreeSnapshotJSON(graph as TreeSnapshot) });
      }
      for (const head of inventory) {
        const source = await old.completeSnapshot(head.ref);
        const { root, objects } = convertRoot(head.ref, source.objects, head.accepted_at);
        const request = prepareNodeUpdates(head.id, null, [{
          authoredAt: new Date(head.accepted_at).toISOString(),
          operations: [{ kind: "create", at: {}, value: {
            node: root, supply: Array.from(objects.values(), bytes => ({ bytes })),
          } }],
        }]);
        const activation = decodeNodeUpdateRequest(head.id, request, "cbor").updates[0]!;
        const replay = await executeNodeUpdate(null, activation);
        if (replay.root !== root) throw new Error("Activation differs from converted root");
        const change = activation.changeId;
        const bytes = encodeNodeEntry({ tree: head.id, previous: null, root, authoredRoot: root, update: activation, decisions: [] });
        const entry = hashObject(bytes);
        objects.set(entry, bytes);
        await store.store([...objects].map(([hash, bytes]) => ({ hash, bytes })));
        for (const hash of objects.keys()) expected.add(hash);
        plans.push({ ...head, root, change, entry });
      }
    } finally {
      db.close();
      old.packs.close();
      store.packs.close();
    }
    const steps = [nodeRoots(plans)];
    const batch = runBatch(scratch, steps);
    if (runBatch(scratch, steps).migrated) throw new Error("Repeated migration rewrote history");
    const reopened = new ObjectStore(join(scratch, "objects"));
    const resets = new Map<string, ResetHead>();
    const converted = new Database(database, { readonly: true });
    try {
      reopened.recover();
      const first = new Map(heads(converted).map(row => [row.id, row]));
      for (const plan of plans) {
        const current = first.get(plan.id);
        if (!current || current.ref !== plan.root) throw new Error("Converted commit does not match planned root");
        resets.set(plan.id, { ...(behind.has(plan.id) ? { behind: behind.get(plan.id)! } : {}), previousRoot: plan.ref, previousCommit: String(plan.ordinal),
          root: plan.root, commitId: String(current.ordinal) });
      }
      for (const plan of plans) {
        const entry = await readNodeEntry(reopened, plan.entry, plan.id);
        if (entry.tree !== plan.id || entry.root !== plan.root || entry.previous !== null ||
            entry.update.changeId !== plan.change) throw new Error("Invalid first commit for " + plan.id);
        expected.delete(plan.entry);
        const reached = await verifyRoot(entry.root, hash => reopened.read(hash));
        const profile = storedProfileOf(await readNodeProfile(entry.root, hash => reopened.read(hash)));
        if (!isDeepStrictEqual(profile, readStoredProfile(converted, plan.id))) throw new Error("Converted profile differs for " + plan.id);
        for (const hash of reached) expected.delete(hash);
      }
      if (expected.size) throw new Error("Unreachable converted objects");
    } finally { converted.close(); reopened.packs.close(); }
    await exercise?.(scratch, plans, resets);
    return { batch, previousCommits, trees: plans.map(({ id, root }) => ({ id, root })) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
