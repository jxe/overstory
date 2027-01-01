// A collection's logical tables (spec 06 §2): compiling a schema to the
// models whose rows the tree holds, validating rows against them (§2.5), and
// encoding and loading the `collection` reference that holds them (§2.1).

import {
  canonicalCBORHash,
  CBORTag,
  collectionLogicalHash,
  pageTimestamp,
  compareUTF8,
  decodeCollectionReference,
  logicalRowKey,
  revisionOf,
  type CollectionReference,
  type Hash,
  type LogicalRow,
} from "@ovst/protocol";
import { appendRowChanges, changesBetween, EMPTY_COLLECTION_STATE, loadCollectionState, rowChangesTo, stateTables, type CollectionState } from "./collection-log.ts";
import { isPersonValue, logicalModels, modelLayer, type CheckResult, type LogicalField, type LogicalModel, type LogicalTables } from "@ovst/beetle/tables";
import { compileSchema } from "@ovst/beetle";
import { COLLECTION_SCHEMA_LIMITS, CollectionSchemaError, pointer, type ValueDiagnostic } from "./diagnostics.ts";
import { decodeSchemaSource } from "./compile.ts";
import { memberOf } from "./members.ts";

/** A compiled schema's logical side: the models whose rows the tree holds. */
export interface LogicalSchema {
  /** SHA-256 of the exact source bytes. */
  readonly revision: Hash;
  readonly source: string;
  readonly result: CheckResult;
  /** In UTF-8 order of name: the order of the reference's tables. */
  readonly models: readonly LogicalModel[];
  /** The model fingerprint (spec 11 §9): the canonical CBOR hash of the model layer. */
  readonly fingerprint: Hash;
  /** Proportional to the schema's size, so caches weigh entries by it. */
  readonly weight: number;
}

/** A diagnostic on one row of one model. */
export interface LogicalDiagnostic extends ValueDiagnostic {
  model: string;
  /** The row's stable key. */
  row: string;
}

export class LogicalCollectionError extends Error {
  constructor(readonly diagnostics: readonly LogicalDiagnostic[]) {
    const first = diagnostics[0];
    super(first ? `${first.model} ${first.row}${first.path}: ${first.code}: ${first.message}` : "Invalid collection rows");
    this.name = "LogicalCollectionError";
  }
}

/** Compile a collection's `schema.beetle` to its logical models. Throws {@link CollectionSchemaError}. */
export function compileLogicalSchema(input: Uint8Array | string): LogicalSchema {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const source = decodeSchemaSource(bytes);
  const result: CheckResult = compileSchema(source);
  if (result.diagnostics.length > 0) {
    throw new CollectionSchemaError(result.diagnostics.map((d) => ({ code: d.code, message: d.message, location: { line: d.line, column: d.column } })));
  }
  return {
    revision: revisionOf(bytes) as Hash,
    source,
    result,
    models: logicalModels(result),
    fingerprint: canonicalCBORHash(modelLayer(result)),
    weight: 1 + result.models.reduce((n, m) => n + m.fields.length, 0) + Math.ceil(bytes.byteLength / 64),
  };
}

const MAX_DIAGNOSTICS = 32;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

class BudgetExceeded extends Error {
  constructor(readonly limit: "row-steps" | "collection-steps") { super(limit); }
}

type Value = LogicalRow["fields"][string];
const wellFormed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed();
const canonicalText = (v: Value) => JSON.stringify(v);

class Validator {
  readonly diagnostics: LogicalDiagnostic[] = [];
  readonly models: Map<string, LogicalModel>;
  /** Whether a model has a row whose key, as a reference holds it, has this canonical JSON. */
  readonly hasKey: (model: string, reference: string) => boolean;
  readonly enums = new Map<string, Set<string>>();
  rowSteps = 0;
  collectionSteps: number = COLLECTION_SCHEMA_LIMITS["collection-steps"];
  model = "";
  row = "";

