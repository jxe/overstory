import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { writeNodePlacement } from "@ovst/fs";
import { canonicalCBORHash, hashObject, type NodeState, type ProtocolNode } from "@ovst/protocol";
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

async function inspect(root: string, path: string, existsOnly = false) {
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
  return existsOnly ? file : hashObject(await readFile(file));
}

/** Install only files changed by the host. Untracked content never belongs
 * to either projection. Preserve displaced originals outside the placement
 * in case an editor still has an old file open. */
export async function installNodeChanges(directory: string, state: string, before: NodeState, after: NodeState,
  projections: CollectionProjections) {
  if (before.root === after.root) return;
  const stage = await mkdtemp(join(state, "install-"));
  type Projection = { node: ProtocolNode; load: (hash: string) => Promise<Uint8Array> };
  const collect = (root: string, found: Map<string, Projection>) =>
    async (folder: string, node: ProtocolNode, load: Projection["load"]) => {
      found.set(relative(root, folder), { node, load });
    };
  try {
    const left = join(stage, "before"), right = join(stage, "after");
    const older = new Map<string, Projection>(), newer = new Map<string, Projection>();
    const oldMounts = await writeNodePlacement(left, before, collect(left, older));
    const newMounts = await writeNodePlacement(right, after, collect(right, newer));
    const mounts = new Set([...oldMounts.keys(), ...newMounts.keys()]);
    const databases: Array<() => Promise<void>> = [];
    for (const path of new Set([...older.keys(), ...newer.keys()])) {
      if ([...mounts].some(m => "/" + path === m || ("/" + path).startsWith(m + "/"))) throw new Error("Nested placement changed at " + path);
      const a = older.get(path), b = newer.get(path);
      if (await inspect(directory, join(path, "_store.sqlite3"), true)) {
        if (!a || !b || a.node.schema !== b.node.schema || await inspect(directory, join(path, "schema.beetle")) !== a.node.schema)
          throw new Error("SQLite installation requires an unchanged local schema");
        if (a.node.children !== b.node.children) databases.push(() => projections.installNodeDatabase(join(directory, path), a, b));
        continue;
      }
      if (a) await projections.writeNode(join(left, path), a.node, a.load);
      if (b) await projections.writeNode(join(right, path), b.node, b.load);
    }
    const prior = await files(left), next = await files(right);
    const changed = [...new Set([...prior.keys(), ...next.keys()])].filter(path => prior.get(path) !== next.get(path));
    const writes: string[] = [];
    // A kill between moving the old file and creating its replacement
    // leaves an identifiable backup. Resume only if those bytes still match.
    const backup = join(state, "displaced-" + canonicalCBORHash([before.root, after.root]).slice(7));
    // The bytes each replaced file holds. A table file may spell the accepted rows in its own way,
    // with fields or lines in another order.
    const replaced = new Map<string, string>();
    /** The hash of the file at `path` under `root`, when it holds what was last accepted there. */
    async function accepted(root: string, path: string): Promise<string | undefined> {
      const hash = await inspect(root, path);
      if (hash === undefined || hash === prior.get(path)) return hash;
      const folder = dirname(path) === "." ? "" : dirname(path), typed = older.get(folder);
      if (!typed?.node.schema || !prior.has(path) || basename(path) === "schema.beetle") return;
      // Read it as a scan would, beside the folder's other tables as accepted.
      const trial = await mkdtemp(join(stage, "rows-"));
      const names = (await readdir(join(left, folder), { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name);
      for (const name of names) await copyFile(name === basename(path) ? join(root, path) : join(left, folder, name), join(trial, name));
      // An edit since `hash` was taken fails the check against it below.
      const read = await projections.readNode(trial, names.filter(name => name !== "schema.beetle"), await typed.load(typed.node.schema), typed)
        .catch(() => null);
      return read && !read.log ? hash : undefined;
    }
    for (const path of changed) {
      if ([...mounts].some(m => "/" + path === m || ("/" + path).startsWith(m + "/"))) throw new Error("Nested placement changed at " + path);
      if (path.endsWith(".jsonl") || path.endsWith("schema.beetle")) {
        const sqlite = join(dirname(path), "_store.sqlite3");
        if (await inspect(directory, sqlite)) throw new Error("SQLite projection requires a database-aware install");
      }
      const held = await inspect(directory, path);
      if (held === next.get(path)) continue;
      // A table without rows reads the same with no file at all.
      const absent = held === undefined && prior.get(path) === hashObject(new Uint8Array()) &&
        older.get(dirname(path) === "." ? "" : dirname(path))?.node.schema;
      if (!absent && (held !== undefined || prior.has(path))) {
        const from = await accepted(held === undefined ? backup : directory, path);
        if (from === undefined) throw new Error("Concurrent local edit at " + path);
        if (held !== undefined) replaced.set(path, from);
      }
      writes.push(path);
    }
    for (const install of databases) await install();
    for (const path of writes) {
      if (await inspect(directory, path) !== replaced.get(path)) throw new Error("File changed during installation: " + path);
      const dest = join(directory, path);
      if (replaced.has(path)) {
        const original = join(backup, path);
        if (await inspect(backup, path) !== undefined) throw new Error("Previous backup retained at " + original);
        await mkdir(dirname(original), { recursive: true });
        await rename(dest, original);
        if (hashObject(await readFile(original)) !== replaced.get(path)) throw new Error("Concurrent edit retained at " + original);
      }
      if (next.has(path)) {
        await mkdir(dirname(dest), { recursive: true });
        // Publish the completed staged inode in one operation. Like the backup
        // rename above this requires a shared volume. A racing create wins.
        await link(join(right, path), dest);
      }
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}
