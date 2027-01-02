// Parser for Beetle files (spec 2.2). Declarations start in the first column; a declaration
// runs until the next line that does, so a broken one doesn't hide the rest. A header's
// `:` ends its line, and its body is the lines below it, indented further; a line indented
// further than its body continues the line above it. Elements and expressions are
// free-form within their declaration.

import {
  ERROR_CODES,
  type Arg, type Attribute, type AttributeValue, type Binding, type BinaryOperator, type Child,
  type AskedFact, type DataEntry, type Link, type DataRecord, type Declaration, type DeclarationEntry, type Diagnostic, type Element, type EnumDecl, type ErrorCode,
  type Expr, type RowsOf, type Line as MutationLine, type MutationDecl, type OrderTerm, type Param, type ReDecl, type RuleDecl,
  type RuleLine, type SchemaAttribute, type Span, type TableDecl, type TableMember, type TextPart, type TypeRef,
  type UseDecl, type ViewDecl, type ViewFile, type ViewLine,
} from "./ast.ts";
import { actionNow, attributesNow, factLine, readBefore } from "./facts.ts";

export class ViewSyntaxError extends Error {
  constructor(readonly code: string, message: string, readonly offset: number, readonly endOffset = offset + 1) {
    super(message);
  }
}

export interface ParseResult {
  file: ViewFile;
  diagnostics: Diagnostic[];
  /** Every comment in the source, in order: the text after `//`. The formatter keeps them all. */
  comments: string[];
}

/** Built-in functions that take `name in source where …`. */
export const COMPREHENSION_FUNCTIONS = ["count", "exists", "sum", "min", "max"] as const;

interface Line {
  start: number;
  end: number;
  indent: number;
  blank: boolean;
  comment: boolean;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

/** What a note can be about: an element, or a data view's entry. */
type Noted = Element | DataEntry;

class Source {
  readonly lines: Line[] = [];
  /** The notes in views' margins: where each `|` is and where its line ends, by the `|`'s offset. */
  readonly notes = new Map<number, number>();
  /** Everything a note can be beside, by where it starts, with where the tag or brackets it opens with end. */
  readonly openings = new Map<number, { end: number; of: Noted }>();
  readonly lineStarts: number[] = [];
  readonly comments: { text: string; offset: number }[] = [];

  constructor(readonly text: string) {
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      let end = newline < 0 ? text.length : newline;
      if (end > start && text[end - 1] === "\r") end -= 1;
      const body = text.slice(start, end);
      const indent = body.length - body.replace(/^[ \t]+/, "").length;
      const rest = body.slice(indent);
      this.lineStarts.push(start);
      this.lines.push({ start, end, indent, blank: rest.length === 0, comment: rest.startsWith("//") });
      if (newline < 0) break;
      start = newline + 1;
    }
  }

  position(offset: number): { line: number; column: number } {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lineStarts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: offset - this.lineStarts[low]! + 1 };
  }

  span(start: number, end: number): Span {
    const a = this.position(start);
    const b = this.position(Math.max(start, end));
    return { line: a.line, column: a.column, endLine: b.line, endColumn: b.column };
  }

  lineOf(offset: number): number {
    return this.position(offset).line - 1;
  }
}

/** A position in one stretch of the source, which parsing never reads past. */
class Cursor {
  pos: number;

  /** `margin`: whether a `|` starts a note, as it does in a view. */
  constructor(readonly src: Source, start: number, readonly end: number, readonly margin = false) {
    this.pos = start;
  }

  get text(): string { return this.src.text; }
  atEnd(): boolean { return this.pos >= this.end; }
  peek(offset = 0): string { return this.pos + offset < this.end ? this.text[this.pos + offset]! : ""; }
  startsWith(s: string): boolean { return this.pos + s.length <= this.end && this.text.startsWith(s, this.pos); }
  span(start: number): Span { return this.src.span(start, this.pos); }
  fail(message: string, start = this.pos, end = start + 1): never {
    throw new ViewSyntaxError("syntax", message, start, end);
  }

  mark(): [number, number] { return [this.pos, this.src.comments.length]; }
  reset([pos, comments]: [number, number]): void {
    this.pos = pos;
    this.src.comments.length = comments;
  }

  /** Skips spaces, line breaks and comments. */
  ws(): void {
    while (this.pos < this.end) {
      const c = this.text[this.pos]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n") this.pos += 1;
      else if (this.startsWith("//")) this.comment();
      else if (c === "|" && this.margin) this.note();
      else break;
    }
  }

  /** Skips spaces on this line only. */
  inlineWs(): void {
    while (this.pos < this.end && (this.text[this.pos] === " " || this.text[this.pos] === "\t")) this.pos += 1;
  }

  /** Steps over a note, to the end of its line. It is read once the view's elements are known. */
  note(): void {
    const start = this.pos;
    let end = this.text.indexOf("\n", start);
    if (end < 0 || end > this.end) end = this.end;
    this.src.notes.set(start, end);
    this.pos = end;
  }

  comment(): string {
    const start = this.pos;
    let end = this.text.indexOf("\n", start);
    if (end < 0 || end > this.end) end = this.end;
    const text = this.text.slice(start + 2, end).trimEnd();
    this.src.comments.push({ text, offset: start });
    this.pos = end;
    return text;
  }

  /** True when nothing but spaces and a comment remain on this line. */
  atLineEnd(): boolean {
    const m = this.mark();
    this.inlineWs();
    const result = this.atEnd() || this.peek() === "\n" || this.peek() === "\r" || this.startsWith("//") || (this.margin && this.peek() === "|");
    this.reset(m);
    return result;
  }

  identAt(): string | null {
    if (!IDENT_START.test(this.peek())) return null;
    let end = this.pos + 1;
    while (end < this.end && IDENT_PART.test(this.text[end]!)) end += 1;
    return this.text.slice(this.pos, end);
  }

  ident(what = "a name"): string {
    const name = this.identAt();
    if (!name) this.fail(`Expected ${what}`);
    this.pos += name.length;
    return name;
  }

  /** Consumes `word` (after whitespace) when it is the next name. */
  keyword(word: string): boolean {
    const m = this.mark();
    this.ws();
    if (this.identAt() === word) {
      this.pos += word.length;
      return true;
    }
    this.reset(m);
    return false;
  }

  /** Consumes `token` (after whitespace) when it comes next. */
  accept(token: string): boolean {
    const m = this.mark();
    this.ws();
    if (this.startsWith(token)) {
      this.pos += token.length;
      return true;
    }
    this.reset(m);
    return false;
  }

  expect(token: string, what = `'${token}'`): void {
    this.ws();
    if (!this.startsWith(token)) this.fail(`Expected ${what}`);
    this.pos += token.length;
  }

  /** The next token after whitespace, without consuming it. */
  lookingAt(token: string): boolean {
    const m = this.mark();
    this.ws();
    const result = this.startsWith(token);
    this.reset(m);
    return result;
  }

  /** The next name after whitespace, without consuming it. */
  /** Takes a comma; true when it comes before another of the same, and not before a clause such as `sort by`. */
  another(): boolean {
    if (!this.accept(",")) return false;
    this.ws();
    return !CLAUSE.test(this.src.text.slice(this.pos, Math.min(this.end, this.pos + 64)));
  }

  nextIdent(): string | null {
    const m = this.mark();
    this.ws();
    const result = this.identAt();
    this.reset(m);
    return result;
  }
}

// ---------------------------------------------------------------- expressions