  constructor(readonly schema: LogicalSchema, tables: LogicalTables | ((model: string, reference: string) => boolean)) {
    this.models = new Map(schema.models.map((m) => [m.name, m]));
    for (const m of schema.result.models) if (m.rows === "fixed") this.enums.set(m.name, new Set(m.schemaRows.map((r) => r.name)));
    if (typeof tables === "function") {
      this.hasKey = tables;
    } else {
      const keys = new Map<string, Set<string>>();
      for (const model of schema.models) {
        keys.set(model.name, new Set((tables[model.name] ?? []).map((r) => canonicalText(referenceTo(model, r)))));
      }
      this.hasKey = (model, reference) => keys.get(model)?.has(reference) ?? false;
    }
  }

  step() {
    if (++this.rowSteps > COLLECTION_SCHEMA_LIMITS["row-steps"]) throw new BudgetExceeded("row-steps");
    if (--this.collectionSteps < 0) throw new BudgetExceeded("collection-steps");
  }

  report(code: string, path: string, message: string): false {
    if (this.diagnostics.length < MAX_DIAGNOSTICS) {
      this.diagnostics.push({ model: this.model, row: this.row, code: code as ValueDiagnostic["code"], path, message });
    }
    return false;
  }

  /** One value of `field` (one member, for a many-valued field). */
  one(field: LogicalField, value: Value, path: string): boolean {
    this.step();
    if (field.kind === "value") {
      switch (field.type) {
        case "Text":
        case "Markdown":
          if (typeof value !== "string") return this.report("type-mismatch", path, "Expected text");
          return wellFormed(value) || this.report("invalid-text", path, "Text contains an unpaired surrogate");
        case "Int":
          return (typeof value === "number" && Number.isSafeInteger(value)) || this.report("type-mismatch", path, "Expected an integer within ±(2^53 − 1)");
        case "Number":
          return (typeof value === "number" && Number.isFinite(value)) || this.report("type-mismatch", path, "Expected a finite number");
        case "Bool":
          return typeof value === "boolean" || this.report("type-mismatch", path, "Expected a boolean");
        case "Date":
          return (typeof value === "string" && (DATE.test(value) || DATE_TIME.test(value)) && !Number.isNaN(Date.parse(value)))
            || this.report("type-mismatch", path, "Expected YYYY-MM-DD or an RFC 3339 date-time in UTC");
      }
    }
    if (field.type === "Person") {
      return isPersonValue(value) || this.report("type-mismatch", path, "Expected a profile id or contact:<key>");
    }
    const choices = this.enums.get(field.type);
    if (choices) {
      return (typeof value === "string" && choices.has(value))
        || this.report("no-matching-choice", path, `Expected one of ${[...choices].map((v) => JSON.stringify(v)).join(", ")}`);
    }
    const target = this.models.get(field.type)!;
    if (!this.keyValue(target, value, path)) return false;
    return this.hasKey(target.name, canonicalText(value))
      || this.report("unknown-row", path, `No ${target.name} row has the key ${canonicalText(value)}`);
  }

