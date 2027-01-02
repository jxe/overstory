// A `let` is only a name: using one means the same as writing out what it stands for (spec 2.1,
// "Names for rows and conditions"). So before a file is checked, the rows a `let` names are
// written out where they are used, as is every `let` of a view's own. What is left is the
// language without them, which is all that checking, plans, SQL and the evaluator know. A
// `let` at the top of a file that names a condition or another value stays, and is called.
// Story does the same (BeetleLets.swift).

import type {
  Arg, Attribute, Binding, DataRecord, Element, Expr, Line, RowsOf, RuleDecl, Span, TextPart, ViewDecl,
} from "./ast.ts";

/** What a name of a view's own stands for where it is used. */
interface Named {
  name: string;
  rows?: RowsOf;
  value?: Expr;
}

/** The `let`s and rules in scope at the top of a file, and what to call one from it here. */
export interface LetsAbove {
  find(name: string): { decls: RuleDecl[]; from: string } | undefined;
  /** The file being written out. What another file declares has been already. */
  readonly path: string;
  /** What a rule another file calls `name` is called in this one. */
  called(name: string, from: string): string;
  report(code: string, message: string, span: Span): void;
}

type Scope = ReadonlyMap<string, Named | null>;

const AGGREGATES = new Set(["count", "exists", "sum", "min", "max"]);

/** Conditions as one expression, joined by *and*. */
export function joined(conditions: readonly Expr[]): Expr {
  return conditions.reduce((left, right) => ({ kind: "binary", operator: "and", left, right, span: { ...left.span, endLine: right.span.endLine, endColumn: right.span.endColumn } }));
}

/** Calls `put` on each expression in `x`, and copies `x` with what it gives; undefined goes on inside. */
function copy<T>(x: T, put: (e: Expr) => Expr | undefined): T {
  if (Array.isArray(x)) return x.map((v) => copy(v, put)) as T;
  if (typeof x !== "object" || x === null) return x;
  const own = "kind" in x ? put(x as unknown as Expr) : undefined;
  return (own ?? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "span" || k === "nameSpan" ? v : copy(v, put)]))) as T;
}

/** The names free in `x`. */
function namesIn(x: unknown): Set<string> {
  const names = new Set<string>();
  copy(x, (e) => { if (e.kind === "name") names.add(e.name); return undefined; });
  return names;
}

/** `x` with names replaced. A comprehension's own name that a replacement uses, or that is `taken`, is renamed. */
function substituted<T>(x: T, given: ReadonlyMap<string, Expr>, taken: Iterable<string> = []): T {
  const used = new Set([...taken, ...[...given.values()].flatMap((e) => [...namesIn(e)])]);
  const into = <U>(value: U, map: ReadonlyMap<string, Expr>): U => copy(value, (e) => {
    if (e.kind === "name") return map.get(e.name);
    if (e.kind === "call" && e.as) {
      // A fact asked as a condition is kept as it was written, and as what it asks.
      return { ...e, args: e.args.map((a) => ({ ...a, value: into(a.value, map) })), as: into(e.as as unknown as Expr, map) as never };
    }
    if (e.kind !== "comprehension") return undefined;
    const inner = new Map(map);
    const own = (name: string, span: Span): string => {
      inner.delete(name);
      if (!used.has(name)) return name;
      let fresh = `${name}'`;
      while (used.has(fresh)) fresh += "'";
      inner.set(name, { kind: "name", name: fresh, span });
      return fresh;
    };
    const b = e.binding;
    const binding: Binding = { ...b, source: into(b.source, map), name: own(b.name, b.nameSpan), ...(b.pair ? { pair: { ...b.pair, name: own(b.pair.name, b.pair.span) } } : {}) };
    return { ...e, binding, where: e.where.map((c) => into(c, inner)) };
  });
  return into(x, given);
}

export class Lets {
  constructor(private readonly above: LetsAbove) {}

  /** A view with its `let`s written out. They are left in `lets` for checking. */
  view(decl: ViewDecl): void {
    const scope = new Map<string, Named | null>(decl.params.map((p) => [p.name, null]));
    if (decl.rows) decl.rows.where = decl.rows.where.map((c) => this.expr(c, scope));
    decl.lets = [];
    let at = 0;
    decl.lines = decl.lines.filter((line) => {
      if (line.kind !== "let") at++;
      if (line.kind === "on" || line.kind === "every") {
        line.action = this.expr(line.action, scope);
        return true;
      }
      if (line.kind !== "let") {
        line.value = this.expr(line.value, scope);
        scope.set(line.name, null);
        return true;
      }
      if (scope.has(line.name)) this.above.report("duplicate-name", `${line.name} is already declared in this view`, line.nameSpan);
      const own: Named = line.rows
        ? { name: line.name, rows: this.rows(line.rows, scope) }
        : { name: line.name, value: joined(line.values.map((v) => this.expr(v, scope))) };
      decl.lets!.push({ name: line.name, nameSpan: line.nameSpan, rows: own.rows, value: own.value, at });
      scope.set(line.name, own);
      return false;
    });
    if (decl.body) this.element(decl.body, scope);
    if (decl.data) this.record(decl.data, scope);
  }

