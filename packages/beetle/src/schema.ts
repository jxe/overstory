// A collection's tables (spec 2.3): the table, enum, connection and `re` declarations
// of a schema.beetle, translated to the table checker's syntax tree (./tables) and checked
// there; the layout, relationships, records, setup SQL and fingerprints are built on its
// result. Defaults and state tables stay here: neither is part of the data layer.

import { checkTables, PEOPLE_TABLE, PROFILE_FIELDS, type CheckResult } from "./tables/index.ts";
import type * as Tables from "./tables/index.ts";
import type { Declaration, Diagnostic, EnumDecl, Expr, ReDecl, SchemaAttribute, Span, TableDecl, TableMember, ViewFile } from "./ast.ts";
import { addsTo } from "./ast.ts";
import { parseView } from "./parse.ts";

export interface SchemaResult extends CheckResult {
  /** Field defaults by table (or connection, `Table.field`), then field (§2.1). */
  defaults: Record<string, Record<string, Expr>>;
}

const at = (span: Span): Tables.Position => ({ line: span.line, column: span.column });

function arg(e: Expr): Tables.Expr {
  const position = at(e.span);
  switch (e.kind) {
    case "name": return { kind: "ident", name: e.name, attrs: [], at: position };
    case "literal":
      if (typeof e.value === "string") return { kind: "string", value: e.value, at: position };
      if (typeof e.value === "number") return { kind: "number", value: e.value, at: position };
      return { kind: "ident", name: String(e.value), attrs: [], at: position };
    case "list": return { kind: "list", items: e.items.map(arg), at: position };
    case "annotated": {
      const value = arg(e.value);
      return value.kind === "ident" ? { ...value, attrs: attributes(e.attrs) } : value;
    }
    case "record": return { kind: "object", entries: e.entries.map((x) => ({ key: x.name, value: arg(x.value), at: at(x.nameSpan) })), at: position };
    default: return { kind: "string", value: "", at: position };
  }
}

/**
 * A row's color is data (spec 2.3): a Text field named `color`, on a table's rows or in
 * an enum value's record. Story's list views read it as the table checker's
 * `~color`, so the translation adds that attribute; Beetle itself has no `~` attributes
 * except `~views`, which stays until lists are drawn from Beetle views.
 */
const COLOR = "color";

function colorAttribute(at: Tables.Position, value?: string): Tables.Attribute {
  return { sigil: "~", name: COLOR, args: value === undefined ? [] : [{ kind: "string", value, at }], at };
}

function isColorField(m: TableMember): boolean {
  return m.kind === "field" && m.name === COLOR && m.type === "Text" && m.arity !== "many";
}

/** `~x` written in a schema: only `~views` is left of Beetle's presentation attributes. */
function presentationAttributes(file: ViewFile): Diagnostic[] {
  const found: Diagnostic[] = [];
  const check = (attrs: SchemaAttribute[]) => {
    for (const a of attrs) {
      if (a.sigil === "~" && a.name !== "views") {
        found.push({
          code: "presentation-attribute",
          message: a.name === COLOR
            ? "A color is data: give the table or enum a `color Text` field, and enum values a record with their color"
            : `\`~${a.name}\` is not Beetle; presentation belongs in views`,
          ...a.span,
        });
      }
    }
  };
  const walk = (members: TableMember[]) => {
    for (const m of members) {
      if (m.kind === "field" || m.kind === "value" || m.kind === "mention") check(m.attrs);
      else if (m.kind === "attribute") check([m.attr]);
      else if (m.kind === "seed") walk(m.rows);
      if (m.kind === "field" && m.fields) walk(m.fields);
    }
  };
  for (const { decl } of file.declarations) {
    if (decl.kind === "table" || decl.kind === "enum" || decl.kind === "re") walk(decl.members);
  }
  return found;
}

function attributes(attrs: SchemaAttribute[]): Tables.Attribute[] {
  return attrs.map((a) => ({ sigil: a.sigil, name: a.name, args: (a.args ?? []).map(arg), at: at(a.span) }));
}

function row(member: Extract<TableMember, { kind: "value" }>): Tables.Row {
  return {
    name: member.name,
    values: (member.values?.entries ?? []).map((x) => ({ key: x.name, value: arg(x.value), at: at(x.nameSpan) })),
    attrs: attributes(member.attrs),
    at: at(member.span),
  };
}

/** Where a table's connection fields go: a connection table's become its ends, any other's its connections. */
interface Owner {
  name: string;
  connectionTable: boolean;
  connections: Tables.ConnectionDecl[];
}