  /** A reference's shape: the key field's value, or the key's pairs. */
  keyValue(target: LogicalModel, value: Value, path: string): boolean {
    if (target.keyFields.length === 1) return this.one(target.keyFields[0]!, value, path);
    if (!Array.isArray(value) || value.length !== target.keyFields.length) {
      return this.report("type-mismatch", path, `Expected the key pairs of a ${target.name} row`);
    }
    return target.keyFields.every((key, i) => {
      const pair = value[i];
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== key.name) return this.report("type-mismatch", pointer(path, i), `Expected the pair for ${key.name}`);
      return this.one(key, pair[1]!, pointer(pointer(path, i), 1));
    });
  }

  /** One member of a connection with fields of its own: `{ key, fields }`. */
  member(field: LogicalField, value: Value, path: string): boolean {
    if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some((k) => k !== "key" && k !== "fields")
      || value.key === undefined || typeof value.fields !== "object" || value.fields === null || Array.isArray(value.fields)) {
      return this.report("type-mismatch", path, "Expected a member as its key and fields");
    }
    const before = this.diagnostics.length;
    this.one(field, value.key, pointer(path, "key"));
    this.fields(field.pair!, value.fields, pointer(path, "fields"));
    return this.diagnostics.length === before;
  }

  /** Values by name for `declared` fields: the required ones there, no others, each valid. */
  fields(declared: readonly LogicalField[], values: Record<string, Value>, path: string): void {
    for (const field of declared) {
      this.step();
      const at = pointer(path, field.name);
      if (Object.hasOwn(values, field.name)) this.field(field, values[field.name]!, at);
      else if (field.arity === "one") this.report("missing-member", at, `Missing required field ${JSON.stringify(field.name)}`);
    }
    const names = new Set(declared.map((f) => f.name));
    for (const name of Object.keys(values)) {
      this.step();
      if (!names.has(name)) this.report("unknown-member", pointer(path, name), `Field ${JSON.stringify(name)} is not declared`);
    }
  }

  field(field: LogicalField, value: Value, path: string): boolean {
    if (field.arity !== "many") return this.one(field, value, path);
    if (!Array.isArray(value)) return this.report("type-mismatch", path, "Expected an array");
    if (value.length === 0) return this.report("type-mismatch", path, "An empty array is absent, not empty");
    let valid = true;
    for (const [i, member] of value.entries()) valid = (field.pair ? this.member(field, member, pointer(path, i)) : this.one(field, member, pointer(path, i))) && valid;
    if (!valid) return false;
    const texts = value.map((member) => canonicalText(memberOf(field, member)));
    if (field.ordered || field.kind === "members") {
      if (new Set(texts).size !== texts.length) return this.report("type-mismatch", path, "A member appears twice");
    }
    if (!field.ordered) {
      for (let i = 1; i < texts.length; i++) {
        if (compareUTF8(texts[i - 1]!, texts[i]!) >= 0) return this.report("type-mismatch", path, "A set is sorted by canonical JSON, each member once");
      }
    }
    return true;
  }

  row_(model: LogicalModel, row: LogicalRow) {
    this.model = model.name;
    this.row = logicalRowKey(row);
    this.rowSteps = 0;
    if (row.key.length !== model.keyFields.length) {
      this.report("type-mismatch", "/key", `Expected the key ${model.key.join(", ")}`);
    } else {
      model.keyFields.forEach((key, i) => {
        const pair = row.key[i]!;
        if (pair[0] !== key.name) this.report("type-mismatch", `/key/${i}/0`, `Expected the key field ${key.name}`);
        else this.one(key, pair[1], `/key/${i}/1`);
      });
    }
    this.fields(model.fields, row.fields, "/fields");
  }
}

/** What a reference to `row` holds: its key field's value, or its key's pairs. */
function referenceTo(model: LogicalModel, row: Pick<LogicalRow, "key">): Value {
  return model.keyFields.length === 1 ? row.key[0]?.[1] ?? null : row.key;
}

/**
 * Validate logical tables against the schema (spec 06 §2.5): every row's
 * key, types and arity, required fields, references to existing rows and
 * enum values, and `unique` fields. Diagnostics follow model, row and field
 * order. Rows are expected in stable-key order with each key once.
 */