/** What a comma may stand before other than one more of a list. None of these starts a condition. */
const CLAUSE = /^(?:sort\s+by\b|(?:where|limit)\s+(?!(?:in|and|or|not\s+in)\b)[\w"(-])/;

const KEYWORDS = new Set(["in", "excludes", "not", "and", "or", "true", "false", "null", "where", "for", "orderBy", "desc", "asc"]);

/** Duration units, in milliseconds. */
const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function expression(c: Cursor): Expr {
  return choice(c);
}

function joinSpan(a: Span, b: Span): Span {
  return { line: a.line, column: a.column, endLine: b.endLine, endColumn: b.endColumn };
}

function choice(c: Cursor): Expr {
  const test = or(c);
  const m = c.mark();
  c.ws();
  if (c.peek() === "?" && c.peek(1) !== "?") {
    c.pos += 1;
    const then = expression(c);
    c.expect(":");
    const otherwise = expression(c);
    return { kind: "choice", test, then, otherwise, span: joinSpan(test.span, otherwise.span) };
  }
  c.reset(m);
  return test;
}

function binaryLevel(c: Cursor, next: (c: Cursor) => Expr, operators: (c: Cursor) => BinaryOperator | null): Expr {
  let left = next(c);
  for (;;) {
    const m = c.mark();
    c.ws();
    const operator = operators(c);
    if (!operator) {
      c.reset(m);
      return left;
    }
    c.ws();
    const right = next(c);
    left = { kind: "binary", operator, left, right, span: joinSpan(left.span, right.span) };
  }
}

function word(c: Cursor, w: string): boolean {
  if (c.identAt() !== w) return false;
  c.pos += w.length;
  return true;
}

function or(c: Cursor): Expr {
  return binaryLevel(c, and, (c) => (word(c, "or") ? "or" : null));
}

function and(c: Cursor): Expr {
  return binaryLevel(c, negation, (c) => (word(c, "and") ? "and" : null));
}

/** `not` covers the comparison or membership after it: `not x in S`. */
function negation(c: Cursor): Expr {
  c.ws();
  const start = c.pos;
  if (c.identAt() !== "not") return comparison(c);
  c.pos += 3;
  const operand = negation(c);
  return { kind: "unary", operator: "not", operand, span: joinSpan(c.src.span(start, start + 3), operand.span) };
}

/** `=` asks whether two values are equal. Its operator keeps the name `==`, which is also still read. */
function comparison(c: Cursor): Expr {
  return binaryLevel(c, membership, (c) => {
    for (const op of ["==", "!=", "<=", ">="] as const) {
      if (c.startsWith(op)) {
        c.pos += 2;
        return op;
      }
    }
    if (c.peek() === "=") return (c.pos += 1), "==";
    if (c.peek() === "<" && c.peek(1) !== "/") return (c.pos += 1), "<";
    if (c.peek() === ">") return (c.pos += 1), ">";
    return null;
  });
}

function membership(c: Cursor): Expr {
  const e = binaryLevel(c, coalesce, (c) => {
    if (word(c, "in")) return "in";
    if (word(c, "excludes")) return "excludes";
    if (c.peek() === "∈") return (c.pos += 1), "∈";
    if (c.peek() === "∉") return (c.pos += 1), "∉";
    if (c.identAt() === "not") {
      const m = c.mark();
      c.pos += 3;
      c.ws();
      if (c.identAt() === "in") c.fail("Write `not x in S` or `x ∉ S` for not-in");
      c.reset(m);
    }
    return null;
  });
  if (e.kind !== "binary" || (e.operator !== "in" && e.operator !== "∈") || !c.keyword("with")) return e;
  if (e.right.kind !== "field") c.fail("`with` gives a connection's own fields, so it follows a row's connection, such as `me in g.editors with since: today`");
  return asked({ kind: "member", member: e.left, target: e.right, fields: withFields(c) }, e.span, c.span(c.pos));
}

/** `name: value, …` after `with`, as long as names follow the commas. */
function withFields(c: Cursor): Arg[] {
  const fields: Arg[] = [];
  do {
    c.ws();
    const start = c.pos;
    const name = c.ident("a field name");
    const nameSpan = c.span(start);
    c.expect(":");
    fields.push({ name, nameSpan, value: coalesce(c) });
  } while (anotherField(c));
  return fields;
}

function anotherField(c: Cursor): boolean {
  const m = c.mark();
  if (c.accept(",")) {
    c.ws();
    const after = c.mark();
    const name = c.identAt();
    if (name && !KEYWORDS.has(name)) {
      c.pos += name.length;
      c.inlineWs();
      if (c.peek() === ":") {
        c.reset(after);
        return true;
      }
    }
  }
  c.reset(m);
  return false;
}

/** A fact asked as a condition, read as an `exists(…)` over the rows it is about. */
export function asked(fact: AskedFact, span: Span, end: Span): Expr {
  const at = fact.kind === "row" ? fact.call.calleeSpan : fact.target.span;
  const row: Expr = { kind: "name", name: "#it", span: at };
  const pair: Expr = { kind: "name", name: "#pair", span: at };
  const given = (object: Expr, a: Arg): Expr => ({
    kind: "binary", operator: "==", left: { kind: "field", object, name: a.name!, nameSpan: a.nameSpan!, span: a.nameSpan! }, right: a.value, span: joinSpan(a.nameSpan!, a.value.span),
  });
  const binding: Binding = fact.kind === "row"
    ? { name: "#it", nameSpan: at, source: { kind: "name", name: fact.call.callee, span: at } }
    : { name: "#it", nameSpan: at, pair: { name: "#pair", span: at }, source: fact.target };
  const where = fact.kind === "row"
    ? fact.call.args.map((a) => given(row, a))
    : [{ kind: "binary", operator: "==", left: row, right: fact.member, span } as Expr, ...fact.fields.map((a) => given(pair, a))];
  return { kind: "call", callee: "exists", calleeSpan: at, args: [{ value: { kind: "comprehension", binding, where, span } }], span: joinSpan(span, end), as: fact };
}

function coalesce(c: Cursor): Expr {
  return binaryLevel(c, additive, (c) => (c.startsWith("??") ? ((c.pos += 2), "??") : null));
}

function additive(c: Cursor): Expr {
  return binaryLevel(c, multiplicative, (c) => {
    if (c.peek() === "+") return (c.pos += 1), "+";
    if (c.peek() === "-" && c.peek(1) !== ">") return (c.pos += 1), "-";
    return null;
  });
}

function multiplicative(c: Cursor): Expr {
  return binaryLevel(c, unary, (c) => {
    if (c.peek() === "*") return (c.pos += 1), "*";
    if (c.peek() === "/" && c.peek(1) !== "/") return (c.pos += 1), "/";
    return null;
  });
}

function unary(c: Cursor): Expr {
  c.ws();
  const start = c.pos;
  if (c.peek() === "-" && c.peek(1) !== ">") {
    c.pos += 1;
    const operand = unary(c);
    return { kind: "unary", operator: "-", operand, span: joinSpan(c.src.span(start, start + 1), operand.span) };
  }
  // The value from before, in a mutation or an action.
  if (c.peek() === "^") {
    c.pos += 1;
    const operand = postfix(c);
    return { kind: "unary", operator: "^", operand, span: joinSpan(c.src.span(start, start + 1), operand.span) };
  }
  return postfix(c);
}

/** A primary expression followed by fields: names, paths and calls. */
function postfix(c: Cursor): Expr {
  let expr = primary(c);
  for (;;) {
    const m = c.mark();
    c.ws();
    if (c.peek() === "." && IDENT_START.test(c.peek(1))) {
      c.pos += 1;
      const start = c.pos;
      const name = c.ident("a field name");
      const nameSpan = c.span(start);
      expr = { kind: "field", object: expr, name, nameSpan, span: joinSpan(expr.span, nameSpan) };
    } else {
      c.reset(m);
      return expr;
    }
  }
}

function primary(c: Cursor): Expr {
  c.ws();
  const start = c.pos;
  const ch = c.peek();
  if (ch === "(") {
    c.pos += 1;
    const inner = expression(c);
    c.expect(")");
    return inner;
  }
  if (ch === '"') return { kind: "literal", value: plainString(c), span: c.span(start) };
  if (/[0-9]/.test(ch)) {
    const match = /^([0-9]+(?:\.[0-9]+)?)(ms|s|m|h|d)?(?![A-Za-z0-9_])/.exec(c.text.slice(c.pos, c.end));
    if (!match) c.fail("Expected a number, or a duration such as 16ms, 5m or 7d");
    c.pos += match[0].length;
    if (match[2]) return { kind: "duration", text: match[0], milliseconds: Number(match[1]) * DURATION_UNITS[match[2]]!, span: c.span(start) };
    return { kind: "literal", value: Number(match[0]), span: c.span(start) };
  }
  if (ch === "[") {
    c.pos += 1;
    const items: Expr[] = [];
    if (!c.accept("]")) {
      do items.push(expression(c));
      while (c.accept(","));
      c.expect("]");
    }
    return { kind: "list", items, span: c.span(start) };
  }
  if (ch === "{") return record(c);
  if (ch === "<" && IDENT_START.test(c.peek(1))) {
    const element = parseElement(c);
    return { kind: "element", element, span: element.span };
  }
  const name = c.identAt();
  if (!name) c.fail(ch ? `Unexpected '${ch}'` : "Expected an expression");
  if (name === "true" || name === "false" || name === "null") {
    c.pos += name.length;
    return { kind: "literal", value: name === "null" ? null : name === "true", span: c.span(start) };
  }
  if (KEYWORDS.has(name)) c.fail(`'${name}' can't start an expression`, start, start + name.length);
  c.pos += name.length;
  const nameSpan = c.span(start);
  if (c.peek() === "(") return call(c, name, nameSpan, start);
  return { kind: "name", name, span: nameSpan };
}

function call(c: Cursor, callee: string, calleeSpan: Span, start: number): Expr {
  const args = callArguments(c, callee);
  const span = c.span(start);
  const e: Extract<Expr, { kind: "call" }> = { kind: "call", callee, calleeSpan, args, span };
  // A table's name starts with a capital, a rule's or a function's doesn't.
  return /^[A-Z]/.test(callee) && args.length && args.every((a) => a.name) ? asked({ kind: "row", call: e }, span, span) : e;
}

/** `(a, name: b)`, the cursor at its opening parenthesis. */
function callArguments(c: Cursor, callee: string): Arg[] {
  c.pos += 1;
  const args: Arg[] = [];
  if (!c.accept(")")) {
    do args.push(argument(c, callee));
    while (c.accept(","));
    c.expect(")", "',' or ')'");
  }
  return args;
}

function argument(c: Cursor, callee: string): Arg {
  c.ws();
  const start = c.pos;
  if (c.peek() === "(" && (COMPREHENSION_FUNCTIONS as readonly string[]).includes(callee)) {
    const m = c.mark();
    const names = pairNames(c);
    if (names && c.keyword("in")) {
      const source = postfix(c);
      const where = c.keyword("where") ? conditions(c) : [];
      return { value: { kind: "comprehension", binding: { ...names, source }, where, span: c.span(start) } };
    }
    c.reset(m);
  }
  const name = c.identAt();
  if (name && !KEYWORDS.has(name)) {
    const m = c.mark();
    c.pos += name.length;
    const nameSpan = c.span(start);
    c.inlineWs();
    if (c.peek() === ":") {
      c.pos += 1;
      return { name, nameSpan, value: expression(c) };
    }
    if ((COMPREHENSION_FUNCTIONS as readonly string[]).includes(callee) && c.keyword("in")) {
      const source = postfix(c);
      const binding: Binding = { name, nameSpan, source };
      const where = c.keyword("where") ? conditions(c) : [];
      return { value: { kind: "comprehension", binding, where, span: c.span(start) } };
    }
    c.reset(m);
  }
  return { value: expression(c) };
}

function record(c: Cursor): Extract<Expr, { kind: "record" }> {
  c.ws();
  const start = c.pos;
  c.expect("{");
  const entries: { name: string; nameSpan: Span; value: Expr }[] = [];
  if (!c.accept("}")) {
    do {
      if (c.lookingAt("}")) break; // a trailing comma
      c.ws();
      const nameStart = c.pos;
      const name = c.ident("a field name");
      const nameSpan = c.span(nameStart);
      c.expect(":");
      entries.push({ name, nameSpan, value: expression(c) });
    } while (c.accept(","));
    c.expect("}", "',' or '}'");
  }
  return { kind: "record", entries, span: c.span(start) };
}

function escape(c: Cursor): string {
  const next = c.peek(1);
  c.pos += 2;
  switch (next) {
    case "n": return "\n";
    case "t": return "\t";
    case "": c.fail("Unfinished escape");
    default: return next;
  }
}

function plainString(c: Cursor): string {
  const start = c.pos;
  c.pos += 1;
  let value = "";
  for (;;) {
    const ch = c.peek();
    if (ch === "" || ch === "\n") c.fail("Unterminated text", start);
    if (ch === '"') {
      c.pos += 1;
      return value;
    }
    if (ch === "\\") value += escape(c);
    else {
      value += ch;
      c.pos += 1;
    }
  }
}

/** Quoted attribute text, which may hold `{expression}`. */
function template(c: Cursor): Extract<Expr, { kind: "template" }> {
  const start = c.pos;
  c.pos += 1;
  const parts: TextPart[] = [];
  let text = "";
  for (;;) {
    const ch = c.peek();
    if (ch === "" || ch === "\n") c.fail("Unterminated text", start);
    if (ch === '"') {
      c.pos += 1;
      break;
    }
    if (ch === "\\") text += escape(c);
    else if (ch === "{") {
      if (text) parts.push(text);
      text = "";
      c.pos += 1;
      parts.push(expression(c));
      c.expect("}");
    } else {
      text += ch;
      c.pos += 1;
    }
  }
  if (text) parts.push(text);
  return { kind: "template", parts, span: c.span(start) };
}

function conditions(c: Cursor): Expr[] {
  const result = [expression(c)];
  while (c.another()) result.push(expression(c));
  return result;
}

/** `(name, pair)`, the cursor at its parenthesis; null when it is something else. */
function pairNames(c: Cursor): Pick<Binding, "name" | "nameSpan" | "pair"> | null {
  const names: { name: string; span: Span }[] = [];
  c.pos += 1;
  for (const end of [",", ")"]) {
    c.ws();
    const start = c.pos;
    const name = c.identAt();
    if (!name || KEYWORDS.has(name)) return null;
    c.pos += name.length;
    names.push({ name, span: c.span(start) });
    if (!c.accept(end)) return null;
  }
  return { name: names[0]!.name, nameSpan: names[0]!.span, pair: names[1]! };
}

function binding(c: Cursor): Binding {
  c.ws();
  const start = c.pos;
  if (c.peek() === "(") {
    const names = pairNames(c);
    if (!names) c.fail("Expected two names, such as (person, pair)", start, c.pos);
    if (!c.keyword("in")) c.fail("Expected 'in'");
    return { ...names, source: postfix(c) };
  }
  const name = c.ident("a name to bind");
  const nameSpan = c.span(start);
  if (!c.keyword("in")) c.fail("Expected 'in'");
  return { name, nameSpan, source: postfix(c) };
}

function bindings(c: Cursor): Binding[] {
  const result = [binding(c)];
  while (c.another()) result.push(binding(c));
  return result;
}

function orderTerms(c: Cursor): OrderTerm[] {
  const result: OrderTerm[] = [];
  do {
    const value = expression(c);
    const desc = c.keyword("desc");
    if (!desc) c.keyword("asc");
    result.push({ value, desc });
  } while (c.another());
  return result;
}

// ---------------------------------------------------------------- data views

/** Steps over a note, and over the end of a line that has nothing else, which isn't a blank one. */
function stepOverNote(c: Cursor): void {
  const alone = /^[ \t]*$/.test(c.text.slice(c.text.lastIndexOf("\n", c.pos - 1) + 1, c.pos));
  c.note();
  if (alone && c.peek() === "\n") c.pos += 1;
}

/** Skips spaces, line breaks, commas and comments between data entries; reports what it crossed. */
function entryGap(c: Cursor): { newline: boolean; blank: boolean; comma: boolean; comments: { text: string; ownLine: boolean }[] } {
  const gap = { newline: false, blank: false, comma: false, comments: [] as { text: string; ownLine: boolean }[] };
  let lineHasContent = true;
  let newlines = 0;
  while (!c.atEnd()) {
    const ch = c.peek();
    if (ch === " " || ch === "\t" || ch === "\r") c.pos += 1;
    else if (ch === "\n") {
      c.pos += 1;
      gap.newline = true;
      newlines += 1;
      if (newlines > 1 && !lineHasContent) gap.blank = true;
      lineHasContent = false;
    } else if (ch === ",") {
      if (gap.comma) c.fail("Expected an entry between the commas");
      c.pos += 1;
      gap.comma = true;
      lineHasContent = true;
    } else if (ch === "|" && c.margin) stepOverNote(c);
    else if (c.startsWith("//")) {
      gap.comments.push({ text: c.comment(), ownLine: gap.newline });
      lineHasContent = true;
      newlines = gap.newline ? 1 : newlines;
    } else break;
  }
  return gap;
}

function dataRecord(c: Cursor): DataRecord {
  c.ws();
  const start = c.pos;
  c.expect("{");
  const entries: DataEntry[] = [];
  for (;;) {
    const gap = entryGap(c);
    const last = entries.at(-1);
    for (const comment of gap.comments) {
      if (!comment.ownLine && last && last.kind !== "comment") last.comments.push(comment.text);
      else entries.push({ kind: "comment", text: comment.text, span: c.span(c.pos), newline: true, blankBefore: false, comments: [] });
    }
    if (c.peek() === "}") {
      c.pos += 1;
      return { entries, span: c.span(start) };
    }
    if (c.atEnd()) c.fail("Expected '}'");
    if (last && last.kind !== "comment" && !gap.comma && !gap.newline) c.fail("Expected ',', a new line or '}' after the entry");
    const entry = dataEntry(c);
    entry.newline = gap.newline;
    entry.blankBefore = gap.blank && entries.length > 0;
    entries.push(entry);
  }
}

/** True when an attribute, `name=…`, comes next, on this line if `inline`. */
function atAttribute(c: Cursor, inline = false): boolean {
  const m = c.mark();
  if (inline) c.inlineWs();
  else c.ws();
  const name = c.identAt();
  const result = name !== null && c.text[c.pos + name.length] === "=" && c.text[c.pos + name.length + 1] !== "=";
  c.reset(m);
  return result;
}

/** A list's attributes and record, after its `[`. Line feeds between them are ignored. */
function dataList(c: Cursor): { attributes: Attribute[]; record: DataRecord; list: { comments: { text: string; above: number }[] } } {
  const comments: { text: string; above: number }[] = [];
  const gap = () => {
    const from = c.src.comments.length;
    c.ws();
    comments.push(...c.src.comments.slice(from).map((x) => ({ text: x.text, above })));
  };
  const attributes: Attribute[] = [];
  let above = 0;
  for (gap(); atAttribute(c); gap()) above = attributes.push(attribute(c));
  if (c.peek() !== "{") c.fail("Expected an attribute or the record the list holds, { … }");
  const record = dataRecord(c);
  above += 1;
  gap();
  c.expect("]");
  return { attributes, record, list: { comments } };
}

function dataEntry(c: Cursor): DataEntry {
  const start = c.pos;
  const entry = dataEntryAt(c);
  if (entry.kind === "record" || (entry.kind === "field" && entry.record)) {
    const { line, column } = entry.record!.span;
    // A list's note is beside its record, which may be on a line below the key.
    const opens = entry.kind === "record" && entry.list ? c.src.lineStarts[line - 1]! + column - 1 : start;
    c.src.openings.set(opens, { end: c.src.lines[line - 1]!.end, of: entry });
  }
  return entry;
}

/** True when a note is on the line of the `{` that comes next. */
function noteBeside(c: Cursor): boolean {
  const m = c.mark();
  c.ws();
  let quoted = false;
  let result = false;
  for (; !c.atEnd() && c.peek() !== "\n"; c.pos += 1) {
    if (quoted && c.peek() === "\\") c.pos += 1;
    else if (c.peek() === '"') quoted = !quoted;
    else if (!quoted && c.startsWith("//")) break;
    else if (!quoted && c.peek() === "|") {
      result = true;
      break;
    }
  }
  c.reset(m);
  return result;
}

function dataEntryAt(c: Cursor): DataEntry {
  const start = c.pos;
  const key = c.ident("an entry: a field name, or key: value");
  const keySpan = c.span(start);
  const base = { newline: false, blankBefore: false, comments: [] as string[] };
  c.inlineWs();
  if (c.peek() === ":") {
    c.pos += 1;
    const word = c.nextIdent();
    if (word === "for" || (word === "if" && !atAttribute(c))) c.fail("A list of records is written key: [ { … } ] with | each … beside the record, and a conditional record key: { … }  | if …", c.pos + 1);
    if (word === "if") {
      c.ws();
      const attributes = [attribute(c)];
      return { kind: "record", key, keySpan, attributes, record: dataRecord(c), span: c.span(start), ...base };
    }
    const list = c.mark();
    if (c.accept("[")) {
      if (atAttribute(c)) return { kind: "record", key, keySpan, ...dataList(c), span: c.span(start), ...base };
      // `[ { … } ]` with a note beside the record is a list of records. Without one it is a list of values.
      if (c.margin && c.lookingAt("{") && noteBeside(c)) return { kind: "record", key, keySpan, ...dataList(c), span: c.span(start), ...base };
      c.reset(list);
    }
    if (c.lookingAt("{")) {
      const record = dataRecord(c);
      // The form before 2026-11-19 puts a list's attributes after its record. Still read
      // while stored views use it; `beetle fmt` writes the brackets.
      const attributes: Attribute[] = [];
      while (atAttribute(c, true)) attributes.push((c.inlineWs(), attribute(c)));
      if (!attributes.length) return { kind: "field", name: key, nameSpan: keySpan, record, span: c.span(start), ...base };
      return { kind: "record", key, keySpan, record, attributes, span: c.span(start), ...base };
    }
    const value = expression(c);
    const m = c.mark();
    c.inlineWs();
    if (c.peek() === "{") return { kind: "path", key, keySpan, value, record: dataRecord(c), span: c.span(start), ...base };
    c.reset(m);
    return { kind: "value", key, keySpan, value, span: c.span(start), ...base };
  }
  if (c.peek() === "{") {
    const record = dataRecord(c);
    return { kind: "field", name: key, nameSpan: keySpan, record, span: c.span(start), ...base };
  }
  return { kind: "field", name: key, nameSpan: keySpan, span: c.span(start), ...base };
}

// ---------------------------------------------------------------- elements

function parseElement(c: Cursor): Element {
  c.ws();
  const start = c.pos;
  c.expect("<");
  const typeStart = c.pos;
  const type = elementType(c);
  const typeSpan = c.span(typeStart);
  const attributes: Attribute[] = [];
  const commentsBefore = c.src.comments.length;
  let children: Child[] | null = null;
  let comments: string[] = [];
  let opened = c.pos;
  for (;;) {
    c.ws();
    if (c.startsWith("/>")) {
      c.pos += 2;
      opened = c.pos;
      comments = c.src.comments.slice(commentsBefore).map((x) => x.text);
      break;
    }
    if (c.startsWith(">")) {
      c.pos += 1;
      opened = c.pos;
      comments = c.src.comments.slice(commentsBefore).map((x) => x.text);
      children = parseChildren(c, type);
      break;
    }
    if (c.atEnd()) c.fail(`Unclosed <${type}>`, start, start + 1 + type.length);
    attributes.push(attribute(c));
  }
  const element: Element = { type, typeSpan, attributes: attributesNow(type, attributes), children, span: c.span(start), comments };
  c.src.openings.set(start, { end: opened, of: element });
  return element;
}

function elementType(c: Cursor): string {
  return c.ident("an element type");
}

function attribute(c: Cursor): Attribute {
  const start = c.pos;
  const name = c.ident("an attribute name");
  const nameSpan = c.span(start);
  let value: AttributeValue;
  if (c.accept("=")) {
    c.ws();
    if (c.peek() === '"') value = { kind: "text", text: template(c) };
    else if (c.peek() === "{") {
      c.pos += 1;
      if (name === "for") value = { kind: "for", bindings: bindings(c) };
      else if (name === "where" || name === "if") value = { kind: name, conditions: conditions(c) };
      else if (name === "orderBy") value = { kind: "orderBy", terms: orderTerms(c) };
      else value = { kind: "expr", expr: expression(c) };
      c.expect("}");
    } else c.fail(`Expected text or {expression} for ${name}`);
  } else value = { kind: "bare" };
  return { name, nameSpan, value, span: c.span(start) };
}

/** Whitespace in element text: runs collapse to one space, and a run's ends are trimmed. */
function normalizeRun(parts: TextPart[]): TextPart[] {
  const result: TextPart[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      const text = part.replace(/\s+/g, " ");
      const last = result[result.length - 1];
      if (typeof last === "string") result[result.length - 1] = last + text;
      else result.push(text);
    } else result.push(part);
  }
  if (typeof result[0] === "string") result[0] = result[0].replace(/^ /, "");
  const lastIndex = result.length - 1;
  if (typeof result[lastIndex] === "string") result[lastIndex] = (result[lastIndex] as string).replace(/ $/, "");
  return result.filter((part) => part !== "");
}

function parseChildren(c: Cursor, type: string): Child[] {
  const children: Child[] = [];
  let run: TextPart[] = [];
  let runStart = -1;
  let text = "";
  let gap = ""; // whitespace since the last child, to find blank lines
  const blank = () => /\n[ \t\r]*\n/.test(gap);
  const flush = () => {
    if (text) run.push(text);
    text = "";
    const parts = normalizeRun(run);
    if (parts.length) {
      const leading = typeof run[0] === "string" ? (run[0] as string).match(/^\s*/)![0] : "";
      children.push({ kind: "text", parts, span: c.src.span(runStart, c.pos), blankBefore: /\n[ \t\r]*\n/.test(gap + leading) });
      gap = "";
    } else if (run.length) gap += run.join("");
    run = [];
    runStart = -1;
  };
  for (;;) {
    if (c.atEnd()) c.fail(`Expected </${type}>`);
    const ch = c.peek();
    if (c.startsWith("</")) {
      flush();
      const start = c.pos;
      c.pos += 2;
      const closing = elementType(c);
      if (closing !== type) c.fail(`Expected </${type}>, found </${closing}>`, start, c.pos);
      c.expect(">");
      return children;
    }
    if (ch === "<") {
      flush();
      const element = parseElement(c);
      children.push({ kind: "element", element, blankBefore: blank() });
      gap = "";
      continue;
    }
    if (c.startsWith("//") && /^[ \t]*$/.test(c.text.slice(c.text.lastIndexOf("\n", c.pos - 1) + 1, c.pos))) {
      if (text.trim() || run.some((p) => typeof p !== "string")) flush();
      else {
        gap += text;
        text = "";
        run = [];
      }
      const start = c.pos;
      const comment = c.comment();
      children.push({ kind: "comment", text: comment, span: c.span(start), blankBefore: blank() });
      gap = "";
      continue;
    }
    if (ch === "|" && c.margin) {
      stepOverNote(c);
      continue;
    }
    if (runStart < 0) runStart = c.pos;
    if (ch === "{") {
      if (text) run.push(text);
      text = "";
      c.pos += 1;
      run.push(expression(c));
      c.expect("}");
      continue;
    }
    if (ch === "\\") text += escape(c);
    else {
      text += ch;
      c.pos += 1;
    }
  }
}

// ---------------------------------------------------------------- declarations

function params(c: Cursor): Param[] {
  c.expect("(");
  const result: Param[] = [];
  if (c.accept(")")) return result;
  do {
    c.ws();
    const start = c.pos;
    const name = c.ident("a parameter name");
    let type: TypeRef | undefined;
    if (c.accept(":")) type = typeRef(c);
    else if (c.nextIdent()) c.fail(`Write a parameter as it is called: ${name}: Type`);
    result.push({ name, type, span: c.span(start) });
  } while (c.accept(","));
  c.expect(")", "',' or ')'");
  return result;
}

function typeRef(c: Cursor): TypeRef {
  c.ws();
  const start = c.pos;
  if (c.peek() === "[") {
    c.pos += 1;
    c.ws();
    const name = c.ident("a type");
    c.expect("]");
    return { name, arity: "many", span: c.span(start) };
  }
  const name = c.ident("a type");
  let arity: TypeRef["arity"] = "one";
  if (c.peek() === "?") {
    c.pos += 1;
    arity = "optional";
  } else if (c.startsWith("[]")) {
    c.pos += 2;
    arity = "many";
  }
  return { name, arity, span: c.span(start) };
}

function arrow(c: Cursor): void {
  c.ws();
  if (c.startsWith("→")) c.pos += 1;
  else if (c.startsWith("->")) c.pos += 2;
  else c.fail("Expected '→'");
}

/** Lines first..last (indexes) taken as one stretch of source. */
function stretch(src: Source, first: number, last: number, from?: number, margin = false): Cursor {
  return new Cursor(src, from ?? src.lines[first]!.start, src.lines[last]!.end, margin);
}

/** The last line of the item starting at `first`: lines after it that are blank or indented past `indent`. */
function itemEnd(src: Source, first: number, last: number, indent: number): number {
  let end = first;
  for (let i = first + 1; i <= last; i += 1) {
    const line = src.lines[i]!;
    if (line.blank) continue;
    if (line.indent <= indent) break;
    end = i;
  }
  return end;
}

function finish(c: Cursor, what: string): void {
  c.ws();
  if (c.peek() === "|") c.fail("Only a view has notes beside it; elsewhere, if and each go on a line above what they cover, which is indented", c.pos, c.end);
  if (!c.atEnd()) c.fail(`Unexpected text after ${what}`, c.pos, c.end);
}

function viewLine(c: Cursor): ViewLine {
  c.ws();
  const start = c.pos;
  const commentsBefore = c.src.comments.length;
  const kind = c.ident();
  const comments = () => c.src.comments.slice(commentsBefore).map((x) => x.text);
  if (kind === "state" || kind === "keep") {
    c.ws();
    const nameStart = c.pos;
    const name = c.ident("a name");
    const nameSpan = c.span(nameStart);
    c.ws();
    let type: TypeRef | undefined;
    if (c.peek() === ":") {
      c.pos += 1;
      type = typeRef(c);
      c.ws();
    }
    // A type that may be empty needs no first value.
    const empty = type?.arity === "optional" && c.peek() !== "=";
    if (!empty) c.expect("=");
    const value: Expr = empty ? { kind: "literal", value: null, span: c.span(c.pos) } : expression(c);
    const span = c.span(start);
    finish(c, `${kind} ${name}`);
    return { kind, name, nameSpan, ...(type ? { type } : {}), value, span, comments: comments() };
  }
  if (kind === "on") {
    c.ws();
    const event = c.ident("an event name");
    c.ws();
    const detail = c.peek() === '"' ? plainString(c) : undefined;
    arrow(c);
    const action = actionNow(expression(c));
    const span = c.span(start);
    finish(c, "the action");
    return { kind: "on", event, detail, action, span, comments: comments() };
  }
  if (kind === "every") {
    c.ws();
    const duration = primary(c);
    if (duration.kind !== "duration") c.fail("Expected a duration such as 16ms or 2s");
    arrow(c);
    const action = actionNow(expression(c));
    const span = c.span(start);
    finish(c, "the action");
    return { kind: "every", text: duration.text, milliseconds: duration.milliseconds, action, span, comments: comments() };
  }
  if (kind === "let") {
    const { name, nameSpan } = named(c);
    c.expect("=");
    const body = letBody(c);
    return { kind: "let", name, nameSpan, ...body, span: c.span(start), comments: comments() };
  }
  c.fail(`Expected state, keep, let, on, every or an element, found '${kind}'`, start, c.pos);
}

function named(c: Cursor): { name: string; nameSpan: Span } {
  c.ws();
  const start = c.pos;
  return { name: c.ident("a name"), nameSpan: c.span(start) };
}

/** What follows a `let`'s `=`, to the end of its lines: `all …`, or a value with further conditions on lines of their own. */
function letBody(c: Cursor): { rows?: RowsOf; values: Expr[] } {
  c.ws();
  const start = c.pos;
  if (c.identAt() === "all") {
    c.pos += 3;
    if (c.nextIdent() || c.lookingAt("(")) {
      const found = bindings(c);
      if (found.length > 1) c.fail("A let names the rows of one table or connection: all g in Guide", start, c.pos);
      const { where, orderBy, limit } = clauses(c);
      const rows = { binding: found[0]!, where, orderBy, ...(limit ? { limit } : {}), span: c.span(start) };
      finish(c, "the rows");
      return { rows, values: [] };
    }
    c.pos = start;
  }
  const values: Expr[] = [];
  do {
    values.push(expression(c));
    if (!c.atLineEnd()) finish(c, "the value");
    c.ws();
  } while (!c.atEnd());
  return { values };
}

/** `where …, sort by …, limit n`, each optional and its comma too, after the names of an `each` or an `all`. */
function clauses(c: Cursor): { where: Expr[]; whereAt?: Span; orderBy: OrderTerm[]; orderAt?: Span; limit?: Expr; limitAt?: Span } {
  const at = (word: string): Span | undefined => {
    c.ws();
    const start = c.pos;
    return c.keyword(word) ? c.span(start) : undefined;
  };
  const whereAt = at("where");
  const where = whereAt ? conditions(c) : [];
  const orderAt = at("sort");
  if (orderAt && !c.keyword("by")) c.fail("Expected 'sort by'");
  const orderBy = orderAt ? orderTerms(c) : [];
  const limitAt = at("limit");
  const limit = limitAt ? expression(c) : undefined;
  const late = c.nextIdent();
  if (late === "where" || late === "sort" || late === "limit") c.fail("These go in the order where, sort by, limit", (c.ws(), c.pos), c.pos + late.length);
  return { where, whereAt, orderBy, orderAt, limit, limitAt };
}

const VIEW_LINE_WORDS = new Set(["state", "keep", "let", "on", "every"]);

function firstWord(src: Source, line: Line): string {
  return /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.text.slice(line.start + line.indent, line.end))?.[0] ?? "";
}