  rule(decl: RuleDecl): void {
    const scope = new Map<string, null>(decl.params.map((p) => [p.name, null]));
    if (decl.rows) decl.rows = this.rows(decl.rows, scope);
    for (const line of decl.body) if (line.kind === "condition") line.condition = this.expr(line.condition, scope);
  }

  lines(list: Line[], outer: Scope): void {
    const scope = new Map(outer);
    for (const line of list) if (line.kind === "fact" && line.name) scope.set(line.name, null);
    for (const line of list) {
      switch (line.kind) {
        case "if": line.condition = this.expr(line.condition, scope); this.lines(line.body, scope); break;
        case "for": {
          const found = this.bindings(line.bindings, line.where, scope);
          if (found.limit) this.above.report("let-rows", "A mutation changes every row it finds, and these have a limit", line.bindings[0]!.source.span);
          Object.assign(line, { bindings: found.bindings, where: found.where });
          this.lines(line.body, found.scope);
          break;
        }
        case "fact": line.call = this.inside(line.call, scope); if (line.when) line.when = this.expr(line.when, scope); break;
        case "pair": {
          line.target = this.inside(line.target, scope);
          line.args = line.args.map((a) => ({ ...a, value: this.expr(a.value, scope) }));
          if (line.when) line.when = this.expr(line.when, scope);
          break;
        }
        case "set": line.target = this.inside(line.target, scope); line.value = this.expr(line.value, scope); break;
        default: break;
      }
    }
  }

  // ---------------------------------------------------------------- rows

  private rows(rows: RowsOf, scope: Scope): RowsOf {
    const found = this.bindings([rows.binding], rows.where, scope);
    const own = { orderBy: rows.orderBy.map((t) => ({ ...t, value: this.expr(t.value, found.scope) })), limit: rows.limit && this.expr(rows.limit, scope) };
    return { ...rows, binding: found.bindings[0]!, where: found.where, ...this.cut(found, own, rows.where.length > 0, rows.binding) };
  }

  /** The order and limit of rows that were named, and then given their own. */
  private cut(found: { orderBy: RowsOf["orderBy"]; limit?: Expr }, own: { orderBy: RowsOf["orderBy"]; limit?: Expr }, narrowed: boolean, at: Binding): Pick<RowsOf, "orderBy" | "limit"> {
    if (found.limit && (narrowed || own.orderBy.length || own.limit)) {
      this.above.report("let-rows", "These rows are already cut to a limit, so they can't be narrowed, ordered or cut again; give the limit here instead", at.source.span);
    }
    const limit = own.limit ?? found.limit;
    return { orderBy: own.orderBy.length ? own.orderBy : found.orderBy, limit };
  }

  /** The rows `e` names, if it is a `let`'s. */
  private named(e: Expr, scope: Scope): RowsOf | null {
    if (e.kind !== "name" && e.kind !== "call") return null;
    const name = e.kind === "name" ? e.name : e.callee;
    if (scope.has(name)) return e.kind === "name" ? scope.get(name)?.rows ?? null : null;
    return this.call(name, e.kind === "call" ? e.args.map((a) => ({ ...a, value: this.expr(a.value, scope) })) : [], e.span);
  }

  private readonly calling: string[] = [];

  /** The rows a `let` at the top of a file names, with its parameters given. */
  private call(name: string, args: Arg[], span: Span): RowsOf | null {
    const entry = this.above.find(name);
    const decl = entry?.decls.find((d) => d.rows);
    if (!entry || !decl?.rows) return null;
    if (args.length !== decl.params.length || args.some((a) => a.name)) {
      this.above.report("arguments", `${name} takes ${decl.params.length} argument${decl.params.length === 1 ? "" : "s"}, without names`, span);
      return { ...decl.rows, where: [], orderBy: [], limit: undefined };
    }
    let written = decl.rows;
    if (entry.from !== this.above.path) {
      // What it calls is the other file's, which this one may know by another name.
      const named = (e: Expr): Expr | undefined => e.kind === "call" && !e.as && !AGGREGATES.has(e.callee)
        ? { ...e, callee: this.above.called(e.callee, entry.from), args: copy(e.args, named) } : undefined;
      written = copy(written, named);
    } else if (this.calling.includes(name)) {
      this.above.report("rule-recursion", `${name} refers to itself`, decl.nameSpan);
      return { ...decl.rows, binding: { ...decl.rows.binding, source: { kind: "list", items: [], span } }, where: [], orderBy: [], limit: undefined };
    } else {
      this.calling.push(name);
      written = this.rows(written, new Map(decl.params.map((p) => [p.name, null])));
      this.calling.pop();
    }
    return substituted(written, new Map(decl.params.map((p, i) => [p.name, args[i]!.value])));
  }