export function checkLogicalTables(schema: LogicalSchema, tables: LogicalTables): LogicalDiagnostic[] {
  const v = new Validator(schema, tables);
  const fail = (model: string, message: string) => [{ model, row: "", code: "unknown-member" as const, path: "", message }];
  for (const name of Object.keys(tables)) if (!v.models.has(name)) return fail(name, `The schema has no model ${name} with data rows`);
  try {
    for (const model of schema.models) {
      const rows = (tables[model.name] ?? []) as LogicalRow[];
      const unique = model.fields.filter((f) => f.unique).map((f) => ({ field: f, seen: new Map<string, string>() }));
      for (const row of rows) {
        v.row_(model, row);
        for (const { field, seen } of unique) {
          if (!Object.hasOwn(row.fields, field.name)) continue;
          const text = canonicalText(row.fields[field.name]!);
          const other = seen.get(text);
          if (other !== undefined) v.report("duplicate-value", pointer("/fields", field.name), `The row ${other} has the same ${field.name}`);
          else seen.set(text, v.row);
        }
        if (v.diagnostics.length >= MAX_DIAGNOSTICS) return v.diagnostics;
      }
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    v.diagnostics.push({
      model: v.model,
      row: v.row,
      code: "budget-exceeded",
      path: "",
      limit: error.limit,
      message: error.limit === "row-steps" ? "Validating the row exceeds its step budget" : "Validating the collection exceeds its step budget",
    });
  }
  return v.diagnostics;
}

/** What a check of changed rows asks about the collection as it is with them. */
export interface ChangedRowLookup {
  /** Whether `model` has a row whose key, as a reference holds it, has this canonical JSON. */
  hasKey(model: string, reference: string): boolean;
  /** The stable keys of `model`'s rows whose `field` holds `value`. */
  holding(model: string, field: string, value: LogicalRow["fields"][string]): string[];
  /** The rows that still refer to the row of `model` with this stable key. */
  referrers(model: string, stableKey: string): Array<{ model: string; row: string }>;
}

/** A row an accepted change sets to its new form (plain, dates as text), or removes. */
export interface ChangedRow {
  model: string;
  key: LogicalRow["key"];
  row: LogicalRow | null;
}

/**
 * Validate a collection's changed rows against the schema (spec 06 §2.5) as the collection
 * is with them, asking `lookup` about the rest: each new form's key, types and arity,
 * required fields, references to existing rows and enum values, and `unique` fields; and
 * that no row still refers to a removed one. The same rows give the same diagnostic codes
 * as {@link checkLogicalTables}; the collection's step budget, a bound on checking every
 * row, isn't spent.
 */
export function checkChangedRows(schema: LogicalSchema, changes: readonly ChangedRow[], lookup: ChangedRowLookup): LogicalDiagnostic[] {
  const v = new Validator(schema, (model, reference) => lookup.hasKey(model, reference));
  v.collectionSteps = Number.POSITIVE_INFINITY;
  const fail = (model: string, message: string) => [{ model, row: "", code: "unknown-member" as const, path: "", message }];
  for (const change of changes) if (!v.models.has(change.model)) return fail(change.model, `The schema has no model ${change.model} with data rows`);
  try {
    for (const change of changes) {
      const model = v.models.get(change.model)!;
      if (!change.row) {
        v.model = model.name;
        v.row = logicalRowKey(change);
        for (const referrer of lookup.referrers(model.name, v.row)) {
          v.model = referrer.model;
          v.row = referrer.row;
          v.report("unknown-row", "", `No ${model.name} row has the key ${canonicalText(referenceTo(model, change))}`);
        }
        continue;
      }
      v.row_(model, change.row);
      for (const field of model.fields) {
        if (!field.unique || !Object.hasOwn(change.row.fields, field.name)) continue;
        const other = lookup.holding(model.name, field.name, change.row.fields[field.name]!).find((key) => key !== v.row);
        if (other !== undefined) v.report("duplicate-value", pointer("/fields", field.name), `The row ${other} has the same ${field.name}`);
      }
      if (v.diagnostics.length >= MAX_DIAGNOSTICS) return v.diagnostics;
    }
  } catch (error) {
    if (!(error instanceof BudgetExceeded)) throw error;
    v.diagnostics.push({ model: v.model, row: v.row, code: "budget-exceeded", path: "", limit: error.limit, message: "Validating the row exceeds its step budget" });
  }
  return v.diagnostics;
}

export interface EncodedCollection {
  reference: CollectionReference;
  /** The collection's logical hash: of its fingerprint and rows hash. */
  logicalHash: Hash;
  /** The new log entry, by hash. */
  objects: Map<Hash, Uint8Array>;
  /** The state the new head stands for. */
  state: CollectionState;
}

/** The fields that hold Dates, by name, as themselves or in their members' own fields: the tree tags them (collections §2). */
function dateFields(fields: readonly LogicalField[]): Map<string, LogicalField> {
  return new Map(fields.filter((field) => field.type === "Date" || field.pair?.some((own) => own.type === "Date")).map((field) => [field.name, field]));
}
/** `values` with the Dates among `dates`' fields converted. */
function convertFields(dates: ReadonlyMap<string, LogicalField>, values: Record<string, Value>, convert: (value: unknown) => unknown): Record<string, Value> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => {
    const field = dates.get(name);
    if (!field) return [name, value];
    if (!field.pair) return [name, convert(value)];
    if (!Array.isArray(value)) return [name, value];
    const own = dateFields(field.pair);
    return [name, value.map((member) => {
      const fields = (member as { fields?: unknown } | null)?.fields;
      return typeof fields === "object" && fields !== null ? { ...(member as Record<string, Value>), fields: convertFields(own, fields as Record<string, Value>, convert) } : member;
    })];
  })) as Record<string, Value>;
}

