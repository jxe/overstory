// The conventional form of a Beetle file (`beetle fmt`): two-space indentation, one fact or
// field per line, field names and connections lined up, and a view's notes lined up beside
// its elements. Lines are kept within WIDTH where a break is allowed. Older spellings are
// written as they are now. Comments are kept; formatting refuses a source with syntax errors rather than lose any text.

import type {
  AskedFact,
  Arg, Attribute, Binding, Child, DataEntry, DataRecord, Declaration, DeclarationEntry, Element, Expr, Line, OrderTerm, Param,
  RowsOf, RuleLine, SchemaAttribute, TableMember, TextPart, TypeRef, ViewLine,
} from "./ast.ts";
import { parseView } from "./parse.ts";

const WIDTH = 100;
/** The widest a noted line's element or list is before it is broken, so its note stays near. */
const NOTED = 64;
/** Attributes written after an element's own. */
const LAST = ["group", "key"];
/** Between a line and its note, and between the parts of a note, until the notes are lined up. */
const NOTE = "\u0001", PART = "\u0002";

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
    case "element": return elementLines(e.element, "      ", "", true).join("\n");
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
  return templateText(parts, /[{}<|]/g);
}

function fits(indent: string, text: string, width = WIDTH): boolean {
  return !text.includes("\n") && indent.length + text.length <= width;
}

// ---------------------------------------------------------------- notes

/** The clauses of an `each` or an `all`, a part for each and for each further condition. */
function clauses(where: Expr[], order: OrderTerm[], limit?: Expr): string[] {
  return [
    ...where.map((c, i) => `${i ? "  " : "where "}${expr(c)}${i < where.length - 1 ? "," : ""}`),
    ...(order.length ? [`sort by ${orderBy(order)}`] : []),
    ...(limit ? [`limit ${expr(limit)}`] : []),
  ];
}

/** An `each`'s or an `all`'s parts on one line: a comma goes before `sort by` and `limit`, as no line break does. */
function onOneLine(parts: string[]): string {
  return parts.map((part, i) => `${i ? (/^(sort by|limit) /.test(part) ? ", " : " ") : ""}${part.trim()}`).join("");
}

/** What an element or a list says in its note, and the attributes it keeps. */
function noted(attributes: Attribute[]): { note: string; own: Attribute[]; otherwise?: Element } {
  const taken = new Set<Attribute>();
  type Value<K> = K extends "if" | "where" ? { conditions: Expr[] } : Extract<Attribute["value"], { kind: K }>;
  const take = <K extends "for" | "where" | "orderBy" | "expr" | "if">(name: string, kind: K): Value<K> | undefined => {
    const a = attributes.find((x) => x.name === name && x.value.kind === kind);
    if (a) taken.add(a);
    return a?.value as unknown as Value<K> | undefined;
  };
  let note = "";
  const source = take("for", "for");
  if (source) {
    note = NOTE + [`each ${bindingsText(source.bindings)}`, ...clauses(take("where", "where")?.conditions ?? [], take("orderBy", "orderBy")?.terms ?? [], take("limit", "expr")?.expr)].join(PART);
  } else {
    const when = take("if", "if");
    if (when) note = NOTE + when.conditions.map((c, i) => `${i ? "" : "if "}${expr(c)}${i < when.conditions.length - 1 ? "," : ""}`).join(PART);
  }
  // What is drawn otherwise is the next element, unless that has a note of its own to write.
  const other = attributes.find((a) => a.name === "else" && a.value.kind === "expr" && a.value.expr.kind === "element");
  const element = note && other?.value.kind === "expr" && other.value.expr.kind === "element" ? other.value.expr.element : undefined;
  const otherwise = element && !element.attributes.some((a) => ["for", "if", "else"].includes(a.name)) ? element : undefined;
  if (otherwise) taken.add(other!);
  const rest = attributes.filter((a) => !taken.has(a));
  // Nothing may be said both ways, so what doesn't go in a note, which is a mistake, keeps the rest out of one.
  if (note && rest.some((a) => ["for", "where", "if", "orderBy", "limit"].includes(a.name))) return { note: "", own: attributes };
  return { note, own: [...rest.filter((a) => !LAST.includes(a.name)), ...rest.filter((a) => LAST.includes(a.name))], otherwise };
}

