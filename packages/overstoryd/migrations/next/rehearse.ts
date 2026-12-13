import { canonicalCBORHash } from "@ovst/protocol";
import { HostDaemon } from "../../src/overstoryd.ts";
import { rehearseHost } from "./run.ts";

/** No listener or remote services. Print a reproducible inventory digest
 * instead of identifiers or page contents from a restored backup. */
export async function rehearseOffline(fixture: string) {
  const report = await rehearseHost(fixture, async (root, plans) => {
    const host = await HostDaemon.open(root, undefined, undefined, { nodeRoots: true });
    try {
      for (const plan of plans) {
        const commits = host.acceptedUpdates(plan.id);
        if (commits.length !== 1 || commits[0]!.root !== plan.root || !await host.snapshotForRoot(plan.id, plan.root)) {
          throw new Error("Cold start did not recover the converted head");
        }
      }
    } finally { await host[Symbol.asyncDispose](); }
  });
  return { previousCommits: report.previousCommits, trees: report.trees.length, inventory: canonicalCBORHash(report.trees) };
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Expected a restored, stopped schema-34 data directory");
  console.log(JSON.stringify(await rehearseOffline(process.argv[2]!)));
}
