import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { hashObject } from "@ovst/protocol";
import { writeAtomic } from "@ovst/protocol/file-ops";
import { compareReset, type SchemaChange } from "./compare.ts";

/** Stopped folders only. Check every selected source before replacing any.
 * A previous interrupted run can leave either verified spelling in place. */
export async function prepareSchemas(changes: SchemaChange[], folders: Map<string, string>, manifest: Record<string, string>) {
  const expected = { ...manifest };
  const writes: Array<() => Promise<void>> = [];
  for (const { tree, path, before, after } of changes) {
    const folder = folders.get(tree);
    if (!folder) continue;
    const root = await realpath(folder);
    const file = join(root, path);
    const key = resolve(folder) + ":" + path;
    if (relative(root, file) !== path || path.startsWith("../") || basename(file) !== "schema.beetle" ||
        (await realpath(file)) !== file || !(await lstat(file)).isFile()) throw new Error("Unsafe schema path " + path);
    if (manifest[key] !== hashObject(before).slice(7)) throw new Error("Manifest differs at " + path);
    expected[key] = hashObject(after).slice(7);
    const check = async () => {
      const hash = hashObject(await readFile(file));
      if (hash === hashObject(after)) return false;
      if (hash !== hashObject(before)) throw new Error("Local schema edit at " + path);
      return true;
    };
    if (await check()) writes.push(async () => {
      if (await check()) await writeAtomic(file, after);
      if (await check()) throw new Error("Failed to install " + path);
    });
  }
  return { expected, count: writes.length, async apply() { for (const write of writes) await write(); } };
}

if (import.meta.main) {
  const [before, after, placements, manifest, output, mode, ...rest] = process.argv.slice(2);
  if (!before || !after || !placements || !manifest || !output || rest.length || (mode && mode !== "--apply"))
    throw new Error("Expected <before> <converted> <folders.json> <authored-before.json> <expected.json> [--apply]");
  const folders = new Map<string, string>(Object.entries(await Bun.file(placements).json()));
  const changes: SchemaChange[] = [];
  await compareReset(before, after, changes);
  const plan = await prepareSchemas(changes, folders, await Bun.file(manifest).json());
  await writeFile(output, JSON.stringify(plan.expected) + "\n", { mode: 0o600, flag: "wx" });
  if (mode) await plan.apply();
  console.log(JSON.stringify({ changedOnHost: changes.length, pending: plan.count, applied: mode ? plan.count : 0 }));
}
