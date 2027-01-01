// A directory's logical collection as the tree holds it (spec 06 §2.1): its
// `schema.beetle` entry, its `collection` reference, and the rows that reference
// reaches, named as the folder's logical children.

import {
  collectionSchemaName,
  compareUTF8,
  logicalRowKey,
  type CollectionReference,
  type Hash,
  type JSONValue,
  type LogicalRow,
  type ObjectHash,
  type ProtocolDirectory,
} from "@ovst/protocol";
import type { LogicalModel, LogicalTables } from "@ovst/beetle/tables";
import { sharedCollectionSchemaCache, type CollectionSchemaCache } from "./cache.ts";
import { CollectionSchemaError } from "./diagnostics.ts";
import { encodeCollection, loadCollection, LogicalCollectionError, type LogicalSchema } from "./logical.ts";
import { loadCollectionState, type CollectionState } from "./collection-log.ts";

type Load = (hash: ObjectHash) => Promise<Uint8Array>;

/** Why a collection directory is invalid: its schema, a constraint on its rows, or a malformed object. */
export class ProtocolCollectionError extends Error {
  constructor(
    readonly kind: "schema" | "constraint" | "source",
    message: string,
  ) {
    super(message);
    this.name = "ProtocolCollectionError";
  }
}

/** One row, as a logical child of its folder (the main model) or of its model's node. */
export interface CollectionRowNode {
  model: string;
  /** Its logical name: the `path` field's value, else derived from its key. */
  name: string;
  /** Its canonical key JSON (spec 03 §2). */
  stableKey: string;
  row: LogicalRow;
}

export interface DirectoryCollection {
  schema: LogicalSchema;
  reference: CollectionReference;
  logicalHash: Hash;
  tables: LogicalTables;
  /** The log state the reference's head stands for. */
  state: CollectionState;
  /** The model whose rows are the folder's own children, if any. */
  main: string | null;
  /** Each model's rows in stable-key order, named. */
  rows: Map<string, CollectionRowNode[]>;
}

const RESERVED_PREFIX = "~row-";

function validName(value: string): boolean {
  return value.length > 0 && value === value.normalize("NFC") && value !== "." && value !== ".."
    && !/[\\/\0]/.test(value) && !value.startsWith(RESERVED_PREFIX) && !value.toLowerCase().endsWith(".md");
}

function base64url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * A row's logical name (spec 06 §1.2, §2.2): its `path` field's value, which
 * must be a valid name; else its single string key when that is one; else
 * `~row-` and the base64url of its canonical key JSON.
 */
export function collectionRowName(model: Pick<LogicalModel, "name" | "path">, row: Pick<LogicalRow, "key" | "fields">): string {
  if (model.path) {
    const value = row.fields[model.path] ?? row.key.find(([name]) => name === model.path)?.[1];
    if (typeof value !== "string" || !validName(value)) {
      throw new ProtocolCollectionError("constraint", `${model.name} row ${logicalRowKey(row)}: its ${model.path} is not a valid logical name`);
    }
    return value;
  }
  return keyNames(row)[0]!;
}

/** The names a row's key gives it, the best first: the key itself when it is a valid name, and its encoding. */
function keyNames(row: Pick<LogicalRow, "key">): string[] {
  const only = row.key.length === 1 ? row.key[0]![1] : null;
  return [...(typeof only === "string" && validName(only) ? [only] : []), `${RESERVED_PREFIX}${base64url(logicalRowKey(row))}`];
}

/** A row's values as one record: its key fields, its fields, `created` and `modified`. */
export function collectionRowProperties(row: LogicalRow): Record<string, JSONValue> {
  return { ...Object.fromEntries(row.key), ...row.fields, created: row.created, modified: row.modified };
}

/** The logical names a directory's own entries take: `_index.md` is the body, and `x.md` is `x`. */
function entryNames(directory: ProtocolDirectory): Set<string> {
  return logicalEntryNames(directory.entries.map((entry) => entry.name));
}