/** A Date value as the tree holds it: tag 1004 around a date, tag 0 around a UTC date-time. */
function tagDate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tagDate);
  if (typeof value !== "string") return value;
  const tagged = pageTimestamp(value) ?? (Number.isNaN(Date.parse(value)) ? null : pageTimestamp(new Date(Date.parse(value)).toISOString()));
  if (!tagged) throw new TypeError(`${JSON.stringify(value)} is not a date`);
  return tagged;
}
function untagDate(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(untagDate);
  return value instanceof CBORTag ? value.value : value;
}
/** Rows with their Date fields tagged, or untagged; rows of a model with none are the same objects. */
function convertDates(model: LogicalModel, rows: readonly LogicalRow[], convert: (value: unknown) => unknown): LogicalRow[] {
  const dates = dateFields([...model.keyFields, ...model.fields]);
  if (!dates.size) return rows as LogicalRow[];
  return rows.map((row) => ({
    ...row,
    key: row.key.map(([name, value]) => [name, dates.has(name) ? convert(value) : value]) as LogicalRow["key"],
    fields: convertFields(dates, row.fields, convert),
  }));
}

/** Plain logical rows (dates as text) as the tree holds them, each model in stable-key order. */
export function treeTables(schema: LogicalSchema, tables: LogicalTables): Record<string, LogicalRow[]> {
  const out: Record<string, LogicalRow[]> = {};
  for (const model of schema.models) {
    const rows = convertDates(model, (tables[model.name] ?? []) as LogicalRow[], tagDate);
    out[model.name] = [...rows].sort((a, b) => compareUTF8(logicalRowKey(a), logicalRowKey(b)));
  }
  return out;
}

/** Rows as the tree holds them as plain logical rows (dates as text). */
export function plainRows(schema: LogicalSchema, model: string, rows: readonly LogicalRow[]): LogicalTables[string] {
  const logical = schema.models.find((m) => m.name === model);
  return (logical ? convertDates(logical, rows, untagDate) : rows) as unknown as LogicalTables[string];
}

/** A state's rows as plain logical tables. */
export function plainTables(schema: LogicalSchema, state: CollectionState): LogicalTables {
  const tables: LogicalTables = {};
  const rows = stateTables(state);
  for (const model of schema.models) tables[model.name] = plainRows(schema, model.name, rows[model.name] ?? []);
  return tables;
}

/**
 * Encode valid tables as the tree holds them: the log entry that turns `previous` (a state
 * of the same schema's log) into `tables`, or a new log's first entry. Rows may come in any
 * order. Throws {@link LogicalCollectionError} for rows the schema rejects.
 */
