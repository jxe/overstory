// Running a mutation (spec 3.2): its facts, read against the rows as they were, become one
// set of row writes. Every line reads the state from before the mutation, so lines are
// gathered first and applied together; the first public error, in the order lines are
// written, ends the mutation and writes nothing. Two facts that can't both hold are a
// `conflict`.

import type { Line, MutationDecl } from "./ast.ts";
import { Action, BeetleError, equal, Evaluator, identity, truthy, type Value } from "./eval.ts";
import { canonical, derivedID, EnumValue, OverlayStore, Row, Store, StoreRefusal, type RowData } from "./store.ts";
import type { Relationship, RowsByTable } from "./tables/index.ts";

type Env = Map<string, Value>;

/** A fact gathered from a mutation's lines. */
type Fact =
  | { kind: "row"; model: string; fields: Record<string, Value>; row: Row; inserts: boolean }
  | { kind: "not"; model: string; fields: Record<string, Value> }
  | { kind: "gone"; row: Row }
  /** A value a row's list of values has, or hasn't. */
  | { kind: "value"; row: Row; field: string; value: Value; negated: boolean }
  | { kind: "set"; row: Row; field: string; value: Value }
  /** `row.field` has (or hasn't) `member`, with these of the connection's own fields. */
  | { kind: "pair"; row: Row; field: string; member: Row; negated: boolean; fields: Record<string, Value> };

export interface MutationOptions {
  /** The mutation's identity: new rows' ids derive from it, so an exact retry makes the same rows. */
  mutationID: string;
  /**
   * The store a changed collection's writes go to, over its rows as they were: by default
   * writes held in memory over them; on the host, a SQL transaction on the collection's
   * own database (`SQLiteWriteStore`).
   */
  writeTo?: (store: Store) => WriteStore;
  /**
   * By parameter, the text its control showed when the reader began. A field a fact
   * sets to that parameter keeps what others changed since, through `mergeText`.
   */
  was?: Readonly<Record<string, string>>;
  /** Both sides' changes to a text, or null where they change the same lines. */
  mergeText?: (base: string, candidate: string, current: string) => string | null;
}

/** A store a mutation writes to, which says which rows it changed. */
export type WriteStore = Store & { edits(): Array<{ table: string; before: Row | null; after: Row | null }> };

export interface MutationOutcome {
  /** Each bound collection's rows afterwards, by schema path; only collections it changed. Read whole on demand. */
  readonly rows: Record<string, RowsByTable>;
  /** Each changed collection's store before and its writes over it, by schema path: what row operations come from. */
  changed: Record<string, { before: Store; after: WriteStore }>;
  /** The rows it wrote, by table: each one's key. */
  writes: Record<string, unknown[]>;
  /** Of those, the rows it deleted, by table. */
  deleted: Record<string, unknown[]>;
}

/** What a signed-out caller of any mutation is told: the host refuses them, so no mutation has to. */
export const SIGN_IN = "Sign in to do this";

/** What a reader is told whose text changes lines someone else has changed since. */
const CHANGED_SINCE = "Someone else changed the same lines while you were writing";

const ERROR_TEXT: Record<string, string> = {
  unauthorized: SIGN_IN,
  forbidden: "You may not do this",
  missing: "Not found",
  invalid: "The input is not valid",
  conflict: "This conflicts with the current rows",
};

/** Runs the mutation `name` with `input` against the evaluator's rows. Throws {@link BeetleError}. */
export function runMutation(evaluator: Evaluator, name: string, input: unknown, options: MutationOptions): MutationOutcome {
  const entry = evaluator.checker.mutations.get(name);
  if (!entry) throw new BeetleError("missing", `There is no mutation ${name}`);
  if (!evaluator.context.me) throw new BeetleError("unauthorized", SIGN_IN);
  const run = new MutationRun(evaluator, options);
  const given = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  for (const p of entry.decl.params) if (given[p.name] == null) run.absent.add(p.name);
  run.lines(entry.decl.body, evaluator.bind(entry.decl.params, input), 0);
  return run.apply();
}

class MutationRun {
  /** The called mutation's parameters its input left out. */
  readonly absent = new Set<string>();
  readonly facts: Fact[] = [];
  /** Counts new rows, shared with called mutations, so each gets its own id. */
  counter = { inserted: 0 };