function logicalEntryNames(names: Iterable<string>): Set<string> {
  return new Set([...names].flatMap((name) => name === "_index.md" ? [] : [name.endsWith(".md") ? name.slice(0, -3) : name]));
}

/**
 * Name every row of `tables` (plain) beside a folder's entries, to read them: its main model and
 * each model's rows as children. A row whose `as path` value isn't a name, or is taken by an
 * earlier row, goes by its key, so one row's text never hides the others.
 */
export function nameCollectionRows(entries: Iterable<string>, schema: LogicalSchema, tables: LogicalTables): Pick<DirectoryCollection, "main" | "rows"> {
  return nameRows(logicalEntryNames(entries), schema, tables, true);
}

/**
 * Require changed rows (new forms, plain) to name distinct children beside a folder's
 * entries, as {@link checkCollectionNames} does for every row: `named` gives the stable
 * keys of a model's rows with a name, as the collection is with the changes. With
 * `entries`, the folder's entry names are checked against its main model's rows by name
 * too. Throws {@link ProtocolCollectionError}.
 */
export function checkChangedRowNames(
  entries: Iterable<string> | null,
  schema: LogicalSchema,
  rows: ReadonlyArray<{ model: string; row: LogicalRow }>,
  named: (model: string, name: string) => string[],
): void {
  const main = schema.result.models.find((m) => m.main)?.name ?? null;
  const taken = entries ? logicalEntryNames(entries) : null;
  if (taken) {
    for (const model of schema.models) {
      if (model.name !== main && taken.has(model.name)) throw new ProtocolCollectionError("constraint", `The folder has both an entry and a model named ${model.name}`);
    }
    if (main) for (const name of taken) if (named(main, name).length) throw new ProtocolCollectionError("constraint", `Two children of the folder are named ${name}`);
  }
  for (const { model: name, row } of rows) {
    const model = schema.models.find((m) => m.name === name);
    if (!model) continue;
    const childName = collectionRowName(model, row);
    const stableKey = logicalRowKey(row);
    const where = model.name === main ? "the folder" : model.name;
    if (model.name === main && schema.models.some((m) => m.name !== main && m.name === childName)) {
      throw new ProtocolCollectionError("constraint", `Two children of ${where} are named ${childName}`);
    }
    if (named(model.name, childName).some((key) => key !== stableKey)) throw new ProtocolCollectionError("constraint", `Two children of ${where} are named ${childName}`);
  }
}

/** Require rows to name distinct children beside a folder's entries, as a
 * host will on accepting them. Throws {@link ProtocolCollectionError}. */
export function checkCollectionNames(entries: Iterable<string>, schema: LogicalSchema, tables: LogicalTables): void {
  nameRows(logicalEntryNames(entries), schema, tables);
}

function schemaFailure(error: unknown): never {
  if (error instanceof CollectionSchemaError) throw new ProtocolCollectionError("schema", `Invalid schema.beetle: ${error.message}`);
  throw error;
}

/** The compiled schema entry of a collection directory, its `schema.beetle`. */
export async function directoryCollectionSchema(directory: ProtocolDirectory, load: Load, schemas: CollectionSchemaCache = sharedCollectionSchemaCache): Promise<LogicalSchema> {
  const name = collectionSchemaName(directory.entries.map((e) => e.name));
  const entry = directory.entries.find((e) => e.name === name)?.file;
  if (!entry) throw new ProtocolCollectionError("schema", "A collection's schema.beetle must be a file entry");
  try {
    return schemas.compileLogical(await load(entry));
  } catch (error) {
    return schemaFailure(error);
  }
}

