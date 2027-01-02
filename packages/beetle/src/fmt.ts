// The conventional form of a Beetle file (`beetle fmt`): two-space indentation, one fact or
// field per line, field names and connections lined up, and an element's language
// attributes after its own, in the order for, where, if, group, orderBy, limit, else. Lines are kept within WIDTH where a break is allowed. Comments are kept;
// formatting refuses a source with syntax errors rather than lose any text.

import type {
  AskedFact,
  Arg, Attribute, Binding, Child, DataEntry, DataRecord, Declaration, DeclarationEntry, Element, Expr, Line, OrderTerm, Param,
  RuleLine, SchemaAttribute, TableMember, TextPart, TypeRef, ViewLine,
} from "./ast.ts";
import { parseView } from "./parse.ts";

const WIDTH = 100;
const LANGUAGE_ATTRIBUTES = ["for", "where", "if", "group", "orderBy", "limit", "else"];

export class FormatError extends Error {}

// ---------------------------------------------------------------- expressions

const PRECEDENCE: Record<string, number> = {
  or: 2, and: 3,
  "==": 5, "!=": 5, "<": 5, "<=": 5, ">": 5, ">=": 5, in: 6, "∈": 6, excludes: 6, "∉": 6,
  "??": 7, "+": 8, "-": 8, "*": 9, "/": 9,
};

function precedence(expr: Expr): number {
  switch (expr.kind) {
    case "choice": return 1;
    case "binary": return expr.operator === "excludes" ? 4 : PRECEDENCE[expr.operator]!;
    case "unary": return expr.operator === "not" ? 4 : 10;
    case "call": return expr.as?.kind === "member" ? 6 : 11;
    case "comprehension": return 0;
    default: return 11;
  }
}

export function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

function templateText(parts: TextPart[], escapeChars: RegExp): string {
  return parts
    .map((part) => (typeof part === "string" ? part.replace(/\\/g, "\\\\").replace(escapeChars, (ch) => `\\${ch}`).replace(/\n/g, "\\n") : `{${expr(part)}}`))
    .join("");
}

function wrap(e: Expr, min: number): string {
  const text = expr(e);
  return precedence(e) < min ? `(${text})` : text;
}

export function expr(e: Expr): string {
  switch (e.kind) {
    case "name": return e.name;
    case "literal": return typeof e.value === "string" ? quote(e.value) : String(e.value);
    case "duration": return e.text;
    case "template": return `"${templateText(e.parts, /["{}]/g)}"`;
    case "list": return `[${e.items.map(expr).join(", ")}]`;
    case "record": return e.entries.length ? `{ ${e.entries.map((x) => `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(x.name) ? x.name : quote(x.name)}: ${expr(x.value)}`).join(", ")} }` : "{}";
    case "field": return `${wrap(e.object, 11)}.${e.name}`;
    case "call": return e.as ? askedText(e.as) : e.callee + argsText(e.args);
    case "unary": return e.operator === "not" ? `not ${wrap(e.operand, 4)}` : `${e.operator}${wrap(e.operand, e.operator === "^" ? 11 : 10)}`;
    case "binary": {
      const p = PRECEDENCE[e.operator]!;
      // Older spellings are written as they are now.
      if (e.operator === "excludes") return `not ${wrap(e.right, 6)} in ${wrap(e.left, 7)}`;
      return `${wrap(e.left, p)} ${e.operator === "==" ? "=" : e.operator} ${wrap(e.right, p + 1)}`;
    }
    case "choice": return `${wrap(e.test, 2)} ? ${expr(e.then)} : ${expr(e.otherwise)}`;
    // Multi-line only inside an attribute, where openTag indents its lines.
    case "element": return elementLines(e.element, "      ").join("\n");
    case "comprehension": {
      const where = e.where.length ? ` where ${e.where.map(expr).join(", ")}` : "";
      return `${bindingsText([e.binding])}${where}`;
    }
    case "annotated": return expr(e.value) + attrsText(e.attrs);
  }
}

function askedText(fact: AskedFact): string {
  if (fact.kind === "row") return fact.call.callee + argsText(fact.call.args);
  return `${wrap(fact.member, 7)} in ${expr(fact.target)} with ${withText(fact.fields)}`;
}

