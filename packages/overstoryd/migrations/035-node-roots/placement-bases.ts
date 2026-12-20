import { join } from "node:path";
import { loadLocalPlacements } from "@ovst/client";
import { overstoryPrivateRoot, storyDataRoot } from "@ovst/protocol";
import { writeFile } from "node:fs/promises";
import { loadTreeRegistry } from "@ovst/story-sync/state";
import { checkPreviousPublications, folderStateRoot } from "../../../story-sync/src/folder-sync.ts";

const args = process.argv.slice(2);
const [origin, file, folders] = args;
const offline = origin === "--single-home";
if (!file || !origin || (offline ? args.length !== 3 : args.length !== 2 || new URL(origin).origin !== origin))
  throw new Error("Expected <origin> <private-file> or --single-home <private-file> <folders.json>");
if (!process.env.STORY_REQUIRE_HOME || !process.env.STORY_HOME || process.env.STORY_CREDENTIAL_STORE !== "file")
  throw new Error("Use a stopped, isolated Story home with file credentials");

// The Mac's Keychain stays on the Mac. Read a stopped copy without opening
// sessions or relying on an exported credential for this single-host setup.
async function singleHome() {
  const { placements, diagnostics } = await loadLocalPlacements();
  const configuration = placements[0]?.configurationTree;
  if (!configuration || diagnostics.length || placements.some(p => p.host || p.configurationTree !== configuration))
    throw new Error("Expected one account with home-host placements only");
  const paths = [...placements, { tree: configuration, path: join(storyDataRoot(), "configurations", configuration) }];
  return Promise.all(paths.map(async ({ tree, path }) => {
    const { ref, update, conflicted } = await Bun.file(join(overstoryPrivateRoot(), "accounts", configuration, "refs", tree + ".json")).json();
    return { tree, path, ref, update, conflicted };
  }));
}

async function registered() {
  const registry = await loadTreeRegistry();
  if (registry.diagnostics.length) throw new Error("Resolve the placement registry diagnostics before conversion");
  return registry.placements.filter(p => p.endpoint === origin);
}
const placements = await (offline ? singleHome() : registered());
const bases = new Map<string, { tree: string; ref: string; update: string }>();
for (const placement of placements) {
  const { tree, ref, update } = placement;
  if (!ref || !update || placement.conflicted || bases.has(tree)) throw new Error("Missing, conflicted or duplicate placement for " + tree);
  await checkPreviousPublications(tree, folderStateRoot(tree));
  bases.set(tree, { tree, ref, update });
}
if (!bases.size) throw new Error("No placements for this origin");
await writeFile(file, JSON.stringify([...bases.values()]) + "\n", { mode: 0o600, flag: "wx" });
if (folders) await writeFile(folders, JSON.stringify(Object.fromEntries(placements.map(p => [p.tree, p.path]))) + "\n",
  { mode: 0o600, flag: "wx" });