/** The line a data view's braces start on, when `let` lines come before them; else -1. */
function dataStart(src: Source, header: number, last: number): number {
  let lets = false;
  let base = -1;
  for (let i = header + 1; i <= last; i += 1) {
    const line = src.lines[i]!;
    if (line.blank || line.comment) continue;
    if (base < 0) base = line.indent;
    if (line.indent > base) continue;
    if (src.text[line.start + line.indent] === "{") return lets ? i : -1;
    if (!VIEW_LINE_WORDS.has(firstWord(src, line))) return -1;
    lets = true;
  }
  return -1;
}

/** A view's lines and its elements, held in one `#view`, `#panel` or `#footer` element. */
function viewBody(src: Source, c: Cursor, headerLine: number, last: number, diagnostics: Diagnostic[], part: "view" | "panel" | "footer" = "view", linesOnly = false): { lines: ViewLine[]; body: Element | null } {
  const lines: ViewLine[] = [];
  const elements: Child[] = [];
  let pending: string[] = [];
  let base = -1;
  /** A blank line is above the comments that go with the next element, or above the element. */
  let isApart = false;
  for (let i = headerLine + 1; i <= last; i += 1) {
    const line = src.lines[i]!;
    if (line.blank) { isApart = elements.length > 0; continue; }
    if (src.text[line.start + line.indent] === "|") {
      new Cursor(src, line.start + line.indent, line.end, true).note();
      continue;
    }
    if (base < 0) base = line.indent;
    if (line.indent !== base) throw new ViewSyntaxError("indent", "This line's indentation doesn't match the lines above it", line.start, line.end);
    if (line.comment) {
      const cursor = new Cursor(src, line.start + line.indent, line.end);
      pending.push(cursor.comment());
      continue;
    }
    if (!elements.length && VIEW_LINE_WORDS.has(firstWord(src, line)) && src.text[line.start + line.indent] !== "<") {
      const end = itemEnd(src, i, last, base);
      try {
        const parsed = viewLine(stretch(src, i, end));
        if (pending.length) parsed.leading = pending;
        lines.push(parsed);
      } catch (error) {
        if (!(error instanceof ViewSyntaxError)) throw error;
        diagnostics.push(diagnosticOf(src, error));
      }
      pending = [];
      i = end;
      continue;
    }
    const cursor = stretch(src, i, last, undefined, true);
    const body = parseElement(cursor);
    body.comments.unshift(...pending);
    cursor.inlineWs();
    if (cursor.peek() === "|") cursor.note();
    const at = cursor.pos;
    const trailing = headerEnd(cursor);
    if (trailing !== undefined) body.comments.push(trailing);
    elements.push({ kind: "element", element: body, blankBefore: isApart });
    pending = [];
    isApart = false;
    while (i < last && src.lines[i + 1]!.start <= at) i += 1;
  }
  if (linesOnly) {
    if (pending.length) lines.at(-1)?.comments.push(...pending);
    return { lines, body: null };
  }
  if (base < 0) throw new ViewSyntaxError("syntax", "Expected the view's elements", c.pos, c.pos + 1);
  const top = elements[0];
  if (top?.kind === "element") {
    for (const text of pending) elements.push({ kind: "comment", text, span: top.element.span, blankBefore: false });
    return { lines, body: { type: `#${part}`, typeSpan: top.element.typeSpan, attributes: [], children: elements, span: top.element.span, comments: [] } };
  }
  return { lines, body: null };
}