function valueField(m: Extract<TableMember, { kind: "field" }>, context: "table" | "enum" | "re"): Tables.FieldDecl {
  return {
    kind: "field", name: m.name, modifiers: [...m.modifiers, ...(m.roles?.includes("path") ? ["path"] : [])].map((name) => ({ name, at: at(m.span) })), type: m.type,
    arity: m.arity, attrs: [...attributes(m.attrs),
      ...(m.roles ?? []).filter(name => name !== "path").map(name => ({ sigil: "@" as const, name, args: [], at: at(m.span) })),
      ...(context === "table" && isColorField(m) && !m.attrs.some((a) => a.name === COLOR) ? [colorAttribute(at(m.span))] : [])],
    at: at(m.span),
  };
}

function members(list: TableMember[], context: "table" | "enum" | "re", owner?: Owner, storage?: SchemaAttribute): Tables.Member[] {
  const result: Tables.Member[] = [];
  if (storage) result.push({ kind: "modelAttribute", sigil: "@", name: "table", args: storage.args!.map(arg), at: at(storage.span) });
  const values: Tables.Row[] = [];
  let valuesAt: Tables.Position | null = null;
  for (const m of list) {
    switch (m.kind) {
      case "field":
        if (m.link && owner) {
          const link = m.link;
          const far: Tables.EndDecl = {
            kind: "end", model: m.type, field: link.inverse, arity: link.inverseArity,
            ordered: link.inverseOrdered ? at(link.span) : null, as: null, attrs: [], at: at(link.span),
          };
          if (owner.connectionTable) {
            // `list: List <-> ordered items[]` in a connection table is its end `ordered List.items[] as list`.
            if (m.name !== m.type.toLowerCase()) far.as = { name: m.name, at: at(m.span) };
            far.attrs = attributes(m.attrs);
            result.push(far);
            if (link.array) result.push({ kind: "modelAttribute", sigil: "@", name: "fold", args: [{ kind: "ident", name: m.type, attrs: [], at: at(link.span) }], at: at(link.span) });
          } else {
            const near: Tables.EndDecl = {
              kind: "end", model: owner.name, field: m.name, arity: m.arity,
              ordered: m.modifiers.includes("ordered") ? at(m.span) : null, as: null,
              attrs: [...attributes(m.attrs), ...(link.array ? [{ sigil: "@" as const, name: "fold", args: [], at: at(link.span) }] : [])],
              at: at(m.span),
            };
            const fields = (m.fields ?? []).flatMap((f) => (f.kind === "field" ? [valueField(f, context)] : []));
            owner.connections.push({ kind: "connection", spelling: "arrow", members: [near, far], ...(m.fields ? { fields } : {}), at: at(m.span) });
            // The field also stands where it is written, so the table's fields keep their written order.
            result.push({ kind: "field", name: m.name, modifiers: [], type: m.type, arity: m.arity, attrs: [], at: at(m.span) });
          }
          break;
        }
        result.push(valueField(m, context));
        break;
      case "attribute":
        result.push({ kind: "modelAttribute", sigil: m.attr.sigil, name: m.attr.name, args: (m.attr.args ?? []).map(arg), at: at(m.attr.span) });
        break;
      case "value": {
        valuesAt ??= at(m.span);
        const value = row(m);
        const color = list.some(isColorField) ? m.values?.entries.find((e) => e.name === COLOR)?.value : undefined;
        if (color?.kind === "literal" && typeof color.value === "string" && !value.attrs.some((a) => a.name === COLOR)) value.attrs.push(colorAttribute(at(m.span), color.value));
        values.push(value);
        break;
      }
      case "seed":
        result.push({ kind: "rows", mode: "seed", rows: m.rows.flatMap((r) => (r.kind === "value" ? [row(r)] : [])), at: at(m.span) });
        break;
      case "mention":
        result.push({ kind: "mention", ...(m.join ? { join: m.join } : {}), ...(m.array !== undefined ? { array: m.array } : {}), ...(m.own ? { own: m.own } : {}), name: m.name, attrs: attributes(m.attrs), at: at(m.span) });
        break;
      case "more":
      case "comment":
        break;
    }
  }
  if (context === "enum") result.push({ kind: "rows", mode: "fixed", rows: values, at: valuesAt ?? { line: 1, column: 1 } });
  return result;
}