/**
 * Lines up a declaration's notes, two spaces after the longest line that has one. A note
 * that is too long goes on below, a clause to a line, beside the lines there when they
 * leave room for it.
 */
function alignNotes(lines: string[]): string[] {
  const left = (line: string) => line.split(NOTE)[0]!;
  const lefts = lines.filter((line) => line.includes(NOTE)).map((line) => left(line).length);
  if (!lefts.length) return lines;
  const column = Math.max(...lefts.filter((n) => n <= NOTED), lefts.some((n) => n <= NOTED) ? 0 : Math.min(...lefts)) + 2;
  const out: string[] = [];
  let below: string[] = [];
  const beside = (text: string, note: string) => `${text.padEnd(Math.max(column, text ? text.length + 2 : 0))}| ${note}`;
  const flush = () => { for (const part of below) out.push(beside("", `  ${part}`)); below = []; };
  for (const line of lines) {
    const [text, note] = line.split(NOTE) as [string, string?];
    if (note === undefined) {
      if (below.length && text && text.length + 2 <= column && !text.includes("//")) out.push(beside(text, `  ${below.shift()}`));
      else {
        flush();
        out.push(line);
      }
      continue;
    }
    flush();
    const parts = note.split(PART);
    const whole = onOneLine(parts);
    const at = Math.max(column, text.length + 2);
    if (parts.length === 1 || at + 2 + whole.length <= WIDTH) out.push(beside(text, whole));
    else {
      out.push(beside(text, parts[0]!));
      // Conditions share a line while they fit.
      for (const part of parts.slice(1)) {
        const last = below.at(-1);
        if (part.startsWith("  ") && last && column + 4 + last.length + part.trim().length + 1 <= WIDTH) below[below.length - 1] = `${last} ${part.trim()}`;
        else below.push(part);
      }
    }
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- elements

/** The opening tag's lines, relative to the element's own column: one when it fits, and otherwise an attribute to a line. */
function openTag(type: string, own: Attribute[], indent: string, close: string, width: number): string[] {
  const single = `<${type}${own.map((a) => " " + attribute(a)).join("")}${close}`;
  if (fits(indent, single, width) || !own.length) return [single];
  const lines = [`<${type}`, ...own.map((a) => "  " + attribute(a).replace(/\n/g, "\n  "))];
  lines[lines.length - 1] += close;
  return lines.flatMap((line) => line.split("\n"));
}

/**
 * An element's lines, relative to its own column, and those of the one drawn otherwise;
 * `indent` is that column, for widths. `given` is the note of one that is drawn otherwise.
 * One inside an attribute's braces can have no note, which would end them: it is `braced`.
 */
function elementLines(el: Element, indent: string, given = "", braced = false): string[] {
  const { note: own, own: attributes, otherwise } = braced ? { note: "", own: el.attributes, otherwise: undefined } : noted(el.attributes);
  const note = given || own;
  const width = note ? NOTED : WIDTH;
  const after = otherwise ? [...otherwise.comments.map(comment), ...elementLines(otherwise, indent, `${NOTE}else`)] : [];
  const beside = (lines: string[]) => [lines[0]! + note, ...lines.slice(1), ...after];
  if (!el.children || el.children.length === 0) return beside(openTag(el.type, attributes, indent, " />", width));
  const open = openTag(el.type, attributes, indent, ">", width);
  const closing = `</${el.type}>`;
  if (open.length === 1 && el.children.every((c) => c.kind === "text") && !el.children.some((c) => c.blankBefore)) {
    const single = open[0] + el.children.map((c) => textChild((c as Extract<Child, { kind: "text" }>).parts)).join(" ") + closing;
    if (fits(indent, single, width)) return beside([single]);
  }
  const lines = [...open];
  el.children.forEach((child) => {
    if (child.blankBefore) lines.push("");
    if (child.kind === "comment") lines.push("  " + comment(child.text));
    else if (child.kind === "text") lines.push("  " + textChild(child.parts));
    else {
      for (const c of child.element.comments) lines.push("  " + comment(c));
      lines.push(...elementLines(child.element, indent + "  ", "", braced).map((line) => (line ? "  " + line : line)));
    }
  });
  lines.push(closing);
  return beside(lines);
}

/** An element's lines at `indent`. */
function indentElement(el: Element, indent: string): string[] {
  return elementLines(el, indent).map((line) => (line ? indent + line : line));
}

/** The elements a view, a panel or a footer draws one below the other. */
function stacked(body: Element, indent: string): string[] {
  const lines: string[] = [];
  for (const child of body.children ?? []) {
    if (child.blankBefore) lines.push("");
    if (child.kind === "comment") lines.push(indent + comment(child.text));
    if (child.kind === "element") lines.push(...child.element.comments.map((c) => indent + comment(c)), ...indentElement(child.element, indent));
  }
  return lines;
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
        : `each ${bindingsText(line.bindings)}${line.where.length ? ` where ${line.where.map(expr).join(", ")}` : ""}:`;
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
 * otherwise one entry per line. The first line continues `head` and ends with `note`, the
 * last one ends with `tail`, and the rest are at `indent`.
 */
function dataRecordLines(record: DataRecord, head: string, indent: string, note = "", tail = ""): string[] {
  const oneLine = record.entries.every((e) => !e.newline && e.kind !== "comment" && !e.comments.length);
  if (oneLine) {
    const parts = record.entries.map((e) => dataEntryLines(e, "", "").join("\n"));
    const text = (parts.length ? `{ ${parts.join(", ")} }` : "{}") + tail;
    if (!text.includes("\n") && !text.includes(NOTE) && fits("", head + text, note ? NOTED : WIDTH)) return [head + text + note];
  }
  const lines = [`${head}{${note}`];
  record.entries.forEach((entry, i) => {
    if (entry.blankBefore && i > 0) lines.push("");
    const entryLines = dataEntryLines(entry, indent + "  ", indent + "  ");
    // A comment after a note would be taken for a part of it.
    if (entryLines.at(-1)!.includes(NOTE)) lines.push(...entry.comments.map((c) => `${indent}  ${comment(c)}`), ...entryLines);
    else lines.push(...withComments(entryLines, entry.comments, indent + "  "));
  });
  lines.push(indent + "}" + tail);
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
      const { note, own } = noted(entry.attributes);
      const head = `${first}${entry.key}: ${own.map((a) => attribute(a) + " ").join("")}`;
      if (!entry.list && !entry.attributes.some((a) => a.name === "for")) return dataRecordLines(entry.record, head, indent, note);
      const comments = (entry.list?.comments ?? []).map((x) => comment(x.text));
      // The brackets go around what the note repeats, as an element's tags do.
      if (note) return [`${head}[`, ...comments.map((c) => `${indent}  ${c}`), ...dataRecordLines(entry.record, `${indent}  `, `${indent}  `, note), `${indent}]`];
      const lines = dataRecordLines(entry.record, `${head}[`, indent, "", "]");
      return comments.length ? [first + comments[0]!, ...comments.slice(1).map((c) => indent + c), indent + lines[0]!.trimStart(), ...lines.slice(1)] : lines;
    }
  }
}

// ---------------------------------------------------------------- declarations

/** A value after a `let`'s `=`: null when it has an `=` of its own that parentheses wouldn't make plain. */
function besideEquals(e: Expr): string | null {
  return precedence(e) === 5 ? `(${expr(e)})` : precedence(e) < 5 && / = /.test(expr(e)) ? null : expr(e);
}

/**
 * `let name = …`, on one line when it fits. Otherwise what it names is on the lines below,
 * a condition or a clause to each. `indent` is the column of the `let`.
 */
function letLines(head: string, rows: RowsOf | undefined, body: RuleLine[], indent: string): string[] {
  const conditions = body.flatMap((line) => (line.kind === "condition" ? [line] : []));
  const parts = rows ? [`all ${bindingsText([rows.binding])}`, ...clauses(rows.where, rows.orderBy, rows.limit)] : [];
  const only = rows ? onOneLine(parts) : conditions.length === 1 ? besideEquals(conditions[0]!.condition) : null;
  const plain = body.every((line) => line.kind === "condition" && !line.blankBefore);
  if (only && plain && fits(indent, `${head} ${only}`)) {
    return withComments([`${indent}${head} ${only}`], conditions.flatMap((line) => line.comments), indent);
  }
  if (rows) {
    const whole = onOneLine(parts);
    return [indent + head, ...(fits(`${indent}  `, whole) ? [`${indent}  ${whole}`] : parts.map((part, i) => `${indent}${i ? "    " : "  "}${part}`))];
  }
  return [indent + head, ...ruleLines(body).map((line) => (line ? indent + line : line))];
}

function viewLine(line: ViewLine): string[] {
  if (line.kind === "let") {
    const body = line.values.map((condition): RuleLine => ({ kind: "condition", condition, comments: [], blankBefore: false }) as RuleLine);
    return letLines(`let ${line.name} =`, line.rows, body, "  ");
  }
  return ["  " + otherLine(line)];
}

function otherLine(line: Exclude<ViewLine, { kind: "let" }>): string {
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

function viewLines(list: ViewLine[]): string[] {
  return list.flatMap((line) => [...(line.leading ?? []).map((c) => "  " + comment(c)), ...withComments(viewLine(line), line.comments, "  ")]);
}

const TABLE_WORDS = { data: "table", main: "main table", connection: "connection table", my: "my table", session: "session table" } as const;

/** `enums` names the file's enums, and `several` what it has more than one rule of: an older `re` block becomes one that starts with `...`, an `enum` for these and a `table` for anything else. */
function declarationLines(entry: DeclarationEntry, enums: ReadonlySet<string>, several: ReadonlySet<string>): string[] {
  const decl: Declaration = entry.decl;
  const trailing = entry.trailing !== undefined ? "  " + comment(entry.trailing) : "";
  switch (decl.kind) {
    case "comment":
      return [comment(decl.text)];
    case "use":
      return [`${decl.picks ? `from ${importPathText(decl.path)} import ${decl.picks.map((p) => p.name + (p.as ? ` as ${p.as}` : "")).join(", ")}` : `import ${importPathText(decl.path)}`}${trailing}`];
    case "rule":
      if (decl.let || !several.has(decl.name)) {
        const lines = letLines(`let ${decl.name}${decl.params.length ? params(decl.params) : ""} =`, decl.rows, decl.body, "");
        lines[0] += trailing;
        return lines;
      }
      return [`rule ${decl.name}${params(decl.params)}:${trailing}`, ...ruleLines(decl.body)];
    case "element":
      return decl.element.type === "#view" ? stacked(decl.element, "") : [...decl.element.comments.map(comment), ...indentElement(decl.element, "")];
    case "view": {
      if (decl.data) {
        const header = `view${decl.name ? " " + decl.name : ""}${decl.params.length ? params(decl.params) : ""}:${trailing}`;
        return [header, ...viewLines(decl.lines), ...(decl.lines.length ? [""] : []), ...(decl.leading ?? []).map((c) => "  " + comment(c)), ...dataRecordLines(decl.data, "  ", "  ")];
      }
      const given = decl.rows ? decl.params.slice(0, -1) : [];
      const header = decl.rows
        ? `${decl.part ?? "view"}${given.length ? params(given) : ""} for ${decl.rows.name} in ${decl.rows.table}${decl.rows.where.length ? ` where ${decl.rows.where.map(expr).join(", ")}` : ""}`
        : `view${decl.name ? " " + decl.name : ""}${decl.params.length ? params(decl.params) : ""}`;
      const lines = [`${header}:${trailing}`, ...viewLines(decl.lines)];
      if (decl.body) {
        if (decl.lines.length) lines.push("");
        for (const c of decl.body.comments) lines.push("  " + comment(c));
        if (decl.body.type.startsWith("#")) lines.push(...stacked(decl.body, "  "));
        else lines.push(...indentElement(decl.body, "  "));
      }
      return lines;
    }
    case "mutation": {
      const action = decl.rowAction ? ` as ${decl.rowAction.model}.${decl.rowAction.op}` : "";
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
  const rules = parsed.file.declarations.flatMap(({ decl }) => (decl.kind === "rule" ? [decl.name] : []));
  const several = new Set(rules.filter((name, i) => rules.indexOf(name) !== i));
  parsed.file.declarations.forEach((entry, i) => {
    if (entry.blankBefore && i > 0) lines.push("");
    lines.push(...alignNotes(declarationLines(entry, enums, several)));
  });
  const result = lines.map((line) => line.replace(/[ \t]+$/, "")).join("\n") + "\n";
  const again = parseView(result);
  if (again.diagnostics.length || sorted(again.comments) !== sorted(parsed.comments)) {
    throw new FormatError("Formatting would change this source's meaning or drop a comment; it was left as it is");
  }
  return result;
}