  constructor(readonly ev: Evaluator, readonly options: MutationOptions) {}

  lines(lines: Line[], env: Env, depth: number): void {
    if (depth > 32) throw new BeetleError("invalid", "Mutations call each other too deeply");
    for (const line of lines) {
      switch (line.kind) {
        case "comment": break;
        case "if":
          if (truthy(this.ev.expr(line.condition, env))) this.lines(line.body, new Map(env), depth);
          break;
        case "for":
          for (const e of this.ev.matches(line.bindings, line.where, [], undefined, env)) this.lines(line.body, e, depth);
          break;
        case "error":
          throw new BeetleError(line.code, line.message ?? ERROR_TEXT[line.code]!);
        case "set": {
          const row = this.holder(this.ev.expr(line.target.object, env), line.target.name);
          if (row === null) break;
          if (!(row instanceof Row)) throw new BeetleError("invalid", `${line.target.name} is set on something that isn't a row`);
          const value = this.ev.expr(line.value, env);
          const given = depth === 0 && line.value.kind === "name" ? line.value.name : null;
          this.facts.push({ kind: "set", row, field: line.target.name, value: given === null ? value : this.withOthersChanges(row, line.target.name, given, value) });
          break;
        }
        case "gone": {
          const row = this.ev.expr(line.row, env);
          if (row instanceof Row) this.facts.push({ kind: "gone", row });
          break;
        }
        case "pair": {
          const field = line.target.name;
          const row = this.holder(this.ev.expr(line.target.object, env), field);
          const negated = line.negated || (line.when !== undefined && !truthy(this.ev.expr(line.when, env)));
          if (row === null) break;
          if (row instanceof Row && this.store(row.model).schema.place(row.model, field).kind === "column") {
            this.facts.push({ kind: "value", row, field, value: line.args[0] ? this.ev.expr(line.args[0].value, env) : null, negated });
            break;
          }
          const found = row instanceof Row ? this.ev.connection(row, field) : null;
          if (!(row instanceof Row) || !found?.relationship.through) throw new BeetleError("invalid", `${field} isn't a connection with members to name`);
          const value = line.args[0] ? this.ev.expr(line.args[0].value, env) : null;
          const model = found.store.schema.modelOfTable(found.relationship.target);
          const member = value instanceof Row ? value : value === null ? null : this.ev.resolveRow(model, value);
          if (!member) {
            if (negated) break;
            throw new BeetleError(value === null ? "invalid" : "missing", `${row.model}.${field} needs a member`);
          }
          this.facts.push({
            kind: "pair", row, field, member, negated,
            fields: negated ? {} : Object.fromEntries(line.args.slice(1).map((a) => [a.name ?? "", this.ev.expr(a.value, env)])),
          });
          break;
        }
        case "fact": {
          const call = line.call;
          const args: Record<string, Value> = {};
          const mutation = this.ev.checker.mutations.get(call.callee);
          if (mutation && !this.ev.checker.models.has(call.callee)) {
            call.args.forEach((a, i) => { args[a.name ?? mutation.decl.params[i]?.name ?? String(i)] = this.ev.expr(a.value, env); });
            // A called mutation's names are its own file's.
            const run = mutation.from === this.ev.checker.source.path ? this : this.called(mutation.from);
            run.lines(mutation.decl.body, run.params(mutation.decl, args), depth + 1);
            break;
          }
          for (const a of call.args) args[a.name ?? ""] = this.ev.expr(a.value, env);
          if (line.negated) {
            this.facts.push({ kind: "not", model: call.callee, fields: args });
            break;
          }
          if (line.when && !truthy(this.ev.expr(line.when, env))) {
            const key = this.ev.checker.models.get(call.callee)?.key ?? [];
            this.facts.push({ kind: "not", model: call.callee, fields: Object.fromEntries(Object.entries(args).filter(([f]) => key.includes(f))) });
            break;
          }
          const fact = this.rowFact(call.callee, args, line.fresh);
          this.facts.push(fact);
          if (line.name) env.set(line.name, fact.row);
          break;
        }
      }
    }
  }