/** The table that holds the fields a schema's `table Person: ...` blocks add to people, if they add any. */
function ownPeople(file: ViewFile, report: (span: Span, message: string, code?: string) => void): TableDecl | null {
  const blocks = file.declarations.flatMap(({ decl }) => (decl.kind === "table" && decl.name === "Person" && addsTo(decl) ? [decl] : []));
  const gained = new Set<string>();
  for (const { decl } of file.declarations) {
    if (decl.kind !== "table" && decl.kind !== "enum") continue;
    for (const m of decl.members) if (m.kind === "field" && m.link && m.type === "Person") gained.add(m.link.inverse);
  }
  const members: TableMember[] = [];
  let storage: SchemaAttribute | undefined;
  for (const block of blocks) {
    if (block.tableKind !== "data" || block.key) report(block.nameSpan, "Person is a built-in table, kept by profile; a schema only adds fields to it", "reserved-model");
    storage ??= block.storage;
    for (const m of block.members) {
      if (m.kind === "attribute") members.push(m);
      else if (m.kind === "seed") report(m.span, "People come from their profiles, so Person has no seed rows", "reserved-model");
      if (m.kind !== "field") continue;
      members.push(m);
      if ((PROFILE_FIELDS as readonly string[]).includes(m.name)) report(m.span, `A person's ${m.name} comes from their profile`, "reserved-field");
      else if (gained.has(m.name)) report(m.span, `Person already has ${m.name}, from another table's (inverse Person.${m.name})`, "duplicate-field");
      else if (m.arity === "one" && !m.default) report(m.span, `Everyone has ${m.name}, so it needs a value to start with (= …) or a type that may be empty (${m.type}?)`, "person-field");
    }
  }
  if (!members.some((m) => m.kind === "field")) return null;
  const at = blocks[0]!;
  return { kind: "table", tableKind: "data", people: true, name: PEOPLE_TABLE, nameSpan: at.nameSpan, ...(storage ? { storage } : {}), members, span: at.span };
}

/**
 * A schema's declarations with each table and enum once. A block that starts with `...` adds to
 * the one declared elsewhere: new fields and values join it, and what the block says of fields
 * and values already there becomes a `re` block.
 */
function joinedTables(file: ViewFile): { decls: Declaration[]; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const report = (span: Span, message: string, code = "table-addition") => diagnostics.push({ code, message, ...span });
  const people = ownPeople(file, report);
  const decls: Declaration[] = people ? [people] : [], more: (TableDecl | EnumDecl)[] = [], again: ReDecl[] = [];
  const declared = new Map<string, TableDecl | EnumDecl>();
  for (const { decl } of file.declarations) {
    if (decl.kind !== "table" && decl.kind !== "enum") decls.push(decl);
    else if (addsTo(decl) && !(decl.kind === "table" && (decl.tableKind === "my" || decl.tableKind === "session"))) more.push(decl);
    else {
      if (decl.name === PEOPLE_TABLE && people) report(decl.nameSpan, `${PEOPLE_TABLE} holds the fields this schema gives Person; name this table something else`, "reserved-model");
      const copy = { ...decl, members: [...decl.members] } as TableDecl | EnumDecl;
      decls.push(copy);
      if (!declared.has(decl.name)) declared.set(decl.name, copy);
    }
  }
  const own = new Set(people?.members.flatMap((m) => (m.kind === "field" ? [m.name] : [])));
  for (const decl of more) {
    const note = (name: string, members: TableMember[], storage?: SchemaAttribute) => {
      if (storage || members.length) again.push({ kind: "re", name, nameSpan: decl.nameSpan, ...(storage ? { storage } : {}), members, span: decl.span });
    };
    if (decl.name === "Person" && decl.kind === "table") {
      // What it says of its own fields goes with them, and of fields other tables give it, with the built-in table.
      note(PEOPLE_TABLE, decl.members.filter((m) => m.kind === "mention" && own.has(m.name)));
      note("Person", decl.members.filter((m) => (m.kind === "mention" && !own.has(m.name)) || (!people && m.kind === "attribute")));
      continue;
    }
    const open = declared.get(decl.name);
    if (!open) {
      report(decl.nameSpan, `\`...\` adds to ${decl.name}, which this schema doesn't declare`);
      continue;
    }
    if (open.kind !== decl.kind) {
      report(decl.nameSpan, `${decl.name} is ${open.kind === "enum" ? "an enum" : "a table"}; write \`${open.kind} ${decl.name}:\` to add to it`);
      continue;
    }
    if (decl.kind === "table") {
      if (decl.key) report(decl.key[0]!.span, `${decl.name}'s key goes where the table is declared, not where it is added to`);
      if (decl.tableKind !== "data") report(decl.nameSpan, `Write \`table ${decl.name}:\` to add to it; what kind of table it is goes where it is declared`);
    }
    const known = new Set(open.kind === "enum" ? open.members.flatMap((m) => (m.kind === "value" ? [m.name] : [])) : []);
    const named: TableMember[] = [];
    for (const m of decl.members) {
      if (m.kind === "mention") named.push(m);
      else if (m.kind === "value" && known.has(m.name)) {
        if (m.values) report(m.span, `${decl.name} already has ${m.name}, with the fields it was declared with`);
        named.push({ kind: "mention", name: m.name, attrs: m.attrs, span: m.span, blankBefore: false, comments: [] });
      } else if (m.kind !== "more") open.members.push(m);
    }
    note(decl.name, named, decl.kind === "table" ? decl.storage : undefined);
  }
  return { decls: [...decls, ...again], diagnostics };
}

