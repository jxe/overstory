import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanNodePlacement } from "@ovst/fs";
import { CollectionProjections, readResets } from "@ovst/story-sync/state";
import { HostDaemon } from "../../src/overstoryd.ts";

// Use the staged host without a listener. Only open disposable folder copies.
// Opening SQLite projections can create WAL sidecars.
export async function checkPlacements(bundle: string, digest: string, paths: Record<string, string>) {
  const trees = new Set(Object.keys(paths));
  if (!trees.size) throw new Error("No placements to verify");
  const resets = await readResets(bundle, digest, trees);
  const scratch = await mkdtemp(join(tmpdir(), "verify-placements-"));
  try {
    await using host = await HostDaemon.open(join(bundle, "host"), undefined, undefined, { nodeRoots: true });
    for (const [tree, reset] of resets) {
      if (reset.behind) throw new Error("Expected the frozen inventory");
      const head = host.currentUpdate(tree);
      if (!head || head.id !== reset.commitId || head.root !== reset.root) throw new Error("Staged head changed for " + tree);
      const graph = await host.snapshotForRoot(tree, head.root);
      if (!graph) throw new Error("Missing staged graph for " + tree);
      const projections = new CollectionProjections({ baseDirectory: join(scratch, tree) });
      const scan = await scanNodePlacement(await realpath(paths[tree]!), Date.now(), projections.readNode.bind(projections), graph);
      if (scan.issues.length || scan.root !== head.root) throw new Error("Placement differs from reset for " + tree);
    }
    return { verified: trees.size };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [bundle, digest, folders] = process.argv.slice(2);
  if (!bundle || !digest || !folders) throw new Error("Expected <bundle> <digest> <copied-folders.json>");
  console.log(JSON.stringify(await checkPlacements(bundle, digest, await Bun.file(folders).json())));
}
