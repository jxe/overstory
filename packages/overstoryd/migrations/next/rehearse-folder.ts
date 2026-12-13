import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveSnapshot, snapshotDirectory, writeNodePlacement, scanNodePlacement } from "@ovst/fs";
import { writePageFile, decodeCBOR, hashObject, type PageProperty } from "@ovst/protocol";
import { convertRoot } from "./convert-root.ts";

/** Copy a fixture into an isolated placement, scan it with the current client,
 * convert its graph, then independently reconstruct the authored file manifest.
 * Never use the input directory as a working placement. */
export async function rehearseFolder(input: string) {
  const temp = await mkdtemp(join(tmpdir(), "arbor-030-"));
  try {
    const pages = new Map<string, Uint8Array>();
    const expected = new Map<string, string>();
    async function copy(path: string) {
      for (const entry of await readdir(join(input, path), { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await copy(child);
        else {
          if (!entry.isFile()) throw new Error("Unsupported fixture entry " + child);
          const bytes = await readFile(join(input, child));
          expected.set(child, hashObject(bytes));
          if (child.endsWith(".md")) pages.set(child, bytes);
          await mkdir(dirname(join(temp, child)), { recursive: true });
          await writeFile(join(temp, child), bytes);
        }
      }
    }
    await copy("");
    const source = await resolveSnapshot(await snapshotDirectory(temp));
    const { root, objects } = convertRoot(source.root, source.objects, 0);
    const seen = new Set<string>();
    function read(hash: string) {
      const bytes = objects.get(hash);
      if (!bytes || hashObject(bytes) !== hash) throw new Error("Bad destination hash " + hash);
      seen.add(hash);
      return bytes;
    }
    const actual = new Map<string, string>();
    function verify(path: string, bytes: Uint8Array) {
      const hash = hashObject(bytes);
      if (actual.has(path) || expected.get(path) !== hash) throw new Error("Changed or unexpected file " + path);
      actual.set(path, hash);
    }
    type Node = { id?: string; meta: { style?: { file?: string } }; properties?: string; children?: string };
    function walk(path: string, node: Node) {
      if (node.id || node.properties || (path && !node.children)) {
        const properties: PageProperty[] = [];
        let body: Uint8Array = new Uint8Array();
        if (node.properties) {
          const pairs = decodeCBOR(read(node.properties), { tags: [0, 1004] }) as [string, unknown][];
          for (const [key, value] of pairs) {
            if (key) properties.push([key, value as PageProperty[1]]);
            else if (value instanceof Uint8Array) body = value;
            else throw new Error("Invalid body at " + path);
          }
        }
        const name = !path || node.meta.style?.file === "_index" ? join(path, "_index.md") : path + ".md";
        verify(name, writePageFile({ type: "page", id: node.id, properties, body }, pages.get(name)));
      }
      if (!node.children) return;
      const children = decodeCBOR(read(node.children)) as Record<string, Node | { file: string }>;
      for (const [name, entry] of Object.entries(children)) {
        const child = join(path, name);
        if ("file" in entry) verify(child, read(entry.file));
        else walk(child, entry);
      }
    }
    walk("", decodeCBOR(read(root)) as Node);
    for (const path of expected.keys()) if (!actual.has(path)) throw new Error("Missing file " + path);
    if (seen.size !== objects.size) throw new Error("Unreachable destination objects");
    const staging = await mkdtemp(join(tmpdir(), "arbor-030-install-"));
    try {
      const target = join(staging, "placement");
      await writeNodePlacement(target, { root, objects }, undefined, pages);
      const scanned = await scanNodePlacement(target, 0);
      if (scanned.issues.length || scanned.root !== root) throw new Error("Staged placement did not round-trip");
      for (const [path, hash] of actual) {
        if (hashObject(await readFile(join(target, path))) !== hash) throw new Error("Wrong staged bytes at " + path);
      }
    } finally { await rm(staging, { recursive: true, force: true }); }
    return { files: actual.size, sourceObjects: source.objects.size, destinationObjects: seen.size, root };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Supply one fixture directory");
  console.log(await rehearseFolder(resolve(process.argv[2]!)));
}
