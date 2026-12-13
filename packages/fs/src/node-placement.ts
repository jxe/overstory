import { mkdir, writeFile, utimes, readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { encodeNodeProperties, encodeNodeDirectory, encodeNodeRoot, hashObject, parsePage, type NodeDirectory, decodeNodeRoot, decodeNodeProperties, decodeNodeDirectory, walkNodeObjects,
  writePageFile, type NodeState, type ProtocolNode } from "@ovst/protocol";

type Project = (directory: string, node: ProtocolNode, load: (hash: string) => Promise<Uint8Array>) => Promise<void>;

/** Materialize into a new staging directory only. No existing placement
 * is modified, including when a representation collides on this volume. */
export async function writeNodePlacement(directory: string, state: NodeState, project?: Project, existing?: ReadonlyMap<string, Uint8Array>) {
  const objects = await walkNodeObjects(state.root, async hash => {
    const bytes = state.objects.get(hash);
    if (!bytes) throw new Error("Missing placement object " + hash);
    return bytes;
  });
  const read = async (hash: string) => objects.get(hash)!;
  async function file(path: string, bytes: Uint8Array, modified: number) {
    await writeFile(path, bytes, { flag: "wx" });
    await utimes(path, new Date(modified), new Date(modified));
  }
  async function visit(path: string, node: ProtocolNode, root: boolean) {
    const content = node.id !== undefined || node.properties !== undefined;
    const folder = !!(node.schema || node.children);
    const index = root || (content && node.meta.style?.file === "_index");
    if (folder || index) await mkdir(path);
    if (content || (!folder && !root)) {
      const page = node.properties ? decodeNodeProperties(await read(node.properties), node.id)
        : { type: "page" as const, ...(node.id ? { id: node.id } : {}), properties: [], body: new Uint8Array() };
      const target = index ? join(path, "_index.md") : path + ".md";
      await file(target, writePageFile(page, existing?.get(relative(directory, target))), node.meta.modified);
    }
    if (node.schema) {
      if (!project) throw new Error("Missing collection projection");
      await file(join(path, "schema.beetle"), await read(node.schema), node.meta.modified);
      await project(path, node, read);
    } else if (node.children) {
      for (const [name, child] of Object.entries(decodeNodeDirectory(await read(node.children)))) {
        if ("tree" in child) throw new Error("Nested placement requires its own tree binding");
        const dest = join(path, name);
        if ("file" in child) await file(dest, await read(child.file), child.meta.modified);
        else await visit(dest, child, false);
      }
    }
  }
  await visit(directory, decodeNodeRoot(await read(state.root)), true);
}

type ProjectionReader = (directory: string, names: string[], schema: Uint8Array) =>
  Promise<{ replaces: readonly string[]; log?: Uint8Array }>;
type PlacementIssue = { kind: "shadowed-body" | "duplicate-node-representation"; path: string };

/** Initial import, before a placement has a retained basis. Report collisions
 * to the caller while keeping the selected page readable. */
export async function scanNodePlacement(directory: string, directoryTime: number, project?: ProjectionReader) {
  const objects = new Map<string, Uint8Array>();
  const issues: PlacementIssue[] = [];
  function store(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  async function times(file: string) {
    const modified = Number((await stat(file, { bigint: true })).mtimeNs / 1_000_000n);
    return { created: modified, modified };
  }
  async function visit(dir: string, folder: boolean, sibling?: string): Promise<ProtocolNode | null> {
    const entries = folder ? await readdir(dir, { withFileTypes: true }) : [];
    if (entries.some(e => !e.isFile() && !e.isDirectory())) throw new Error("Unsupported placement entry in " + dir);
    const files = new Set(entries.filter(e => e.isFile()).map(e => e.name));
    const folders = new Set(entries.filter(e => e.isDirectory()).map(e => e.name));
    const indexed = files.delete("_index.md");
    if (indexed && sibling) issues.push({ kind: "shadowed-body", path: dir });
    const file = indexed ? join(dir, "_index.md") : sibling;
    const node: ProtocolNode = { meta: file ? await times(file) : { created: directoryTime, modified: directoryTime } };
    if (file) {
      const page = parsePage(await readFile(file));
      if (!page) throw new Error("Invalid Markdown page " + file);
      if (page.id) node.id = page.id;
      const properties = encodeNodeProperties(page);
      if (properties) node.properties = store(properties);
      if (indexed && dir !== directory && (node.id || properties)) node.meta.style = { file: "_index" };
    }
    if (files.delete("schema.beetle")) {
      if (!project) throw new Error("Typed placement needs a projection reader");
      const schema = await readFile(join(dir, "schema.beetle"));
      const projection = await project(dir, [...files], schema);
      for (const name of projection.replaces) files.delete(name);
      if (files.size || folders.size) throw new Error("Unexpected contents in typed placement " + dir);
      node.schema = store(schema);
      if (projection.log) node.children = store(projection.log);
      return node;
    }
    const children: NodeDirectory = Object.create(null);
    const pages = new Map<string, string>();
    for (const name of files) if (name.endsWith(".md") && name.length > 3) {
      const key = name.slice(0, -3);
      if (key === "." || key === "..") throw new Error("Invalid page name");
      pages.set(key, join(dir, name));
      files.delete(name);
    }
    for (const name of new Set([...folders, ...pages.keys()])) {
      const child = await visit(join(dir, name), folders.has(name), pages.get(name));
      if (child) children[name] = child;
    }
    for (const name of files) {
      const path = join(dir, name);
      if (children[name]) { issues.push({ kind: "duplicate-node-representation", path }); continue; }
      children[name] = { file: store(await readFile(path)), meta: await times(path) };
    }
    if (Object.keys(children).length) node.children = store(encodeNodeDirectory(children));
    return file || node.children || dir === directory ? node : null;
  }
  const root = store(encodeNodeRoot((await visit(directory, true))!));
  return { root, objects, issues };
}