  /** `named` rows bound to `b`'s name instead of their own. */
  private as(rows: RowsOf, b: Binding, scope: Scope): { binding: Binding; where: Expr[]; orderBy: RowsOf["orderBy"]; limit?: Expr } {
    const own = rows.binding;
    const fresh = new Map<string, Expr>([[own.name, { kind: "name", name: b.name, span: b.nameSpan }]]);
    const pair = own.pair && { ...own.pair, name: `#${own.pair.name}` };
    if (own.pair) fresh.set(own.pair.name, { kind: "name", name: pair!.name, span: own.pair.span });
    if (b.pair) this.above.report("pair-source", "A second name goes with a connection, and these rows are named by a let", b.pair.span);
    return {
      binding: { name: b.name, nameSpan: b.nameSpan, source: own.source, ...(pair ? { pair } : {}) },
      where: substituted(rows.where, fresh, scope.keys()), orderBy: substituted(rows.orderBy, fresh, scope.keys()), limit: rows.limit,
    };
  }

  private bindings(list: Binding[], conditions: Expr[], outer: Scope): { bindings: Binding[]; where: Expr[]; orderBy: RowsOf["orderBy"]; limit?: Expr; scope: Scope } {
    const scope = new Map(outer);
    const where: Expr[] = [];
    let orderBy: RowsOf["orderBy"] = [];
    let limit: Expr | undefined;
    const bindings = list.map((b, i): Binding => {
      const rows = this.named(b.source, scope);
      let result: Binding;
      if (rows) {
        const found = this.as(rows, b, scope);
        result = found.binding;
        where.push(...found.where);
        if (i === 0) orderBy = found.orderBy;
        if (found.limit && list.length > 1) this.above.report("let-rows", "These rows are cut to a limit, so they can't be joined with others", b.source.span);
        limit ??= found.limit;
      } else result = { ...b, source: this.expr(b.source, scope) };
      scope.set(b.name, null);
      if (b.pair) scope.set(b.pair.name, null);
      return result;
    });
    return { bindings, where: [...where, ...conditions.map((c) => this.expr(c, scope))], orderBy, limit, scope };
  }

  // ---------------------------------------------------------------- expressions

  /** `e` with the expressions inside it written out, and itself as it is. */
  private inside<E extends Expr>(e: E, scope: Scope): E {
    return copy(e, (x) => (x === e ? undefined : this.expr(x, scope)));
  }

  expr(e: Expr, scope: Scope): Expr {
    const asked = (rows: RowsOf, span: Span, where: Expr[] = [], binding?: Binding): Arg => {
      if (rows.limit) this.above.report("let-rows", "These rows are cut to a limit, and can only be drawn", span);
      const as = this.as(rows, binding ?? { name: "#it", nameSpan: span, source: e }, scope);
      return { value: { kind: "comprehension", binding: as.binding, where: [...as.where, ...where], span } };
    };
    switch (e.kind) {
      case "name": {
        const named = scope.get(e.name);
        if (named?.value) return substituted(named.value, new Map(), scope.keys());
        if (named?.rows) return this.onlyRows(e);
        if (scope.has(e.name)) return e;
        const top = this.above.find(e.name)?.decls.find((d) => d.let && !d.params.length);
        if (top?.rows) return this.onlyRows(e);
        return top ? { kind: "call", callee: e.name, calleeSpan: e.span, args: [], span: e.span } : e;
      }
      case "call": {
        const first = e.args[0];
        if (AGGREGATES.has(e.callee) && first && !first.name) {
          const rows = this.named(first.value, scope);
          if (rows) return { ...e, args: [asked(rows, first.value.span), ...e.args.slice(1)] };
        }
        if (!scope.has(e.callee) && this.above.find(e.callee)?.decls.some((d) => d.rows)) return this.onlyRows(e);
        if (e.as) {
          const as = e.as.kind === "row"
            ? { kind: "row" as const, call: this.inside(e.as.call, scope) }
            : { ...e.as, member: this.expr(e.as.member, scope), target: this.inside(e.as.target, scope), fields: e.as.fields.map((a) => ({ ...a, value: this.expr(a.value, scope) })) };
          return { ...e, args: e.args.map((a) => ({ ...a, value: this.expr(a.value, scope) })), as };
        }
        return { ...e, args: e.args.map((a) => ({ ...a, value: this.expr(a.value, scope) })) };
      }
      case "binary": {
        const isIn = e.operator === "in" || e.operator === "∈" || e.operator === "∉";
        const rows = isIn ? this.named(e.right, scope) : null;
        if (!rows) return { ...e, left: this.expr(e.left, scope), right: this.expr(e.right, scope) };
        const it: Expr = { kind: "name", name: "#it", span: e.left.span };
        const call: Expr = { kind: "call", callee: "exists", calleeSpan: e.right.span, span: e.span, args: [asked(rows, e.right.span, [{ kind: "binary", operator: "==", left: it, right: this.expr(e.left, scope), span: e.span }])] };
        return e.operator === "∉" ? { kind: "unary", operator: "not", operand: call, span: e.span } : call;
      }
      case "comprehension": {
        const found = this.bindings([e.binding], e.where, scope);
        if (found.limit) this.above.report("let-rows", "These rows are cut to a limit, and can only be drawn", e.binding.source.span);
        return { ...e, binding: found.bindings[0]!, where: found.where };
      }
      case "field": {
        // `found.owner`: what the rows a `let` names lead to.
        const follows = [e.name];
        let root = e.object;
        for (; root.kind === "field"; root = root.object) follows.unshift(root.name);
        const rows = this.named(root, scope);
        if (!rows) return this.inside(e, scope);
        const over = { ...asked(rows, root.span).value, follows } as Expr;
        return copy(e, (x) => (x === root ? over : undefined));
      }
      case "element": this.element(e.element, scope); return e;
      default: return this.inside(e, scope);
    }
  }