function diagnosticOf(src: Source, error: ViewSyntaxError): Diagnostic {
  const span = error instanceof NoteError ? error.at : src.span(error.offset, error.endOffset);
  return { code: error.code, message: error.message, ...span };
}

/** After a header's `:`: only a comment may follow on its line. Returns that comment. */
function headerEnd(c: Cursor): string | undefined {
  c.inlineWs();
  if (c.startsWith("//")) return c.comment();
  if (!c.atLineEnd()) c.fail("Nothing follows ':' on its line; the body goes on the lines below, indented", c.pos, c.pos + 1);
  return undefined;
}

interface Item {
  first: number;
  last: number;
  blankBefore: boolean;
  /** A comment-only line's text. */
  comment?: string;
}

/** A body's items: lines at the body's indentation, each with the lines indented past it. */
function items(src: Source, first: number, last: number, diagnostics: Diagnostic[]): Item[] {
  const result: Item[] = [];
  let base = -1;
  let blankBefore = false;
  for (let i = first; i <= last; i += 1) {
    const line = src.lines[i]!;
    if (line.blank) {
      blankBefore = result.length > 0;
      continue;
    }
    if (base < 0) base = line.indent;
    const end = itemEnd(src, i, last, line.indent);
    if (line.indent !== base) {
      diagnostics.push({ code: "indent", message: "This line's indentation doesn't match the lines above it", ...src.span(line.start, line.end) });
    } else if (line.comment) {
      result.push({ first: i, last: i, blankBefore, comment: new Cursor(src, line.start + line.indent, line.end).comment() });
    } else result.push({ first: i, last: end, blankBefore });
    blankBefore = false;
    i = end;
  }
  return result;
}

