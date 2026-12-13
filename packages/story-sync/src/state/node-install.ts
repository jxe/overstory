import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { writeNodePlacement } from "@ovst/fs";
import { canonicalCBORHash, hashObject, type TreeSnapshot } from "@ovst/protocol";
import type { CollectionProjections } from "./providers/collection-projection.ts";

async function files(root: string, directory = root, result = new Map<string, string>()) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await files(root, path, result);
    else if (entry.isFile()) result.set(relative(root, path), hashObject(await readFile(path)));
    else throw new Error("Unexpected projected file type");
  }
  return result;
}

async function inspect(root: string, path: string) {
  const parts = path.split("/");
  let file = root;
  for (const [index, name] of parts.entries()) {
    file = join(file, name);
    const info = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info) return;
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) throw new Error("Occupied destination " + file);
  }
  return hashObject(await readFile(file));
}

/** Install only files changed by the host. Untracked content never belongs
 * to either projection. Preserve displaced originals outside the placement
 * in case an editor still has an old file open. */
export async function installNodeChanges(directory: string, state: string, before: TreeSnapshot, after: TreeSnapshot,
  projections: CollectionProjections) {
  if (before.root === after.root) return;
  const stage = await mkdtemp(join(state, "install-"));
  const project = projections.writeNode.bind(projections);
  try {
    const left = join(stage, "before"), right = join(stage, "after");
    const oldMounts = await writeNodePlacement(left, before, project);
    const newMounts = await writeNodePlacement(right, after, project);
    const prior = await files(left), next = await files(right);
    const changed = [...new Set([...prior.keys(), ...next.keys()])].filter(path => prior.get(path) !== next.get(path));
    const mounts = new Set([...oldMounts.keys(), ...newMounts.keys()]);
    const writes: string[] = [];
    // A kill between moving the old file and creating its replacement
    // leaves an identifiable backup. Resume only if those bytes still match.
    const backup = join(state, "displaced-" + canonicalCBORHash([before.root, after.root]).slice(7));
    const displaced = new Set<string>();
    for (const path of changed) {
      if ([...mounts].some(m => "/" + path === m || ("/" + path).startsWith(m + "/"))) throw new Error("Nested placement changed at " + path);
      if (path.endsWith(".jsonl") || path.endsWith("schema.beetle")) {
        const sqlite = join(dirname(path), "_store.sqlite3");
        if (await inspect(directory, sqlite)) throw new Error("SQLite projection requires a database-aware install");
      }
      const held = await inspect(directory, path);
      if (held === next.get(path)) continue;
      if (held !== prior.get(path)) {
        if (held !== undefined || await inspect(backup, path) !== prior.get(path)) throw new Error("Concurrent local edit at " + path);
        displaced.add(path);
      }
      writes.push(path);
    }
    for (const path of writes) {
      if (await inspect(directory, path) !== (displaced.has(path) ? undefined : prior.get(path))) throw new Error("File changed during installation: " + path);
      const dest = join(directory, path);
      if (prior.has(path) && !displaced.has(path)) {
        const original = join(backup, path);
        if (await inspect(backup, path) !== undefined) throw new Error("Previous backup retained at " + original);
        await mkdir(dirname(original), { recursive: true });
        await rename(dest, original);
        if (hashObject(await readFile(original)) !== prior.get(path)) throw new Error("Concurrent edit retained at " + original);
      }
      if (next.has(path)) {
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, await readFile(join(right, path)), { flag: "wx" });
      }
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}