function withText(fields: Arg[]): string {
  return fields.map((a) => `${a.name}: ${wrap(a.value, 7)}`).join(", ");
}

function argsText(args: Arg[]): string {
  return `(${args.map((a) => (a.name ? `${a.name}: ` : "") + expr(a.value)).join(", ")})`;
}

function orderBy(terms: OrderTerm[]): string {
  return terms.map((t) => expr(t.value) + (t.desc ? " desc" : "")).join(", ");
}

/** A path as an import writes it: bare unless it holds a space or a quote. */
function importPathText(path: string): string {
  return /[\s"]/.test(path) || path === "" ? quote(path) : path;
}

function params(ps: Param[]): string {
  return `(${ps.map((p) => (p.type ? `${p.name}: ${p.type.name}${arityText(p.type.arity)}` : p.name)).join(", ")})`;
}

// ---------------------------------------------------------------- elements

function attribute(a: Attribute): string {
  switch (a.value.kind) {
    case "bare": return a.name;
    case "text": return `${a.name}=${expr(a.value.text)}`;
    case "expr": return `${a.name}={${expr(a.value.expr)}}`;
    case "for": return `for={${bindingsText(a.value.bindings)}}`;
    case "where":
    case "if": return `${a.value.kind}={${a.value.conditions.map(expr).join(", ")}}`;
    case "orderBy": return `orderBy={${orderBy(a.value.terms)}}`;
  }
}

function textChild(parts: TextPart[]): string {
  return templateText(parts, /[{}<]/g);
}

function fits(indent: string, text: string): boolean {
  return !text.includes("\n") && indent.length + text.length <= WIDTH;
}

/**
 * The opening tag's lines, relative to the element's own column: one line when it fits and
 * has at most one language attribute. Otherwise the element's own attributes stay on the
 * first line, each language attribute has a line of its own, and with two or more of them
 * the closing bracket does too.
 */
function openTag(el: Element, indent: string, close: string): string[] {
  const own = el.attributes.filter((a) => !LANGUAGE_ATTRIBUTES.includes(a.name));
  const language = LANGUAGE_ATTRIBUTES.flatMap((name) => el.attributes.filter((a) => a.name === name));
  // Two or more of the attributes that choose, order and group rows each take a line of
  // their own, and so does the closing bracket.
  const spread = language.length >= 2;
  const all = [...own, ...language].map(attribute);
  const single = `<${el.type}${all.map((a) => " " + a).join("")}${close}`;
  if (!spread && fits(indent, single)) return [single];
  const lines: string[] = [];
  const first = `<${el.type}${own.map((a) => " " + attribute(a)).join("")}`;
  if (fits(indent, first)) lines.push(first);
  else {
    lines.push(`<${el.type}`);
    for (const a of own) lines.push("  " + attribute(a).replace(/\n/g, "\n  "));
  }
  for (const a of language) lines.push("  " + attribute(a).replace(/\n/g, "\n  "));
  if (spread) lines.push(close.trim());
  else lines[lines.length - 1] += close;
  return lines.flatMap((line) => line.split("\n"));
}

/** An element's lines, relative to its own column; `indent` is that column, for widths. */
function elementLines(el: Element, indent: string): string[] {
  if (!el.children || el.children.length === 0) return openTag(el, indent, " />");
  const open = openTag(el, indent, ">");
  const closing = `</${el.type}>`;
  if (open.length === 1 && el.children.every((c) => c.kind === "text") && !el.children.some((c) => c.blankBefore)) {
    const single = open[0] + el.children.map((c) => textChild((c as Extract<Child, { kind: "text" }>).parts)).join(" ") + closing;
    if (fits(indent, single)) return [single];
  }
  const lines = [...open];
  el.children.forEach((child) => {
    if (child.blankBefore) lines.push("");
    if (child.kind === "comment") lines.push("  " + comment(child.text));
    else if (child.kind === "text") lines.push("  " + textChild(child.parts));
    else {
      for (const c of child.element.comments) lines.push("  " + comment(c));
      lines.push(...elementLines(child.element, indent + "  ").map((line) => (line ? "  " + line : line)));
    }
  });
  lines.push(closing);
  return lines;
}

/** An element's lines at `indent`. */
function indentElement(el: Element, indent: string): string[] {
  return elementLines(el, indent).map((line) => (line ? indent + line : line));
}

function comment(text: string): string {
  return `//${text}`;
}

// ---------------------------------------------------------------- mutations

/** Appends a line's comments: the first after its last line, the rest below it. */
function withComments(lines: string[], comments: string[], indent: string): string[] {
  if (comments.length) lines[lines.length - 1] += "  " + comment(comments[0]!);
  for (const c of comments.slice(1)) lines.push(indent + comment(c));
  return lines;
}

/** A call on lines of its own: its arguments fill lines, continuing under the first one. */
function callLines(head: string, call: Pick<Extract<Expr, { kind: "call" }>, "callee" | "args">, indent: string): string[] {
  const single = `${indent}${head}${call.callee}${argsText(call.args)}`;
  if (fits("", single) || call.args.length < 2) return [single];
  const args = call.args.map((a, i) => `${a.name ? `${a.name}: ` : ""}${expr(a.value)}${i < call.args.length - 1 ? "," : ")"}`);
  const lines: string[] = [];
  let line = `${indent}${head}${call.callee}(`;
  const hang = " ".repeat(line.length);
  let empty = true;
  for (const arg of args) {
    if (!empty && line.length + 1 + arg.length > WIDTH) {
      lines.push(line);
      line = hang + arg;
    } else line += (empty ? "" : " ") + arg;
    empty = false;
  }
  lines.push(line);
  return lines;
}

function bindingsText(bindings: Binding[]): string {
  return bindings.map((b) => `${b.pair ? `(${b.name}, ${b.pair.name})` : b.name} in ${expr(b.source)}`).join(", ");
}

function mutationLine(line: Line, indent: string): string[] {
  switch (line.kind) {
    case "comment":
      return [indent + comment(line.text)];
    case "error":
      return withComments([`${indent}${line.code}${line.message !== undefined ? " " + quote(line.message) : ""}`], line.comments, indent);
    case "set":
      return withComments([`${indent}${expr(line.target)} = ${wrap(line.value, 6)}`], line.comments, indent);
    case "fact": {
      const head = `${line.name ? `let ${line.name} = ` : ""}${line.negated ? "not " : ""}${line.fresh ? "new " : ""}`;
      const lines = callLines(head, line.call, indent);
      if (line.when) lines[lines.length - 1] += ` = ${wrap(line.when, 6)}`;
      return withComments(lines, line.comments, indent);
    }
    case "pair":
    {
      const [member, ...fields] = line.args;
      const text = `${line.negated ? "not " : ""}${member ? wrap(member.value, 7) : ""} in ${expr(line.target)}${fields.length ? ` with ${withText(fields)}` : ""}${line.when ? ` = ${wrap(line.when, 6)}` : ""}`;
      return withComments([indent + text], line.comments, indent);
    }
    case "gone":
      return withComments([`${indent}not ${line.row.name}`], line.comments, indent);
    case "if":
    case "for": {
      const header = line.kind === "if"
        ? `if ${expr(line.condition)}:`
        : `for ${bindingsText(line.bindings)}${line.where.length ? ` where ${line.where.map(expr).join(", ")}` : ""}:`;
      return [...withComments([indent + header], line.comments, indent + "  "), ...mutationLines(line.body, indent + "  ")];
    }
  }
}

function mutationLines(list: Line[], indent: string): string[] {
  const lines: string[] = [];
  list.forEach((line, i) => {
    if (line.blankBefore && i > 0) lines.push("");
    lines.push(...mutationLine(line, indent));
  });
  return lines;
}

// ---------------------------------------------------------------- tables

function schemaAttribute(a: SchemaAttribute): string {
  if (a.asName) return "as " + expr(a.args![0]!);
  return `${a.sigil}${a.name}${a.args ? `(${a.args.map(expr).join(", ")})` : ""}`;
}

function attrsText(attrs: SchemaAttribute[]): string {
  return attrs.map((a) => " " + schemaAttribute(a)).join("");
}

const arityText = (arity: TypeRef["arity"]): string => (arity === "optional" ? "?" : arity === "many" ? "[]" : "");


function valueName(m: Extract<TableMember, { kind: "value" }>): string {
  return m.quoted ? quote(m.name) : m.name;
}

/**
 * A table's, enum's or `re` block's members. Field names line up across a run of fields,
 * and value names across a run of values that carry records, so types and records start
 * in one column.
 */
function memberLines(members: TableMember[], indent: string): string[] {
  const width = new Map<TableMember, number>();
  let run: TableMember[] = [];
  const close = () => {
    const names = run.map((m) => (m.kind === "field" ? m.name.length + 1 : m.kind === "value" ? valueName(m).length : 0));
    const records = run.some((m) => m.kind === "value" && m.values);
    for (const m of run) if (m.kind === "field" || records) width.set(m, Math.max(...names));
    run = [];
  };
  for (const m of members) {
    const kind = m.kind === "field" || m.kind === "value" ? m.kind : null;
    if (m.kind === "comment" && !m.blankBefore) continue;
    if (!kind || m.blankBefore || (run.length && run[0]!.kind !== kind)) close();
    if (kind) run.push(m);
  }
  close();
  const lines: string[] = [];
  members.forEach((m, i) => {
    if (m.blankBefore && i > 0) lines.push("");
    switch (m.kind) {
      case "comment":
        lines.push(indent + comment(m.text));
        return;
      case "seed":
        lines.push(...withComments([`${indent}seed:`], m.comments, indent + "  "), ...memberLines(m.rows, indent + "  "));
        return;
      case "field": {
        const name = `${m.name}:`.padEnd(width.get(m) ?? m.name.length + 1);
        const modifiers = m.modifiers.map((x) => x + " ").join("");
        const value = m.default ? ` = ${expr(m.default)}` : "";
        const roles = m.roles ? " as " + m.roles.join(" and ") : "";
        let link = "";
        if (m.link) {
          const order = m.link.inverseOrdered ? "ordered " : "";
          const end = m.link.inverse + arityText(m.link.inverseArity);
          link = m.link.qualified
            ? ` (inverse ${order}${m.type}.${end})`
            : ` <-> ${order}${end}${m.link.array ? " as array" : ""}`;
        }
        lines.push(...withComments([`${indent}${name} ${modifiers}${m.type}${arityText(m.arity)}${link}${value}${attrsText(m.attrs.filter(attr => attr.asName))}${roles}${attrsText(m.attrs.filter(attr => !attr.asName))}${m.fields ? ":" : ""}`], m.comments, m.fields ? indent + "  " : indent));
        if (m.fields) lines.push(...memberLines(m.fields, indent + "  "));
        return;
      }
      case "more":
        lines.push(...withComments([indent + "..."], m.comments, indent));
        return;
      case "attribute":
        lines.push(...withComments([indent + (m.indexLine ? "index " + m.attr.args!.map(expr).join(", ") : schemaAttribute(m.attr))], m.comments, indent));
        return;
      case "value": {
        const name = valueName(m);
        const record = m.values ? " " + expr(m.values) : "";
        const text = (record ? name.padEnd(width.get(m) ?? name.length) : name) + record + attrsText(m.attrs);
        lines.push(...withComments([indent + text], m.comments, indent));
        return;
      }
      case "mention":
        if (m.join) {
          const columns = m.join.columns.map(({ field, column }) => `${field} as ${quote(column)}`);
          lines.push(...withComments([`${indent}${m.name} as ${quote(m.join.table)} (${columns.join(", ")})`], m.comments, indent));
          return;
        }
        if (m.array !== undefined) {
          lines.push(...withComments([`${indent}${m.name} as array ${quote(m.array)}`], m.comments, indent));
          return;
        }
        lines.push(...withComments([`${indent}${/^[A-Za-z_][A-Za-z0-9_]*$/.test(m.name) ? m.name : quote(m.name)}${m.own ? `.${m.own}` : ""}${attrsText(m.attrs)}`], m.comments, indent));
        return;
    }
  });
  return lines;
}

// ---------------------------------------------------------------- data views

/**
 * A data view's record: on one line, `{ a, b: x }`, when it was written on one and fits;
 * otherwise one entry per line. The first line continues `head`; the rest are at `indent`.
 */
function dataRecordLines(record: DataRecord, head: string, indent: string): string[] {
  const oneLine = record.entries.every((e) => !e.newline && e.kind !== "comment" && !e.comments.length);
  if (oneLine) {
    const parts = record.entries.map((e) => dataEntryLines(e, "", "").join("\n"));
    const text = parts.length ? `{ ${parts.join(", ")} }` : "{}";
    if (!text.includes("\n") && fits("", head + text)) return [head + text];
  }
  const lines = [head + "{"];
  record.entries.forEach((entry, i) => {
    if (entry.blankBefore && i > 0) lines.push("");
    lines.push(...withComments(dataEntryLines(entry, indent + "  ", indent + "  "), entry.comments, indent + "  "));
  });
  lines.push(indent + "}");
  return lines;
}

/** An entry's lines: the first starts with `first`, the rest are at `indent` or deeper. */
function dataEntryLines(entry: DataEntry, first: string, indent: string): string[] {
  switch (entry.kind) {
    case "comment": return [first + comment(entry.text)];
    case "value": return [`${first}${entry.key}: ${expr(entry.value)}`];
    case "field": return entry.record ? dataRecordLines(entry.record, `${first}${entry.name}: `, indent) : [first + entry.name];
    case "path": return dataRecordLines(entry.record, `${first}${entry.key}: ${expr(entry.value)} `, indent);
    case "record": {
      const attributes = LANGUAGE_ATTRIBUTES.flatMap((name) => entry.attributes.filter((a) => a.name === name))
        .concat(entry.attributes.filter((a) => !LANGUAGE_ATTRIBUTES.includes(a.name)));
      // A conditional record follows its `if`; a list's attributes each take a line in its brackets.
      if (!entry.list && !entry.attributes.some((a) => a.name === "for")) {
        return dataRecordLines(entry.record, `${first}${entry.key}: ${attributes.map((a) => attribute(a) + " ").join("")}`, indent);
      }
      const inner = indent + "  ";
      const above = (i: number) => (entry.list?.comments ?? []).filter((x) => x.above === i).map((x) => inner + comment(x.text));
      return [
        `${first}${entry.key}: [`,
        ...attributes.flatMap((a) => [...above(entry.attributes.indexOf(a)), inner + attribute(a)]),
        ...above(entry.attributes.length),
        ...dataRecordLines(entry.record, inner, inner),
        ...above(entry.attributes.length + 1),
        indent + "]",
      ];
    }
  }
}

// ---------------------------------------------------------------- declarations

function viewLine(line: ViewLine): string {
  switch (line.kind) {
    case "state":
    case "keep": {
      const named = `${line.kind} ${line.name}${line.type ? `: ${line.type.name}${arityText(line.type.arity)}` : ""}`;
      return line.type?.arity === "optional" && line.value.kind === "literal" && line.value.value === null ? named : `${named} = ${expr(line.value)}`;
    }
    case "on": return `on ${line.event}${line.detail !== undefined ? " " + quote(line.detail) : ""} → ${expr(line.action)}`;
    case "every": return `every ${line.text} → ${expr(line.action)}`;
  }
}

function ruleLines(body: RuleLine[]): string[] {
  const lines: string[] = [];
  body.forEach((line, i) => {
    if (line.blankBefore && i > 0) lines.push("");
    if (line.kind === "comment") lines.push("  " + comment(line.text));
    else lines.push(...withComments(["  " + expr(line.condition)], line.comments, "  "));
  });
  return lines;
}

const TABLE_WORDS = { data: "table", main: "main table", connection: "connection table", my: "my table", session: "session table" } as const;

/** `enums` names the file's enums: an older `re` block becomes one that starts with `...`, an `enum` for these and a `table` for anything else. */
function declarationLines(entry: DeclarationEntry, enums: ReadonlySet<string>): string[] {
  const decl: Declaration = entry.decl;
  const trailing = entry.trailing !== undefined ? "  " + comment(entry.trailing) : "";
  switch (decl.kind) {
    case "comment":
      return [comment(decl.text)];
    case "use":
      return [`${decl.picks ? `from ${importPathText(decl.path)} import ${decl.picks.map((p) => p.name + (p.as ? ` as ${p.as}` : "")).join(", ")}` : `import ${importPathText(decl.path)}`}${trailing}`];
    case "rule":
      return [`rule ${decl.name}${params(decl.params)}:${trailing}`, ...ruleLines(decl.body)];
    case "element":
      return [...decl.element.comments.map(comment), ...indentElement(decl.element, "")];
    case "view": {
      if (decl.data) {
        const header = `view${decl.name ? " " + decl.name : ""}${decl.params.length ? params(decl.params) : ""}:${trailing}`;
        return [header, ...(decl.leading ?? []).map((c) => "  " + comment(c)), ...dataRecordLines(decl.data, "  ", "  ")];
      }
      const given = decl.rows ? decl.params.slice(0, -1) : [];
      const header = decl.rows
        ? `${decl.part ?? "view"}${given.length ? params(given) : ""} for ${decl.rows.name} in ${decl.rows.table}${decl.rows.where.length ? ` where ${decl.rows.where.map(expr).join(", ")}` : ""}`
        : `view${decl.name ? " " + decl.name : ""}${decl.params.length ? params(decl.params) : ""}`;
      const lines = [`${header}:${trailing}`];
      for (const line of decl.lines) {
        for (const c of line.leading ?? []) lines.push("  " + comment(c));
        lines.push(...withComments(["  " + viewLine(line)], line.comments, "  "));
      }
      if (decl.body) {
        if (decl.lines.length) lines.push("");
        for (const c of decl.body.comments) lines.push("  " + comment(c));
        if (decl.part) {
          for (const child of decl.body.children ?? []) {
            if (child.blankBefore) lines.push("");
            if (child.kind === "comment") lines.push("  " + comment(child.text));
            if (child.kind !== "element") continue;
            lines.push(...child.element.comments.map((c) => "  " + comment(c)), ...indentElement(child.element, "  "));
          }
        } else lines.push(...indentElement(decl.body, "  "));
      }
      return lines;
    }
    case "mutation": {
      const action = decl.rowAction ? ` for ${decl.rowAction.model}.${decl.rowAction.op}` : "";
      return [`mutation ${decl.name}${params(decl.params)}${action}:${trailing}`, ...mutationLines(decl.body, "  ")];
    }
    case "table": {
      const key = decl.key ? ` (${decl.key.map((k) => k.name).join(", ")})` : "";
      return [`${TABLE_WORDS[decl.tableKind]} ${decl.name}${key}${decl.storage ? " " + schemaAttribute(decl.storage) : ""}:${trailing}`, ...memberLines(decl.members, "  ")];
    }
    case "enum":
    case "re":
      return [`${decl.kind === "re" && !enums.has(decl.name) ? "table" : "enum"} ${decl.name}${decl.kind === "re" && decl.storage ? " " + schemaAttribute(decl.storage) : ""}:${trailing}`, ...(decl.kind === "re" ? ["  ..."] : []), ...memberLines(decl.members, "  ")];
  }
}

function sorted(list: string[]): string {
  return JSON.stringify([...list].sort());
}

/** The source in the conventional form. Throws a FormatError when it has syntax errors. */
export function formatView(source: string): string {
  const parsed = parseView(source);
  if (parsed.diagnostics.length) {
    const d = parsed.diagnostics[0]!;
    throw new FormatError(`${d.line}:${d.column}: ${d.message}`);
  }
  const lines: string[] = [];
  const enums = new Set(parsed.file.declarations.flatMap(({ decl }) => (decl.kind === "enum" ? [decl.name] : [])));
  parsed.file.declarations.forEach((entry, i) => {
    if (entry.blankBefore && i > 0) lines.push("");
    lines.push(...declarationLines(entry, enums));
  });
  const result = lines.map((line) => line.replace(/[ \t]+$/, "")).join("\n") + "\n";
  const again = parseView(result);
  if (again.diagnostics.length || sorted(again.comments) !== sorted(parsed.comments)) {
    throw new FormatError("Formatting would change this source's meaning or drop a comment; it was left as it is");
  }
  return result;
}