function itemCursor(src: Source, item: Item): Cursor {
  const line = src.lines[item.first]!;
  return stretch(src, item.first, item.last, line.start + line.indent);
}

/** Parses each item with `parse`, reporting a syntax error and going on. */
function each<T>(src: Source, list: Item[], diagnostics: Diagnostic[], parse: (item: Item) => T): T[] {
  const result: T[] = [];
  for (const item of list) {
    try {
      result.push(parse(item));
    } catch (error) {
      if (!(error instanceof ViewSyntaxError)) throw error;
      diagnostics.push(diagnosticOf(src, error));
    }
  }
  return result;
}

// ---------------------------------------------------------------- mutations

const ERROR_WORDS = new Set<string>(ERROR_CODES);

function mutationLines(src: Source, first: number, last: number, diagnostics: Diagnostic[]): MutationLine[] {
  return each(src, items(src, first, last, diagnostics), diagnostics, (item) => mutationLine(src, item, diagnostics));
}

function mutationLine(src: Source, item: Item, diagnostics: Diagnostic[]): MutationLine {
  const line = src.lines[item.first]!;
  if (item.comment !== undefined) {
    return { kind: "comment", text: item.comment, span: src.span(line.start + line.indent, line.end), blankBefore: item.blankBefore, comments: [] };
  }
  const c = itemCursor(src, item);
  const start = c.pos;
  const commentsBefore = src.comments.length;
  const comments = () => src.comments.slice(commentsBefore).map((x) => x.text);
  const base = { blankBefore: item.blankBefore };
  const word = c.identAt();
  const block = (body: () => MutationLine[]) => {
    const headerComment = headerEnd(c);
    const own = headerComment !== undefined ? [headerComment] : [];
    if (item.last === item.first) c.fail("Expected the block's lines below it, indented", start, line.end);
    return { own, body: body() };
  };
  if (word === "if") {
    c.pos += 2;
    const condition = expression(c);
    c.expect(":");
    const { own, body } = block(() => mutationLines(src, item.first + 1, item.last, diagnostics));
    return { kind: "if", condition, body, span: src.span(start, line.end), comments: own, ...base };
  }
  if (word === "each" || word === "for") {
    c.pos += word.length;
    const bs = bindings(c);
    const where = c.keyword("where") ? conditions(c) : [];
    c.expect(":");
    const { own, body } = block(() => mutationLines(src, item.first + 1, item.last, diagnostics));
    return { kind: "for", bindings: bs, where, body, span: src.span(start, line.end), comments: own, ...base };
  }
  if (word && ERROR_WORDS.has(word)) {
    const m = c.mark();
    c.pos += word.length;
    c.inlineWs();
    if (c.peek() === '"' || c.atLineEnd()) {
      const message = c.peek() === '"' ? plainString(c) : undefined;
      const span = c.span(start);
      finish(c, "the error");
      return { kind: "error", code: word as ErrorCode, message, span, comments: comments(), ...base };
    }
    c.reset(m);
  }
  let negated = false;
  let fresh = false;
  let name: string | undefined;
  let nameSpan: Span | undefined;
  const isNew = () => {
    const m = c.mark();
    if (c.keyword("new") && /^[A-Z]/.test((c.ws(), c.identAt()) ?? "")) return true;
    c.reset(m);
    return false;
  };
  if (word === "let") {
    c.pos += 3;
    c.ws();
    const nameStart = c.pos;
    name = c.ident("a name");
    nameSpan = c.span(nameStart);
    c.expect("=");
    fresh = isNew();
  } else if (word === "not") {
    c.pos += 3;
    negated = true;
  } else fresh = isNew();
  const end = <T extends object>(body: T, what: string) => {
    const span = c.span(start);
    finish(c, what);
    return { ...body, span, comments: comments(), ...base };
  };
  const read = name || fresh ? postfix(c) : membership(c);
  const target = read.kind === "call" && read.as?.kind === "row" ? read.as.call : read;
  if (target.kind === "field" && !name && !fresh && c.peek() === "(") {
    return end({ kind: "pair" as const, negated, target, args: callArguments(c, target.name) }, "the fact");
  }
  let when: Expr | undefined;
  if (!name && !negated && !fresh && c.lookingAt("=") && !c.lookingAt("==")) {
    c.expect("=");
    const m = c.mark();
    when = coalesce(c);
    c.inlineWs();
    if (!c.atLineEnd() && c.pos < c.end && !c.startsWith("//")) {
      c.reset(m);
      when = expression(c);
    }
  }
  if (name || fresh) {
    if (target.kind !== "call") c.fail("Expected a row, such as new List(name: name)", start, c.pos);
    return end({ kind: "fact" as const, negated, name, nameSpan, call: target as Extract<Expr, { kind: "call" }>, ...(fresh ? { fresh } : {}) }, "the fact");
  }
  const fact = factLine(read, negated, when);
  if (!fact) {
    const member = read.kind === "binary" && (read.operator === "in" || read.operator === "∈");
    c.fail(member ? "A membership line names one row's field, such as `p in g.practices`"
      : when ? "The left of `=` is a fact about a row, such as l.name"
        : "Expected a fact (row.field = value, x in row.field, Table(…), new Table(…), or not before one), a mutation call, if, each or an error", start, c.pos);
  }
  return end(fact!.kind === "set" ? { ...fact!, value: readBefore(fact!.target, fact!.value) } : fact!, "the fact");
}

// ---------------------------------------------------------------- tables

const MODIFIERS = new Set(["ordered", "unordered", "unique", "path"]);

function schemaAttributes(c: Cursor): SchemaAttribute[] {
  const attrs: SchemaAttribute[] = [];
  for (;;) {
    c.inlineWs();
    const ch = c.peek();
    if (ch !== "@" && ch !== "~") return attrs;
    const start = c.pos;
    c.pos += 1;
    const name = c.ident("an attribute name");
    let args: Expr[] | null = null;
    if (c.peek() === "(") {
      c.pos += 1;
      args = [];
      if (!c.accept(")")) {
        do args.push(schemaArgument(c));
        while (c.accept(","));
        c.expect(")", "',' or ')'");
      }
    }
    attrs.push({ sigil: ch, name, args, span: c.span(start) });
  }
}

/**
 * A schema attribute's argument: an expression, where a list item or record value may be a
 * name with attributes of its own (`~views([{ line: [name, leads ~label("lead")] }])`), and
 * a record's keys may be quoted.
 */
function schemaArgument(c: Cursor): Expr {
  c.ws();
  const start = c.pos;
  if (c.peek() === "[") {
    c.pos += 1;
    const items: Expr[] = [];
    if (!c.accept("]")) {
      do {
        if (c.lookingAt("]")) break; // a trailing comma
        items.push(schemaArgument(c));
      } while (c.accept(","));
      c.expect("]", "',' or ']'");
    }
    return { kind: "list", items, span: c.span(start) };
  }
  if (c.peek() === "{") {
    c.pos += 1;
    const entries: { name: string; nameSpan: Span; value: Expr }[] = [];
    if (!c.accept("}")) {
      do {
        if (c.lookingAt("}")) break;
        c.ws();
        const nameStart = c.pos;
        const name = c.peek() === '"' ? plainString(c) : c.ident("a field name");
        const nameSpan = c.span(nameStart);
        c.expect(":");
        entries.push({ name, nameSpan, value: schemaArgument(c) });
      } while (c.accept(","));
      c.expect("}", "',' or '}'");
    }
    return { kind: "record", entries, span: c.span(start) };
  }
  // A path, `visits.at`, is one name here, as in the table checker.
  let value: Expr;
  const first = c.identAt();
  if (first && c.text[c.pos + first.length] === "." && IDENT_START.test(c.text[c.pos + first.length + 1] ?? "")) {
    let name = c.ident();
    while (c.peek() === "." && IDENT_START.test(c.peek(1))) {
      c.pos += 1;
      name += "." + c.ident("a field name");
    }
    value = { kind: "name", name, span: c.span(start) };
  } else value = expression(c);
  const attrs = schemaAttributes(c);
  return attrs.length ? { kind: "annotated", value, attrs, span: c.span(start) } : value;
}

function arity(c: Cursor): TypeRef["arity"] {
  if (c.peek() === "?") {
    c.pos += 1;
    return "optional";
  }
  if (c.startsWith("[]")) {
    c.pos += 2;
    return "many";
  }
  return "one";
}

