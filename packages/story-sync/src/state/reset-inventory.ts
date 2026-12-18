import { decodeTreeSnapshotJSON, verifyNodeBundle, canonicalCBORHash, isTreeID } from "@ovst/protocol";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { PlacementReset } from "./node-publication.ts";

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
  for (const { behind, tree, previousRoot, previousCommit, root, commitId } of inventory.heads) {
    if (!isTreeID(tree) || known.has(tree) ||
        ![previousRoot, root].every(value => typeof value === "string" && hash.test(value)) ||
        ![previousCommit, commitId].every(value => typeof value === "string" && ordinal.test(value))) {
      throw new Error("Invalid reset head");
    }
    known.add(tree);
    if (!allowed.has(tree)) continue;
    const reset: PlacementReset = { previousRoot, previousCommit, root, commitId };
    if (behind !== undefined) {
      if (typeof behind?.commitId !== "string" || !ordinal.test(behind.commitId) ||
          BigInt(behind.commitId) >= BigInt(previousCommit) || typeof behind.root !== "string" || !hash.test(behind.root))
        throw new Error("Invalid recovery basis");
      const snapshot = decodeTreeSnapshotJSON(behind.snapshot);
      reset.behind = { commitId: behind.commitId, root: behind.root, snapshot: await verifyNodeBundle(snapshot.root, snapshot.objects) };
    }
    selected.set(tree, reset);
  }
  if (selected.size !== allowed.size) throw new Error("Missing placement in reset inventory");
  return selected;
}