  /** A run of another file's mutation, gathering into this run's facts and ids. */
  private called(path: string): MutationRun {
    const run = new MutationRun(this.ev.fileOf(path), this.options);
    (run as { facts: Fact[] }).facts = this.facts;
    run.counter = this.counter;
    return run;
  }

  /** A called mutation's parameters from its arguments: rows stay rows, keys become rows. */
  private params(decl: MutationDecl, args: Record<string, Value>): Env {
    const env: Env = new Map();
    for (const p of decl.params) {
      const v = args[p.name] ?? null;
      const type = p.type?.name;
      const model = type ? this.ev.checker.models.get(type) : undefined;
      env.set(p.name, model && model.kind !== "enum" && v !== null && !(v instanceof Row) && !Array.isArray(v) ? this.ev.resolveRow(type!, v) : v);
    }
    return env;
  }

  /** The row that holds `field`: for one a schema gives `Person`, the person's row of them, new when they have none. */
  private holder(row: Value, field: string): Value {
    if (!(row instanceof Row) || row.model !== "Person") return row;
    for (const store of this.ev.stores.values()) if (store.schema.ownOfPerson(field)) return this.ownRow(store, row);
    return row;
  }

  private ownRow(store: Store, person: Row): Row {
    const table = store.schema.people!;
    const id = person.data.id as string;
    return store.ownRow(id) ?? new Row(table.stores, table.name, table.primaryKey, { id });
  }

  private store(model: string): Store {
    const store = this.ev.storeOf(model);
    if (!store || !store.schema.tableOf(model)) throw new BeetleError("invalid", `${model} is not a table of a bound collection`);
    return store;
  }

  /** `Table(field: value, …)`: the row its key names, or a new one when the key is left to the mutation. */
  private rowFact(model: string, fields: Record<string, Value>, fresh = false): Extract<Fact, { kind: "row" }> {
    const store = this.store(model);
    const table = store.schema.tableOf(model)!;
    const key = store.schema.keyOf(table);
    const data: RowData = {};
    for (const [field, value] of Object.entries(fields)) Object.assign(data, this.columns(store, model, field, value) ?? {});
    const missing = key.filter((k) => data[k] === undefined || data[k] === null);
    let inserts = false;
    if (missing.length) {
      if (missing.length !== 1 || missing[0] !== "id") throw new BeetleError("invalid", `${model} needs ${missing.join(", ")} to name a row`);
      data.id = derivedID(`${this.options.mutationID}\0${++this.counter.inserted}`);
      inserts = true;
    }
    const existing = store.match(table, key, key.map((k) => data[k]))[0];
    if (existing && fresh) throw new BeetleError("conflict", `There is already a ${model} with this key`);
    const row = existing ? new Row(existing.model, existing.table, existing.key, { ...existing.data, ...data }) : new Row(model, table, key, data);
    return { kind: "row", model, fields, row, inserts };
  }

  /** `value` for a text field, with what others changed there since the reader began. */
  private withOthersChanges(row: Row, field: string, parameter: string, value: Value): Value {
    const { was, mergeText } = this.options;
    if (!was || !mergeText || !Object.hasOwn(was, parameter) || (value !== null && typeof value !== "string")) return value;
    const before = was[parameter]!, now = this.ev.field(row, field) ?? "";
    if (typeof now !== "string" || now === before) return value;
    const merged = mergeText(before, value ?? "", now);
    if (merged === null) throw new BeetleError("conflict", CHANGED_SINCE);
    return merged || null;
  }

  /** The stored columns a field's value goes in, or undefined for a to-many connection, written after. */
  columns(store: Store, model: string, field: string, value: Value): RowData | undefined {
    const place = store.schema.place(model, field);
    switch (place.kind) {
      case "column": return { [place.column]: cell(value) };
      case "reference": return { [place.columns[0]!]: value instanceof Row ? (value.keyValue as string) : value instanceof EnumValue ? value.name : cell(value) };
      case "relationship": {
        const r = place.relationship;
        // Only a reference this row stores; the other side of a 1:1 is written through its rows.
        const stored = store.schema.byModel.get(model)?.fields.some((f) => f.name === field);
        if (r.cardinality === "many" || !r.direct || !stored) return undefined;
        const out: RowData = {};
        for (const p of r.direct) {
          if (value === null) out[p.source] = null;
          else if (value instanceof Row) out[p.source] = value.data[p.target] ?? null;
          else if (r.direct.length === 1) out[p.source] = cell(value);
          else out[p.source] = (cell(value) as Record<string, unknown> | null)?.[p.target] ?? null;
        }
        return out;
      }
      case "none": throw new BeetleError("invalid", `${model} has no field ${field}`);
    }
  }

