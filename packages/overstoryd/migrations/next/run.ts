import { Database } from "bun:sqlite";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ObjectStore } from "@ovst/object-store";
import { decodeLogEntry, LOG_ENTRY_FORMAT, validatedLogEntry } from "@ovst/merge-protocol";
import { prepareNodeUpdates, decodeNodeUpdateRequest, executeNodeUpdate, hashObject } from "@ovst/protocol";
import { assertCurrentHostSchema, assertHostData } from "../../src/schema.ts";
import { runBatch } from "../tools/batch.ts";
import { verifyRoot } from "./verify-root.ts";
import { convertRoot } from "./convert-root.ts";
import { heads, nodeRoots, type Plan } from "./steps/035-node-roots.ts";

/** Input is a stopped schema-34 fixture. Only the temporary copy is migrated.
 * The current host cannot open schema 35. Do not expose a cutover mode here. */
export async function rehearseHost(fixture: string, exercise?: (root: string, plans: readonly Plan[]) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), "arbor-schema35-"));
  const database = join(scratch, "overstoryd.sqlite3");
  try {
    const source = new Database(join(fixture, "overstoryd.sqlite3"), { readonly: true });
    try {
      assertCurrentHostSchema(source);
      assertHostData(source);
      source.query("VACUUM INTO ?").run(database);
    } finally { source.close(); }
    // Opening a pack index can write to it, even for an object read.
    await cp(join(fixture, "objects"), join(scratch, "source"), { recursive: true });
    const old = new ObjectStore(join(scratch, "source"));
    const store = new ObjectStore(join(scratch, "objects"));
    const plans: Plan[] = [];
    const expected = new Set<string>();
    const db = new Database(database, { readonly: true });
    let previousCommits: number;
    try {
      old.recover();
      previousCommits = (db.query("SELECT count(*) AS n FROM accepted_updates").get() as { n: number }).n;
      for (const head of heads(db)) {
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
        // Exercise the existing host's internal merge record until its replacement lands.
        const { bytes } = validatedLogEntry({ format: LOG_ENTRY_FORMAT, tree: head.id, previous: null,
          root, change, at: head.accepted_at, trace: null, resolves: [], decisions: [] });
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
    try {
      reopened.recover();
      for (const plan of plans) {
        const entry = decodeLogEntry(await reopened.read(plan.entry));
        if (entry.tree !== plan.id || entry.root !== plan.root || entry.previous !== null ||
            entry.change !== plan.change) throw new Error("Invalid first commit for " + plan.id);
        expected.delete(plan.entry);
        const reached = await verifyRoot(entry.root, hash => reopened.read(hash));
        for (const hash of reached) expected.delete(hash);
      }
      if (expected.size) throw new Error("Unreachable converted objects");
    } finally { reopened.packs.close(); }
    await exercise?.(scratch, plans);
    return { batch, previousCommits, trees: plans.map(({ id, root }) => ({ id, root })) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
