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

type ProjectionReader = (directory: string, names: string[], schema: Uint8Array,
  basis?: { node: ProtocolNode; load: (hash: string) => Promise<Uint8Array> }) =>
  Promise<{ replaces: readonly string[]; log?: Uint8Array; reuse?: string }>;
type PlacementIssue = { kind: "shadowed-body" | "duplicate-node-representation"; path: string };

/** An initial import or a rescan against a retained graph. The caller must
 * resolve collisions before publishing. Never turn a missing mount into a deletion. */
export async function scanNodePlacement(directory: string, directoryTime: number, project?: ProjectionReader, basis?: NodeState) {
  const objects = new Map(basis?.objects);
  const load = async (hash: string) => {
    const bytes = objects.get(hash);
    if (!bytes || hashObject(bytes) !== hash) throw new Error("Missing or corrupt placement object");
    return bytes;
  };
  async function checkMounts(node: ProtocolNode): Promise<void> {
    if (!node.children || node.schema) return;
    for (const child of Object.values(decodeNodeDirectory(await load(node.children)))) {
      if ("tree" in child) throw new Error("Nested placement requires its own tree binding");
      if (!("file" in child)) await checkMounts(child);
    }
  }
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
  async function visit(dir: string, folder: boolean, sibling?: string, prior?: ProtocolNode): Promise<ProtocolNode | null> {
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
    const before: NodeDirectory = prior?.children && !prior.schema
      ? decodeNodeDirectory(await load(prior.children)) : Object.create(null);
    function finish() {
      if (prior) {
        const samePage = node.id === prior.id && node.properties === prior.properties &&
          node.meta.style?.file === prior.meta.style?.file;
        const style = { ...prior.meta.style };
        if (node.meta.style?.file) style.file = node.meta.style.file;
        else delete style.file;
        node.meta = { created: prior.meta.created,
          modified: samePage && prior.schema === node.schema && (!node.schema || node.children === prior.children)
            ? prior.meta.modified : Math.max(prior.meta.modified, node.meta.modified, directoryTime),
          ...(Object.keys(style).length ? { style } : {}) };
      }
      return node;
    }
    if (files.delete("schema.beetle")) {
      if (!project) throw new Error("Typed placement needs a projection reader");
      const schema = await readFile(join(dir, "schema.beetle"));
      node.schema = store(schema);
      const projection = await project(dir, [...files], schema, prior?.schema === node.schema ? { node: prior, load } : undefined);
      for (const name of projection.replaces) files.delete(name);
      if (files.size || folders.size) throw new Error("Unexpected contents in typed placement " + dir);
      if (projection.log) node.children = store(projection.log);
      else if (projection.reuse) node.children = projection.reuse;
      return finish();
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
      const previous = Object.hasOwn(before, name) ? before[name] : undefined;
      const child = await visit(join(dir, name), folders.has(name), pages.get(name),
        previous && !("file" in previous || "tree" in previous) ? previous : undefined);
      if (child) children[name] = child;
    }
    for (const name of files) {
      const path = join(dir, name);
      if (children[name]) { issues.push({ kind: "duplicate-node-representation", path }); continue; }
      const file = store(await readFile(path));
      const previous = Object.hasOwn(before, name) ? before[name] : undefined;
      const meta = await times(path);
      if (previous && "file" in previous) {
        children[name] = previous.file === file ? previous : { file, meta: { ...previous.meta,
          modified: Math.max(directoryTime, previous.meta.modified, meta.modified) } };
      } else children[name] = { file, meta };
    }
    if (Object.keys(children).length) node.children = store(encodeNodeDirectory(children));
    return file || node.children || dir === directory ? finish() : null;
  }
  const previous = basis ? decodeNodeRoot(await load(basis.root)) : undefined;
  if (previous) await checkMounts(previous);
  const root = store(encodeNodeRoot((await visit(directory, true, undefined, previous))!));
  return { root, objects: await walkNodeObjects(root, load), issues };
}
