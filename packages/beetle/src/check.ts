// The checker (spec 2.2): resolves every use, table, field and path against the bound
// schemas and state tables, types parameters, finds what each element expands by, and
// reports source spans. For each view it produces the plan (plan.ts), and for each
// mutation the rows it can write.

import { IMPLICIT_FIELDS, VALUE_TYPES, type CheckResult as TablesResult, type ResolvedModel, PROFILE_FIELDS } from "./tables/index.ts";
import type {
  Arg, Attribute, Binding, DataRecord, Declaration, Diagnostic, Element, ErrorCode, Expr, Line, LineBody, MutationDecl, Param,
  RowsOf, RuleDecl, Span, TextPart, TypeRef, ViewDecl, ViewFile,
} from "./ast.ts";
import { addsTo } from "./ast.ts";
import { asked, parseView } from "./parse.ts";
import { actionLine, BLANK, isBlank, moveActions, replaced } from "./facts.ts";
import { pageSource, type PageSource } from "./blocks.ts";
import { CONTROLS, ELEMENT_TYPES, DOWN, PLACEMENTS, SPACED, STEPS, WIDTH, type AttributeKind } from "./elements.ts";
import { Lets } from "./lets.ts";
import { ElementPlanner, type DataPlan, type ElementPlan, type PlanExpr } from "./plan.ts";
import { checkSchemaTables, tablesFileOf } from "./schema.ts";

// ---------------------------------------------------------------- types

export type Ty =
  | { k: "any"; many?: boolean }
  | { k: "value"; t: string; many?: boolean }
  /** An enum's values; `#value` is a value name more than one enum has. */
  | { k: "enum"; name: string; many?: boolean }
  /** Rows of a table; `#page` is a page or child node, `#any` a row with no schema. */
  | { k: "row"; model: string; many?: boolean; optional?: boolean }
  | { k: "null" }
  | { k: "list"; of: Ty }
  | { k: "record" }
  | { k: "element" }
  | { k: "action" };

const ANY: Ty = { k: "any" };
const BOOL: Ty = { k: "value", t: "Bool" };
const TEXT: Ty = { k: "value", t: "Text" };
const INT: Ty = { k: "value", t: "Int" };
const NUMBER: Ty = { k: "value", t: "Number" };
const DATE: Ty = { k: "value", t: "Date" };
const DURATION: Ty = { k: "value", t: "Duration" };

const isMany = (t: Ty): boolean => "many" in t && Boolean(t.many);

export function describe(t: Ty): string {
  const many = isMany(t) ? " (many)" : "";
  switch (t.k) {
    case "any": return "a value";
    case "value": return `${t.t}${many}`;
    case "enum": return t.name === "#value" ? "an enum value" : `${t.name}${many}`;
    case "row": return t.model === "#page" ? `a page${many}` : t.model === "#any" ? `a row${many}` : `${t.model}${many}`;
    case "null": return "null";
    case "list": return "a list";
    case "record": return "a record";
    case "element": return "an element";
    case "action": return "an action";
  }
}

// ---------------------------------------------------------------- tables

export interface FieldInfo {
  name: string;
  type: string;
  arity: "one" | "optional" | "many";
  ordered: boolean;
  implicit: boolean;
  /** A field of `Person` this schema adds, kept in its own tree. */
  own?: boolean;
  /** For either end of an n:m connection: the connection's model, which has its own fields. */
  connection?: string;
}

export interface ModelInfo {
  name: string;
  /**
   * `state` is a `my` or `session` table. `connection` is an n:m connection, named
   * `Table.field` after its declaring end: its rows are the pairs a second name binds.
   */
  kind: "data" | "enum" | "person" | "state" | "connection";
  state?: "my" | "session";
  key: string[];
  fields: Map<string, FieldInfo>;
  /** The fields written as a row's page title and as its text. */
  title?: string;
  body?: string;
  /** Fields with a default, which a new row may leave out. */
  defaults: Set<string>;
  /** A connection table's ends: the field each gives it, and the table it points at. */
  ends: { as: string; model: string }[];
  values: string[];
  /** The file that declares it. */
  schema: string;
  span?: Span;
}

const implicitFields = (): Map<string, FieldInfo> =>
  new Map(IMPLICIT_FIELDS.map((name) => [name, { name, type: name === "id" ? "Text" : "Date", arity: "one", ordered: false, implicit: true }]));

function modelsOf(path: string, result: TablesResult, defaults: Record<string, Record<string, Expr>>): ModelInfo[] {
  // A row of its own fields of a person is the person.
  const people = result.models.find((m) => m.people)?.name;
  const isPerson = (name: string) => name === "Person" || name === people;
  const models: ModelInfo[] = [];
  const person: ModelInfo = { name: "Person", kind: "person", key: ["id"], fields: new Map(), defaults: new Set(), ends: [], values: [], schema: path };
  for (const m of result.models as ResolvedModel[]) {
    if (m.people) {
      for (const f of m.fields) person.fields.set(f.name, { name: f.name, type: f.type, arity: f.arity, ordered: f.ordered, implicit: false, own: true });
      continue;
    }
    if (m.name === "Person") {
      for (const f of m.fields) person.fields.set(f.name, { name: f.name, type: f.type, arity: f.arity, ordered: f.ordered, implicit: false });
      continue;
    }
    const fields = m.rows === "fixed" ? new Map<string, FieldInfo>() : implicitFields();
    for (const f of m.fields) fields.set(f.name, { name: f.name, type: f.type, arity: f.arity, ordered: f.ordered, implicit: false });
    models.push({
      name: m.name,
      kind: m.rows === "fixed" ? "enum" : "data",
      key: m.key,
      fields,
      defaults: new Set(Object.keys(defaults[m.name] ?? {})),
      ends: m.ends.map((e) => ({ as: e.as, model: e.model })),
      values: m.rows === "fixed" ? m.schemaRows.map((r) => r.name) : [],
      ...(m.title ? { title: m.title } : {}),
      ...(m.body ? { body: m.body } : {}),
      schema: path,
    });
  }
  // Connections give Person fields even when the schema doesn't list Person as a table.
  for (const c of result.connections) {
    for (const [end, other] of [[c.a, c.b], [c.b, c.a]] as const) {
      if (isPerson(end.model) && !person.fields.has(end.field)) {
        person.fields.set(end.field, { name: end.field, type: other.model, arity: end.arity, ordered: end.ordered, implicit: false });
      }
    }
    if (c.a.arity !== "many" || c.b.arity !== "many") continue;
    const name = `${c.a.model}.${c.a.field}`;
    for (const end of [c.a, c.b]) {
      const field = (isPerson(end.model) ? person : models.find((m) => m.name === end.model))?.fields.get(end.field);
      if (field) field.connection = name;
    }
    models.push({
      name, kind: "connection", key: [], ends: [], values: [], schema: path,
      fields: new Map((c.fields ?? []).map((f) => [f.name, { name: f.name, type: f.type, arity: f.arity, ordered: f.ordered, implicit: false }])),
      defaults: new Set(Object.keys(defaults[name] ?? {})),
    });
  }
  if (people) for (const m of [...models, person]) for (const f of m.fields.values()) if (f.type === people) f.type = "Person";
  return [...models, person];
}

/** Whether a schema has a `view for` people, who then have pages of their own in its collection. */
function drawsPeople(file: ViewFile): boolean {
  return file.declarations.some(({ decl }) => decl.kind === "view" && decl.rows?.table === "Person");
}

/** The state tables and enums a file that isn't a schema declares. */
function localModels(file: ViewFile, path: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const { decl } of file.declarations) {
    if (decl.kind === "table" && (decl.tableKind === "my" || decl.tableKind === "session")) {
      const fields = implicitFields();
      const defaults = new Set<string>();
      for (const m of decl.members) {
        if (m.kind !== "field") continue;
        fields.set(m.name, { name: m.name, type: m.type, arity: m.arity, ordered: m.modifiers.includes("ordered"), implicit: false });
        if (m.default) defaults.add(m.name);
      }
      models.push({
        name: decl.name, kind: "state", state: decl.tableKind, key: decl.key?.map((k) => k.name) ?? ["id"], fields, defaults,
        ends: [], values: [], schema: path, span: decl.nameSpan,
      });
    } else if (decl.kind === "enum") {
      const fields = new Map<string, FieldInfo>();
      for (const m of decl.members) {
        if (m.kind === "field") fields.set(m.name, { name: m.name, type: m.type, arity: m.arity, ordered: false, implicit: false });
      }
      models.push({
        name: decl.name, kind: "enum", key: ["name"], fields, defaults: new Set(), ends: [],
        values: decl.members.flatMap((m) => (m.kind === "value" ? [m.name] : [])), schema: path, span: decl.nameSpan,
      });
    }
  }
  return models;
}

// ---------------------------------------------------------------- results

export interface CheckedParam {
  name: string;
  type: string;
  arity: "one" | "optional" | "many";
}

export interface CheckedView {
  /** Empty for a `.beetle` file's unnamed view; `#n` for a page's n-th unnamed view. */
  name: string;
  params: CheckedParam[];
  state: { name: string; kind: "state" | "keep"; type?: string }[];
  events: string[];
  plan: ElementPlan | null;
  /** A data view's plan, in place of `plan`. */
  data?: DataPlan;
  /** For a `view for`: the conditions on the rows whose pages it draws. */
  where?: PlanExpr[];
}

/**
 * A row operation a mutation can make. `upsert` is a fact that gives its table's whole key;
 * `insert` one that leaves the key to the mutation's identity; `update` a field line.
 */
export interface Write {
  op: "insert" | "upsert" | "update" | "delete";
  table: string;
  fields?: string[];
}

export interface CheckedMutation {
  name: string;
  params: CheckedParam[];
  rowAction?: { model: string; op: string };
  /** Every row operation it can make, its called mutations' included, deduplicated. */
  writes: Write[];
  /** The names its `let` lines give rows, local to the mutation. */
  lets: { name: string; table: string }[];
  /** The public errors it can fail with, its called mutations' included, in order. */
  errors: ErrorCode[];
  /** The tables its conditions and values read. */
  reads: string[];
}

export interface ViewCheck {
  diagnostics: Diagnostic[];
  views: CheckedView[];
  rules: { name: string; arity: number }[];
  mutations: CheckedMutation[];
  /** The files this one uses, as logical paths, in use order, its bound schema included. */
  uses: string[];
  /** The tables and enums it can read, by name: which file declares each, and its kind. */
  tables: Record<string, { from: string; kind: "data" | "enum" | "my" | "session" }>;
}

export interface CheckOptions {
  /** The source's logical path in its tree, such as `/Profile.beetle` or `/Today.md`. */
  path: string;
  /** Reads another file of the tree by logical path; `undefined` when there is none. */
  read?: (path: string) => string | undefined;
}

export const BUILTIN_NAMES = ["me", "community", "page", "now", "today"] as const;
export const BUILTIN_FUNCTIONS = ["count", "exists", "sum", "min", "max", "lower", "upper", "trim", "length"] as const;
const ROW_OPS = ["create", "edit", "delete", "move"];
const LANGUAGE_ATTRIBUTES = new Set(["for", "where", "if", "orderBy", "group", "limit", "else", "key"]);
const DATA_ATTRIBUTES = new Set(["for", "where", "if", "orderBy", "limit"]);