/** Name every row, and require the folder's children to have distinct names. */
function nameRows(entries: ReadonlySet<string>, schema: LogicalSchema, tables: LogicalTables, byKey = false): Pick<DirectoryCollection, "main" | "rows"> {
  const main = schema.result.models.find((m) => m.main)?.name ?? null;
  const rows = new Map<string, CollectionRowNode[]>();
  const taken = new Set(entries);
  for (const model of schema.models) {
    if (model.name !== main && taken.has(model.name)) throw new ProtocolCollectionError("constraint", `The folder has both an entry and a model named ${model.name}`);
    if (model.name !== main) taken.add(model.name);
  }
  for (const model of schema.models) {
    const names = model.name === main ? taken : new Set<string>();
    const sorted = tables[model.name] ?? [];
    rows.set(model.name, (byKey ? [...sorted].sort((a, b) => compareUTF8(logicalRowKey(a as LogicalRow), logicalRowKey(b as LogicalRow))) : sorted).map((row) => {
      const given = model.path ? row.fields[model.path] ?? row.key.find(([field]) => field === model.path)?.[1] : undefined;
      const name = byKey
        ? [...(typeof given === "string" && validName(given) ? [given] : []), ...keyNames(row)].find((one) => !names.has(one)) ?? `${RESERVED_PREFIX}${base64url(logicalRowKey(row))}`
        : collectionRowName(model, row);
      if (names.has(name)) throw new ProtocolCollectionError("constraint", `Two children of ${model.name === main ? "the folder" : model.name} are named ${name}`);
      names.add(name);
      return { model: model.name, name, stableKey: logicalRowKey(row), row: row as LogicalRow };
    }));
  }
  return { main, rows };
}

/**
 * Load and validate a directory's collection (spec 06 §2.1 steps 1–4), or
 * null for a plain directory. `load` returns verified object bytes. Throws
 * {@link ProtocolCollectionError}.
 */
export async function loadDirectoryCollection(
  directory: ProtocolDirectory,
  load: Load,
  schemas: CollectionSchemaCache = sharedCollectionSchemaCache,
): Promise<DirectoryCollection | null> {
  if (!directory.collection) return null;
  const schema = await directoryCollectionSchema(directory, load, schemas);
  let loaded;
  try {
    loaded = await loadCollection(schema, directory.collection, load);
  } catch (error) {
    if (error instanceof LogicalCollectionError) throw new ProtocolCollectionError("constraint", error.message);
    if (error instanceof TypeError) throw new ProtocolCollectionError("source", error.message);
    throw error;
  }
  return { schema, ...loaded, ...nameRows(entryNames(directory), schema, loaded.tables) };
}

/**
 * The directory with its collection set to `tables`, and the log entry that
 * holds the change: appended to the directory's own log when it has one of the
 * same schema, else a new log. The directory's entries must already hold its
 * `schema.beetle`. Throws {@link ProtocolCollectionError} for rows the schema
 * rejects.
 */
export async function encodeDirectoryCollection(
  directory: ProtocolDirectory,
  tables: LogicalTables,
  load: Load,
  schemas: CollectionSchemaCache = sharedCollectionSchemaCache,
): Promise<{ directory: ProtocolDirectory; objects: Map<ObjectHash, Uint8Array> }> {
  const schema = await directoryCollectionSchema(directory, load, schemas);
  let encoded;
  try {
    const previous = directory.collection?.modelFingerprint === schema.fingerprint ? await loadCollectionState(schema, directory.collection.log, load) : null;
    encoded = encodeCollection(schema, tables, previous);
  } catch (error) {
    if (error instanceof LogicalCollectionError) throw new ProtocolCollectionError("constraint", error.message);
    if (error instanceof TypeError) throw new ProtocolCollectionError("constraint", error.message);
    throw error;
  }
  nameRows(entryNames(directory), schema, Object.fromEntries(Object.entries(tables).map(([model, rows]) => [model, [...rows].sort((a, b) => compareUTF8(logicalRowKey(a), logicalRowKey(b)))])));
  return { directory: { ...directory, collection: encoded.reference }, objects: encoded.objects as Map<ObjectHash, Uint8Array> };
}