  private onlyRows(e: Extract<Expr, { kind: "name" | "call" }>): Expr {
    const name = e.kind === "name" ? e.name : e.callee;
    this.above.report("let-rows", `${name} names rows: range over them, each g in ${name}, count them, count(${name}), ask whether one is there, g in ${name}, or follow a path, each x in ${name}.field`, e.span);
    return { kind: "literal", value: null, span: e.span };
  }

  // ---------------------------------------------------------------- views

  private parts(parts: TextPart[], scope: Scope): TextPart[] {
    return parts.map((p) => (typeof p === "string" ? p : this.expr(p, scope)));
  }

  /** Writes out an element's or a record's attributes, and gives the scope of what is inside it. */
  private attributes(owner: { attributes: Attribute[] }, scope: Scope): Scope {
    const get = (name: string) => owner.attributes.find((a) => a.name === name);
    let inner = scope;
    const source = get("for");
    if (source?.value.kind === "for") {
      const where = get("where"), order = get("orderBy"), limit = get("limit");
      const first = source.value.bindings[0]!;
      const found = this.bindings(source.value.bindings, where?.value.kind === "where" ? where.value.conditions : [], scope);
      inner = found.scope;
      source.value.bindings = found.bindings;
      const at = { nameSpan: first.source.span, span: first.source.span };
      const own = { orderBy: order?.value.kind === "orderBy" ? order.value.terms : [], limit: limit?.value.kind === "expr" ? limit.value.expr : undefined };
      const cut = this.cut(found, own, Boolean(where), first);
      if (where?.value.kind === "where") where.value.conditions = found.where;
      else if (found.where.length) owner.attributes.push({ name: "where", ...at, value: { kind: "where", conditions: found.where } });
      if (!order && cut.orderBy.length) owner.attributes.push({ name: "orderBy", ...at, value: { kind: "orderBy", terms: cut.orderBy } });
      if (!limit && cut.limit) owner.attributes.push({ name: "limit", ...at, value: { kind: "expr", expr: cut.limit } });
      if (order?.value.kind === "orderBy") order.value.terms = order.value.terms.map((t) => ({ ...t, value: this.expr(t.value, inner) }));
    }
    for (const a of owner.attributes) {
      const v = a.value;
      // An element's `else` and `limit` are outside its names.
      if (v.kind === "expr") { if (v.expr.kind === "element") this.element(v.expr.element, scope); else v.expr = this.expr(v.expr, a.name === "limit" ? scope : inner); }
      else if (v.kind === "text") v.text = { ...v.text, parts: this.parts(v.text.parts, inner) };
      else if (v.kind === "if" || (v.kind === "where" && !source)) v.conditions = v.conditions.map((c) => this.expr(c, inner));
    }
    return inner;
  }

  element(el: Element, scope: Scope): void {
    const inner = this.attributes(el, scope);
    for (const child of el.children ?? []) {
      if (child.kind === "element") this.element(child.element, inner);
      else if (child.kind === "text") child.parts = this.parts(child.parts, inner);
    }
  }

  private record(record: DataRecord, scope: Scope): void {
    for (const entry of record.entries) {
      if (entry.kind === "value" || entry.kind === "path") entry.value = this.expr(entry.value, scope);
      if (entry.kind === "path") this.record(entry.record, scope);
      else if (entry.kind === "field" && entry.record) this.record(entry.record, scope);
      else if (entry.kind === "record") this.record(entry.record, this.attributes(entry, scope));
    }
  }
}