// ---------------------------------------------------------------- paths

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function resolvePath(from: string, path: string): string {
  if (path.startsWith("overstory:")) return path;
  const parts = path.startsWith("/") ? [] : dirname(from).split("/").filter(Boolean);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

export const isSchemaPath = (path: string): boolean => path === "/schema.beetle" || path.endsWith("/schema.beetle");

/** The name a `.beetle` file's unnamed view takes when used: its node's name, if that is a name. */
function nodeName(path: string): string | null {
  if (isSchemaPath(path)) return null;
  const base = path.replace(/\.beetle$/, "").replace(/\/_index$/, "");
  const name = base.slice(base.lastIndexOf("/") + 1);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null;
}

// ---------------------------------------------------------------- sources

interface Declared {
  views: Map<string, { decl: ViewDecl; from: string }>;
  rules: Map<string, { decls: RuleDecl[]; from: string }>;
  mutations: Map<string, { decl: MutationDecl; from: string }>;
  unnamed: ViewDecl | null;
}

interface Loaded {
  path: string;
  file: ViewFile;
  diagnostics: Diagnostic[];
  /** For a page: which of its declarations each block holds. */
  blocks?: PageSource["blocks"];
}

function declaredIn(file: ViewFile, path: string): Declared {
  const declared: Declared = { views: new Map(), rules: new Map(), mutations: new Map(), unnamed: null };
  for (const { decl } of file.declarations) {
    if (decl.kind === "view") {
      if (decl.rows) continue; // drawn at rows' addresses, and never by another view
      if (decl.name === null) declared.unnamed ??= decl;
      else if (!declared.views.has(decl.name)) declared.views.set(decl.name, { decl, from: path });
    } else if (decl.kind === "rule") {
      const entry = declared.rules.get(decl.name) ?? { decls: [], from: path };
      entry.decls.push(decl);
      declared.rules.set(decl.name, entry);
    } else if (decl.kind === "mutation" && !declared.mutations.has(decl.name)) {
      declared.mutations.set(decl.name, { decl, from: path });
    }
  }
  return declared;
}

function load(path: string, text: string, read: CheckOptions["read"]): Loaded {
  if (path.endsWith(".md")) {
    const page = pageSource(text);
    nameTables(path, page.file, read);
    return { path, file: page.file, diagnostics: page.diagnostics, blocks: page.blocks };
  }
  const parsed = parseView(text);
  nameTables(path, parsed.file, read);
  return { path, file: parsed.file, diagnostics: parsed.diagnostics };
}

/**
 * Gives each table and enum a file imports under another name (`import Guide as G`) its own
 * name wherever the file says the other, so everything after this knows a table by one name.
 */
function nameTables(path: string, file: ViewFile, read: CheckOptions["read"]): void {
  const names = new Map<string, string>();
  for (const { decl } of file.declarations) {
    const renamed = decl.kind === "use" ? decl.picks?.filter((pick) => pick.as && pick.as !== pick.name) : undefined;
    if (decl.kind !== "use" || !renamed?.length) continue;
    const text = read?.(resolvePath(path, decl.path));
    if (text === undefined) continue;
    const used = decl.path.endsWith(".md") ? pageSource(text).file : parseView(text).file;
    for (const pick of renamed) {
      if (used.declarations.some(({ decl: d }) => (d.kind === "table" || d.kind === "enum") && d.name === pick.name)) names.set(pick.as!, pick.name);
    }
  }
  // A name the file declares shadows the one it imports.
  for (const { decl } of file.declarations) if ("name" in decl && decl.name) names.delete(decl.name);
  if (!names.size) return;
  /** The names `x` binds: a `for`'s and a comprehension's, `let`'s, and a view's state. */
  const binds = (x: unknown, out: Set<string>): Set<string> => {
    if (typeof x !== "object" || x === null) return out;
    const node = x as { kind?: unknown; name?: unknown; pair?: { name: string } };
    if ("source" in x || ["fact", "state", "keep"].includes(node.kind as string)) {
      if (typeof node.name === "string") out.add(node.name);
      if (node.pair) out.add(node.pair.name);
    }
    for (const v of Object.values(x)) binds(v, out);
    return out;
  };
  const visit = (x: unknown, bound: Set<string>): void => {
    if (Array.isArray(x)) for (const v of x) visit(v, bound);
    if (typeof x !== "object" || x === null || Array.isArray(x)) return;
    const node = x as Record<string, unknown>;
    const put = (key: string) => {
      const own = names.get(node[key] as string);
      if (own) node[key] = own;
    };
    if (node.kind === "name" && !bound.has(node.name as string)) put("name");
    else if (node.kind === "call") put("callee");
    else if (node.kind === "field" && typeof node.type === "string") put("type"); // a state table's field
    else if (node.kind === undefined && "arity" in node) put("name"); // a type
    else if (node.kind === undefined && "op" in node && "model" in node) put("model"); // a row action
    for (const v of Object.values(node)) visit(v, bound);
  };
  for (const { decl } of file.declarations) {
    if (decl.kind === "use") continue;
    visit(decl, binds(decl, new Set("params" in decl ? decl.params.map((p) => p.name) : [])));
  }
}

// ---------------------------------------------------------------- the checker

interface Name {
  ty: Ty;
  kind: "param" | "binding" | "state" | "keep" | "let" | "builtin" | "blank";
}

class Scope {
  private readonly names = new Map<string, Name>();
  constructor(readonly parent?: Scope) {}
  get(name: string): Name | undefined {
    return this.names.get(name) ?? this.parent?.get(name);
  }
  set(name: string, value: Name): void {
    this.names.set(name, value);
  }
  child(): Scope {
    return new Scope(this);
  }
}

interface Context {
  /** Inside a mutation: `now` and `today` are allowed. */
  mutation: boolean;
  /** `^` may read the value from before: in a mutation or an action. */
  before?: boolean;
  /** An attribute or event value: mutation calls are allowed. */
  action: boolean;
  /** The tables read, for a mutation's reads. */
  reads?: Set<string>;
}

type Fact = Extract<Line, { kind: "fact" }>;
type Call = Extract<Expr, { kind: "call" }>;

/**
 * What an action does, when it isn't a mutation call with every argument given: sets state,
 * calls the mutation `name` with `fills` left to the reader, or runs its one line as the
 * unnamed mutation `name`, whose parameters are the names it uses.
 */
export type PlannedAction =
  | { kind: "state"; name: string; value: Expr | null }
  | { kind: "call"; fills: string }
  | { kind: "line"; name: string; args: string[]; fills?: string };

/** Where an element is written: the type it is a child of, when the source says, and the form around it. */
interface Place {
  parent?: string;
  form?: { action: { decl: MutationDecl; call: Call } | null };
  /** In a named view, which may be drawn in a form or container written elsewhere. */
  drawnElsewhere?: boolean;
  /** In a `List`, whose `Section`s hold lines. */
  inList?: boolean;
  /** The `Section` in a `List` it is a line of, and the name of that section's row. */
  section?: { element: Element; name: string };
}

export class Checker {
  readonly diagnostics: Diagnostic[] = [];
  readonly models = new Map<string, ModelInfo>();
  private readonly ambiguousModels = new Set<string>();
  private readonly giving = new Set<RuleDecl>();
  /** Enum value names, to the enums that have each. */
  private readonly enumValues = new Map<string, string[]>();
  readonly views = new Map<string, { decl: ViewDecl; from: string }>();
  readonly rules = new Map<string, { decls: RuleDecl[]; from: string }>();
  readonly mutations = new Map<string, { decl: MutationDecl; from: string }>();
  /** The lines a reader can move to another `Section`, with the unnamed mutation that does. */
  readonly moves = new Map<Element, { name: string; args: string[] }>();
  /** The `Section`s such lines can move to, with the name of each one's row and the mutations that take it. */
  readonly takes = new Map<Element, { name: string; moves: string[] }>();
  private readonly uses: string[] = [];
  /** What each used file's own rules are, by the file. */
  private readonly owners = new Map<string, Checker["rules"]>();
  private readonly bound = new Set<string>();
  private readonly effectsMemo = new Map<string, { writes: Write[]; errors: ErrorCode[] }>();
  /** The parameters a form's or a control's action is given by what the reader enters. */
  private readonly supplied = new Map<Expr, ReadonlySet<string>>();
  /** For the evaluator: what each action that isn't a plain mutation call does. */
  readonly actions = new Map<Expr, PlannedAction>();
  /** For the evaluator: what each control shows, when no `value` says. */
  readonly shown = new Map<Element, Expr>();
  /** For the evaluator: the enum whose values a `Picker` without `options` offers. */
  readonly pickerEnums = new Map<Element, string>();
  readonly planner: ElementPlanner;
  readonly isSchema: boolean;
  /** Each bound schema's checked tables and field defaults, by logical path, for the evaluator. */
  readonly schemas = new Map<string, { result: TablesResult; defaults: Record<string, Record<string, Expr>>; drawsPeople: boolean }>();

  constructor(readonly source: Loaded, readonly options: CheckOptions) {
    this.planner = new ElementPlanner(this);
    this.isSchema = isSchemaPath(source.path);
  }

  error(code: string, message: string, span: Span | undefined, path?: string): void {
    const at = span ?? { line: 1, column: 1, endLine: 1, endColumn: 1 };
    this.diagnostics.push({ code, message, ...at, ...(path && path !== this.source.path ? { path } : {}) });
  }

  // ---------------------------------------------------------------- binding

  private addModel(model: ModelInfo): void {
    const existing = this.models.get(model.name);
    if (existing && model.kind === "person" && existing.kind === "person") {
      for (const [name, field] of model.fields) if (!existing.fields.has(name)) existing.fields.set(name, field);
      return;
    }
    if (existing) {
      if (existing.schema === model.schema) return;
      if (model.schema === this.source.path && model.span) {
        this.error("duplicate-name", `${model.name} is already a table of ${existing.schema}`, model.span);
      } else this.ambiguousModels.add(model.name);
      return;
    }
    this.models.set(model.name, model);
    for (const value of model.values) {
      const enums = this.enumValues.get(value) ?? [];
      if (!enums.includes(model.name)) enums.push(model.name);
      this.enumValues.set(value, enums);
    }
  }

  /** Binds a collection schema's tables; `span` is the `use` that binds it. */
  private bindSchema(path: string, span: Span | undefined): void {
    if (this.bound.has(path)) return;
    this.bound.add(path);
    if (path === this.source.path) {
      const { tables, diagnostics, defaults } = tablesFileOf(this.source.file, true);
      const result = checkSchemaTables(tables);
      this.diagnostics.push(...diagnostics, ...result.diagnostics);
      this.schemas.set(path, { result, defaults, drawsPeople: drawsPeople(this.source.file) });
      for (const model of modelsOf(path, result, defaults)) this.addModel(model);
      return;
    }
    const text = this.options.read?.(path);
    if (text === undefined) {
      this.error("use-not-found", `There is no schema at ${path}`, span);
      return;
    }
    if (!this.uses.includes(path)) this.uses.push(path);
    const { file } = parseView(text);
    const { tables, diagnostics, defaults } = tablesFileOf(file, true);
    const result = checkSchemaTables(tables);
    this.schemas.set(path, { result, defaults, drawsPeople: drawsPeople(file) });
    const problems = [...diagnostics, ...result.diagnostics];
    if (problems.length) {
      this.error("schema-invalid", `${path} doesn't check (${problems[0]!.code}: ${problems[0]!.message})`, span);
    }
    for (const model of modelsOf(path, result, defaults)) this.addModel(model);
  }

  /** The nearest collection schema: the source itself, or `schema.beetle` in its folder or above. */
  private bindAncestorSchema(): void {
    if (this.isSchema) {
      this.bindSchema(this.source.path, undefined);
      return;
    }
    let dir = dirname(this.source.path);
    for (;;) {
      const path = (dir === "/" ? "" : dir) + "/schema.beetle";
      if (this.options.read?.(path) !== undefined) {
        this.bindSchema(path, undefined);
        return;
      }
      if (dir === "/") return;
      dir = dirname(dir);
    }
  }

  private bindUses(): void {
    const own = declaredIn(this.source.file, this.source.path);
    const offered = new Map<string, { kind: "view" | "rule" | "mutation"; from: string }>();
    const offer = (name: string, kind: "view" | "rule" | "mutation", from: string, span: Span) => {
      if (own.views.has(name) || own.rules.has(name) || own.mutations.has(name)) return; // shadowed
      const previous = offered.get(name);
      if (previous && previous.from !== from) {
        this.error("ambiguous-use", `${name} is available from both ${previous.from} and ${from}; leave one out or rename it with a pick list`, span);
        return;
      }
      offered.set(name, { kind, from });
    };
    for (const { decl } of this.source.file.declarations) {
      if (decl.kind !== "use") continue;
      const path = resolvePath(this.source.path, decl.path);
      if (path === this.source.path) {
        this.error("use-cycle", "A file can't use itself", decl.span);
        continue;
      }
      if (!path.endsWith(".beetle") && !path.endsWith(".md")) {
        const hint = path.endsWith(".view") ? `; .view files are now .beetle` : "";
        this.error("use-not-found", `${decl.path} is neither a .beetle file nor a page${hint}`, decl.span);
        continue;
      }
      const text = this.options.read?.(path);
      if (text === undefined) {
        this.error("use-not-found", `There is no file at ${path}`, decl.span);
        continue;
      }
      if (this.usesTransitively(path, new Set([this.source.path]))) {
        this.error("use-cycle", `${path} uses this file, directly or through others`, decl.span);
        continue;
      }
      if (!this.uses.includes(path)) this.uses.push(path);
      const used = load(path, text, this.options.read);
      if (isSchemaPath(path)) this.bindSchema(path, decl.span);
      this.owners.set(path, new Checker(used, { ...this.options, path }).written(true));
      const declared = declaredIn(used.file, path);
      const locals = isSchemaPath(path) ? [] : localModels(used.file, path);
      const unnamedName = path.endsWith(".beetle") ? nodeName(path) : null;
      const add = (name: string, as: string) => {
        if (name === "view") {
          if (!declared.unnamed || !path.endsWith(".beetle")) return false;
          offer(as, "view", path, decl.span);
          this.views.set(as, { decl: declared.unnamed, from: path });
          return true;
        }
        const view = declared.views.get(name);
        const rule = declared.rules.get(name);
        const mutation = declared.mutations.get(name);
        const table = locals.find((m) => m.name === name) ?? (this.models.get(name)?.schema === path ? this.models.get(name) : undefined);
        if (view) this.views.set(as, view);
        if (rule) this.rules.set(as, rule);
        if (mutation) this.mutations.set(as, mutation);
        if (view || rule || mutation) offer(as, view ? "view" : rule ? "rule" : "mutation", path, decl.span);
        if (table && locals.includes(table)) this.addModel(table);
        return Boolean(view || rule || mutation || table);
      };
      if (decl.picks) {
        for (const pick of decl.picks) {
          if (!add(pick.name, pick.as ?? pick.name)) {
            this.error("unknown-pick", pick.name === "view" ? `${path} has no unnamed view` : `${path} declares no ${pick.name}`, pick.span);
          } else if (pick.name === "view" && !pick.as) {
            this.error("unknown-pick", "Name the unnamed view: (view as Name)", pick.span);
          }
        }
      } else {
        for (const name of declared.views.keys()) add(name, name);
        for (const name of declared.rules.keys()) add(name, name);
        for (const name of declared.mutations.keys()) add(name, name);
        for (const model of locals) this.addModel(model);
        if (declared.unnamed && unnamedName) add("view", unnamedName);
      }
      // A used file's own schemas bind their tables here too.
      for (const { decl: inner } of used.file.declarations) {
        if (inner.kind !== "use") continue;
        const target = resolvePath(path, inner.path);
        if (isSchemaPath(target) && target !== this.source.path) this.bindSchema(target, decl.span);
      }
    }
    for (const [name, entry] of own.views) this.views.set(name, entry);
    for (const [name, entry] of own.rules) this.rules.set(name, entry);
    for (const [name, entry] of own.mutations) this.mutations.set(name, entry);
  }

  /** Writes out the file's `let`s where they are used, and gives the rules it can call. */
  private written(bind = false): Checker["rules"] {
    if (bind) {
      this.bindAncestorSchema();
      this.bindUses();
    }
    const lets = new Lets({
      path: this.source.path,
      find: (name) => this.rules.get(name),
      called: (name, from) => {
        const entry = this.owners.get(from)?.get(name);
        if (!entry || this.rules.get(name) === entry) return name;
        const as = `${from}#${name}`;
        this.rules.set(as, entry);
        return as;
      },
      report: (code, message, span) => this.error(code, message, span),
    });
    for (const { decl } of this.source.file.declarations) {
      if (decl.kind === "view") lets.view(decl);
      else if (decl.kind === "rule") lets.rule(decl);
      else if (decl.kind === "mutation") lets.lines(decl.body, new Map(decl.params.map((p) => [p.name, null])));
      else if (decl.kind === "element") lets.element(decl.element, new Map());
    }
    return this.rules;
  }

  private usesTransitively(path: string, seen: Set<string>): boolean {
    if (seen.has(path)) return true;
    const text = this.options.read?.(path);
    if (text === undefined) return false;
    const next = new Set(seen).add(path);
    for (const { decl } of load(path, text, this.options.read).file.declarations) {
      if (decl.kind !== "use") continue;
      const target = resolvePath(path, decl.path);
      if (target === this.source.path || (!seen.has(target) && this.usesTransitively(target, next))) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- the source's own tables

  /** Checks the state tables and enums a file that isn't a schema declares, and every default. */
  private checkOwnTables(): void {
    const isType = (name: string) => (VALUE_TYPES as readonly string[]).includes(name) || this.models.has(name) || name === "Person";
    for (const { decl } of this.source.file.declarations) {
      if (decl.kind !== "table" && decl.kind !== "enum") continue;
      const isState = decl.kind === "table" && (decl.tableKind === "my" || decl.tableKind === "session");
      if (!isState && this.isSchema) {
        // The schema's data tables and enums are checked by the table checker (./tables); only defaults here.
        for (const m of decl.members) {
          if (m.kind !== "field") continue;
          for (const f of [m, ...(m.fields ?? [])]) if (f.kind === "field" && f.default) this.defaultValue(f.default, f.type);
        }
        continue;
      }
      if (!isState && decl.kind === "table") continue; // reported as data-table-outside-schema
      const seen = new Set<string>();
      for (const m of decl.members) {
        if (m.kind === "field") {
          if (seen.has(m.name)) this.error("duplicate-field", `${m.name} is declared twice`, m.span);
          seen.add(m.name);
          if ((IMPLICIT_FIELDS as readonly string[]).includes(m.name)) {
            this.error("implicit-field", `Every row has ${m.name}; a table can't declare it`, m.span);
          }
          if (!isType(m.type)) this.error("unknown-type", `${m.type} is neither a value type nor a table`, m.span);
          if (m.default) this.defaultValue(m.default, m.type);
          if (m.link) this.error("state-connection", `A state table refers to rows with a plain field (${m.name}: ${m.type}), not a connection`, m.span);
        } else if (m.kind === "more") {
          this.error("table-addition", `\`...\` adds to one of a schema's tables or enums; declare ${decl.name} in one block`, m.span);
        } else if (m.kind === "seed") {
          this.error("state-seed", "A state table has no seed rows", m.span);
        }
      }
      if (decl.kind === "table") {
        for (const k of decl.key ?? []) {
          if (k.name !== "id" && !seen.has(k.name)) this.error("unknown-field", `${decl.name} has no field ${k.name}`, k.span);
        }
      }
    }
  }

  /** A default is a literal, a duration, an enum value, `me`, `now` or `today` (§2.1). */
  private defaultValue(e: Expr, type: string): void {
    const model = this.models.get(type);
    if (e.kind === "literal" || e.kind === "duration") {
      if (model?.kind === "enum") this.enumValue(model.name, e);
      return;
    }
    if (e.kind === "unary" && e.operator === "-" && e.operand.kind === "literal") return;
    if (e.kind === "name") {
      if (["me", "now", "today"].includes(e.name)) return;
      if (model?.kind === "enum") {
        this.enumValue(model.name, e);
        return;
      }
    }
    this.error("default-value", "A default is a literal, an enum value, me, now or today", e.span);
  }

  // ---------------------------------------------------------------- names and types

  model(name: string, span?: Span): ModelInfo | undefined {
    if (this.ambiguousModels.has(name)) {
      this.error("ambiguous-model", `${name} is declared by more than one bound file`, span);
      return undefined;
    }
    return this.models.get(name);
  }

  /** True when `name` (not shadowed) is a state table. */
  isStateModel(name: string): boolean {
    return this.models.get(name)?.kind === "state";
  }

  /** The enum an unbound name is a value of: its name, `#value` when several have it, or undefined. */
  enumOfValue(name: string): string | undefined {
    const enums = this.enumValues.get(name);
    if (!enums?.length) return undefined;
    return enums.length === 1 ? enums[0] : "#value";
  }

  private typeOfRef(ref: TypeRef | undefined): Ty {
    if (!ref) return TEXT;
    const many = ref.arity === "many";
    const optional = ref.arity === "optional";
    if ((VALUE_TYPES as readonly string[]).includes(ref.name)) return { k: "value", t: ref.name, many };
    const model = this.model(ref.name, ref.span);
    if (!model) {
      if (!this.ambiguousModels.has(ref.name)) this.error("unknown-type", `${ref.name} is neither a value type nor a table of a bound file`, ref.span);
      return { k: "any", many };
    }
    if (model.kind === "enum") return { k: "enum", name: model.name, many };
    return { k: "row", model: model.name, many, optional };
  }

  private fieldType(field: FieldInfo, many: boolean): Ty {
    const fieldMany = many || field.arity === "many";
    if ((VALUE_TYPES as readonly string[]).includes(field.type)) return { k: "value", t: field.type, many: fieldMany };
    const model = this.models.get(field.type);
    if (field.type === "Person") return { k: "row", model: "Person", many: fieldMany, optional: field.arity === "optional" };
    if (model?.kind === "enum") return { k: "enum", name: model.name, many: fieldMany };
    return { k: "row", model: field.type, many: fieldMany, optional: field.arity === "optional" };
  }

  /** The field `name` of rows typed `t`, or `any` after reporting why there isn't one. */
  field(t: Ty, name: string, span: Span): Ty {
    const many = isMany(t);
    if (t.k === "any") return { k: "any", many };
    if (t.k === "row" || t.k === "enum") {
      const modelName = t.k === "row" ? t.model : t.name;
      if (modelName === "#page") return name === "children" ? { k: "row", model: "#page", many: true } : { k: "any", many };
      if (modelName.startsWith("#")) return { k: "any", many };
      const model = this.models.get(modelName);
      if (!model) return { k: "any", many };
      const field = model.fields.get(name);
      if (field) return this.fieldType(field, many);
      if (model.kind === "enum" && name === "name") return { k: "value", t: "Text", many };
      // A profile's own properties (name, handle, …) aren't in any schema.
      if (model.kind === "person") return { k: "value", t: "Text", many };
      this.error("unknown-field", `${model.name} has no field ${name}`, span);
      return { k: "any", many };
    }
    this.error("not-a-row", `${describe(t)} has no fields, so it has no ${name}`, span);
    return ANY;
  }

  /** The type of `e`, reporting what doesn't resolve. */
  typeOf(e: Expr, scope: Scope, ctx: Context): Ty {
    switch (e.kind) {
      case "literal":
        if (e.value === null) return { k: "null" };
        if (typeof e.value === "string") return TEXT;
        if (typeof e.value === "boolean") return BOOL;
        return Number.isInteger(e.value) ? INT : NUMBER;
      case "duration":
        return DURATION;
      case "template":
        for (const part of e.parts) if (typeof part !== "string") this.typeOf(part, scope, { ...ctx, action: false });
        return TEXT;
      case "list": {
        const items = e.items.map((item) => this.typeOf(item, scope, ctx));
        return { k: "list", of: items[0] ?? ANY };
      }
      case "record":
        for (const entry of e.entries) this.typeOf(entry.value, scope, ctx);
        return { k: "record" };
      case "element":
        this.checkElement(e.element, scope, ctx.mutation);
        return { k: "element" };
      case "comprehension":
        this.error("syntax", "`name in source where …` is an argument of count or exists", e.span);
        return ANY;
      case "annotated":
        this.error("syntax", "A name takes attributes only in a schema attribute's arguments", e.span);
        return ANY;
      case "name": {
        const ty = this.nameType(e, scope, ctx);
        if (this.isPair(ty)) this.error("pair-value", `${e.name} stands for a connection's own fields, not a row; read one of them${this.pairExample(e.name, ty)}`, e.span);
        return this.isPair(ty) ? ANY : ty;
      }
      case "field": {
        const object = this.objectType(e.object, scope, ctx);
        if (object.k === "row" && ctx.reads && !object.model.startsWith("#") && !this.isPair(object)) ctx.reads.add(object.model);
        return this.field(object, e.name, e.nameSpan);
      }
      case "call": return this.callType(e, scope, ctx);
      case "unary": {
        const operand = this.typeOf(e.operand, scope, ctx);
        if (e.operator === "^") {
          if (!ctx.mutation && !ctx.before) this.error("no-before", "^ reads a value from before a change, in a mutation or an action", e.span);
          else if (e.operand.kind !== "field" && e.operand.kind !== "name") this.error("no-before", "^ goes before a path, such as ^p.likes", e.span);
        }
        return e.operator === "not" ? BOOL : operand;
      }
      case "choice": {
        this.condition(e.test, scope, ctx);
        const then = this.typeOf(e.then, scope, ctx);
        this.typeOf(e.otherwise, scope, ctx);
        return then;
      }
      case "binary": return this.binaryType(e, scope, ctx);
    }
  }

  /** True for what a binding's second name stands for. */
  private isPair(ty: Ty): boolean {
    return ty.k === "row" && this.models.get(ty.model)?.kind === "connection";
  }

  private pairExample(name: string, ty: Ty): string {
    const field = ty.k === "row" ? [...(this.models.get(ty.model)?.fields.keys() ?? [])][0] : undefined;
    return field ? `, such as ${name}.${field}` : "";
  }

  /** The type of what a field is read from or set on, where a binding's second name may stand. */
  private objectType(e: Expr, scope: Scope, ctx: Context): Ty {
    if (e.kind === "comprehension") { // the rows a `let` names, followed along a path
      const inner = scope.child();
      const ty = this.bindNames(e.binding, scope, inner, ctx);
      for (const condition of e.where) this.condition(condition, inner, ctx);
      return ty.k === "row" ? { ...ty, many: true } : ty;
    }
    return e.kind === "name" ? this.nameType(e, scope, ctx) : this.typeOf(e, scope, ctx);
  }

  /** True when nothing a name could name has the name `name`. */
  private unresolved(name: string, scope: Scope): boolean {
    return !scope.get(name) && !(BUILTIN_NAMES as readonly string[]).includes(name) && !this.models.has(name)
      && !this.ambiguousModels.has(name) && !this.enumValues.has(name) && !this.mutations.has(name)
      && !this.views.has(name) && !this.rules.has(name);
  }

  /**
   * The type of `e` where `expected` is wanted. An unknown name where an enum's value is
   * wanted is reported as a value the enum doesn't have.
   */
  valueOf(e: Expr, scope: Scope, ctx: Context, expected: Ty | undefined): Ty {
    if (expected?.k === "enum" && !expected.name.startsWith("#") && e.kind === "name" && /^[A-Z]/.test(e.name) && this.unresolved(e.name, scope)) {
      const model = this.models.get(expected.name);
      this.error("enum-value", `${e.name} isn't a ${expected.name}; it is one of ${model?.values.join(", ") ?? "its values"}`, e.span);
      return { k: "enum", name: expected.name };
    }
    return this.typeOf(e, scope, ctx);
  }

  private nameType(e: Extract<Expr, { kind: "name" }>, scope: Scope, ctx: Context): Ty {
    const bound = scope.get(e.name);
    if (bound) return bound.ty;
    switch (e.name) {
      case "me": return { k: "row", model: "Person", optional: true };
      case "community": return { k: "row", model: "#any" };
      case "page": return { k: "row", model: "#page" };
      case "now":
      case "today":
        if (!ctx.mutation) this.error("no-clock", `${e.name} is known only to a mutation's runner; a view has no clock`, e.span);
        return DATE;
    }
    if (this.models.has(e.name) || this.ambiguousModels.has(e.name)) {
      const model = this.model(e.name, e.span);
      if (!model) return { k: "any", many: true };
      if (ctx.reads) ctx.reads.add(model.name);
      return model.kind === "enum" ? { k: "enum", name: model.name, many: true } : { k: "row", model: model.name, many: true };
    }
    const enumName = this.enumOfValue(e.name);
    if (enumName) return { k: "enum", name: enumName };
    if (this.mutations.has(e.name)) {
      if (!ctx.action) this.error("not-a-value", `${e.name} is a mutation; call it in an action`, e.span);
      return { k: "action" };
    }
    if (this.views.has(e.name)) {
      this.error("not-a-value", `${e.name} is a view; draw it as <${e.name} … /> or link to its address`, e.span);
      return ANY;
    }
    if (this.rules.has(e.name)) {
      this.error("not-a-value", `${e.name} takes arguments; call it with them: ${e.name}(…)`, e.span);
      return BOOL;
    }
    if (e.name === BLANK) {
      this.error("blank", "_ is what a control's reader gives, in its do: do={g.name = _} or do={rename(g, name: _)}", e.span);
      return ANY;
    }
    this.error("unknown-name", `Nothing named ${e.name} is in scope`, e.span);
    return ANY;
  }

  private collectionArgument(arg: Arg | undefined, scope: Scope, ctx: Context): { ty: Ty; scope: Scope } {
    if (!arg) return { ty: ANY, scope };
    if (arg.value.kind === "comprehension") {
      const inner = scope.child();
      const source = this.bindNames(arg.value.binding, scope, inner, ctx);
      for (const condition of arg.value.where) this.condition(condition, inner, ctx);
      return { ty: { ...source, many: true } as Ty, scope: inner };
    }
    const ty = this.typeOf(arg.value, scope, ctx);
    return { ty, scope };
  }

  private callType(e: Extract<Expr, { kind: "call" }>, scope: Scope, ctx: Context): Ty {
    const plain = () => e.args.forEach((a) => a.value.kind !== "comprehension" && this.typeOf(a.value, scope, ctx));
    const arity = (n: number) => {
      if (e.args.length !== n) this.error("arguments", `${e.callee} takes ${n} argument${n === 1 ? "" : "s"}`, e.span);
    };
    switch (e.callee) {
      case "count":
      case "exists":
      case "sum":
      case "min":
      case "max": {
        arity(1);
        const { ty } = this.collectionArgument(e.args[0], scope, ctx);
        if (e.callee === "exists" && e.args[0]?.value.kind !== "comprehension") {
          this.error("arguments", "exists takes `name in source where …`", e.span);
        }
        if (ty.k !== "any" && !isMany(ty) && ty.k !== "list") {
          this.error("not-a-collection", `${e.callee} needs rows or values, and ${describe(ty)} is one`, e.args[0]?.value.span);
        }
        if (e.callee === "count") return INT;
        if (e.callee === "exists") return BOOL;
        return e.callee === "sum" ? NUMBER : ty.k === "value" ? { k: "value", t: ty.t } : ANY;
      }
      case "lower":
      case "upper":
      case "trim":
        arity(1);
        plain();
        return TEXT;
      case "length":
        arity(1);
        plain();
        return INT;
    }
    const rule = this.rules.get(e.callee);
    if (rule) {
      const decl = rule.decls.find((d) => d.params.length === e.args.length);
      if (!decl) {
        this.error("arguments", `${e.callee} takes ${[...new Set(rule.decls.map((d) => d.params.length))].join(" or ")} arguments`, e.span);
      }
      e.args.forEach((arg, i) => {
        if (arg.name) this.error("arguments", "A rule's arguments are positional", arg.nameSpan);
        const ty = this.typeOf(arg.value, scope, { ...ctx, action: false });
        const param = decl?.params[i];
        if (param?.type) this.compatible(this.paramType(param.type), ty, arg.value);
      });
      return decl ? this.callGives(decl) : BOOL;
    }
    const mutation = this.mutations.get(e.callee);
    if (mutation) {
      if (!ctx.action) this.error("not-a-value", `${e.callee} is a mutation; call it in an action`, e.calleeSpan);
      this.mutationArguments(e, mutation.decl, scope, ctx);
      return { k: "action" };
    }
    if (this.views.has(e.callee)) {
      this.error("not-a-value", `${e.callee} is a view; draw it as <${e.callee} … /> or link to its address`, e.calleeSpan);
      plain();
      return ANY;
    }
    if (this.models.has(e.callee)) {
      this.error("not-a-value", `${e.callee}(…) is a fact, written as a line of a mutation`, e.calleeSpan);
      plain();
      return ANY;
    }
    this.error("unknown-function", `There is no let, mutation or built-in function named ${e.callee}`, e.calleeSpan);
    plain();
    return ANY;
  }

  private mutationArguments(e: Call, decl: MutationDecl, scope: Scope, ctx: Context): void {
    let position = 0;
    let named = false;
    const given = new Set<string>();
    const supplied = this.supplied.get(e);
    for (const arg of e.args) {
      const param = arg.name ? decl.params.find((p) => p.name === arg.name) : decl.params[position++];
      if (!arg.name && named) this.error("arguments", "Arguments without names go before the named ones", arg.value.span);
      else if (param && given.has(param.name)) this.error("arguments", `${param.name} is given twice`, arg.nameSpan ?? arg.value.span);
      named ||= Boolean(arg.name);
      if (!param) {
        this.error("arguments", arg.name ? `${decl.name} has no parameter ${arg.name}` : `${decl.name} takes ${decl.params.length} arguments`, arg.nameSpan ?? arg.value.span);
      } else given.add(param.name);
      const ty = this.valueOf(arg.value, scope, { ...ctx, action: false }, param ? this.paramType(param.type) : undefined);
      if (param) this.compatible(this.paramType(param.type), ty, arg.value);
    }
    for (const p of decl.params) {
      if (given.has(p.name) || supplied?.has(p.name) || p.type?.arity === "optional" || p.type?.arity === "many") continue;
      this.error("missing-argument", `${decl.name} needs ${p.name}`, e.calleeSpan);
    }
  }

  /** A parameter's type, without reporting (it is reported where it is declared). */
  private paramType(ref: TypeRef | undefined): Ty {
    if (!ref) return TEXT;
    const many = ref.arity === "many";
    if ((VALUE_TYPES as readonly string[]).includes(ref.name)) return { k: "value", t: ref.name, many };
    const model = this.models.get(ref.name);
    if (!model) return ANY;
    if (model.kind === "enum") return { k: "enum", name: model.name, many };
    return { k: "row", model: model.name, many, optional: ref.arity === "optional" };
  }

  /** Reports a value that can't be what `expected` wants. A key (text) stands for a row. */
  compatible(expected: Ty, actual: Ty, at: Expr): void {
    if (expected.k === "any" || actual.k === "any" || actual.k === "null") return;
    if (expected.k === "row" && actual.k === "row" && !expected.model.startsWith("#") && !actual.model.startsWith("#")) {
      if (expected.model !== actual.model) this.error("type-mismatch", `Expected ${expected.model}, found ${describe(actual)}`, at.span);
      return;
    }
    if (expected.k === "enum") this.enumValue(expected.name, at);
  }

  /** Reports an enum value, quoted or by name, that `name` doesn't have. */
  private enumValue(name: string, at: Expr): void {
    const value = at.kind === "literal" && typeof at.value === "string" ? at.value : at.kind === "name" && this.enumValues.has(at.name) ? at.name : null;
    if (value === null || name.startsWith("#")) return;
    const model = this.models.get(name);
    if (model && !model.values.includes(value)) {
      this.error("enum-value", `${value} isn't a ${name}; it is one of ${model.values.join(", ")}`, at.span);
    }
  }

  private sameRows(left: Ty, right: Ty): boolean {
    return !(left.k === "row" && right.k === "row" && !left.model.startsWith("#") && !right.model.startsWith("#") && left.model !== right.model);
  }

  private membership(collection: Ty, member: Ty, collectionExpr: Expr, memberExpr: Expr, e: Expr, operator: string): void {
    if (collection.k === "value" && !collection.many && (collection.t === "Text" || collection.t === "Markdown")) return;
    if (collection.k !== "any" && collection.k !== "list" && !isMany(collection)) {
      this.error("not-a-collection", `${describe(collection)} holds one value; ${operator} needs rows, values or text`, collectionExpr.span);
    } else if (!this.sameRows(member, collection)) {
      this.error("type-mismatch", `${describe(collection)} holds ${(collection as { model: string }).model} rows, never ${(member as { model: string }).model}`, e.span);
    } else if (collection.k === "enum") this.enumValue(collection.name, memberExpr);
  }

  private binaryType(e: Extract<Expr, { kind: "binary" }>, scope: Scope, ctx: Context): Ty {
    const comparison = ["==", "!=", "in", "∈", "∉", "excludes"].includes(e.operator);
    let left: Ty;
    let right: Ty;
    if (comparison && e.left.kind === "name" && /^[A-Z]/.test(e.left.name) && this.unresolved(e.left.name, scope)) {
      right = this.typeOf(e.right, scope, ctx);
      left = this.valueOf(e.left, scope, ctx, right.k === "enum" ? { k: "enum", name: right.name } : undefined);
    } else {
      left = this.typeOf(e.left, scope, ctx);
      right = this.valueOf(e.right, scope, ctx, comparison && left.k === "enum" ? { k: "enum", name: left.name } : undefined);
    }
    switch (e.operator) {
      case "and":
      case "or":
        return BOOL;
      case "==":
      case "!=":
      case "<":
      case "<=":
      case ">":
      case ">=":
        if (isMany(left) || isMany(right) || left.k === "list" || right.k === "list") {
          const sets = [left, right].every((t) => t.k === "any" || isMany(t) || t.k === "list");
          if (!sets || (e.operator !== "==" && e.operator !== "!=")) {
            this.error("set-comparison", `A set is compared with another set by = or !=, and otherwise by membership (in) or count`, e.span);
          }
          return BOOL;
        }
        if (left.k === "enum") this.enumValue(left.name, e.right);
        if (right.k === "enum") this.enumValue(right.name, e.left);
        if (!this.sameRows(left, right)) this.error("type-mismatch", `${describe(left)} and ${describe(right)} are never equal`, e.span);
        return BOOL;
      case "in":
      case "∈":
      case "∉":
        this.membership(right, left, e.right, e.left, e, e.operator);
        return BOOL;
      case "excludes":
        this.membership(left, right, e.left, e.right, e, e.operator);
        return BOOL;
      case "??":
        return left.k === "null" ? right : left;
      case "+":
      case "-":
        // On a set, + adds a member and - removes one.
        if (isMany(left) || left.k === "list") {
          const member = left.k === "list" ? left.of : ({ ...left, many: false } as Ty);
          const added = isMany(right) ? ({ ...right, many: false } as Ty) : right.k === "list" ? right.of : right;
          if (!this.sameRows(member, added)) this.error("type-mismatch", `${describe(left)} holds ${describe(member)}, not ${describe(added)}`, e.right.span);
          return left;
        }
        if (left.k === "value" && left.t === "Date") return right.k === "value" && right.t === "Date" && e.operator === "-" ? DURATION : DATE;
        if (left.k === "value" && left.t === "Duration" && right.k === "value" && right.t === "Date") return DATE;
        if (e.operator === "+" && ((left.k === "value" && left.t === "Text") || (right.k === "value" && right.t === "Text"))) return TEXT;
        return left.k === "value" ? { k: "value", t: left.t } : ANY;
      default:
        return left.k === "value" && right.k === "value" && left.t === "Int" && right.t === "Int" && e.operator !== "/" ? INT : NUMBER;
    }
  }

  condition(e: Expr, scope: Scope, ctx: Context): void {
    const ty = this.typeOf(e, scope, { ...ctx, action: false });
    if (ty.k === "any" || (ty.k === "value" && ty.t === "Bool" && !ty.many)) return;
    this.error("not-a-condition", `A condition is true or false, and this is ${describe(ty)}`, e.span);
  }

  /** Binds a binding's names in `inner`, and gives the type of its first: one row of its source. */
  private bindNames(b: Binding, outer: Scope, inner: Scope, ctx: Context): Ty {
    for (const { name, span } of [{ name: b.name, span: b.nameSpan }, ...(b.pair ? [b.pair] : [])]) {
      if (inner.get(name) || outer.get(name)) this.error("duplicate-name", `${name} is already bound here`, span);
      if ((BUILTIN_NAMES as readonly string[]).includes(name)) this.error("builtin-name", `${name} is a built-in name`, span);
    }
    if (b.pair?.name === b.name) this.error("duplicate-name", `${b.name} is already bound here`, b.pair.span);
    const ty = this.bindingType(b, inner, ctx);
    const pair = b.pair ? this.pairType(b, inner) : null;
    inner.set(b.name, { ty, kind: "binding" });
    if (b.pair) inner.set(b.pair.name, { ty: pair!, kind: "binding" });
    return ty;
  }

  /** What a binding's second name stands for: the fields of the n:m connection it ranges over. */
  private pairType(b: Binding, scope: Scope): Ty {
    const connection = b.source.kind === "field" ? this.connectionOf(b.source, scope) : undefined;
    if (connection) return { k: "row", model: connection };
    if (connection === undefined) this.error("pair-source", "A second name goes with a connection that is many on both sides, as in (person, pair) in g.editors", b.pair!.span);
    return ANY;
  }

  /** The n:m connection a path ends at: its name, undefined when it ends at something else, and null when its row isn't known. */
  private connectionOf(e: Extract<Expr, { kind: "field" }>, scope: Scope): string | null | undefined {
    const reported = this.diagnostics.length;
    const object = this.objectType(e.object, scope, { mutation: true, action: false });
    this.diagnostics.length = reported; // what it holds is reported where it is read
    if (object.k === "any" || (object.k === "row" && object.model.startsWith("#"))) return null;
    const field = object.k === "row" ? this.models.get(object.model)?.fields.get(e.name) : undefined;
    return field ? field.connection : object.k === "row" && object.model !== "Person" ? null : undefined;
  }

  /** The type of one row of a binding's source. */
  private bindingType(b: Binding, inner: Scope, ctx: Context): Ty {
    const source = this.typeOf(b.source, inner, ctx);
    switch (source.k) {
      case "row": return { k: "row", model: source.model };
      case "value": return { k: "value", t: source.t };
      case "enum": return { k: "enum", name: source.name };
      case "list": return source.of;
      case "any": return ANY;
      default:
        this.error("not-a-source", `${describe(source)} has no rows to range over`, b.source.span);
        return ANY;
    }
  }

  // ---------------------------------------------------------------- elements

  checkElement(el: Element, scope: Scope, inMutation = false, place: Place = { drawnElsewhere: true }): void {
    const ctx: Context = { mutation: inMutation, action: false };
    const seen = new Set<string>();
    for (const a of el.attributes) {
      if (seen.has(a.name)) this.error("duplicate-attribute", `${a.name} is given twice`, a.nameSpan);
      seen.add(a.name);
    }
    const get = (name: string) => el.attributes.find((a) => a.name === name);
    const otherwise = get("else");
    if (otherwise) {
      if (otherwise.value.kind !== "expr" || otherwise.value.expr.kind !== "element") {
        this.error("else-element", "else takes an element, beside which it is written", otherwise.span);
      } else this.checkElement(otherwise.value.expr.element, scope, inMutation, place);
    }
    const inner = scope.child();
    const forAttribute = get("for");
    if (forAttribute?.value.kind === "for") {
      for (const b of forAttribute.value.bindings) this.bindNames(b, scope, inner, ctx);
    }
    const where = get("where");
    if (where && !forAttribute) {
      this.error("where-without-for", "where goes with an each; without one, say if beside the element", where.nameSpan);
    }
    if (where?.value.kind === "where") for (const c of where.value.conditions) this.condition(c, inner, ctx);
    const ifAttribute = get("if");
    if (ifAttribute && forAttribute) {
      this.error("if-with-for", "An element has an each or an if; narrow what an each matches with where", ifAttribute.nameSpan);
    }
    if (ifAttribute?.value.kind === "if") for (const c of ifAttribute.value.conditions) this.condition(c, inner, ctx);
    const order = get("orderBy");
    if (order?.value.kind === "orderBy") for (const t of order.value.terms) this.typeOf(t.value, inner, ctx);
    const group = get("group");
    if (group) {
      if (!forAttribute) this.error("group-without-for", "group groups what an each matches", group.nameSpan);
      if (group.value.kind !== "expr") this.error("syntax", "group takes {expression}", group.span);
      else this.typeOf(group.value.expr, inner, ctx);
    }
    const limit = get("limit");
    if (limit) {
      if (limit.value.kind !== "expr") this.error("limit", "limit takes a number: limit 12", limit.span);
      else {
        const ty = this.typeOf(limit.value.expr, scope, ctx);
        if (ty.k !== "any" && !(ty.k === "value" && (ty.t === "Int" || ty.t === "Number") && !ty.many)) {
          this.error("limit", `limit takes a number, and this is ${describe(ty)}`, limit.value.expr.span);
        }
        const readsState = this.readsState(limit.value.expr, scope)
          || (forAttribute?.value.kind === "for" && forAttribute.value.bindings.some((b) => this.readsState(b.source, scope)))
          || (where?.value.kind === "where" && where.value.conditions.some((c) => this.readsState(c, inner)))
          || (order?.value.kind === "orderBy" && order.value.terms.some((t) => this.readsState(t.value, inner)));
        if (readsState) {
          this.error("limit-reads-state", "The host can't cut what it can't see: a limit's element can't filter or order by state; take the value as an input instead", limit.span);
        }
      }
    }
    const key = get("key");
    if (key?.value.kind === "expr") this.typeOf(key.value.expr, inner, ctx);
    for (const a of el.attributes) {
      if (["for", "where", "if", "orderBy"].includes(a.name) && a.value.kind !== a.name) {
        this.error("syntax", `${a.name} takes {…}`, a.span);
      }
    }
    this.elementType(el, inner, ctx, place);
    if (el.type === "Row" && place.section && forAttribute?.value.kind === "for" && where?.value.kind === "where") {
      this.move(el, place.section, forAttribute.value.bindings, where.value.conditions, inner);
    }
    const sections = el.type === "Section" && place.inList && forAttribute?.value.kind === "for" ? forAttribute.value.bindings : [];
    const inside: Place = {
      // A `Rows` draws its children as the cells of a line.
      parent: el.type === "Rows" ? "Row" : el.type,
      form: el.type === "Form" ? { action: this.calledMutation(el) } : place.form,
      drawnElsewhere: place.drawnElsewhere,
      inList: el.type === "List",
      ...(sections.length === 1 && !sections[0]!.pair ? { section: { element: el, name: sections[0]!.name } } : {}),
    };
    if (el.type === "List" || (el.type === "Section" && place.inList)) this.listLines(el);
    for (const child of el.children ?? []) {
      if (child.kind === "element") this.checkElement(child.element, inner, inMutation, inside);
      else if (child.kind === "text") this.textParts(child.parts, inner, ctx);
    }
  }

  /** What a `List` holds, or a `Section` in one: lines, and in a `Section` a heading above them. */
  private listLines(el: Element): void {
    const isSection = el.type === "Section";
    let isFirst = true;
    for (const child of el.children ?? []) {
      if (child.kind === "comment") continue;
      const isHeading = isSection && isFirst && child.kind === "element" && child.element.type !== "Section";
      isFirst = false;
      if (isHeading || (child.kind === "element" && (child.element.type === "Row" || (!isSection && child.element.type === "Section")))) continue;
      this.error("unexpected-children", isSection ? "A Section in a List holds a heading, and then Rows" : "A List holds Rows and Sections, and an else for when there are none",
        child.kind === "element" ? child.element.typeSpan : child.span);
    }
  }

  private textParts(parts: TextPart[], scope: Scope, ctx: Context): void {
    for (const part of parts) {
      if (typeof part === "string") continue;
      const ty = this.typeOf(part, scope, ctx);
      if (ty.k === "action" || ty.k === "record") this.error("not-text", `${describe(ty)} can't be shown as text`, part.span);
    }
  }

  private attributeType(a: Attribute, scope: Scope, ctx: Context): Ty {
    switch (a.value.kind) {
      case "bare": return BOOL;
      case "text": return this.typeOf(a.value.text, scope, ctx);
      case "expr": return this.typeOf(a.value.expr, scope, { ...ctx, action: true });
      default:
        this.error("syntax", `${a.name} is only for the language's own attribute`, a.span);
        return ANY;
    }
  }

  private elementType(el: Element, scope: Scope, ctx: Context, place: Place): void {
    const own = el.attributes.filter((a) => !LANGUAGE_ATTRIBUTES.has(a.name));
    const view = this.views.get(el.type);
    if (view) {
      const params = view.decl.params;
      for (const a of own) {
        const param = params.find((p) => p.name === a.name);
        const ty = this.attributeType(a, scope, ctx);
        if (!param) this.error("unknown-attribute", `${el.type} has no parameter ${a.name}`, a.nameSpan);
        else this.compatible(this.paramType(param.type), ty, a.value.kind === "expr" ? a.value.expr : a.value.kind === "text" ? a.value.text : { kind: "literal", value: true, span: a.span });
      }
      for (const p of params) {
        if (p.type?.arity === "optional" || p.type?.arity === "many") continue;
        if (!own.some((a) => a.name === p.name)) this.error("missing-attribute", `${el.type} needs ${p.name}`, el.typeSpan);
      }
      return;
    }
    const type = Object.hasOwn(ELEMENT_TYPES, el.type) ? ELEMENT_TYPES[el.type]! : undefined;
    if (!type) {
      this.error("unknown-element", `${el.type} is neither a view in scope nor an element type`, el.typeSpan);
      for (const a of own) this.attributeType(a, scope, ctx);
      return;
    }
    if (el.type === "Form") this.form(el, place);
    const isControl = isControlElement(el);
    if (isControl) this.control(el, scope, ctx, place);
    for (const a of own) {
      // A control's action is checked with what it shows, and a form's as a form.
      if (a.name === "do" && (isControl || (el.type === "Form" && !this.calledMutation(el)))) continue;
      const kind = Object.hasOwn(type.attributes, a.name) ? type.attributes[a.name] : undefined;
      if (kind && (el.type !== "Text" || isControl)) this.attributeKind(el, a, kind, scope, ctx);
      else this.layoutAttribute(el, a, scope, ctx, place);
    }
    for (const names of type.requires ?? []) {
      if (!own.some((a) => names.includes(a.name))) this.error("missing-attribute", `${el.type} needs ${names.join(" or ")}`, el.typeSpan);
    }
    if (el.type === "Button" && !place.form && !place.drawnElsewhere && !own.some((a) => a.name === "do")) {
      this.error("missing-attribute", "A Button outside a Form needs a do", el.typeSpan);
    }
    if (type.attributes.icon && type.requires?.[0]?.[0] !== "label" && own.some((a) => a.name === "icon") && !el.children?.length) {
      this.error("missing-attribute", `An icon needs words beside it, so ${el.type} needs its label between its tags`, el.typeSpan);
    }
    const stray = el.children?.find((c) => c.kind === "element" ? type.holds !== "elements" : c.kind === "text" && (type.holds === "nothing" || (el.type === "Text" && isControl)));
    if (stray) {
      this.error("unexpected-children", type.holds === "text" && !isControl ? "Text holds only text; put elements beside it in a Row" : `${el.type}${isControl && el.type === "Text" ? " with a do or name shows its value, and" : ""} holds nothing between its tags`,
        stray.kind === "element" ? stray.element.typeSpan : stray.span);
    }
  }

  /** What an attribute's value must be, by its kind. */
  private attributeKind(el: Element, a: Attribute, kind: AttributeKind, scope: Scope, ctx: Context): void {
    const expected = chooses(el) && (a.name === "value" || a.name === "initial") ? this.pickerEnums.get(el) : undefined;
    if (a.value.kind === "expr" && (kind === "do" || (kind === "then" && actionLine(a.value.expr)))) {
      this.action(a.value.expr, scope, ctx);
      return;
    }
    const ty = kind === "do" || kind === "then" ? this.attributeType(a, scope, ctx)
      : a.value.kind === "expr" ? this.valueOf(a.value.expr, scope, { ...ctx, action: false }, expected ? { k: "enum", name: expected } : undefined)
        : this.attributeType(a, scope, ctx);
    if (ty.k === "any") return;
    const wrong = (wanted: string) => this.error("type-mismatch", `${a.name} takes ${wanted}, and this is ${describe(ty)}`, a.span);
    switch (kind) {
      case "any": return;
      case "do": this.error("not-an-action", NOT_AN_ACTION, a.span); return;
      case "then": if (ty.k !== "action" && !(ty.k === "value" && !ty.many)) this.error("not-an-action", "then takes an action or a link", a.span); return;
      case "value": if ((ty.k !== "value" && ty.k !== "enum" && ty.k !== "null") || isMany(ty) || a.value.kind === "bare") wrong("one value"); return;
      case "link": if (ty.k === "row" && !ty.many) return; if ((ty.k !== "value" && ty.k !== "null") || isMany(ty) || a.value.kind === "bare") wrong("an address or a row"); return;
      case "bool": if (!(ty.k === "value" && ty.t === "Bool" && !ty.many)) wrong("true or false"); return;
      case "number": if (!(ty.k === "value" && (ty.t === "Int" || ty.t === "Number") && !ty.many)) wrong("a number"); return;
      case "person": if (ty.k !== "null" && !(ty.k === "row" && !ty.many && (ty.model === "Person" || ty.model.startsWith("#")))) wrong("a person"); return;
      case "people": if (ty.k !== "null" && ty.k !== "list" && !(ty.k === "row" && (ty.model === "Person" || ty.model.startsWith("#")))) wrong("people"); return;
      case "rows": if (!isMany(ty) && ty.k !== "list") wrong("rows or values to count"); return;
      case "options": if (!isMany(ty) && ty.k !== "list") wrong("a list"); return;
    }
  }

  /** An attribute that lays its element out, or one the element doesn't take. */
  private layoutAttribute(el: Element, a: Attribute, scope: Scope, ctx: Context, place: Place): void {
    const text = () => {
      if (a.value.kind !== "text") return null;
      const parts = a.value.text.parts;
      return parts.every((p) => typeof p === "string") ? parts.join("") : null;
    };
    const ty = this.attributeType(a, scope, { ...ctx, action: false });
    switch (a.name) {
      case "spacing":
        if (!SPACED.has(el.type)) break;
      // falls through
      case "padding": {
        const step = text();
        if (step === null || !(STEPS as readonly string[]).includes(step)) this.error("attribute-value", `${a.name} is one of ${STEPS.map((s) => `"${s}"`).join(", ")}`, a.span);
        return;
      }
      case "minWidth":
      case "maxWidth": {
        const width = text();
        if (width === null || !WIDTH.test(width)) this.error("attribute-value", `${a.name} is a width in em, such as "40em"`, a.span);
        return;
      }
      case "style":
        if (a.value.kind === "bare" || (ty.k !== "any" && ty.k !== "null" && !(ty.k === "value" && ty.t === "Text" && !ty.many))) this.error("attribute-value", "style names a role, such as \"heading\"", a.span);
        return;
      case "grow":
        if (place.parent && place.parent !== "Row" && !DOWN.has(place.parent)) break;
        if (a.value.kind !== "bare" && ty.k !== "any" && !(ty.k === "value" && (ty.t === "Int" || ty.t === "Number") && !ty.many)) this.error("attribute-value", "grow is bare or a number: grow={2}", a.span);
        return;
      default: {
        const goes = Object.hasOwn(PLACEMENTS, a.name) ? PLACEMENTS[a.name] : undefined;
        if (!goes) break;
        const inRow = place.parent === "Row";
        if (place.parent && !(inRow ? goes !== "down" : goes !== "row" && DOWN.has(place.parent))) {
          const where = goes === "row" ? "a child of a Row" : goes === "down" ? "what is drawn from top to bottom" : "a child of a Row, or what is drawn from top to bottom";
          this.error("unknown-attribute", `${a.name} places ${where}, and this is ${place.parent.startsWith("#") ? "not in a Row" : `in a ${place.parent}`}`, a.nameSpan);
        } else if (a.value.kind !== "bare" && ty.k !== "any" && !(ty.k === "value" && ty.t === "Bool" && !ty.many)) {
          this.error("attribute-value", `${a.name} is bare, or true or false`, a.span);
        }
        return;
      }
    }
    this.error("unknown-attribute", `${el.type} takes no ${a.name}`, a.nameSpan);
  }

  /**
   * What an action does: a mutation call, or one fact to make so, about a row or about the
   * view's state. `blank` is the type of what a control's reader gives it, where one does.
   */
  private action(e: Expr, scope: Scope, ctx: Context, blank?: Ty): void {
    const reader = blank ? scope.child() : scope;
    if (blank) reader.set(BLANK, { ty: blank, kind: "blank" });
    const blanks = e.kind === "call" ? e.args.filter((a) => holds(a.value, isBlank)) : [];
    if (blanks.length > 1) this.error("blank", "A control fills in one blank", blanks[1]!.value.span);
    const line = actionLine(e);
    if (!line) {
      const ty = this.typeOf(e, reader, { ...ctx, action: true, before: true });
      if (ty.k !== "action" && ty.k !== "any") this.error("not-an-action", NOT_AN_ACTION, e.span);
      const given = blanks[0];
      if (!blank || !given || e.kind !== "call") return;
      const decl = this.mutations.get(e.callee)?.decl;
      const fills = given.name ?? decl?.params[e.args.indexOf(given)]?.name;
      if (isBlank(given.value)) {
        if (fills) this.actions.set(e, { kind: "call", fills });
      } else this.unnamed(e, { kind: "fact", negated: false, call: e }, reader);
      return;
    }
    if (line.kind === "state") {
      const bound = scope.get(line.name)?.kind;
      if (bound !== "state" && bound !== "keep") this.error("set-target", `${line.name} isn't a state or keep value of this view, or a row's field`, e.span);
      this.readsItself({ kind: "name", name: line.name, span: e.span }, line.value);
      this.typeOf(line.value, reader, { ...ctx, action: false, before: true });
      this.actions.set(e, { kind: "state", name: line.name, value: isBlank(line.value) ? null : line.value });
      return;
    }
    this.lines([{ ...line, span: e.span, blankBefore: false, comments: [] }], reader, { mutation: true, action: false }, null, null, []);
    this.unnamed(e, line, reader);
  }

  /** Keeps what moving a line to another `Section` does, where its conditions say, as an unnamed mutation. */
  private move(el: Element, section: { element: Element; name: string }, bindings: Binding[], where: Expr[], scope: Scope): void {
    let isFixed = false;
    for (const b of bindings) walk(b.source, (x) => { if (x.kind === "name" && x.name === section.name) isFixed = true; });
    if (isFixed || bindings.some((b) => b.name === section.name || b.pair?.name === section.name)) return;
    const actions = moveActions(where, section.name);
    if (!actions) return;
    const lines = actions.flatMap((e): Line[] => {
      const line = actionLine(e);
      return line && line.kind !== "state" ? [{ ...line, span: e.span, blankBefore: false, comments: [] }] : [];
    });
    const reported = this.diagnostics.length;
    const reader = scope.child();
    reader.set(BLANK, { ty: scope.get(section.name)?.ty ?? ANY, kind: "blank" });
    this.lines(lines, reader, { mutation: true, action: false }, null, null, []);
    const params = this.paramsOf(actions, reader);
    // Conditions that no mutation can make so are still good conditions.
    const isRefused = lines.length < actions.length || this.diagnostics.length > reported;
    this.diagnostics.length = reported;
    if (isRefused) return;
    const name = `move:${el.span.line}:${el.span.column}`;
    this.mutations.set(name, { decl: { kind: "mutation", name, nameSpan: el.typeSpan, params: [...params.values()], body: lines, span: el.span }, from: this.source.path });
    this.moves.set(el, { name, args: [...params.keys()].filter((n) => n !== BLANK) });
    const takes = this.takes.get(section.element) ?? { name: section.name, moves: [] };
    takes.moves.push(name);
    this.takes.set(section.element, takes);
  }

  /** The names some actions use, as an unnamed mutation's parameters. */
  private paramsOf(actions: Expr[], scope: Scope): Map<string, Param> {
    const params = new Map<string, Param>();
    for (const e of actions) walk(e, (x) => {
      if (x.kind !== "name" || params.has(x.name)) return;
      const bound = scope.get(x.name);
      if (!bound) return;
      const type = this.refOf(bound.ty);
      if (type === null) this.error("not-an-action", `${x.name} can't be given to an action on its own; write this as a mutation`, x.span);
      params.set(x.name, { name: x.name, span: x.span, ...(type ? { type: { ...type, span: x.span } } : {}) });
    });
    return params;
  }

  /** Keeps an action's one line as an unnamed mutation, its parameters the names the line uses. */
  private unnamed(e: Expr, line: LineBody, scope: Scope): void {
    const params = this.paramsOf([e], scope);
    const name = `do:${e.span.line}:${e.span.column}`;
    const decl: MutationDecl = { kind: "mutation", name, nameSpan: e.span, params: [...params.values()], body: [{ ...line, span: e.span, blankBefore: false, comments: [] }], span: e.span };
    this.mutations.set(name, { decl, from: this.source.path });
    this.actions.set(e, { kind: "line", name, args: [...params.keys()].filter((n) => n !== BLANK), ...(params.has(BLANK) ? { fills: BLANK } : {}) });
  }

  /** How a parameter says a type: undefined for one that isn't known, and null for one no parameter has. */
  private refOf(ty: Ty): Omit<TypeRef, "span"> | null | undefined {
    const arity = isMany(ty) ? "many" : "optional";
    switch (ty.k) {
      case "value": return { name: ty.t, arity };
      case "enum": return ty.name.startsWith("#") ? undefined : { name: ty.name, arity };
      case "row": return ty.model.startsWith("#") || this.models.get(ty.model)?.kind === "connection" ? null : { name: ty.model, arity };
      case "list": { const of = this.refOf(ty.of); return of ? { ...of, arity: "many" } : of; }
      case "any": case "null": return undefined;
      default: return null;
    }
  }

  /** A line can't say what it sets by what it sets: `p.likes = p.likes + 1` is never so. */
  private readsItself(target: Expr, value: Expr): void {
    const name = pathText(target);
    const before = new Set<Expr>();
    walk(value, (x) => x.kind === "unary" && x.operator === "^" && before.add(x.operand));
    walk(value, (x) => {
      if (x.kind === target.kind && pathText(x) === name && !before.has(x)) {
        this.error("reads-itself", `${name} is what this sets; for its value from before, write ^${name}`, x.span);
      }
    });
  }

  /**
   * What a control whose change goes through a mutation shows: what makes the one line that
   * sets a fact to that parameter alone so now, in the call's own terms.
   */
  private shownThrough(call: Call, decl: MutationDecl, param: string): Expr | null {
    const facts = decl.body.flatMap((line): Expr[] => {
      const gives = line.kind === "set" ? line.value : line.kind === "pair" || line.kind === "fact" ? line.when : undefined;
      if (gives?.kind !== "name" || gives.name !== param) return [];
      if (line.kind === "set") return [line.target];
      if (line.kind === "pair" && line.args.length === 1) return [{ kind: "binary", operator: "in", left: line.args[0]!.value, right: line.target, span: line.span }];
      return line.kind === "fact" ? [asked({ kind: "row", call: line.call }, line.span, line.span)] : [];
    });
    if (facts.length !== 1) return null;
    const args = new Map(decl.params.map((p, i): [string, Expr] => [p.name,
      (call.args.find((a) => a.name === p.name) ?? (call.args[i]?.name ? undefined : call.args[i]))?.value ?? { kind: "literal", value: null, span: call.span }]));
    let known = true;
    walk(facts[0]!, (x) => {
      if (x.kind === "name" && !x.name.startsWith("#") && (x.name === param || (!args.has(x.name) && x.name !== "me" && !this.models.has(x.name)))) known = false;
      if (x.kind === "call" && !x.as) known = false;
    });
    return known ? replaced(facts[0]!, (x) => (x.kind === "name" ? args.get(x.name) : undefined)) : null;
  }

  /** The mutation call an element's `do` holds. */
  private calledMutation(el: Element): { decl: MutationDecl; call: Call } | null {
    const value = el.attributes.find((a) => a.name === "do")?.value;
    if (value?.kind !== "expr" || value.expr.kind !== "call") return null;
    const mutation = this.mutations.get(value.expr.callee);
    return mutation ? { decl: mutation.decl, call: value.expr } : null;
  }

  /** The parameters a call gives itself. */
  private givenIn(call: Call, decl: MutationDecl): Set<string> {
    return new Set(call.args.flatMap((a, i) => a.name ?? decl.params[i]?.name ?? []));
  }

  /** A form: its named controls give its action's parameters. */
  private form(el: Element, place: Place): void {
    if (place.form) this.error("nested-form", "A Form can't be inside another", el.typeSpan);
    const action = el.attributes.find((a) => a.name === "do");
    if (!action) return;
    const called = this.calledMutation(el);
    if (!called) {
      this.error("form-action", "A Form's do is a call of one mutation: do={addPractice(guide: g)}", action.span);
      return;
    }
    const names = new Set<string>();
    const given = this.givenIn(called.call, called.decl);
    const gather = (e: Element, drawnBy: Element | null, from: readonly string[]): void => {
      const view = this.views.get(e.type)?.decl;
      if (view) {
        // A control can sit in a view the form draws.
        if (view.body && !from.includes(e.type)) gather(view.body, drawnBy ?? e, [...from, e.type]);
        return;
      }
      const name = this.controlName(e);
      if (name) {
        names.add(name);
        const at = drawnBy?.typeSpan ?? e.attributes.find((a) => a.name === "name")!.span;
        if (given.has(name)) this.error("arguments", `The form already gives ${name} in its do`, at);
        else if (drawnBy && !called.decl.params.some((p) => p.name === name)) this.error("arguments", `${called.decl.name} has no parameter ${name}, which ${drawnBy.type} gives`, at);
      }
      inside(e, drawnBy, from);
    };
    const inside = (e: Element, drawnBy: Element | null, from: readonly string[]) => {
      const otherwise = e.attributes.find((a) => a.name === "else")?.value;
      if (otherwise?.kind === "expr" && otherwise.expr.kind === "element") gather(otherwise.expr.element, drawnBy, from);
      for (const child of e.children ?? []) if (child.kind === "element") gather(child.element, drawnBy, from);
    };
    inside(el, null, []);
    this.supplied.set(called.call, names);
  }

  /** The parameter a control names, when it is written as text. */
  private controlName(el: Element): string | null {
    if (!isControlElement(el)) return null;
    const value = el.attributes.find((a) => a.name === "name")?.value;
    if (value?.kind !== "text" || !value.text.parts.every((p) => typeof p === "string")) return null;
    return value.text.parts.join("");
  }

  /** A control: what its value is, and where a change goes. */
  private control(el: Element, scope: Scope, ctx: Context, place: Place): void {
    const get = (name: string) => el.attributes.find((a) => a.name === name);
    const value = get("value"), name = get("name"), action = get("do"), initial = get("initial");
    if (value && name) this.error("control-binding", "A control shows a value, or has a name in its form, not both", name.span);
    if (!action && !name) this.error("missing-attribute", `${el.type} needs a do, or a name in its form`, el.typeSpan);
    if (initial && !name) this.error("control-binding", "initial starts a form's control, which has a name", initial.span);
    let ty: Ty = ANY;
    if (name) {
      if (action) this.error("control-binding", "A form's control gives its value to the form's action and has no do of its own", action.span);
      if (!place.form && !place.drawnElsewhere) this.error("control-binding", "name gives a Form's parameter, and this isn't in a Form", name.span);
      const param = this.controlName(el);
      if (param === null) this.error("attribute-value", "name is a parameter's name, written as text", name.span);
      else if (place.form?.action) {
        const { decl, call } = place.form.action;
        const declared = decl.params.find((p) => p.name === param);
        if (!declared) this.error("arguments", `${decl.name} has no parameter ${param}`, name.span);
        // One the action already gives is reported with the form.
        else if (!this.givenIn(call, decl).has(param)) ty = this.paramType(declared.type);
      }
    } else if (action?.value.kind === "expr") {
      const does = action.value.expr;
      const line = actionLine(does);
      let shown: Expr | null = value?.value.kind === "expr" ? value.value.expr : null;
      if (line) {
        if (value) this.error("control-binding", "A control shows what makes its fact so; leave out its value", value.span);
        if (does.kind === "binary" && isBlank(does.right) && !holds(does.left, isBlank)) this.shown.set(el, shown = does.left);
        else {
          this.error("control-action", "A control's do is a fact with a blank after =, such as do={g.name = _}", action.span);
          return;
        }
      } else {
        const called = this.calledMutation(el);
        const given = called?.call.args.filter((a) => holds(a.value, isBlank)) ?? [];
        if (!called || !given.length) {
          this.error("control-action", "A control's do leaves a blank to the reader: do={g.name = _}, or do={rename(g, name: _)}", action.span);
          return;
        }
        const param = given[0]!.name ?? called.decl.params[called.call.args.indexOf(given[0]!)]?.name;
        if (!shown && param) {
          shown = this.shownThrough(called.call, called.decl, param);
          if (shown) this.shown.set(el, shown);
          else if (called.decl.params.some((p) => p.name === param)) this.error("missing-attribute", `${called.decl.name} doesn't say what ${param} is now in one line of its own, so ${el.type} needs a value`, el.typeSpan);
        }
      }
      if (shown) {
        const reported = this.diagnostics.length;
        ty = this.typeOf(shown, scope, { ...ctx, action: false });
        this.diagnostics.length = reported; // reported with the attribute
      }
      this.action(does, scope, ctx, ty);
    }
    if (get("then") && !action) this.error("control-binding", "then follows an action", get("then")!.span);
    if (ty.k === "any") {
      if (el.type === "Picker" && !get("options") && !place.form && name) this.error("missing-attribute", "Picker needs options here", el.typeSpan);
      return;
    }
    const fits = el.type === "Toggle" ? ty.k === "value" && ty.t === "Bool" && !ty.many
      : chooses(el) ? !isMany(ty)
        : ty.k === "null" || (ty.k === "value" && ty.t !== "Bool" && !ty.many);
    if (!fits) this.error("type-mismatch", `A ${el.type === "Text" ? "Text" : el.type} can't change ${describe(ty)}`, (name ?? value ?? action)!.span);
    if (chooses(el) && !get("options")) {
      if (ty.k === "enum" && !ty.name.startsWith("#")) this.pickerEnums.set(el, ty.name);
      else if (el.type === "Bullet") this.error("type-mismatch", "A Bullet's do gives a field of an enum type", el.typeSpan);
      else this.error("missing-attribute", "Picker needs options, unless its value is of an enum type", el.typeSpan);
    }
  }

  /** True when `e` reads state: a `state` or `keep` name, a state table, or a row of one. */
  readsState(e: Expr, scope: Scope): boolean {
    let found = false;
    walk(e, (x) => {
      if (x.kind !== "name") return;
      const bound = scope.get(x.name);
      if (bound) {
        if (bound.kind === "state" || bound.kind === "keep") found = true;
        else if (bound.ty.k === "row" && this.isStateModel(bound.ty.model)) found = true;
      } else if (this.isStateModel(x.name)) found = true;
    });
    return found;
  }

  // ---------------------------------------------------------------- declarations

  private paramsScope(params: Param[], scope: Scope): void {
    for (const p of params) {
      if (scope.get(p.name)) this.error("duplicate-name", `${p.name} is already a parameter`, p.span);
      if ((BUILTIN_NAMES as readonly string[]).includes(p.name)) this.error("builtin-name", `${p.name} is a built-in name`, p.span);
      scope.set(p.name, { ty: this.typeOfRef(p.type), kind: "param" });
    }
  }

  private checkView(decl: ViewDecl, name: string): CheckedView {
    const scope = new Scope();
    this.paramsScope(decl.params, scope);
    for (const condition of decl.rows?.where ?? []) this.condition(condition, scope, { mutation: false, action: false });
    if (decl.data) {
      for (const named of decl.lets ?? []) this.checkLet(named, scope);
      this.checkData(decl.data, scope, null);
      return { name, params: decl.params.map((p) => this.param(p)), state: [], events: [], plan: null, data: this.planner.data(decl.data, scope) };
    }
    const state: CheckedView["state"] = [];
    const events: string[] = [];
    const lets = (at: number) => { for (const named of decl.lets ?? []) if (named.at === at) this.checkLet(named, scope); };
    for (const [i, line] of decl.lines.entries()) {
      if (line.kind === "let") continue; // written out
      lets(i);
      if (line.kind === "on" || line.kind === "every") {
        this.action(line.action, scope, { mutation: false, action: false });
        events.push(line.kind === "on" ? `on ${line.event}${line.detail !== undefined ? " " + JSON.stringify(line.detail) : ""}` : `every ${line.text}`);
        continue;
      }
      if (scope.get(line.name)) this.error("duplicate-name", `${line.name} is already declared in this view`, line.nameSpan);
      if (line.type?.arity === "many") this.error("type-mismatch", `${line.name} holds one value`, line.type.span);
      const declared = line.type ? this.typeOfRef(line.type) : undefined;
      const ty = this.valueOf(line.value, scope, { mutation: false, action: false }, declared);
      if (declared) this.compatible(declared, ty, line.value);
      scope.set(line.name, { ty: { ...(declared ?? ty), many: false } as Ty, kind: line.kind });
      state.push({ name: line.name, kind: line.kind, ...(line.type ? { type: line.type.name } : {}) });
    }
    lets(decl.lines.length);
    if (decl.body) this.checkElement(decl.body, scope, false, { drawnElsewhere: decl.name !== null });
    return {
      name,
      params: decl.params.map((p) => this.param(p)),
      state,
      events,
      plan: decl.body ? this.planner.element(decl.body, scope) : null,
      ...(decl.rows?.where.length ? { where: this.planner.conditions(decl.rows.where, scope) } : {}),
    };
  }

  /** Checks what a `let` names, whether or not anything uses it. */
  private checkLet(named: { rows?: RowsOf; value?: Expr }, scope: Scope): void {
    const ctx: Context = { mutation: false, action: false };
    if (named.value) this.letType(named.value, scope, ctx);
    if (!named.rows) return;
    const { binding, where, orderBy, limit } = named.rows;
    const inner = scope.child();
    this.bindNames(binding, scope, inner, ctx);
    for (const condition of where) this.condition(condition, inner, ctx);
    for (const term of orderBy) this.typeOf(term.value, inner, ctx);
    if (!limit) return;
    const ty = this.typeOf(limit, scope, ctx);
    if (ty.k !== "any" && !(ty.k === "value" && (ty.t === "Int" || ty.t === "Number") && !ty.many)) {
      this.error("limit", `limit takes a number, and this is ${describe(ty)}`, limit.span);
    }
  }

  private letType(value: Expr, scope: Scope, ctx: Context): Ty {
    const ty = this.typeOf(value, scope, ctx);
    if (ty.k === "action" || ty.k === "element" || ty.k === "record") this.error("let-value", `A let names rows, a condition or a value, and this is ${describe(ty)}`, value.span);
    return ty;
  }

  /** What calling a `let` of a file's gives: its value's type, or true or false for several conditions. */
  private callGives(decl: RuleDecl): Ty {
    const only = decl.let && !decl.rows && decl.body.filter((line) => line.kind === "condition");
    if (!only || only.length !== 1 || this.giving.has(decl)) return BOOL;
    this.giving.add(decl);
    const reported = this.diagnostics.length; // reported where it is declared
    const scope = new Scope();
    for (const p of decl.params) scope.set(p.name, { ty: this.paramType(p.type), kind: "param" });
    const ty = this.typeOf(only[0]!.condition, scope, { mutation: false, action: false });
    this.diagnostics.length = reported;
    this.giving.delete(decl);
    return ty;
  }

  /** Checks a data view's record; `about` is the row its bare fields are of, or null at the top. */
  private checkData(record: DataRecord, scope: Scope, about: Ty | null): void {
    const ctx: Context = { mutation: false, action: false };
    const keys = new Set<string>();
    if (about) {
      scope = scope.child();
      scope.set("#row", { ty: about, kind: "binding" });
    }
    // A path whose first name nothing binds starts at the row the braces are about, as a
    // bare field does.
    const fromRow = (e: Expr): Expr => {
      if (e.kind === "field") return { ...e, object: fromRow(e.object) };
      if (e.kind !== "name" || !about || !this.unresolved(e.name, scope)) return e;
      const model = about.k === "row" || about.k === "enum" ? this.models.get(about.k === "row" ? about.model : about.name) : undefined;
      if (about.k !== "any" && model && model.kind !== "person" && !model.fields.has(e.name)) return e;
      record.relative = true;
      return { kind: "field", object: { kind: "name", name: "#row", span: e.span }, name: e.name, nameSpan: e.span, span: e.span };
    };
    const follow = (ty: Ty, inner: DataRecord, what: string, span: Span) => {
      if (isMany(ty)) this.error("to-many-path", `${what} reaches many rows; give a list of records: [ { … } ], with | each x in ${what} beside the record`, span);
      if (ty.k === "any") this.checkData(inner, scope, { k: "any" });
      else if (ty.k === "enum" && !ty.name.startsWith("#")) this.checkData(inner, scope, { k: "enum", name: ty.name });
      else if (ty.k !== "row" || ty.model.startsWith("#")) this.error("not-a-relationship", `${what} is ${describe(ty)}, not a relationship to follow`, span);
      else this.checkData(inner, scope, { k: "row", model: ty.model });
    };
    for (const entry of record.entries) {
      if (entry.kind === "comment") continue;
      const key = entry.kind === "field" ? entry.name : entry.key;
      const keySpan = entry.kind === "field" ? entry.nameSpan : entry.keySpan;
      if (keys.has(key)) this.error("duplicate-key", `${key} is given twice`, keySpan);
      keys.add(key);
      switch (entry.kind) {
        case "path": {
          entry.value = fromRow(entry.value);
          if (entry.value.kind !== "name" && entry.value.kind !== "field") {
            this.error("not-a-relationship", "A record follows a path: key: path { … }", entry.value.span);
            break;
          }
          const text = pathText(entry.value);
          follow(this.typeOf(entry.value, scope, ctx), entry.record, text, entry.value.span);
          break;
        }
        case "value": {
          entry.value = fromRow(entry.value);
          const ty = this.typeOf(entry.value, scope, ctx);
          if (ty.k === "action" || ty.k === "element") this.error("not-data", `A data view returns values, and this is ${describe(ty)}`, entry.value.span);
          break;
        }
        case "field": {
          if (!about) {
            this.error("data-entry-key", `The outermost braces are about no row; write ${key}: and a value`, keySpan);
            break;
          }
          const ty = this.field(about, entry.name, entry.nameSpan);
          if (entry.record) follow(ty, entry.record, entry.name, entry.nameSpan);
          break;
        }
        case "record": {
          const get = (name: string) => entry.attributes.find((a) => a.name === name);
          const seen = new Set<string>();
          for (const a of entry.attributes) {
            if (seen.has(a.name)) this.error("duplicate-attribute", `${a.name} is given twice`, a.nameSpan);
            seen.add(a.name);
            if (!DATA_ATTRIBUTES.has(a.name)) this.error("unknown-attribute", `A data view's record takes an each or an if beside it, not ${a.name}`, a.nameSpan);
            else if (a.name !== "limit" && a.value.kind !== a.name) this.error("syntax", `${a.name} takes {…}`, a.span);
            else if (a.name === "limit" && a.value.kind !== "expr") this.error("limit", "limit takes a number: limit 12", a.span);
          }
          const inner = scope.child();
          let row: Ty | null = about;
          const forAttribute = get("for");
          if (!forAttribute && !get("if") && !get("where")) this.error("list-without-for", "A list of records has an each beside the record: [ { … } ], with | each g in Guide", entry.keySpan);
          if (forAttribute?.value.kind === "for") {
            // The record is about the first name's row.
            row = forAttribute.value.bindings.map((b) => this.bindNames(b, scope, inner, ctx))[0]!;
          }
          const where = get("where");
          if (where && !forAttribute) this.error("where-without-for", "where goes with an each; without one, say if beside the record", where.nameSpan);
          if (where?.value.kind === "where") for (const c of where.value.conditions) this.condition(c, inner, ctx);
          const ifAttribute = get("if");
          if (ifAttribute && forAttribute) this.error("if-with-for", "A record has an each or an if; narrow what an each matches with where", ifAttribute.nameSpan);
          if (ifAttribute?.value.kind === "if") for (const c of ifAttribute.value.conditions) this.condition(c, inner, ctx);
          const order = get("orderBy");
          if (order?.value.kind === "orderBy") for (const t of order.value.terms) this.typeOf(t.value, inner, ctx);
          const limit = get("limit");
          if (limit?.value.kind === "expr") {
            const ty = this.typeOf(limit.value.expr, scope, ctx);
            if (ty.k !== "any" && !(ty.k === "value" && (ty.t === "Int" || ty.t === "Number") && !ty.many)) {
              this.error("limit", `limit takes a number, and this is ${describe(ty)}`, limit.value.expr.span);
            }
          }
          this.checkData(entry.record, inner, row);
          break;
        }
      }
    }
  }

  private param(p: Param): CheckedParam {
    return { name: p.name, type: p.type?.name ?? "Text", arity: p.type?.arity ?? "one" };
  }

  private checkRule(decl: RuleDecl): void {
    const scope = new Scope();
    this.paramsScope(decl.params, scope);
    if (decl.rows) return this.checkLet(decl, scope);
    const conditions = decl.body.flatMap((line) => (line.kind === "condition" ? [line.condition] : []));
    if (decl.let && conditions.length === 1) {
      this.letType(conditions[0]!, scope, { mutation: false, action: false });
      return;
    }
    for (const condition of conditions) this.condition(condition, scope, { mutation: false, action: false });
    if (!decl.body.some((line) => line.kind === "condition")) this.error("empty-rule", `${decl.name} has no conditions`, decl.nameSpan);
  }

  private ruleCycles(): void {
    const calls = (decls: RuleDecl[]) => {
      const names = new Set<string>();
      for (const d of decls) {
        for (const line of d.body) {
          if (line.kind === "condition") walk(line.condition, (x) => x.kind === "call" && this.rules.has(x.callee) && names.add(x.callee));
        }
      }
      return names;
    };
    const reported = new Set<string>();
    const visit = (name: string, stack: string[]) => {
      if (stack.includes(name)) {
        if (!reported.has(name)) {
          reported.add(name);
          const decl = this.rules.get(name)!.decls[0]!;
          if (this.rules.get(name)!.from === this.source.path) {
            this.error("rule-recursion", `${name} refers to itself (${[...stack.slice(stack.indexOf(name)), name].join(" → ")})`, decl.nameSpan);
          }
        }
        return;
      }
      for (const next of calls(this.rules.get(name)!.decls)) visit(next, [...stack, name]);
    };
    for (const name of this.rules.keys()) visit(name, []);
  }

  // ---------------------------------------------------------------- mutations

  private checkMutation(decl: MutationDecl): CheckedMutation {
    const scope = new Scope();
    this.paramsScope(decl.params, scope);
    const reads = new Set<string>();
    const ctx: Context = { mutation: true, action: false, reads };
    for (const p of decl.params) {
      const model = p.type ? this.models.get(p.type.name) : undefined;
      if (model && model.kind !== "enum") reads.add(model.name);
    }
    if (decl.rowAction) {
      const { model, op, span } = decl.rowAction;
      if (this.models.get(model)?.kind !== "data") this.error("unknown-model", `${model} is not a table of a bound schema`, span);
      if (!ROW_OPS.includes(op)) this.error("row-action", `A row action is one of ${ROW_OPS.join(", ")}`, span);
      else if (op !== "create" && decl.params[0]?.type?.name !== model) {
        this.error("row-action", `The ${op} action's first parameter is the row: (row ${model})`, span);
      }
    }
    const lets: CheckedMutation["lets"] = [];
    this.lines(decl.body, scope, ctx, decl, null, lets);
    const effects = this.effectsOf(decl.name, []);
    return {
      name: decl.name,
      params: decl.params.map((p) => this.param(p)),
      ...(decl.rowAction ? { rowAction: { model: decl.rowAction.model, op: decl.rowAction.op } } : {}),
      writes: effects.writes,
      lets,
      errors: effects.errors,
      reads: [...reads].sort(),
    };
  }

  /** Checks a block of mutation lines; `block` is the `if` or `for` holding them, if any. */
  private lines(list: Line[], outer: Scope, ctx: Context, decl: MutationDecl | null, block: "if" | "for" | null, lets: CheckedMutation["lets"]): void {
    const scope = outer.child();
    // Every line reads the rows as they were before the mutation, so a block's let names are
    // usable on any of its lines and in the blocks inside it.
    for (const line of list) {
      if (line.kind !== "fact" || !line.name) continue;
      if (scope.get(line.name)) this.error("duplicate-name", `${line.name} is already declared in this mutation`, line.nameSpan);
      if ((BUILTIN_NAMES as readonly string[]).includes(line.name)) this.error("builtin-name", `${line.name} is a built-in name`, line.nameSpan);
      const model = this.models.get(line.call.callee);
      scope.set(line.name, { ty: model && model.kind !== "enum" ? { k: "row", model: model.name } : ANY, kind: "let" });
      if (model) lets.push({ name: line.name, table: model.name });
    }
    const errors = list.filter((l) => l.kind === "error");
    if (errors.length) {
      if (block !== "if") this.error("error-outside-if", "A public error goes in an if block that says when it applies", errors[0]!.span);
      else if (list.some((l) => l.kind !== "error" && l.kind !== "comment") || errors.length > 1) {
        this.error("error-not-alone", "A block holding an error holds nothing else", errors[0]!.span);
      }
    }
    const written = new Map<string, Span>();
    for (const line of list) {
      switch (line.kind) {
        case "comment":
        case "error":
          break;
        case "if":
          this.condition(line.condition, scope, ctx);
          this.lines(line.body, scope, ctx, decl, "if", lets);
          break;
        case "for": {
          const inner = scope.child();
          for (const b of line.bindings) this.bindNames(b, scope, inner, ctx);
          for (const c of line.where) this.condition(c, inner, ctx);
          this.lines(line.body, inner, ctx, decl, "for", lets);
          break;
        }
        case "set": {
          this.setLine(line, scope, ctx);
          this.readsItself(line.target, line.value);
          // Two values for one field of one row can't both hold.
          if (line.target.object.kind === "name") {
            const key = `${line.target.object.name}.${line.target.name}`;
            if (written.has(key)) this.error("conflicting-writes", `${key} is given two values; a mutation's lines all hold together`, line.target.span);
            written.set(key, line.target.span);
          }
          break;
        }
        case "fact":
          this.fact(line, scope, ctx, decl);
          if (line.when) this.condition(line.when, scope, ctx);
          break;
        case "pair":
          this.pairFact(line, scope, ctx);
          if (line.when) {
            this.condition(line.when, scope, ctx);
            this.readsItself(line.target, line.when);
          }
          break;
        case "gone": {
          const ty = this.typeOf(line.row, scope, ctx);
          const model = ty.k === "row" ? this.models.get(ty.model) : undefined;
          if (ty.k === "any") break;
          if (!model || isMany(ty) || (model.kind !== "data" && model.kind !== "state")) this.error("not-a-row", `not ${line.row.name} deletes one row of a table, and this is ${describe(ty)}`, line.row.span);
          break;
        }
      }
    }
  }

  /** `member in row.field with name: value`, or `not` before it. */
  private pairFact(line: Extract<Line, { kind: "pair" }>, scope: Scope, ctx: Context): void {
    const { target, args } = line;
    const object = this.objectType(target.object, scope, ctx);
    const name = pathText(target);
    const owner = object.k === "row" ? this.models.get(object.model) : undefined;
    const field = owner?.fields.get(target.name);
    const connection = field?.connection ? this.models.get(field.connection) : undefined;
    const member = args[0];
    if (object.k !== "any") {
      if (isMany(object)) this.error("not-a-row", `A fact about a connection names one row, and this is ${describe(object)}`, target.object.span);
      else if (owner && !field) this.error("unknown-field", `${owner.name} has no field ${target.name}`, target.nameSpan);
      else if (field && !connection && !(field.arity === "many" && !this.models.has(field.type) && args.length === 1)) {
        this.error("not-a-connection", field.arity === "many" ? `Each row of ${name} holds the other end of this connection; set it there` : `${name} holds one value; set it with =`, target.span);
      }
    }
    if (!member || member.name) this.error("fact-argument", `Name the member: ${field?.type === "Person" ? "person" : "row"} in ${name}`, member?.nameSpan ?? target.span);
    const given = new Set<string>();
    args.forEach((arg, i) => {
      const own = arg.name ? connection?.fields.get(arg.name) : undefined;
      const ty = this.valueOf(arg.value, scope, ctx, own && own.arity !== "many" ? this.fieldType(own, false) : undefined);
      if (!arg.name) {
        if (i > 0) this.error("fact-argument", `After the member, name each field: … in ${name} with field: value`, arg.value.span);
        else if (isMany(ty) || ty.k === "list") this.error("type-mismatch", `A membership line names one member, and this is many`, arg.value.span);
        else if (field) this.compatible(this.fieldType({ ...field, arity: "one" }, false), ty, arg.value);
        return;
      }
      if (line.negated) this.error("fact-argument", `not … in ${name} takes only the member`, arg.nameSpan);
      if (given.has(arg.name)) this.error("duplicate-field", `${arg.name} is given twice`, arg.nameSpan);
      given.add(arg.name);
      if (!connection) return;
      if (!own) this.error("unknown-field", `${connection.name} has no field ${arg.name} of its own`, arg.nameSpan);
      else this.fieldValue(connection, own, ty, arg.value);
    });
  }

  private setLine(line: Extract<Line, { kind: "set" }>, scope: Scope, ctx: Context): void {
    const { target } = line;
    const object = this.objectType(target.object, scope, ctx);
    const known = object.k === "row" ? this.models.get(object.model)?.fields.get(target.name) : undefined;
    const value = this.valueOf(line.value, scope, ctx, known && known.arity !== "many" ? this.fieldType(known, false) : undefined);
    if (object.k === "any") return;
    const model = object.k === "row" && !object.model.startsWith("#") ? this.models.get(object.model) : undefined;
    if (model?.kind === "person" && !isMany(object)) {
      const own = model.fields.get(target.name);
      if (own && !own.own) {
        this.error("not-writable", `${target.name} of a person is where other rows refer to them; change those rows${own.connection ? `, or write \`… in ${pathText(target)}\`` : ""}`, target.nameSpan);
        return;
      }
      if (!own && (PROFILE_FIELDS as readonly string[]).includes(target.name)) {
        this.error("not-writable", `A person's ${target.name} comes from their profile`, target.nameSpan);
        return;
      }
    } else if (!model || isMany(object) || !["data", "state", "connection"].includes(model.kind)) {
      this.error("not-a-row", `A field line sets a field of one row, and this is ${describe(object)}`, target.object.span);
      return;
    }
    const field = model.fields.get(target.name);
    if (!field) {
      this.error("unknown-field", `${model.name} has no field ${target.name}`, target.nameSpan);
      return;
    }
    if (field.implicit) {
      this.error("implicit-field", `A mutation can't write ${field.name}`, target.nameSpan);
      return;
    }
    this.fieldValue(model, field, value, line.value);
  }

  /** Reports a value that can't be `field`'s: a many-valued field takes a list or a set. */
  private fieldValue(model: ModelInfo, field: FieldInfo, ty: Ty, at: Expr): void {
    if (field.arity !== "many") {
      if (isMany(ty) || ty.k === "list") this.error("type-mismatch", `${model.name}.${field.name} holds one value, and this is many`, at.span);
      else this.compatible(this.fieldType(field, false), ty, at);
      return;
    }
    const member = ty.k === "list" ? ty.of : isMany(ty) ? ({ ...ty, many: false } as Ty) : null;
    if (!member) {
      if (ty.k !== "any" && ty.k !== "null") this.error("type-mismatch", `${model.name}.${field.name} holds many values; give a list or a set`, at.span);
      return;
    }
    if (member.k === "row" && !member.model.startsWith("#")) {
      const allowed = this.memberModels(model.name, field);
      if (!allowed.includes(member.model)) this.error("type-mismatch", `${model.name}.${field.name} holds ${allowed.join(" or ")}, not ${member.model}`, at.span);
    } else if (ty.k === "list") for (const item of (at.kind === "list" ? at.items : [])) this.compatible(this.fieldType(field, false), member, item);
  }

  /** The rows a to-many field's members can be given as: its table, or a connection table's far end. */
  private memberModels(owner: string, field: FieldInfo): string[] {
    const target = this.models.get(field.type);
    if (target && target.ends.length === 2) {
      const far = target.ends.find((e) => e.model !== owner) ?? target.ends[1]!;
      return [field.type, far.model];
    }
    return [field.type];
  }

  private fact(line: Fact, scope: Scope, ctx: Context, decl: MutationDecl | null): void {
    const { call } = line;
    const mutation = this.mutations.get(call.callee);
    if (mutation && !this.models.has(call.callee)) {
      if (line.when || line.fresh) this.error("negated-mutation", `${call.callee} is a mutation, not a fact about a row`, call.calleeSpan);
      if (line.negated) this.error("negated-mutation", "not applies to a row fact; a mutation's facts can't be negated", call.calleeSpan);
      if (line.name) this.error("let-mutation", "let names a row a table fact makes; a mutation call makes none", line.nameSpan);
      if (mutation.decl === decl) this.error("mutation-cycle", "A mutation can't include itself", call.calleeSpan);
      this.mutationArguments(call, mutation.decl, scope, { ...ctx, action: true });
      return;
    }
    const model = this.model(call.callee, call.calleeSpan);
    const checkArgs = () => call.args.forEach((a) => this.typeOf(a.value, scope, ctx));
    if (!model) {
      if (!this.ambiguousModels.has(call.callee)) {
        this.error("unknown-table", `There is no table or mutation named ${call.callee}`, call.calleeSpan);
      }
      checkArgs();
      return;
    }
    if (model.kind !== "data" && model.kind !== "state") {
      this.error("not-writable", model.kind === "enum" ? `${model.name}'s values are written in its declaration` : `${model.name} has no rows a mutation writes`, call.calleeSpan);
      checkArgs();
      return;
    }
    if (ctx.reads) ctx.reads.add(model.name);
    const given = new Set<string>();
    for (const arg of call.args) {
      const named = arg.name ? model.fields.get(arg.name) : undefined;
      const ty = this.valueOf(arg.value, scope, ctx, named && named.arity !== "many" ? this.fieldType(named, false) : undefined);
      if (!arg.name) {
        this.error("fact-argument", `A fact names each field it gives: ${model.name}(field: value, …)`, arg.value.span);
        continue;
      }
      if (given.has(arg.name)) this.error("duplicate-field", `${arg.name} is given twice`, arg.nameSpan);
      given.add(arg.name);
      const field = model.fields.get(arg.name);
      if (!field) {
        this.error("unknown-field", `${model.name} has no field ${arg.name}`, arg.nameSpan);
        continue;
      }
      if (field.implicit && !line.negated) {
        this.error("implicit-field", field.name === "id" ? "A new row's id comes from the mutation's identity" : `${field.name} is set by accepted changes, not by mutations`, arg.nameSpan);
        continue;
      }
      this.fieldValue(model, field, ty, arg.value);
    }
    if (line.negated || call.args.some((a) => !a.name)) return;
    if (line.when && factOp(model, given) !== "upsert") {
      this.error("fact-key", `${model.name}(…) = … gives the row's whole key (${model.key.join(", ")})`, call.span);
      return;
    }
    if (factOp(model, given) === null) {
      const rest = model.key.filter((k) => k !== "id");
      this.error("fact-key", `A ${model.name} fact gives its key (${model.key.join(", ")})${model.key.includes("id") ? `, or ${rest.length ? rest.join(", ") : "nothing"} of it for a new row` : ""}`, call.span);
      return;
    }
    for (const field of model.fields.values()) {
      if (field.implicit || field.arity !== "one" || given.has(field.name) || model.defaults.has(field.name)) continue;
      this.error("missing-field", `A new ${model.name} needs ${field.name}, which has no default`, call.calleeSpan);
    }
  }

  /** A mutation's writes and errors, its called mutations' included. */
  private effectsOf(name: string, stack: string[]): { writes: Write[]; errors: ErrorCode[] } {
    const memo = this.effectsMemo.get(name);
    if (memo) return memo;
    const entry = this.mutations.get(name);
    if (!entry || stack.includes(name)) return { writes: [], errors: [] };
    const writes: Write[] = [];
    const errors: ErrorCode[] = [];
    const tables = new Map<string, string>();
    for (const p of entry.decl.params) if (p.type && this.models.has(p.type.name)) tables.set(p.name, p.type.name);
    const tableOf = (e: Expr): string | undefined => {
      if (e.kind === "name") return tables.get(e.name) ?? (this.models.has(e.name) ? e.name : undefined);
      if (e.kind === "field") {
        const owner = tableOf(e.object);
        return owner ? this.models.get(owner)?.fields.get(e.name)?.type : undefined;
      }
      return undefined;
    };
    // Writing a connection's own field, or a pair, updates a connection field of a row.
    const update = (table: string, field: string): Write => {
      const connection = this.models.get(table)?.kind === "connection" ? table.split(".") : null;
      return connection ? { op: "update", table: connection[0]!, fields: [connection[1]!] } : { op: "update", table, fields: [field] };
    };
    const visit = (list: Line[]) => {
      for (const line of list) {
        if (line.kind === "fact" && line.name && this.models.has(line.call.callee)) tables.set(line.name, line.call.callee);
      }
      for (const line of list) {
        switch (line.kind) {
          case "error":
            if (!errors.includes(line.code)) errors.push(line.code);
            break;
          case "if":
            visit(line.body);
            break;
          case "for":
            for (const b of line.bindings) {
              const table = tableOf(b.source);
              if (table) tables.set(b.name, table);
              const owner = b.pair && b.source.kind === "field" ? tableOf(b.source.object) : undefined;
              const connection = owner && b.source.kind === "field" ? this.models.get(owner)?.fields.get(b.source.name)?.connection : undefined;
              if (b.pair && connection) tables.set(b.pair.name, connection);
            }
            visit(line.body);
            break;
          case "set": {
            const table = tableOf(line.target.object);
            if (table) writes.push(update(table, line.target.name));
            break;
          }
          case "gone": {
            const table = tableOf(line.row);
            if (table) writes.push({ op: "delete", table });
            break;
          }
          case "pair": {
            const table = tableOf(line.target.object);
            if (table) writes.push(update(table, line.target.name));
            break;
          }
          case "fact": {
            const model = this.models.get(line.call.callee);
            if (model && (model.kind === "data" || model.kind === "state")) {
              const fields = line.call.args.flatMap((a) => (a.name ? [a.name] : []));
              if (line.negated) writes.push({ op: "delete", table: model.name });
              else writes.push({ op: line.fresh ? "insert" : factOp(model, new Set(fields)) ?? "insert", table: model.name, fields });
            } else if (this.mutations.has(line.call.callee)) {
              const called = this.effectsOf(line.call.callee, [...stack, name]);
              writes.push(...called.writes);
              for (const code of called.errors) if (!errors.includes(code)) errors.push(code);
            }
            break;
          }
          default:
            break;
        }
      }
    };
    visit(entry.decl.body);
    const merged = new Map<string, Write>();
    for (const w of writes) {
      const key = `${w.op} ${w.table}`;
      const existing = merged.get(key);
      if (existing && w.fields) existing.fields = [...new Set([...(existing.fields ?? []), ...w.fields])].sort();
      else if (!existing) merged.set(key, { ...w, ...(w.fields ? { fields: [...w.fields].sort() } : {}) });
    }
    const result = { writes: [...merged.values()].sort((a, b) => `${a.table} ${a.op}`.localeCompare(`${b.table} ${b.op}`)), errors };
    this.effectsMemo.set(name, result);
    return result;
  }

  // ---------------------------------------------------------------- the source

  run(): ViewCheck {
    this.diagnostics.push(...this.source.diagnostics);
    const file = this.source.file;
    const isPage = this.source.path.endsWith(".md");
    this.bindAncestorSchema();
    if (!this.isSchema) {
      this.diagnostics.push(...tablesFileOf(file, false).diagnostics);
    }
    this.bindUses();
    for (const model of localModels(file, this.source.path)) {
      if (this.isSchema && model.kind === "enum") continue; // already bound with the schema
      this.addModel(model);
    }
    this.checkOwnTables();
    this.written();
    const builtins = new Set<string>([...BUILTIN_NAMES, ...BUILTIN_FUNCTIONS]);
    const names = new Map<string, string>();
    const declare = (name: string, kind: string, span: Span) => {
      if (builtins.has(name)) this.error("builtin-name", `${name} is a built-in name`, span);
      const previous = names.get(name);
      const called = (k: string) => (k === "rule" ? "let" : k);
      if (previous && !(previous === "rule" && kind === "rule")) this.error("duplicate-name", `${name} is already declared as a ${called(previous)}`, span);
      names.set(name, kind);
    };
    let unnamed = 0;
    const everyRow = new Set<string>();
    const views: CheckedView[] = [];
    const mutations: CheckedMutation[] = [];
    const rules: { name: string; arity: number }[] = [];
    for (const { decl } of file.declarations) {
      if (decl.kind === "view" && decl.rows) continue;
      if (decl.kind === "view" && decl.name !== null) declare(decl.name, "view", decl.nameSpan);
      else if (decl.kind === "rule") declare(decl.name, "rule", decl.nameSpan);
      else if (decl.kind === "mutation") declare(decl.name, "mutation", decl.nameSpan);
      else if (decl.kind === "table" || decl.kind === "enum") {
        if (this.isSchema && (addsTo(decl) || names.get(decl.name) === "table")) continue; // reported by the table checker
        declare(decl.name, "table", decl.nameSpan);
      }
    }
    this.ruleCycles();
    for (const { decl } of file.declarations as { decl: Declaration }[]) {
      switch (decl.kind) {
        case "view": {
          let name = decl.name ?? "";
          if (decl.rows) {
            const { table, tableSpan, where } = decl.rows;
            const model = this.models.get(table);
            const word = decl.part ?? "view";
            if (!this.isSchema) this.error("rows-view", `${word} for goes in the schema.beetle that declares the table`, decl.nameSpan);
            else if (model && ((model.kind !== "data" && (model.kind !== "person" || decl.part)) || model.schema !== this.source.path)) this.error("rows-view", `${word} for draws the rows of a table this schema declares${decl.part ? "" : ", or Person"}, and ${table} isn't one`, tableSpan);
            // A view draws the whole page; a panel and a footer share one.
            const earlier = (["view", "panel", "footer"] as const).find((w) => (w === "view" || w === word || word === "view") && everyRow.has(`${w} ${table}`));
            if (earlier) this.error("rows-view", `This is never drawn: an earlier ${earlier} for ${table} has no where, and draws every row`, decl.nameSpan);
            if (!where.length && this.isSchema) everyRow.add(`${word} ${table}`);
            if (decl.part && decl.body && this.isSchema && model?.kind === "data" && model.schema === this.source.path) {
              const missing = [...(model.title ? [] : ["as title"]), ...(model.body ? [] : ["as body"])];
              if (missing.length) this.error("page-fields", `${decl.part === "panel" ? "A panel" : "A footer"} goes on a page with a title and a text, and ${table} has no field ${missing.join(" or ")}`, tableSpan);
              else decl.body.attributes = [model.title!, model.body!].map((field, i) => pageField(decl, field, i ? "body" : "title"));
            }
          }
          if (decl.name === null) {
            unnamed += 1;
            if (isPage) name = `#${unnamed}`;
            else if (unnamed > 1) this.error("two-unnamed-views", "A .beetle file has at most one unnamed view", decl.nameSpan);
          }
          views.push(this.checkView(decl, name));
          break;
        }
        case "element": {
          if (!isPage) {
            this.error("bare-element", "In a .beetle file an element belongs to a view: view: and the element below", decl.element.typeSpan);
            break;
          }
          unnamed += 1;
          views.push(this.checkView({ kind: "view", name: null, nameSpan: decl.span, params: [], lines: [], body: decl.element, span: decl.span }, `#${unnamed}`));
          break;
        }
        case "rule":
          this.checkRule(decl);
          if (!rules.some((r) => r.name === decl.name && r.arity === decl.params.length)) rules.push({ name: decl.name, arity: decl.params.length });
          break;
        case "mutation":
          mutations.push(this.checkMutation(decl));
          break;
      }
    }
    if (this.source.blocks) {
      for (const block of this.source.blocks) {
        if (block.elements > 1) this.error("two-elements", "A view block's elements on their own are one view, so they go together, with nothing else between them", block.span);
      }
    }
    const tables: ViewCheck["tables"] = {};
    for (const [name, model] of [...this.models].sort(([a], [b]) => a.localeCompare(b))) {
      if (model.kind === "person" || model.kind === "connection") continue;
      tables[name] = { from: model.schema, kind: model.kind === "state" ? model.state! : model.kind };
    }
    // What a let names is checked where it is declared and wherever it is used.
    const once = new Set<string>();
    const repeated = (d: Diagnostic) => { const key = JSON.stringify([d.path, d.line, d.column, d.code, d.message]); return once.has(key) || !once.add(key); };
    this.diagnostics.splice(0, Infinity, ...this.diagnostics.filter((d) => !repeated(d)));
    this.diagnostics.sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "") || a.line - b.line || a.column - b.column);
    return { diagnostics: this.diagnostics, views, rules, mutations, uses: this.uses, tables };
  }
}

/**
 * What a positive fact giving `given` does: `upsert` when it gives the table's whole key,
 * `insert` when it gives all of it but `id` (a new row), and `null` when it gives too little.
 */
function factOp(model: ModelInfo, given: Set<string>): "insert" | "upsert" | null {
  if (model.key.every((k) => given.has(k))) return "upsert";
  if (model.key.includes("id") && model.key.every((k) => k === "id" || given.has(k))) return "insert";
  return null;
}

/** A path as written, for a message. */
function pathText(e: Expr): string {
  return e.kind === "field" ? (e.object.kind === "name" && e.object.name === "#row" ? e.name : `${pathText(e.object)}.${e.name}`) : e.kind === "name" ? e.name : "…";
}

/** `title={g.name}`: what the page a panel or footer is on shows of the row itself. */
function pageField(decl: ViewDecl, field: string, as: "title" | "body"): Attribute {
  const { name, tableSpan: span } = decl.rows!;
  return { name: as, nameSpan: span, span, value: { kind: "expr", expr: { kind: "field", object: { kind: "name", name, span }, name: field, nameSpan: span, span } } } as Attribute;
}

const NOT_AN_ACTION = "An action is a mutation call, or a fact to make so, such as q = \"\" or not p in g.practices";

/** True when `is` holds of `e` or of something in it. */
function holds(e: Expr, is: (e: Expr) => boolean): boolean {
  let found = false;
  walk(e, (x) => { if (is(x)) found = true; });
  return found;
}

/** An element that offers values to choose among: a `Picker`, and a `Bullet` with a `do`. */
const chooses = (el: Element): boolean => el.type === "Picker" || el.type === "Bullet";

/** A control: an element a reader changes, `Text` being one when it has a `do` or a form's `name`, and `Bullet` when it has a `do`. */
export function isControlElement(el: Element): boolean {
  return CONTROLS.has(el.type) || (el.type === "Bullet" && el.attributes.some((a) => a.name === "do")) || (el.type === "Text" && el.attributes.some((a) => a.name === "do" || a.name === "name"));
}

/** Visits `e` and every expression inside it, elements' attributes and text included. */
export function walk(e: Expr, visit: (e: Expr) => unknown): void {
  visit(e);
  switch (e.kind) {
    case "template": for (const p of e.parts) if (typeof p !== "string") walk(p, visit); break;
    case "list": e.items.forEach((x) => walk(x, visit)); break;
    case "record": e.entries.forEach((x) => walk(x.value, visit)); break;
    case "field": walk(e.object, visit); break;
    case "call": e.args.forEach((a) => walk(a.value, visit)); break;
    case "unary": walk(e.operand, visit); break;
    case "binary": walk(e.left, visit); walk(e.right, visit); break;
    case "choice": walk(e.test, visit); walk(e.then, visit); walk(e.otherwise, visit); break;
    case "comprehension": walk(e.binding.source, visit); e.where.forEach((x) => walk(x, visit)); break;
    case "element": walkElement(e.element, visit); break;
    default: break;
  }
}

export function walkElement(el: Element, visit: (e: Expr) => unknown): void {
  for (const a of el.attributes) {
    const v = a.value;
    if (v.kind === "expr") walk(v.expr, visit);
    else if (v.kind === "text") walk(v.text, visit);
    else if (v.kind === "for") v.bindings.forEach((b) => walk(b.source, visit));
    else if (v.kind === "where" || v.kind === "if") v.conditions.forEach((c) => walk(c, visit));
    else if (v.kind === "orderBy") v.terms.forEach((t) => walk(t.value, visit));
  }
  for (const child of el.children ?? []) {
    if (child.kind === "element") walkElement(child.element, visit);
    else if (child.kind === "text") for (const p of child.parts) if (typeof p !== "string") walk(p, visit);
  }
}

/** Checks a `.beetle` file, a collection's `schema.beetle`, or a page's view blocks. */
export function checkView(text: string, options: CheckOptions): ViewCheck {
  return new Checker(load(options.path, text, options.read), options).run();
}

/** A checked file and what it binds: the views, rules, mutations and tables the evaluator runs. */
export interface Program {
  check: ViewCheck;
  checker: Checker;
}

/** Checks a file and keeps what it binds, for evaluating its views and running its mutations. */
export function compileProgram(text: string, options: CheckOptions): Program {
  const checker = new Checker(load(options.path, text, options.read), options);
  return { check: checker.run(), checker };
}

export type { PlanExpr, ElementPlan };
