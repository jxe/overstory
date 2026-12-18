import { writeFile } from "node:fs/promises";
import { loadTreeRegistry } from "@ovst/story-sync/state";
import { checkPreviousPublications, folderStateRoot } from "../../../story-sync/src/folder-sync.ts";

const args = process.argv.slice(2);
const [origin, file] = args;
if (args.length !== 2 || !origin || !file || new URL(origin).origin !== origin) throw new Error("Expected <origin> <private-file>");
if (!process.env.STORY_REQUIRE_HOME || !process.env.STORY_HOME || process.env.STORY_CREDENTIAL_STORE !== "file")
  throw new Error("Use a stopped, isolated Story home with file credentials");
const registry = await loadTreeRegistry();
if (registry.diagnostics.length) throw new Error("Resolve the placement registry diagnostics before conversion");
const bases = new Map<string, { tree: string; ref: string; update: string }>();
for (const placement of registry.placements) {
  if (placement.endpoint !== origin) continue;
  const { tree, ref, update } = placement;
  if (!ref || !update || placement.conflicted || bases.has(tree)) throw new Error("Missing, conflicted or duplicate placement for " + tree);
  await checkPreviousPublications(tree, folderStateRoot(tree));
  bases.set(tree, { tree, ref, update });
}
if (!bases.size) throw new Error("No placements for this origin");
await writeFile(file, JSON.stringify([...bases.values()]) + "\n", { mode: 0o600, flag: "wx" });
