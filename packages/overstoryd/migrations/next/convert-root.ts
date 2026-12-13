import { schemaSource } from "./schema-source.ts";
import { typedHead } from "./typed-head.ts";
import {
  decodeProtocolDirectory, decodeProtocolPage, encodeNodeProperties, encodeNodeRoot, encodeNodeDirectory, hashObject,
  type ProtocolNode, type ProtocolEntry,
  protocolContentBytes, type ProtocolContentEntry,
} from "@ovst/protocol";

/** Pure rehearsal of a schema-34 head. No writes to the source store.
 * Directory-only nodes have no old timestamps. Use the head's acceptance
 * time for both so two rehearsals of the same head produce identical roots.
 * Stop on collisions rather than dropping a shadowed page during a reset.
 */
export function convertRoot(root: string, source: ReadonlyMap<string, Uint8Array>, acceptedAt: number) {
  if (!Number.isSafeInteger(acceptedAt)) throw new Error("Invalid acceptance time");
  const objects = new Map<string, Uint8Array>();
  function read(hash: string) {
    const bytes = source.get(hash);
    if (!bytes || hashObject(bytes) !== hash) throw new Error("Missing or corrupt source object " + hash);
    return bytes;
  }
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  function times(entry?: ProtocolContentEntry) {
    return { created: entry?.created ?? acceptedAt, modified: entry?.modified ?? acceptedAt };
  }
  function node(path: string, directory?: string, sibling?: ProtocolContentEntry): ProtocolNode {
    const dir = directory ? decodeProtocolDirectory(read(directory)) : undefined;
    let schema: string | undefined;
    const entries: Record<string, ProtocolEntry> = Object.create(null);
    const grouped = new Map<string, { page?: ProtocolContentEntry; directory?: string }>();
    let index: ProtocolContentEntry | undefined;
    for (const e of dir?.entries ?? []) {
      if (e.page !== undefined && e.name === "_index.md") {
        index = e;
        continue;
      }
      if (e.name === "schema.beetle") {
        if (!e.file) throw new Error("Expected a schema file at " + path);
        schema = e.file;
        continue;
      }
      if (e.tree !== undefined) entries[e.name] = { tree: e.tree };
      else if (e.file !== undefined) {
        entries[e.name] = { file: put(read(e.file)), meta: times(e) };
      } else if (e.page !== undefined && e.name.endsWith(".beetle")) {
        entries[e.name] = { file: put(protocolContentBytes("page", read(e.page))), meta: times(e) };
      } else {
        const name = e.page === undefined ? e.name : e.name.replace(/\.md$/, "");
        if (!name || name === "." || name === "..") throw new Error("Invalid node name at " + path);
        const pair = grouped.get(name) ?? {};
        if (e.page !== undefined) {
          if (pair.page) throw new Error("Duplicate page at " + path + name);
          pair.page = e;
        } else pair.directory = e.directory;
        grouped.set(name, pair);
      }
    }
    if (dir?.collection && !schema) throw new Error("Missing schema at " + path);
    if (schema && (grouped.size || Object.keys(entries).length)) {
      throw new Error("Typed node also has ordinary children at " + path);
    }
    if (index && sibling) throw new Error("shadowed-body at " + path);
    for (const [name, pair] of grouped) {
      if (Object.hasOwn(entries, name)) throw new Error("duplicate-node-representation at " + path + name);
      const child = node(path + name + "/", pair.directory, pair.page);
      if (pair.page || child.schema || child.id || child.properties || child.children ||
          (pair.directory && decodeProtocolDirectory(read(pair.directory)).entries.some(e => e.name === "_index.md" && e.page))) {
        entries[name] = child;
      }
    }
    const entry = index ?? sibling;
    const value: ProtocolNode = { meta: times(entry) };
    if (entry?.page) {
      const page = decodeProtocolPage(read(entry.page));
      if (page.id !== undefined) value.id = page.id;
      const properties = encodeNodeProperties(page);
      if (properties) value.properties = put(properties);
      if (index && path !== "/" && (value.id || value.properties)) value.meta.style = { file: "_index" };
    }
    if (schema) {
      const bytes = schemaSource(read(schema), dir?.collection?.modelFingerprint);
      value.schema = put(bytes);
      const head = typedHead(bytes, dir?.collection, read);
      if (head) value.children = put(head);
    } else if (Object.keys(entries).length) value.children = put(encodeNodeDirectory(entries));
    return value;
  }
  return { root: put(encodeNodeRoot(node("/", root))), objects };
}