/** True when the cursor is at an end, `[ordered] Table.field`. */
function atEnd(c: Cursor): boolean {
  const m = c.mark();
  c.ws();
  if (c.identAt() === "ordered") {
    c.pos += 7;
    c.inlineWs();
  }
  const name = c.identAt();
  let result = false;
  if (name && /^[A-Z]/.test(name)) {
    c.pos += name.length;
    result = c.peek() === "." && IDENT_START.test(c.peek(1));
  }
  c.reset(m);
  return result;
}

/** An import's path: a quoted string, or everything up to the next space. */
function importPath(c: Cursor): string {
  c.ws();
  if (c.peek() === '"') return plainString(c);
  const begin = c.pos;
  while (c.pos < c.end && !/\s/.test(c.text[c.pos]!)) c.pos += 1;
  if (c.pos === begin) c.fail("Expected a path, such as data/schema.beetle");
  return c.text.slice(begin, c.pos);
}

function storageName(c: Cursor, name: "column" | "table"): SchemaAttribute | undefined {
  const mark = c.mark();
  if (!c.keyword("as")) return;
  c.ws();
  if (c.peek() !== '"') {
    c.reset(mark);
    return;
  }
  const start = c.pos;
  const value = plainString(c);
  const span = c.span(start);
  return { sigil: "@", name, asName: true, args: [{ kind: "literal", value, span }], span };
}

function field(c: Cursor): Extract<TableMember, { kind: "field" }> {
  c.ws();
  const start = c.pos;
  const name = c.ident("a field name");
  c.inlineWs();
  if (c.peek() !== ":") c.fail(`Write a field with a colon: ${name}: Type`);
  c.pos += 1;
  const modifiers: string[] = [];
  for (;;) {
    c.inlineWs();
    const next = c.identAt();
    if (!next) c.fail(`Expected ${name}'s type`);
    const m = c.mark();
    c.pos += next.length;
    c.inlineWs();
    if (MODIFIERS.has(next) && c.identAt()) {
      modifiers.push(next);
      continue;
    }
    c.reset(m);
    break;
  }
  c.inlineWs();
  const type = c.ident("a type");
  const a = arity(c);
  let link: Link | undefined;
  const qualified = c.accept("(");
  if (qualified && !c.keyword("inverse")) c.fail("Expected inverse Table.field");
  if (qualified || c.accept("<->")) {
    c.ws();
    const linkStart = c.pos;
    let inverseOrdered = false;
    if (c.identAt() === "ordered") {
      c.pos += 7;
      c.ws();
      inverseOrdered = true;
    }
    if (qualified) {
      if (c.ident("the inverse table") !== type) c.fail(`The inverse must name ${type}`);
      c.expect(".");
      c.ws();
    }
    const inverse = c.ident(`the field ${type} gains, such as ${name === type.toLowerCase() ? "items" : name}[]`);
    const inverseArity = arity(c);
    if (qualified) {
      c.expect(")");
      const manyToMany = a === "many" && inverseArity === "many";
      const orders = modifiers.filter(m => m === "ordered" || m === "unordered");
      if (manyToMany && (orders.length !== 1 || inverseOrdered)) {
        c.fail("Specify ordered or unordered once on the declaring side of a many-to-many connection");
      }
      if (inverseOrdered && inverseArity !== "many") c.fail("An ordered inverse must be many-valued");
      if (!manyToMany && modifiers.includes("unordered")) c.fail("Only a many-to-many connection can be unordered");
    }
    let array = qualified && a === "many" && inverseArity === "many";
    if (!qualified && c.keyword("as")) {
      c.ws();
      if (c.ident("array") !== "array") c.fail("Only `as array` follows a connection's other end");
      array = true;
    }
    link = { inverse, inverseArity, inverseOrdered, array, ...(qualified ? { qualified } : {}), span: c.span(linkStart) };
  }
  let defaultValue: Expr | undefined;
  if (c.lookingAt("=") && !c.lookingAt("==")) {
    c.expect("=");
    defaultValue = expression(c);
  }
  const storage = storageName(c, "column");
  const roles: string[] = [];
  if (c.keyword("as")) {
    if (link) c.fail("Page roles apply to value fields");
    do {
      c.ws();
      const role = c.ident("a page role");
      if (!["title", "body", "path"].includes(role) || roles.includes(role)) c.fail("Expected a distinct title, body or path role");
      roles.push(role);
    } while (c.keyword("and"));
  }
  const attrs = schemaAttributes(c);
  if (storage) attrs.unshift(storage);
  return {
    kind: "field", name, modifiers, type, arity: a, ...(defaultValue ? { default: defaultValue } : {}), ...(link ? { link } : {}), ...(roles.length ? { roles } : {}), attrs,
    span: c.span(start), blankBefore: false, comments: [],
  };
}

/** ` as "text"` after an enum's value: what a store holds for it. */
function storedText(c: Cursor): SchemaAttribute | undefined {
  const storage = storageName(c, "column");
  return storage && { ...storage, name: "stored" };
}

function value(c: Cursor): Extract<TableMember, { kind: "value" }> {
  c.ws();
  const start = c.pos;
  const quoted = c.peek() === '"';
  const name = quoted ? plainString(c) : c.ident("a value name");
  c.inlineWs();
  const values = c.peek() === "{" ? record(c) : undefined;
  const stored = storedText(c);
  const attrs = schemaAttributes(c);
  if (stored) attrs.unshift(stored);
  return { kind: "value", name, quoted, ...(values ? { values } : {}), attrs, span: c.span(start), blankBefore: false, comments: [] };
}

/** True when the line is an enum value or seed row rather than a field. */
function atValue(c: Cursor): boolean {
  const m = c.mark();
  c.ws();
  if (c.peek() === '"') {
    c.reset(m);
    return true;
  }
  const name = c.identAt();
  if (!name) {
    c.reset(m);
    return false;
  }
  c.pos += name.length;
  c.inlineWs();
  const result = c.atLineEnd() || c.peek() === "{" || c.peek() === "@" || c.peek() === "~" || c.keyword("as");
  c.reset(m);
  return result;
}

/** Whether a table's line names a field it already has, `authors as array "author_ids"`, rather than declaring one. */
function atMention(c: Cursor): boolean {
  const mark = c.mark();
  c.ws();
  const name = c.identAt();
  c.pos += name?.length ?? 0;
  c.inlineWs();
  const result = name !== null && (c.atLineEnd() || c.peek() === "." || c.peek() === "@" || c.peek() === "~" || c.startsWith("//") || c.keyword("as"));
  c.reset(mark);
  return result;
}

function tableMembers(src: Source, first: number, last: number, diagnostics: Diagnostic[], context: "table" | "enum" | "re" | "seed" | "connection"): TableMember[] {
  let started = false, more = false;
  return each(src, items(src, first, last, diagnostics), diagnostics, (item): TableMember => {
    const line = src.lines[item.first]!;
    if (item.comment !== undefined) {
      return { kind: "comment", text: item.comment, span: src.span(line.start + line.indent, line.end), blankBefore: item.blankBefore, comments: [] };
    }
    const c = itemCursor(src, item);
    const start = c.pos;
    const commentsBefore = src.comments.length;
    const finishMember = <T extends TableMember>(member: T): T => {
      finish(c, "the line");
      member.blankBefore = item.blankBefore;
      member.comments = src.comments.slice(commentsBefore).map((x) => x.text);
      return member;
    };
    const opens = !started;
    started = true;
    if (c.startsWith("...")) {
      c.pos += 3;
      if (context !== "table" && context !== "enum") c.fail("`...` starts a `table` or `enum` block that adds to one declared elsewhere", start, c.pos);
      if (!opens) c.fail("`...` goes first in its block, above what the block adds", start, c.pos);
      more = true;
      return finishMember({ kind: "more", span: c.span(start), blankBefore: false, comments: [] });
    }
    if (c.peek() === "@" || c.peek() === "~") {
      const attrs = schemaAttributes(c);
      if (attrs.length !== 1) c.fail("One table-level attribute per line", start, c.pos);
      return finishMember({ kind: "attribute", attr: attrs[0]!, span: c.span(start), blankBefore: false, comments: [] });
    }
    if ((context === "table" || context === "re") && c.identAt() === "index") {
      const mark = c.mark();
      c.pos += 5;
      c.inlineWs();
      if (c.identAt()) {
        const args: Expr[] = [];
        do {
          c.ws();
          const fieldStart = c.pos;
          args.push({ kind: "name", name: c.ident("an indexed field"), span: c.span(fieldStart) });
        } while (c.accept(","));
        const attr: SchemaAttribute = { sigil: "@", name: "index", args, span: c.span(start) };
        return finishMember({ kind: "attribute", attr, indexLine: true, span: attr.span, blankBefore: false, comments: [] });
      }
      c.reset(mark);
    }
    if (context === "table" && c.identAt() === "seed") {
      const m = c.mark();
      c.pos += 4;
      if (c.accept(":") && (c.inlineWs(), c.atLineEnd() || c.startsWith("//"))) {
        const own = headerEnd(c);
        const rows = tableMembers(src, item.first + 1, item.last, diagnostics, "seed");
        return { kind: "seed", rows, span: src.span(start, line.end), blankBefore: item.blankBefore, comments: own !== undefined ? [own] : [] };
      }
      c.reset(m);
    }
    if (context === "re" || (more && context === "table" && atMention(c))) {
      c.ws();
      const name = c.peek() === '"' ? plainString(c) : c.ident("a field or value name");
      let own: string | undefined;
      if (c.peek() === "." && IDENT_START.test(c.peek(1))) {
        c.pos += 1;
        own = c.ident("a field of the connection");
      }
      const mark = c.mark();
      if (!own && c.keyword("as") && c.keyword("array")) {
        c.ws();
        if (c.peek() !== '"') c.fail('Name the column that holds the member keys: as array "column"');
        const array = plainString(c);
        return finishMember({ kind: "mention", name, attrs: [], array, span: c.span(start), blankBefore: false, comments: [] });
      }
      c.reset(mark);
      const storage = storageName(c, "column");
      const table = storage?.args?.[0];
      if (table?.kind === "literal" && typeof table.value === "string" && !own && c.accept("(")) {
        const columns = [];
        do {
          c.ws();
          const field = c.ident("a connection end or position");
          if (!c.keyword("as")) c.fail("Expected as and a column name");
          c.ws();
          columns.push({ field, column: plainString(c) });
        } while (c.accept(","));
        c.expect(")");
        return finishMember({ kind: "mention", name, attrs: [], join: { table: table.value, columns }, span: c.span(start), blankBefore: false, comments: [] });
      }
      const attrs = schemaAttributes(c);
      if (storage) attrs.unshift(storage);
      return finishMember({ kind: "mention", name, ...(own ? { own } : {}), attrs, span: c.span(start), blankBefore: false, comments: [] });
    }
    if (context === "seed" || (context === "enum" && atValue(c))) return finishMember(value(c));
    if (context === "table" && atEnd(c)) c.fail("A connection is a field: `list: List (inverse ordered List.items[])`");
    const member = field(c);
    if (context !== "connection" && c.accept(":")) {
      // The connection's own fields, indented under it.
      if (!member.link?.qualified) c.fail("Only a connection, written with its (inverse …), has fields of its own under it", start, c.pos);
      headerEnd(c);
      if (item.last === item.first) c.fail("Expected the connection's fields below it, indented", start, line.end);
      const comments = src.comments.slice(commentsBefore).map((x) => x.text);
      const fields = tableMembers(src, item.first + 1, item.last, diagnostics, "connection");
      return { ...member, fields, blankBefore: item.blankBefore, comments };
    }
    return finishMember(member);
  });
}