export function encodeCollection(schema: LogicalSchema, tables: LogicalTables, previous?: CollectionState | null): EncodedCollection {
  const sorted: LogicalTables = {};
  for (const [name, rows] of Object.entries(tables)) sorted[name] = [...rows].sort((a, b) => compareUTF8(logicalRowKey(a), logicalRowKey(b)));
  const diagnostics = checkLogicalTables(schema, sorted);
  if (diagnostics.length > 0) throw new LogicalCollectionError(diagnostics);
  const base = previous ?? EMPTY_COLLECTION_STATE;
  const changes = rowChangesTo(schema, base, treeTables(schema, sorted));
  if (base.head && changes.length === 0) {
    const reference: CollectionReference = { version: 2, modelFingerprint: schema.fingerprint, log: base.head };
    return { reference, logicalHash: collectionLogicalHash(schema.fingerprint, base.lthash.hash()), objects: new Map(), state: base };
  }
  const appended = appendRowChanges(schema, base, changes);
  const reference: CollectionReference = { version: 2, modelFingerprint: schema.fingerprint, log: appended.hash };
  return { reference, logicalHash: collectionLogicalHash(schema.fingerprint, appended.state.lthash.hash()), objects: new Map([[appended.hash, appended.bytes]]), state: appended.state };
}

/**
 * Load and validate a `collection` reference against the folder's schema (collections §1),
 * `schema` being the folder's compiled schema.beetle. `load` returns an object's verified
 * bytes by hash. Throws a `TypeError` for a malformed reference or log, and
 * {@link LogicalCollectionError} for rows the schema rejects.
 */
export async function loadCollection(
  schema: LogicalSchema,
  value: unknown,
  load: (hash: Hash) => Promise<Uint8Array>,
): Promise<{ reference: CollectionReference; logicalHash: Hash; tables: LogicalTables; state: CollectionState }> {
  const reference = decodeCollectionReference(value);
  if (reference.modelFingerprint !== schema.fingerprint) throw new TypeError("collection.modelFingerprint doesn't match the folder's schema.beetle");
  const state = await loadCollectionState(schema, reference.log, load);
  const tables = plainTables(schema, state);
  const diagnostics = checkLogicalTables(schema, tables);
  if (diagnostics.length > 0) throw new LogicalCollectionError(diagnostics);
  return { reference, logicalHash: collectionLogicalHash(schema.fingerprint, state.lthash.hash()), tables, state };
}

/**
 * The logical rows that differ between two `collection` references of the same schema, by
 * model: each changed row's version before (absent if new) and after (absent if deleted).
 * When `after` follows `before` in the log, only the entries between them are read, so a
 * one-row change costs one entry. Both references were accepted, so neither is validated again.
 */
export async function changedCollectionRows(
  schema: LogicalSchema,
  before: unknown,
  after: unknown,
  load: (hash: Hash) => Promise<Uint8Array>,
): Promise<Record<string, { before: LogicalRow[]; after: LogicalRow[] }>> {
  const was = decodeCollectionReference(before), is = decodeCollectionReference(after);
  if (was.modelFingerprint !== schema.fingerprint || is.modelFingerprint !== schema.fingerprint) throw new TypeError("collection.modelFingerprint doesn't match the folder's schema.beetle");
  const { before: start, changes } = await changesBetween(schema, was.log, is.log, load);
  const out: Record<string, { before: LogicalRow[]; after: LogicalRow[] }> = {};
  for (const change of changes) {
    const entry = (out[change.model] ??= { before: [], after: [] });
    const old = start.tables.get(change.model)?.get(logicalRowKey(change));
    if (old) entry.before.push(old);
    if (change.row) entry.after.push(change.row);
  }
  for (const [model, entry] of Object.entries(out)) {
    entry.before = plainRows(schema, model, entry.before) as unknown as LogicalRow[];
    entry.after = plainRows(schema, model, entry.after) as unknown as LogicalRow[];
  }
  return out;
}