  /** Applies the gathered facts to a copy of the rows. */
  apply(): MutationOutcome {
    const after = new Map<Store, WriteStore>();
    const writeTo = this.options.writeTo ?? ((s: Store) => new OverlayStore(s));
    const copy = (s: Store) => {
      let c = after.get(s);
      if (!c) after.set(s, (c = writeTo(s)));
      return c;
    };
    const writes: Record<string, unknown[]> = {};
    const removed: Record<string, unknown[]> = {};
    const wrote = (table: string, key: unknown, deleted = false) => {
      for (const into of deleted ? [writes, removed] : [writes]) {
        const list = (into[table] ??= []);
        if (!list.some((k) => canonical(k) === canonical(key))) list.push(key);
      }
    };
    // Per row: the columns facts give it, and the to-many connections they write.
    type Pending = { store: Store; row: Row; exists: boolean; columns: RowData; links: Map<string, Value>; fields: Set<string> };
    const pending = new Map<string, Pending>();
    const conflict = (message: string) => new BeetleError("conflict", message);
    const pendingOf = (store: Store, row: Row, exists: boolean): Pending => {
      const id = `${row.table}\0${row.keyText}`;
      let p = pending.get(id);
      if (!p) pending.set(id, (p = { store, row, exists, columns: {}, links: new Map(), fields: new Set() }));
      return p;
    };
    const standing = (store: Store, row: Row) => store.match(row.table, row.key, row.key.map((k) => row.data[k]))[0] !== undefined;
    /** People whom a connection to a schema's own fields of `Person` names need a row there. */
    const ensure = (store: Store, table: string, value: Value) => {
      if (table !== store.schema.people?.name) return;
      for (const v of Array.isArray(value) ? value : [value]) {
        const person = v instanceof Row ? v : v === null ? null : this.ev.resolveRow(store.schema.people.stores, v);
        if (!person) continue;
        const row = this.ownRow(store, person);
        pendingOf(store, row, standing(store, row));
      }
    };
    const give = (p: Pending, field: string, value: Value) => {
      const columns = this.columns(p.store, p.row.model, field, value);
      const place = p.store.schema.place(p.row.model, field);
      if (place.kind === "relationship") ensure(p.store, place.relationship.target, value);
      if (columns) {
        for (const [c, v] of Object.entries(columns)) {
          if (c in p.columns && canonical(p.columns[c]) !== canonical(v)) throw conflict(`Two facts give ${p.row.model}.${field} different values`);
          p.columns[c] = v;
        }
      } else {
        if (p.links.has(field) && identity(p.links.get(field)!) !== identity(value)) throw conflict(`Two facts give ${p.row.model}.${field} different values`);
        p.links.set(field, value);
      }
      p.fields.add(field);
    };
    const deleted = new Map<string, { store: Store; row: Row }>();
    const pairs: { store: Store; relationship: Relationship; fact: Extract<Fact, { kind: "pair" }>; columns: RowData }[] = [];
    // Lists of values, each with the values lines add to it and take from it.
    const lists = new Map<string, { row: Row; field: string; values: Value[]; said: Map<string, boolean> }>();
    for (const fact of this.facts) {
      if (fact.kind === "value") {
        const id = `${fact.row.table}\0${fact.row.keyText}\0${fact.field}`;
        let list = lists.get(id);
        if (!list) lists.set(id, (list = { row: fact.row, field: fact.field, values: this.ev.members(this.ev.field(fact.row, fact.field)), said: new Map() }));
        const key = identity(fact.value);
        if (list.said.has(key) && list.said.get(key) !== fact.negated) throw conflict(`Two facts disagree about a value of ${fact.row.model}.${fact.field}`);
        list.said.set(key, fact.negated);
        if (fact.negated) list.values = list.values.filter((v) => !equal(v, fact.value));
        else if (!list.values.some((v) => equal(v, fact.value))) list.values = [...list.values, fact.value];
        continue;
      }
      if (fact.kind === "gone") {
        deleted.set(`${fact.row.table}\0${fact.row.keyText}`, { store: this.store(fact.row.model), row: fact.row });
        continue;
      }
      if (fact.kind === "pair") {
        const { store, relationship } = this.ev.connection(fact.row, fact.field)!;
        const model = store.schema.modelOfTable(relationship.through!.relation);
        if (!fact.negated) {
          ensure(store, relationship.source, fact.row);
          ensure(store, relationship.target, fact.member);
        }
        pairs.push({ store, relationship, fact, columns: Object.assign({}, ...Object.entries(fact.fields).map(([f, v]) => this.columns(store, model, f, v))) as RowData });
        continue;
      }
      if (fact.kind === "row") {
        const store = this.store(fact.model);
        const exists = standing(store, fact.row);
        const p = pendingOf(store, fact.row, exists);
        for (const [field, value] of Object.entries(fact.fields)) give(p, field, value);
      } else if (fact.kind === "set") {
        if (fact.row.model === "Person") throw new BeetleError("invalid", "A person's own fields aren't written by mutations");
        if (["id", "created", "modified"].includes(fact.field)) throw new BeetleError("invalid", `A mutation can't write ${fact.field}`);
        const store = this.store(fact.row.model);
        const exists = standing(store, fact.row);
        give(pendingOf(store, fact.row, exists), fact.field, fact.value);
      } else {
        const store = this.store(fact.model);
        for (const row of this.candidates(store, fact.model, fact.fields)) {
          if (Object.entries(fact.fields).every(([f, v]) => equal(this.ev.field(row, f), v))) deleted.set(`${row.table}\0${row.keyText}`, { store, row });
        }
      }
    }
    for (const l of lists.values()) give(pendingOf(this.store(l.row.model), l.row, l.row.table !== this.store(l.row.model).schema.people?.name || standing(this.store(l.row.model), l.row)), l.field, l.values);
    for (const id of deleted.keys()) if (pending.has(id)) throw conflict("A row must both exist and not exist");
    try {
      for (const { store, row } of deleted.values()) {
        const c = copy(store);
        c.delete(c.match(row.table, row.key, row.key.map((k) => row.data[k])));
        wrote(row.table, row.keyValue, true);
      }
      for (const p of pending.values()) {
        const c = copy(p.store);
        const table = p.row.table;
        const keyValues = p.row.key.map((k) => p.row.data[k]);
        const existing = c.match(table, p.row.key, keyValues)[0];
        if (existing) {
          const changed = Object.fromEntries(Object.entries(p.columns).filter(([col, v]) => canonical(existing.data[col] ?? null) !== canonical(v ?? null)));
          if (Object.keys(changed).length) {
            c.update(existing, changed);
            wrote(table, existing.keyValue);
          }
        } else if (p.exists) {
          continue; // deleted by a cascade: nothing to write to
        } else {
          const data: RowData = { ...Object.fromEntries(p.row.key.map((k) => [k, p.row.data[k]])), ...this.defaults(p.row.model, p.fields, c), ...p.columns };
          this.appendPositions(c, table, data);
          const row = this.insert(c, table, data);
          wrote(table, row.keyValue);
        }
      }
      for (const p of pairs) this.pair(copy(p.store), p.relationship, p.fact, p.columns, wrote);
      const links: { store: Store; row: Row; field: string; value: Value }[] = [];
      for (const p of pending.values()) {
        const c = copy(p.store);
        const row = c.match(p.row.table, p.row.key, p.row.key.map((k) => p.row.data[k]))[0];
        if (!row) continue;
        for (const [field, value] of p.links) {
          this.link(c, row, field, value, wrote);
          links.push({ store: c, row, field, value });
        }
      }
      // Facts about one connection, from either end, all hold together or the mutation is a conflict.
      for (const p of pairs) {
        const found = this.joinRow(copy(p.store), p.relationship, p.fact.row, p.fact.member);
        if (!found === p.fact.negated && Object.entries(p.columns).every(([c, v]) => canonical(found?.data[c] ?? null) === canonical(v ?? null))) continue;
        throw conflict(`Two facts disagree about a member of ${p.fact.row.model}.${p.fact.field}`);
      }
      for (const p of pending.values()) {
        if (this.ev.checker.models.get(p.row.model)?.kind !== "connection") continue;
        const now = copy(p.store).match(p.row.table, p.row.key, p.row.key.map((k) => p.row.data[k]))[0];
        if (!now || Object.entries(p.columns).some(([c, v]) => canonical(now.data[c] ?? null) !== canonical(v ?? null))) throw conflict(`Two facts disagree about a member of ${p.row.model}`);
      }
      if (pairs.length || links.length > 1) {
        for (const l of links) {
          const relationship = l.store.schema.relationship(l.row.table, l.field);
          if (!relationship?.through) continue;
          const held = new Set(l.store.pairs(l.row, relationship).map((x) => x.row.keyText));
          const given = this.targets(l.store, relationship, l.value);
          if (new Set(given.map((t) => t.keyText)).size !== held.size || given.some((t) => !held.has(t.keyText))) throw conflict(`Two facts disagree about the members of ${l.row.model}.${l.field}`);
        }
      }
    } catch (error) {
      if (error instanceof StoreRefusal) throw new BeetleError(error.code, error.message);
      throw error;
    }
    const changed: MutationOutcome["changed"] = {};
    for (const [path, store] of this.ev.stores) {
      const c = after.get(store);
      if (c) changed[path] = { before: store, after: c };
    }
    return {
      get rows() { return Object.fromEntries(Object.entries(changed).map(([path, c]) => [path, c.after.data()])); },
      changed,
      writes,
      deleted: removed,
    };
  }