// ---------------------------------------------------------------- declarations

function ruleBody(src: Source, first: number, last: number, diagnostics: Diagnostic[]): RuleLine[] {
  return each(src, items(src, first, last, diagnostics), diagnostics, (item): RuleLine => {
    if (item.comment !== undefined) return { kind: "comment", text: item.comment, blankBefore: item.blankBefore };
    const c = itemCursor(src, item);
    const commentsBefore = src.comments.length;
    const condition = expression(c);
    finish(c, "the condition");
    return { kind: "condition", condition, comments: src.comments.slice(commentsBefore).map((x) => x.text), blankBefore: item.blankBefore };
  });
}

function declaration(src: Source, first: number, last: number, diagnostics: Diagnostic[]): { decl: Declaration; trailing?: string } {
  const line = src.lines[first]!;
  const c = stretch(src, first, last, undefined, /^(?:<|view\b|panel\b|footer\b)/.test(src.text.slice(line.start, line.end)));
  const start = c.pos;
  const commentsAt = src.comments.length;
  const trailingOn = (offsetLimit: number) => src.comments.slice(commentsAt).find((x) => x.offset < offsetLimit)?.text;
  const needBody = () => {
    if (last === first) c.fail("Expected the body on the lines below, indented", start, line.end);
  };
  if (c.peek() === "<") {
    const element = parseElement(c);
    finish(c, "the element");
    return { decl: { kind: "element", element, span: element.span } };
  }
  if (atEnd(c)) c.fail("A connection is a field of one of its tables: `owner: Person <-> ownedLists[]`");
  const word = c.ident("a declaration (import, from, view, let, mutation, table or enum)");
  if (word === "from" || word === "import") {
    // `from path import A, B as C` or `import path`.
    const path = importPath(c);
    const decl: UseDecl = { kind: "use", path, span: c.span(start) };
    if (word === "from") {
      c.ws();
      if (!c.keyword("import")) c.fail(`Expected import and the names to take from ${path}`);
      decl.picks = [];
      do {
        c.ws();
        const pickStart = c.pos;
        const name = c.ident("a name to import, or view");
        let as: string | undefined;
        if (c.keyword("as")) {
          c.ws();
          as = c.ident("a name");
        }
        decl.picks.push({ name, as, span: c.span(pickStart) });
      } while (c.accept(","));
      decl.span = c.span(start);
    }
    finish(c, "the import");
    return { decl, trailing: trailingOn(line.end + 1) };
  }
  if (word === "use") c.fail("Import with `import path` or `from path import names`");
  if (word === "view" || word === "panel" || word === "footer") {
    const part = word === "view" ? undefined : word;
    c.ws();
    const nameStart = c.pos;
    const named = c.identAt();
    const name = named === "for" ? null : named;
    if (name) c.pos += name.length;
    const nameSpan = name ? c.span(nameStart) : c.src.span(start, start + word.length);
    const ps = c.peek() === "(" ? params(c) : [];
    if (c.keyword("for")) {
      if (name) c.fail(`A ${word} for a table's rows has no name: ${word} for ${name.toLowerCase()[0]} in …`, nameStart, nameStart + name.length);
      c.ws();
      const rowStart = c.pos;
      const row = c.ident("a name for the row");
      const rowSpan = c.span(rowStart);
      if (!c.keyword("in")) c.fail("Expected 'in'");
      c.ws();
      const tableStart = c.pos;
      const table = c.ident("a table");
      const rows = { name: row, nameSpan: rowSpan, table, tableSpan: c.span(tableStart), where: c.keyword("where") ? conditions(c) : [] };
      c.expect(":");
      const trailing = headerEnd(c);
      needBody();
      if (c.lookingAt("{")) c.fail(`A ${word} for a table's rows draws an element, not data`);
      const { lines, body } = viewBody(src, c, first, last, diagnostics, part ?? "view");
      const param: Param = { name: row, type: { name: table, arity: "one", span: rows.tableSpan }, span: rowSpan };
      const decl: ViewDecl = { kind: "view", name: `for:${table}`, nameSpan, params: [...ps, param], lines, body, rows, ...(part ? { part } : {}), span: src.span(start, src.lines[last]!.end) };
      return { decl, trailing };
    }
    if (part) c.fail(`A ${part} is for a table's rows: ${part} for g in Game:`);
    if (c.lookingAt("{")) { // without the header's colon: the form before 2026-12-31, as above
      const data = dataRecord(c);
      finish(c, "the data view");
      const decl: ViewDecl = { kind: "view", name, nameSpan, params: ps, lines: [], body: null, data, span: c.span(start) };
      return { decl };
    }
    c.expect(":");
    const lets: ViewLine[] = [];
    const record = (trailing?: string, leading?: string[]) => {
      const data = dataRecord(c);
      finish(c, "the data view");
      const decl: ViewDecl = { kind: "view", name, nameSpan, params: ps, lines: lets, body: null, data, ...(leading?.length ? { leading } : {}), span: c.span(start) };
      return { decl, trailing };
    };
    c.inlineWs();
    if (c.peek() === "{") return record();
    const trailing = headerEnd(c);
    needBody();
    if (c.lookingAt("{")) {
      const from = src.comments.length;
      c.ws();
      return record(trailing, src.comments.slice(from).map((x) => x.text));
    }
    // A data view's `let` lines come before its braces.
    const braces = dataStart(src, first, last);
    if (braces >= 0) {
      lets.push(...viewBody(src, stretch(src, first, braces - 1), first, braces - 1, diagnostics, "view", true).lines);
      const other = lets.find((line) => line.kind !== "let");
      if (other) diagnostics.push({ code: "syntax", message: "A data view has let lines, and no state or actions", ...other.span });
      c.pos = src.lines[braces]!.start;
      return record(trailing);
    }
    const { lines, body } = viewBody(src, c, first, last, diagnostics);
    const decl: ViewDecl = { kind: "view", name, nameSpan, params: ps, lines, body, span: src.span(start, src.lines[last]!.end) };
    return { decl, trailing };
  }
  if (word === "let") {
    const { name, nameSpan } = named(c);
    const ps = c.peek() === "(" ? params(c) : [];
    if (c.lookingAt(":")) c.fail(`Write what ${name} stands for after =`, (c.ws(), c.pos));
    c.expect("=");
    const from = src.comments.length;
    const { rows, values } = letBody(c);
    const comments = src.comments.slice(from);
    const body: RuleLine[] = values.map((condition) => ({ kind: "condition", condition, comments: [], blankBefore: false }));
    const trailing = comments.find((x) => x.offset < line.end);
    for (const x of comments) {
      if (x === trailing) continue;
      // A comment stays with the line it is on, or above the next one.
      const at = src.position(x.offset).line;
      const same = body.find((b) => b.kind === "condition" && b.condition.span.endLine === at);
      if (same?.kind === "condition") same.comments.push(x.text);
      else {
        const next = body.findIndex((b) => b.kind === "condition" && b.condition.span.line > at);
        body.splice(next < 0 ? body.length : next, 0, { kind: "comment", text: x.text, blankBefore: false });
      }
    }
    const decl: RuleDecl = { kind: "rule", let: true, name, nameSpan, params: ps, ...(rows ? { rows } : {}), body, span: src.span(start, src.lines[last]!.end) };
    return { decl, trailing: trailing?.text };
  }
  if (word === "rule") {
    c.ws();
    const nameStart = c.pos;
    const name = c.ident("a rule name");
    const nameSpan = c.span(nameStart);
    const ps = params(c);
    c.expect(":");
    const trailing = headerEnd(c);
    needBody();
    const decl: RuleDecl = { kind: "rule", name, nameSpan, params: ps, body: ruleBody(src, first + 1, last, diagnostics), span: src.span(start, src.lines[last]!.end) };
    return { decl, trailing };
  }
  if (word === "mutation") {
    c.ws();
    const nameStart = c.pos;
    const name = c.ident("a mutation name");
    const nameSpan = c.span(nameStart);
    const ps = params(c);
    let rowAction: MutationDecl["rowAction"];
    if (c.keyword("as") || c.keyword("for")) {
      c.ws();
      const actionStart = c.pos;
      const table = c.ident("a table name");
      c.expect(".");
      const op = c.ident("create, edit, delete or move");
      rowAction = { model: table, op, span: c.span(actionStart) };
    }
    c.expect(":");
    const trailing = headerEnd(c);
    needBody();
    const body = mutationLines(src, first + 1, last, diagnostics);
    const decl: MutationDecl = { kind: "mutation", name, nameSpan, params: ps, rowAction, body, span: src.span(start, src.lines[last]!.end) };
    return { decl, trailing };
  }
  if (word === "table" || word === "main" || word === "connection" || word === "my" || word === "session") {
    const tableKind = word === "table" ? "data" : word;
    if (word !== "table" && !c.keyword("table")) c.fail(`Expected 'table' after '${word}'`);
    c.ws();
    const nameStart = c.pos;
    const name = c.ident("a table name");
    const nameSpan = c.span(nameStart);
    let key: TableDecl["key"];
    if (c.accept("(")) {
      key = [];
      do {
        c.ws();
        const keyStart = c.pos;
        key.push({ name: c.ident("a key field"), span: c.span(keyStart) });
      } while (c.accept(","));
      c.expect(")", "',' or ')'");
    }
    const storage = storageName(c, "table");
    c.expect(":");
    const trailing = headerEnd(c);
    const decl: TableDecl = {
      kind: "table", tableKind, name, nameSpan, ...(storage ? { storage } : {}), ...(key ? { key } : {}),
      members: tableMembers(src, first + 1, last, diagnostics, "table"), span: src.span(start, src.lines[last]!.end),
    };
    return { decl, trailing };
  }
  if (word === "enum" || word === "re") {
    c.ws();
    const nameStart = c.pos;
    const name = c.ident(word === "enum" ? "an enum name" : "a table or enum name");
    const nameSpan = c.span(nameStart);
    const storage = word === "re" ? storageName(c, "table") : undefined;
    c.expect(":");
    const trailing = headerEnd(c);
    needBody();
    const members = tableMembers(src, first + 1, last, diagnostics, word);
    const decl: EnumDecl | ReDecl = { kind: word, name, nameSpan, ...(storage ? { storage } : {}), members, span: src.span(start, src.lines[last]!.end) };
    return { decl, trailing };
  }
  if (word === "model") c.fail("Write `table`, not `model`", start, c.pos);
  if (c.peek() === "(") c.fail(`Name a condition with \`let ${word}(…) = …\``, start, c.pos);
  return c.fail(`Expected import, view, let, mutation, table, enum, re or a connection, found '${word}'`, start, c.pos);
}

// ---------------------------------------------------------------- notes

/** Elements with `else` beside them, to be put in the one before. */
const elses = new WeakMap<object, Span>();

/**
 * Reads the notes of every view, and gives each to what starts on its line as the attributes
 * it stands for: `| each g in games` is `for={g in games}`.
 */
