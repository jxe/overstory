import { checkLogicalTables, compileLogicalSchema, plainTables, applyRowChanges, EMPTY_COLLECTION_STATE } from "@ovst/collection-schema";
import {
  decodeCBOR, decodeLogicalRow, encodeCanonicalCBOR, encodeProtocolPage, hashObject,
  isEntryTime, logicalRowKey, compareUTF8, type PageProperty, type RowChange,
} from "@ovst/protocol";

function map(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array ||
      (allowed && Object.keys(value).some(key => !allowed.includes(key)))) throw new Error("Invalid object members");
  return value as Record<string, unknown>;
}

/** Read the reset graph by following its own references. The initial log
 * must describe every surviving child exactly once, with no predecessor. */
export async function verifyRoot(root: string, load: (hash: string) => Promise<Uint8Array>) {
  const reached = new Set<string>();
  async function read(hash: unknown) {
    if (typeof hash !== "string") throw new Error("Invalid reference");
    const bytes = await load(hash);
    if (hashObject(bytes) !== hash) throw new Error("Corrupt destination object " + hash);
    reached.add(hash);
    return bytes;
  }
  async function decode(hash: unknown) {
    const bytes = await read(hash);
    const value = decodeCBOR(bytes, { tags: [0, 1004] });
    if (!Buffer.from(encodeCanonicalCBOR(value)).equals(bytes)) throw new Error("Noncanonical object " + hash);
    return value;
  }
  async function typed(schemaHash: unknown, log: unknown) {
    const schema = compileLogicalSchema(await read(schemaHash));
    let state = EMPTY_COLLECTION_STATE;
    if (log !== undefined) {
      const head = map(await decode(log), ["previous", "changes", "children", "childrenHash"]);
      if (head.previous !== null || !Array.isArray(head.changes) || !head.changes.length) throw new Error("Invalid initial child log");
      const changes: RowChange[] = [];
      for (const raw of head.changes) {
        const change = map(raw, ["table", "key", "child"]);
        const row = decodeLogicalRow(change.child);
        const key = logicalRowKey(row);
        if (typeof change.table !== "string" || !Buffer.from(encodeCanonicalCBOR(change.key)).equals(encodeCanonicalCBOR(row.key))) {
          throw new Error("Child key mismatch");
        }
        const prior = changes.at(-1);
        if (prior && (compareUTF8(prior.model, change.table) || compareUTF8(logicalRowKey(prior), key)) >= 0) {
          throw new Error("Duplicate or unordered child");
        }
        changes.push({ model: change.table, key: row.key, row });
      }
      state = applyRowChanges(schema, state, changes, null).state;
      if (head.children !== state.rows || head.childrenHash !== state.lthash.hash()) throw new Error("Child hash or count mismatch");
    }
    if (checkLogicalTables(schema, plainTables(schema, state)).length) throw new Error("Invalid converted children");
  }
  async function visit(value: unknown, root = false) {
    const entry = map(value);
    if (!root && "tree" in entry) {
      map(entry, ["tree"]);
      if (typeof entry.tree !== "string" || !entry.tree) throw new Error("Invalid mount");
      return;
    }
    const meta = map(entry.meta, ["created", "modified", "style"]);
    if (!isEntryTime(meta.created) || !isEntryTime(meta.modified)) throw new Error("Invalid metadata");
    if (!root && "file" in entry) {
      map(entry, ["file", "meta"]);
      await read(entry.file);
      return;
    }
    map(entry, ["id", "properties", "children", "schema", "meta"]);
    if (meta.style !== undefined && (root || map(meta.style, ["file"]).file !== "_index")) throw new Error("Invalid page style");
    const properties: PageProperty[] = [];
    let body: Uint8Array = new Uint8Array();
    if (entry.properties !== undefined) {
      const pairs = await decode(entry.properties);
      if (!Array.isArray(pairs) || !pairs.length) throw new Error("Invalid properties");
      for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error("Invalid property pair");
        if (pair[0] !== "") properties.push(pair as PageProperty);
        else if (pair === pairs.at(-1) && pair[1] instanceof Uint8Array) body = pair[1];
        else throw new Error("Invalid page body");
      }
    }
    encodeProtocolPage({ type: "page", id: entry.id as string | undefined, properties, body });
    if (entry.schema !== undefined) return typed(entry.schema, entry.children);
    if (entry.children === undefined) return;
    const directory = map(await decode(entry.children));
    if (!Object.keys(directory).length) throw new Error("Empty directory");
    for (const [name, child] of Object.entries(directory)) {
      if (!name || name === "." || name === ".." || name.includes("/")) throw new Error("Invalid child name");
      await visit(child);
    }
  }
  await visit(await decode(root), true);
  return reached;
}