/** The data tables a file declares, as the table checker's syntax tree, and where they may not be. */
export function tablesFileOf(file: ViewFile, isSchema: boolean): { tables: Tables.SchemaFile; diagnostics: Diagnostic[]; defaults: SchemaResult["defaults"] } {
  const declarations: Tables.Declaration[] = [];
  const diagnostics: Diagnostic[] = [];
  const defaults: SchemaResult["defaults"] = {};
  const { decls, diagnostics: additions } = isSchema ? joinedTables(file) : { decls: file.declarations.map((entry) => entry.decl), diagnostics: [] };
  diagnostics.push(...additions);
  for (const decl of decls) {
    if (decl.kind === "table" && (decl.tableKind === "my" || decl.tableKind === "session")) continue;
    const isData = decl.kind === "table" || decl.kind === "re";
    if (isData && !isSchema) {
      const span = decl.nameSpan;
      diagnostics.push({
        code: "data-table-outside-schema",
        message: "A collection's data tables and connections are declared only in its schema.beetle; declare state here as `my table` or `session table`",
        ...span,
      });
      continue;
    }
    switch (decl.kind) {
      case "table": {
        const table = decl as TableDecl;
        for (const m of table.members) {
          if (m.kind !== "field") continue;
          if (m.default) (defaults[table.name] ??= {})[m.name] = m.default;
          // A connection's own fields' defaults go by the connection's name, `Table.field`.
          for (const f of m.fields ?? []) if (f.kind === "field" && f.default) (defaults[`${table.name}.${m.name}`] ??= {})[f.name] = f.default;
        }
        const owner: Owner = { name: table.name, connectionTable: table.tableKind === "connection", connections: [] };
        declarations.push({
          kind: "model", form: "model", name: table.name, ...(table.people ? { people: true } : {}), main: table.tableKind === "main" ? at(table.span) : null,
          key: table.key ? { fields: table.key.map((k) => ({ name: k.name, at: at(k.span) })), at: at(table.key[0]!.span) } : null,
          members: members(table.members, "table", owner, table.storage), at: at(table.nameSpan),
        });
        declarations.push(...owner.connections);
        break;
      }
      case "enum": {
        if (!isSchema) break; // a file's own enums are checked with its state tables
        const e = decl as EnumDecl;
        const owner: Owner = { name: e.name, connectionTable: false, connections: [] };
        declarations.push({ kind: "model", form: "enum", name: e.name, main: null, key: null, members: members(e.members, "enum", owner), at: at(e.nameSpan) });
        declarations.push(...owner.connections);
        break;
      }
      case "re": {
        const re = decl as ReDecl;
        declarations.push({ kind: "re", name: re.name, members: members(re.members, "re", undefined, re.storage), at: at(re.nameSpan) });
        break;
      }
      default:
        break;
    }
  }
  return { tables: { declarations }, diagnostics, defaults };
}

/**
 * The table checker's result, reported once per line: a connection written as a field is both
 * a field and a connection to the checker, so one mistake can surface twice on its line.
 */
export function checkSchemaTables(tables: Tables.SchemaFile): ReturnType<typeof checkTables> {
  const result = checkTables(tables);
  const ends = new Set(result.diagnostics.filter((d) => d.code === "duplicate-end").map((d) => d.line));
  const seen = new Set<string>();
  const diagnostics = result.diagnostics.filter((d) => {
    if (d.code === "duplicate-field" && ends.has(d.line)) return false;
    const key = `${d.line}:${d.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...result, diagnostics };
}

/** Checks a schema.beetle's tables. Its views, rules and mutations are checked by checkView. */
export function compileSchema(text: string): SchemaResult {
  const parsed = parseView(text);
  const { tables, diagnostics, defaults } = tablesFileOf(parsed.file, true);
  const result = checkSchemaTables(tables);
  return { ...result, diagnostics: [...parsed.diagnostics, ...presentationAttributes(parsed.file), ...diagnostics, ...result.diagnostics], defaults };
}
