import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { join, relative, isAbsolute } from "node:path";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { scanNodePlacement, writeNodePlacement } from "@ovst/fs";
import { CollectionProjections } from "@ovst/story-sync/state";
import { isTreeID, canonicalCBORHash } from "@ovst/protocol";
import { HostDaemon } from "../../src/overstoryd.ts";
import { rehearseHost, type RecoveryBases } from "./run.ts";

/** No listener or remote services. Print a reproducible inventory digest
 * instead of identifiers or page contents from a restored backup. */
export async function rehearseOffline(fixture: string, outputParent?: string, bases?: RecoveryBases, allowBehind = false) {
  let bundle: string | undefined;
  if (outputParent !== undefined) {
    const output = await realpath(outputParent);
    const path = relative(await realpath(fixture), output);
    if (path !== ".." && !path.startsWith("../") && !isAbsolute(path)) throw new Error("Choose a staging location outside the source");
    bundle = await mkdtemp(join(output, "overstory-035-"));
  }
  try {
    return await verifyCopy(fixture, bundle, bases, allowBehind);
  } catch (error) {
    if (bundle) await rm(bundle, { recursive: true, force: true });
    throw error;
  }
}

async function verifyCopy(fixture: string, bundle?: string, bases?: RecoveryBases, allowBehind = false) {
  let resetDigest: string | undefined;
  const report = await rehearseHost(fixture, async (scratch, plans, resets) => {
    let root = scratch;
    if (bundle) {
      // Stage only the two authoritative stores. Never copy the legacy object
      // vault, materialized databases or the source's private migration files.
      root = join(bundle, "host");
      await mkdir(root, { mode: 0o700 });
      const source = new Database(join(scratch, "overstoryd.sqlite3"), { readonly: true });
      try { source.query("VACUUM INTO ?").run(join(root, "overstoryd.sqlite3")); }
      finally { source.close(); }
      await cp(join(scratch, "objects"), join(root, "objects"), { recursive: true });
    }
    const host = await HostDaemon.open(root, undefined, undefined, { nodeRoots: true });
    const db = new Database(join(root, "overstoryd.sqlite3"), { readonly: true });
    try {
      for (const plan of plans) {
        const commits = host.acceptedUpdates(plan.id);
        const snapshot = await host.snapshotForRoot(plan.id, plan.root);
        if (commits.length !== 1 || commits[0]!.root !== plan.root || commits[0]!.id !== resets.get(plan.id)?.commitId || !snapshot) {
          throw new Error("Cold start did not recover the converted head");
        }
        const directory = join(scratch, "placement-" + plan.id);
        const baseDirectory = join(scratch, "bases", plan.id);
        const rows = db.query("SELECT path, tree_id FROM mounts WHERE parent_tree = ? AND tree_id IN (SELECT id FROM trees)").all(plan.id) as
          Array<{ path: string; tree_id: string }>;
        const expected = new Map(rows.map(row => ["/" + row.path, row.tree_id]));
        for (const form of [{ kind: "files", format: "jsonl" }, { kind: "sqlite" }] as const) {
          const projections = new CollectionProjections({ baseDirectory, form: () => form });
          try {
            const mounts = await writeNodePlacement(directory, snapshot, projections.writeNode.bind(projections));
            if (!isDeepStrictEqual(mounts, expected)) throw new Error("Mounted children differ from stored boundaries");
            const fresh = new CollectionProjections({ baseDirectory, form: () => form });
            const scan = await scanNodePlacement(directory, Date.now(), fresh.readNode.bind(fresh), snapshot);
            if (scan.issues.length || scan.root !== plan.root) throw new Error("Placement round trip differs for " + form.kind);
          } finally { await rm(directory, { recursive: true, force: true }); }
        }
      }
    } finally { db.close(); await host[Symbol.asyncDispose](); }
    if (bundle) {
      const inventory = { from: 34, to: 35, heads: Array.from(resets, ([tree, head]) => ({ tree, ...head })) };
      resetDigest = canonicalCBORHash(inventory);
      await writeFile(join(bundle, "reset.json"), JSON.stringify(inventory) + "\n", { flag: "wx", mode: 0o600 });
    }
  }, bases, allowBehind);
  return { previousCommits: report.previousCommits, trees: report.trees.length, inventory: canonicalCBORHash(report.trees),
    ...(bundle ? { bundle, resetDigest } : {}) };
}

export { readResets } from "@ovst/story-sync/state";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !((args.length === 3 || (args.length === 5 && (args[3] === "--bases" || args[3] === "--recover-bases"))) && args[1] === "--stage-in")) {
    throw new Error("Expected <stopped schema-34 directory> [--stage-in <parent> [--bases <private JSON file>]]");
  }
  const bases = new Map<string, { root: string; commitId: string }>();
  if (args[4]) {
    const rows = await Bun.file(args[4]).json();
    if (!Array.isArray(rows) || !rows.length) throw new Error("Expected a placement array");
    for (const row of rows) {
      if (!isTreeID(row?.tree) || bases.has(row.tree) || typeof row.ref !== "string" || typeof row.update !== "string")
        throw new Error("Invalid or duplicate placement");
      bases.set(row.tree, { root: row.ref, commitId: row.update });
    }
  }
  console.log(JSON.stringify(await rehearseOffline(args[0]!, args[2], bases, args[3] === "--recover-bases")));
}
