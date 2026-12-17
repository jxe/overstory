import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { join, relative, isAbsolute } from "node:path";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { scanNodePlacement, writeNodePlacement } from "@ovst/fs";
import { CollectionProjections, type PlacementReset } from "@ovst/story-sync/state";
import { canonicalCBORHash, isTreeID } from "@ovst/protocol";
import { HostDaemon } from "../../src/overstoryd.ts";
import { rehearseHost } from "./run.ts";

/** No listener or remote services. Print a reproducible inventory digest
 * instead of identifiers or page contents from a restored backup. */
export async function rehearseOffline(fixture: string, outputParent?: string) {
  let bundle: string | undefined;
  if (outputParent !== undefined) {
    const output = await realpath(outputParent);
    const path = relative(await realpath(fixture), output);
    if (path !== ".." && !path.startsWith("../") && !isAbsolute(path)) throw new Error("Choose a staging location outside the source");
    bundle = await mkdtemp(join(output, "overstory-035-"));
  }
  try {
    return await verifyCopy(fixture, bundle);
  } catch (error) {
    if (bundle) await rm(bundle, { recursive: true, force: true });
    throw error;
  }
}

async function verifyCopy(fixture: string, bundle?: string) {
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
    if (bundle) {
      const inventory = { from: 34, to: 35, heads: Array.from(resets, ([tree, head]) => ({ tree, ...head })) };
      resetDigest = canonicalCBORHash(inventory);
      await writeFile(join(bundle, "reset.json"), JSON.stringify(inventory) + "\n", { flag: "wx", mode: 0o600 });
    }
  });
  return { previousCommits: report.previousCommits, trees: report.trees.length, inventory: canonicalCBORHash(report.trees),
    ...(bundle ? { bundle, resetDigest } : {}) };
}

/** The digest comes from the independent staging report. Keep the full
 * inventory with the operator, and select only the local account's trees. */
export async function readResets(bundle: string, expected: string, allowed: ReadonlySet<string>) {
  const inventory = JSON.parse(await readFile(join(bundle, "reset.json"), "utf8"));
  if (inventory?.from !== 34 || inventory.to !== 35 || !Array.isArray(inventory.heads) ||
      canonicalCBORHash(inventory) !== expected) throw new Error("Invalid reset inventory");
  const known = new Set<string>();
  const selected = new Map<string, PlacementReset>();
  const hash = /^sha256:[0-9a-f]{64}$/;
  const ordinal = /^[1-9][0-9]*$/;
  for (const { tree, previousRoot, previousCommit, root, commitId } of inventory.heads) {
    if (!isTreeID(tree) || known.has(tree) ||
        ![previousRoot, root].every(value => typeof value === "string" && hash.test(value)) ||
        ![previousCommit, commitId].every(value => typeof value === "string" && ordinal.test(value))) {
      throw new Error("Invalid reset head");
    }
    known.add(tree);
    if (allowed.has(tree)) selected.set(tree, { previousRoot, previousCommit, root, commitId });
  }
  if (selected.size !== allowed.size) throw new Error("Missing placement in reset inventory");
  return selected;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 && !(args.length === 3 && args[1] === "--stage-in")) {
    throw new Error("Expected a restored, stopped schema-34 data directory and optional --stage-in <parent>");
  }
  console.log(JSON.stringify(await rehearseOffline(args[0]!, args[2])));
}
