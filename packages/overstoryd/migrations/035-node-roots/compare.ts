import { Database } from "bun:sqlite";
import { mkdtemp, realpath, readFile, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { materializeTree, writeNodePlacement } from "@ovst/fs";
import { hashObject, type ObjectHash } from "@ovst/protocol";
import { ObjectStore } from "@ovst/object-store";
import { heads } from "./steps/035-node-roots.ts";
import { convertRoot } from "./convert-root.ts";
import { schemaSource } from "./schema-source.ts";
import { verifyRoot } from "./verify-root.ts";

async function manifest(root: string, schemas = new Map<string, string>()) {
  const result = new Map<string, string>();
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else {
        const bytes = await readFile(path);
        result.set(relative(root, path), hashObject(schemas.has(path) ? schemaSource(bytes, schemas.get(path)) : bytes));
      }
    }
  }
  await visit(root);
  return result;
}

export type SchemaChange = { tree: string; path: string; before: Uint8Array; after: Uint8Array };

/** Compare two stopped copies. The old and new filesystem writers read
 * their own graphs independently. Typed rows stay in the graphs, where
 * conversion checks their multiset hash and count against the old log. */
export async function compareReset(before: string, after: string, changes?: SchemaChange[]) {
  function inventory(directory: string) {
    // A freshly restored WAL database can lack sidecars. Let SQLite
    // initialize them on the disposable copy and prohibit SQL writes.
    const db = new Database(join(directory, "overstoryd.sqlite3"), { readwrite: true, create: false });
    try { db.run("PRAGMA query_only = ON"); return heads(db); } finally { db.close(); }
  }
  const old = inventory(before), current = new Map(inventory(after).map(row => [row.id, row]));
  if (current.size !== old.length) throw new Error("Tree count changed");
  const source = new ObjectStore(join(before, "objects"));
  const target = new ObjectStore(join(after, "objects"));
  let files = 0, schemas = 0;
  try {
    source.recover();
    target.recover();
    for (const row of old) {
      const next = current.get(row.id);
      const previous = await source.completeSnapshot(row.ref);
      const expected = convertRoot(row.ref, previous.objects, row.accepted_at);
      if (!next || next.ref !== expected.root) throw new Error("Unexpected root for " + row.id);
      const objects = new Map<string, Uint8Array>();
      await verifyRoot(next.ref, async hash => {
        const bytes = await target.read(hash);
        objects.set(hash, bytes);
        return bytes;
      });
      const work = await realpath(await mkdtemp(join(tmpdir(), "compare-reset-")));
      try {
        const left = join(work, "before"), right = join(work, "after");
        const fingerprints = new Map<string, string>(), mounts = new Map<string, string>();
        await materializeTree(left, row.ref as ObjectHash, hash => source.read(hash),
          async (path, tree) => { mounts.set("/" + relative(left, path), tree); }, [], undefined,
          async (path, directory) => {
            if (directory.collection) fingerprints.set(join(path, "schema.beetle"), directory.collection.modelFingerprint);
            return [];
          });
        const projected = await writeNodePlacement(right, { root: next.ref, objects }, async () => {});
        if (!isDeepStrictEqual(mounts, projected)) throw new Error("Mounts changed for " + row.id);
        const a = await manifest(left, fingerprints), b = await manifest(right);
        if (!isDeepStrictEqual(a, b)) throw new Error("File contents changed for " + row.id);
        if (changes) for (const schema of fingerprints.keys()) {
          const path = relative(left, schema);
          const before = await readFile(schema);
          if (hashObject(before) !== b.get(path)) {
            changes.push({ tree: row.id, path, before, after: await readFile(join(right, path)) });
          }
        }
        files += a.size;
        schemas += fingerprints.size;
      } finally { await rm(work, { recursive: true, force: true }); }
    }
  } finally { source.packs.close(); target.packs.close(); }
  return { trees: old.length, files, schemas };
}

if (import.meta.main) {
  const [before, after] = process.argv.slice(2);
  if (!before || !after) throw new Error("Expected <schema 34 copy> <schema 35 copy>");
  console.log(JSON.stringify(await compareReset(before, after)));
}