function placeNotes(src: Source, diagnostics: Diagnostic[]): void {
  if (!src.notes.size) return;
  const report = (error: unknown) => {
    if (!(error instanceof ViewSyntaxError)) throw error;
    diagnostics.push(diagnosticOf(src, error));
  };
  const openings = [...src.openings].map(([start, x]) => ({ start, ...x })).sort((a, b) => a.start - b.start);
  const noted = new Set<Noted>();
  // The source with everything but the notes blanked out, so that one note can go on over lines.
  const at = [...src.notes].sort(([a], [b]) => a - b);
  const text: string[] = [];
  let from = 0;
  for (const [start, end] of at) {
    text.push(src.text.slice(from, start + 1).replace(/[^\n]/g, " "), src.text.slice(start + 1, end));
    from = end;
  }
  text.push(src.text.slice(from).replace(/[^\n]/g, " "));
  const notes = new Source(text.join(""));
  const groups: { start: number; end: number; first: number }[] = [];
  for (const [start, end] of at) {
    const goesOn = /^(?: {2,}|\t)\S/.test(src.text.slice(start + 1, end));
    const last = groups.at(-1);
    if (goesOn && last) last.end = end;
    else groups.push({ start: start + 1, end, first: start });
  }
  for (const group of groups) {
    try {
      const line = src.lines[src.lineOf(group.first)]!;
      // The first thing that starts on the line, or whose opening tag goes on there.
      const target = openings.find((x) => x.start < group.first && x.start >= line.start) ?? openings.findLast((x) => x.start < line.start && x.end > line.start);
      const c = new Cursor(notes, group.start, group.end);
      c.ws();
      const start = c.pos;
      const word = c.identAt();
      if (c.atEnd()) c.fail("A note says each, if or else", group.first, group.end);
      if (!word || word !== "each" && word !== "if" && word !== "else") {
        c.fail(word === "for" ? "Write `each` in a note: | each g in Guide" : "A note says each, if or else. One that goes on from the line above has two or more spaces after its |", group.first, group.end);
      }
      if (!target) throw new ViewSyntaxError("note-alone", "Nothing starts on this line for the note to cover", group.first, group.end);
      if (noted.has(target.of)) throw new ViewSyntaxError("two-notes", "This already has a note", group.first, group.end);
      noted.add(target.of);
      c.pos += word!.length;
      const wordAt = c.span(start);
      const attributes: Attribute[] = [];
      const give = (name: string, nameSpan: Span, value: AttributeValue) => attributes.push({ name, nameSpan, value, span: joinSpan(nameSpan, c.span(c.pos)) });
      if (word === "each") {
        const bs = bindings(c);
        give("for", wordAt, { kind: "for", bindings: bs });
        const { where, whereAt, orderBy, orderAt, limit, limitAt } = clauses(c);
        if (whereAt) give("where", whereAt, { kind: "where", conditions: where });
        if (orderAt) give("orderBy", orderAt, { kind: "orderBy", terms: orderBy });
        if (limitAt) give("limit", limitAt, { kind: "expr", expr: limit! });
      } else if (word === "if") give("if", wordAt, { kind: "if", conditions: conditions(c) });
      c.ws();
      if (!c.atEnd()) c.fail("Unexpected text in the note", c.pos, group.end);
      place(target.of, attributes, wordAt, word === "else");
    } catch (error) {
      report(error);
    }
  }
  src.comments.push(...notes.comments);
  src.comments.sort((a, b) => a.offset - b.offset);
  for (const { text: said, offset } of notes.comments) {
    const line = src.lines[src.lineOf(offset)]!;
    const target = openings.find((x) => x.start >= line.start && x.start < offset) ?? openings.findLast((x) => x.start < offset);
    target?.of.comments.push(said);
  }
}

function place(of: Noted, attributes: Attribute[], at: Span, isElse: boolean): void {
  const wrong = (message: string): never => { throw new NoteError(message, at); };
  if ("type" in of) {
    const own = of.attributes.find((a) => ["for", "where", "if", "orderBy", "limit"].includes(a.name));
    if (own) wrong(`This has both a note and ${own.name}={…}; say it in the note`);
    if (isElse) elses.set(of, at);
    else of.attributes.push(...attributes);
    return;
  }
  if (isElse) wrong("else goes beside an element");
  if (of.kind === "record") {
    if (of.attributes.length) wrong("This has both a note and attributes; say it in the note");
    of.attributes.push(...attributes);
  } else if (of.kind === "field") {
    if (attributes[0]?.name !== "if") wrong("each goes beside a record in brackets, as in guides: [ { … } ]");
    const { name, nameSpan, record } = of;
    Object.assign(of, { kind: "record", key: name, keySpan: nameSpan, record, attributes });
    delete (of as Partial<typeof of>).name;
    delete (of as Partial<typeof of>).nameSpan;
  }
}

class NoteError extends ViewSyntaxError {
  constructor(message: string, readonly at: Span) { super("syntax", message, 0); }
}

/** Puts each element with `else` beside it in the one before it, as that one's `else`. */
function elsesIn(el: Element, src: Source, diagnostics: Diagnostic[]): void {
  const into = (before: Element | undefined, other: Element): void => {
    const at = elses.get(other)!;
    elses.delete(other);
    const wants = before?.attributes.some((a) => a.name === "for" || a.name === "if") && !before.attributes.some((a) => a.name === "else");
    if (!before || !wants) diagnostics.push({ code: "else-alone", message: "else follows an element with each or if beside it", ...at });
    else before.attributes.push({ name: "else", nameSpan: at, span: at, value: { kind: "expr", expr: { kind: "element", element: other, span: other.span } } });
  };
  if (elses.has(el)) diagnostics.push({ code: "else-alone", message: "else follows an element with each or if beside it", ...elses.get(el)! });
  for (const a of el.attributes) if (a.value.kind === "expr" && a.value.expr.kind === "element") elsesIn(a.value.expr.element, src, diagnostics);
  if (!el.children) return;
  let before: Element | undefined;
  const kept: Child[] = [];
  for (const child of el.children) {
    if (child.kind !== "element" || !elses.has(child.element)) {
      if (child.kind !== "comment") before = child.kind === "element" ? child.element : undefined;
      kept.push(child);
      continue;
    }
    // Comments between the two go with the second.
    while (before && kept.at(-1)?.kind === "comment") child.element.comments.unshift((kept.pop() as Extract<Child, { kind: "comment" }>).text);
    into(before, child.element);
  }
  el.children = kept;
  for (const child of el.children) if (child.kind === "element") elsesIn(child.element, src, diagnostics);
}

/** Bounds on what a file may ask of a parser (spec 2.2 §5), so an untrusted one can't exhaust a host. */
export const BEETLE_LIMITS = { sourceBytes: 1_048_576, tokens: 65_536, depth: 32 } as const;

/** Names, numbers, strings, operators and punctuation, not counting comments or space. */
const TOKEN = /\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"?|[A-Za-z_][A-Za-z0-9_]*|[0-9][0-9.]*[a-z]*|[^\s]/g;

/** The diagnostic for a file over a limit, if it is. */
function overLimit(text: string): Diagnostic | null {
  const at = { line: 1, column: 1 };
  if (new TextEncoder().encode(text).length > BEETLE_LIMITS.sourceBytes) {
    return { code: "limit", message: `A file is at most ${BEETLE_LIMITS.sourceBytes} bytes`, ...at };
  }
  let tokens = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m[0].startsWith("//")) continue;
    if (++tokens > BEETLE_LIMITS.tokens) return { code: "limit", message: `A file has at most ${BEETLE_LIMITS.tokens} tokens`, ...at };
  }
  return null;
}

export function parseView(text: string): ParseResult {
  const limit = overLimit(text);
  if (limit) return { file: { declarations: [] }, diagnostics: [limit], comments: [] };
  const src = new Source(text);
  const diagnostics: Diagnostic[] = [];
  const declarations: DeclarationEntry[] = [];
  let blankBefore = false;
  const last = src.lines.length - 1;
  for (let i = 0; i <= last; i += 1) {
    const line = src.lines[i]!;
    if (line.blank) {
      blankBefore = declarations.length > 0;
      continue;
    }
    if (line.comment && line.indent === 0) {
      const c = new Cursor(src, line.start, line.end);
      declarations.push({ decl: { kind: "comment", text: c.comment(), span: src.span(line.start, line.end) }, blankBefore });
      blankBefore = false;
      continue;
    }
    // The declaration runs to the line before the next one in the first column.
    let end = i;
    for (let j = i + 1; j <= last; j += 1) {
      const next = src.lines[j]!;
      if (next.blank) continue;
      // A data view's closing brace, or a block element's closing tag, sits in the first
      // column and still belongs to it.
      if (next.indent === 0 && !/^(?:\}|<\/|\/?>|\|)/.test(src.text.slice(next.start, next.start + 2))) break;
      end = j;
    }
    if (line.indent > 0) {
      diagnostics.push({ code: "indent", message: "A declaration starts in the first column", ...src.span(line.start, line.end) });
    } else {
      try {
        const { decl, trailing } = declaration(src, i, end, diagnostics);
        declarations.push({ decl, blankBefore, trailing });
      } catch (error) {
        if (!(error instanceof ViewSyntaxError)) throw error;
        // Nothing is said of the notes beside what couldn't be read.
        for (const at of src.notes.keys()) if (at >= line.start) src.notes.delete(at);
        diagnostics.push(diagnosticOf(src, error));
      }
    }
    blankBefore = false;
    i = end;
  }
  placeNotes(src, diagnostics);
  // A page's block's elements on their own are one view, drawn one below the other.
  for (let i = 0; i < declarations.length; i += 1) {
    const first = declarations[i]!.decl;
    if (first.kind !== "element") continue;
    let end = i + 1;
    for (let j = end; j < declarations.length && ["element", "comment"].includes(declarations[j]!.decl.kind); j += 1) if (declarations[j]!.decl.kind === "element") end = j + 1;
    if (end === i + 1) continue;
    const children = declarations.slice(i, end).map(({ decl, blankBefore }): Child => (
      decl.kind === "element" ? { kind: "element", element: decl.element, blankBefore } : { kind: "comment", text: (decl as Extract<Declaration, { kind: "comment" }>).text, span: decl.span, blankBefore }));
    children[0]!.blankBefore = false;
    first.element = { type: "#view", typeSpan: first.element.typeSpan, attributes: [], children, span: joinSpan(first.span, declarations[end - 1]!.decl.span), comments: [] };
    first.span = first.element.span;
    declarations.splice(i + 1, end - i - 1);
  }
  for (const { decl } of declarations) {
    const body = decl.kind === "element" ? decl.element : decl.kind === "view" ? decl.body : null;
    if (!body) continue;
    elsesIn(body, src, diagnostics);
    // One element alone is the view's own.
    const only = body.type === "#view" && body.children?.length === 1 ? body.children[0]! : null;
    if (only?.kind !== "element") continue;
    if (decl.kind === "element") decl.element = only.element;
    else if (decl.kind === "view") decl.body = only.element;
  }
  return { file: { declarations }, diagnostics, comments: src.comments.map((x) => x.text) };
}