  /** The rows a `not` fact may name: those its stored-column fields match, or every row when a field isn't one. */
  private candidates(store: Store, model: string, fields: Record<string, Value>): readonly Row[] {
    const table = store.schema.tableOf(model)!;
    const columns: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const place = store.schema.place(model, field);
      if (place.kind !== "column" && place.kind !== "reference") return store.rows(model);
      const cells = this.columns(store, model, field, value);
      if (!cells) return store.rows(model);
      for (const [c, v] of Object.entries(cells)) { columns.push(c); values.push(v); }
    }
    return columns.length ? store.match(table, columns, values) : store.rows(model);
  }

  /** Check the completed row before either store writes it. The store supplies times and empty arrays. */
  private insert(store: Store, table: string, data: RowData): Row {
    const layout = store.schema.byName.get(table)!;
    const missing = new Set<string>();
    for (const column of layout.columns) {
      if (column.nullable || column.array || column.type === "timestamp" || data[column.name] != null) continue;
      missing.add(layout.fields.find(field => field.columns.includes(column.name))?.name ?? column.name);
    }
    if (missing.size) {
      // A form shows it at the control that could have given the value.
      const asked = [...missing].filter((name) => this.absent.has(name));
      throw new BeetleError("invalid", `${layout.stores} requires ${[...missing].join(", ")}`,
        asked.length ? Object.fromEntries(asked.map((name) => [name, "Required"])) : undefined);
    }
    return store.insert(table, data);
  }

  /** The fields a new row isn't given, from their defaults. */
  private defaults(model: string, given: Set<string>, store: Store): RowData {
    const info = this.ev.checker.models.get(model);
    const schema = info?.schema ?? [...this.ev.stores].find(([, s]) => s.schema.people?.stores === model)?.[0];
    const defaults = schema ? this.ev.checker.schemas.get(schema)?.defaults[model] ?? {} : {};
    const out: RowData = {};
    for (const [field, expr] of Object.entries(defaults)) {
      if (given.has(field)) continue;
      Object.assign(out, this.columns(store, model, field, this.ev.expr(expr, new Map())) ?? {});
    }
    return out;
  }

  /** A new row on an `ordered` end goes last: its position column is one past the holder's last. */
  private appendPositions(store: Store, table: string, data: RowData): void {
    const t = store.schema.byName.get(table);
    for (const column of t?.columns ?? []) {
      if (column.type !== "position" || data[column.name] !== undefined && data[column.name] !== null) continue;
      const end = t?.ends?.find((e) => e.position === column.name);
      if (end) {
        const joined = store.match(table, end.columns, end.columns.map((c) => data[c]));
        data[column.name] = joined.reduce((max, j) => Math.max(max, Number(j.data[column.name] ?? -1)), -1) + 1;
        continue;
      }
      const r = store.schema.relationships.find((x) => x.target === table && x.direct && `${x.name}_position` === column.name);
      if (!r?.direct) { data[column.name] = 0; continue; }
      const siblings = store.match(table, r.direct.map((p) => p.target), r.direct.map((p) => data[p.target]));
      data[column.name] = siblings.reduce((max, s) => Math.max(max, Number(s.data[column.name] ?? -1)), -1) + 1;
    }
  }

  /** The rows a to-many field is given, from rows or their keys. */
  private targets(store: Store, r: Relationship, value: Value): Row[] {
    const model = store.schema.modelOfTable(r.target);
    return (Array.isArray(value) ? value : value === null ? [] : [value])
      .map((v) => (v instanceof Row ? v : this.ev.resolveRow(model, v)))
      .filter((v): v is Row => v !== null);
  }

  /** The join row's key columns for `row` and `member` of an n:m connection. */
  private joinKey(r: Relationship, row: Row, member: Row): RowData {
    const through = r.through!;
    return {
      ...Object.fromEntries(through.source.map((p) => [p.through, row.data[p.source] ?? null])),
      ...Object.fromEntries(through.target.map((p) => [p.through, member.data[p.target] ?? null])),
    };
  }

  private joinRow(store: Store, r: Relationship, row: Row, member: Row): Row | undefined {
    const key = this.joinKey(r, row, member);
    return store.match(r.through!.relation, Object.keys(key), Object.values(key))[0];
  }

  /** Connects a new member, last in an ordered connection, its own fields at their defaults where not given. */
  private connect(store: Store, r: Relationship, row: Row, member: Row, columns: RowData): Row {
    const table = r.through!.relation;
    const model = store.schema.modelOfTable(table);
    const data: RowData = { ...this.defaults(model, new Set(), store), ...this.joinKey(r, row, member), ...columns };
    this.appendPositions(store, table, data);
    return this.insert(store, table, data);
  }

  /** `row.field(member, …)`: the member's own fields updated, or a missing member added; `not`, removed. */
  private pair(store: Store, r: Relationship, fact: Extract<Fact, { kind: "pair" }>, columns: RowData, wrote: (table: string, key: unknown, deleted?: boolean) => void): void {
    const table = r.through!.relation;
    const existing = this.joinRow(store, r, fact.row, fact.member);
    if (fact.negated) {
      if (!existing) return;
      store.delete([existing]);
      wrote(table, existing.keyValue, true);
      return;
    }
    if (!existing) {
      // Its row may have been deleted by another fact; then there is nothing to connect.
      if (fact.row.model !== "Person" && !store.match(fact.row.table, fact.row.key, fact.row.key.map((k) => fact.row.data[k])).length) throw new BeetleError("conflict", "A row must both exist and not exist");
      wrote(table, this.connect(store, r, fact.row, fact.member, columns).keyValue);
      return;
    }
    const changed = Object.fromEntries(Object.entries(columns).filter(([c, v]) => canonical(existing.data[c] ?? null) !== canonical(v ?? null)));
    for (const [c, v] of Object.entries(changed)) {
      if (v === null && !store.schema.byName.get(table)!.columns.find((x) => x.name === c)?.nullable) throw new BeetleError("invalid", `${fact.row.model}.${fact.field} requires ${c}`);
    }
    if (!Object.keys(changed).length) return;
    store.update(existing, changed);
    wrote(table, existing.keyValue);
  }

  /** A to-many connection written as a whole: the far-end rows it reaches, in order for an `ordered` end (§4.1). */
  private link(store: Store, row: Row, field: string, value: Value, wrote: (table: string, key: unknown, deleted?: boolean) => void): void {
    const place = store.schema.place(row.model, field);
    if (place.kind !== "relationship") throw new BeetleError("invalid", `${row.model}.${field} can't be written`);
    const r = place.relationship;
    const values = (Array.isArray(value) ? value : value === null ? [] : [value]);
    const position = store.schema.positionOf(r);
    if (r.through) {
      const through = r.through;
      const desired = this.targets(store, r, value);
      const existing = [...store.match(through.relation, through.source.map((p) => p.through), through.source.map((p) => row.data[p.source] ?? null))];
      const targetKey = (join: Row) => canonical(through.target.map((p) => join.data[p.through] ?? null));
      const wantKey = (t: Row) => canonical(through.target.map((p) => t.data[p.target] ?? null));
      const want = new Map(desired.map((t) => [wantKey(t), t]));
      const gone = existing.filter((j) => !want.has(targetKey(j)));
      if (gone.length) {
        store.delete(gone);
        for (const g of gone) wrote(through.relation, g.keyValue, true);
      }
      const have = new Set(existing.filter((j) => want.has(targetKey(j))).map(targetKey));
      desired.forEach((t, i) => {
        const k = wantKey(t);
        if (!have.has(k)) {
          const inserted = this.connect(store, r, row, t, position ? { [position.column]: i } : {});
          wrote(through.relation, inserted.keyValue);
          have.add(k);
        } else if (position) {
          const join = this.joinRow(store, r, row, t);
          if (join && Number(join.data[position.column]) !== i) {
            store.update(join, { [position.column]: i });
            wrote(through.relation, join.keyValue);
          }
        }
      });
      return;
    }
    const direct = r.direct!;
    const far = store.schema.farEnd(r.target, direct.length ? this.endAs(store, r) : "");
    if (r.cardinality !== "many" || !far) throw new BeetleError("invalid", `${row.model}.${field} is written through its rows, not as a field`);
    // A connection table keyed by its two ends: the value is the far-end rows.
    const connModel = store.schema.modelOfTable(r.target);
    const farPlace = store.schema.place(connModel, far);
    const farModel = farPlace.kind === "relationship" ? store.schema.modelOfTable(farPlace.relationship.target) : farPlace.kind === "reference" ? farPlace.target : connModel;
    const desired = values.map((v) => (v instanceof Row && v.model === connModel ? this.ev.field(v, far) : v))
      .map((v) => (v instanceof Row ? v : v === null ? null : this.ev.resolveRow(farModel, v)))
      .filter((v): v is Row => v !== null);
    const holder = Object.fromEntries(direct.map((p) => [p.target, row.data[p.source] ?? null]));
    const existing = [...store.match(r.target, Object.keys(holder), Object.values(holder))];
    const farColumns = (target: Row) => this.columns(store, connModel, far, target) ?? {};
    const farKey = (conn: Row) => canonical(Object.keys(farColumns(desired[0] ?? conn)).map((c) => conn.data[c] ?? null));
    const wantKey = (t: Row) => canonical(Object.values(farColumns(t)));
    const want = new Set(desired.map(wantKey));
    const gone = existing.filter((c) => !want.has(farKey(c)));
    if (gone.length) {
      store.delete(gone);
      for (const g of gone) wrote(r.target, g.keyValue);
    }
    desired.forEach((t, i) => {
      const columns = { ...holder, ...farColumns(t) };
      const found = store.match(r.target, Object.keys(columns), Object.values(columns))[0];
      if (!found) {
        const data: RowData = { ...this.defaults(connModel, new Set(), store), ...columns };
        if (position) data[position.column] = i;
        this.appendPositions(store, r.target, data);
        wrote(r.target, this.insert(store, r.target, data).keyValue);
      } else if (position && Number(found.data[position.column]) !== i) {
        store.update(found, { [position.column]: i });
        wrote(r.target, found.keyValue);
      }
    });
  }

  /** The end field of a connection table that points back at a relationship's source. */
  private endAs(store: Store, r: { source: string; target: string; name: string }): string {
    const model = store.schema.result.models.find((m) => m.name === store.schema.modelOfTable(r.target));
    return model?.ends.find((e) => e.field === r.name && store.schema.tableOf(e.model) === r.source)?.as ?? "";
  }
}

/** A value as a stored cell. */
function cell(v: Value): unknown {
  if (v instanceof Row) return v.keyValue ?? null;
  if (v instanceof EnumValue) return v.name;
  if (v instanceof Action) return null;
  if (Array.isArray(v)) return v.map(cell);
  return v;
}
