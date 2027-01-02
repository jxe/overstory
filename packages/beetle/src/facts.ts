// Facts as an action or a mutation's line says them, and the older spellings of an element's
// attributes, which are read as what they are now (spec 2.1, "Expressions and facts" and
// "Actions, forms and events").

import type { Arg, Attribute, Expr, LineBody, Span } from "./ast.ts";
import { CONTROLS, ELEMENT_TYPES } from "./elements.ts";

type Field = Extract<Expr, { kind: "field" }>;

/** The blank a control's reader fills in. */
export const BLANK = "_";

export function isBlank(e: Expr): boolean {
  return e.kind === "name" && e.name === BLANK;
}

/** The line of a mutation that makes `fact` so (or not so, or so exactly when `when` is), or null when it isn't one a line can say. */
export function factLine(fact: Expr, negated: boolean, when?: Expr): Extract<LineBody, { kind: "set" | "pair" | "gone" | "fact" }> | null {
  const as = when ? { when } : {};
  if (fact.kind === "field") return when && !negated ? { kind: "set", target: fact, value: when } : null;
  if (fact.kind === "name") return negated && !when ? { kind: "gone", row: fact } : null;
  if (fact.kind === "binary" && (fact.operator === "in" || fact.operator === "∈" || fact.operator === "∉")) {
    if (fact.right.kind !== "field") return null;
    return { kind: "pair", negated: negated !== (fact.operator === "∉"), target: fact.right, args: [{ value: fact.left }], ...as };
  }
  if (fact.kind !== "call") return null;
  if (fact.as?.kind === "member") return { kind: "pair", negated, target: fact.as.target as Field, args: [{ value: fact.as.member }, ...fact.as.fields], ...as };
  return { kind: "fact", negated, call: fact.as?.kind === "row" ? fact.as.call : fact, ...as };
}

/** The fact an action says, as a mutation's line or about a name, which may be the view's state; or null when it isn't one. */
export function actionLine(e: Expr): ReturnType<typeof factLine> | { kind: "state"; name: string; value: Expr } {
  if (e.kind === "binary" && e.operator === "==" && e.left.kind === "name") return { kind: "state", name: e.left.name, value: e.right };
  if (e.kind === "binary" && e.operator === "==") return factLine(e.left, false, e.right);
  if (e.kind === "unary" && e.operator === "not") return factLine(e.operand, true);
  if (e.kind === "call" && !e.as) return null;
  return factLine(e, false);
}

/** `e` with each part `put` gives something for replaced by it. */
export function replaced(e: Expr, put: (e: Expr) => Expr | undefined): Expr {
  const visit = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(visit);
    if (typeof x !== "object" || x === null) return x;
    return ("kind" in x ? put(x as Expr) : undefined) ?? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, visit(v)]));
  };
  return visit(e) as Expr;
}

/** An action as it is written now: `set(x, v)` is `x = v`, and what reads `x` in `v` reads it from before. */
export function actionNow(e: Expr): Expr {
  if (e.kind !== "call" || e.callee !== "set" || e.args.length !== 2 || e.args.some((a) => a.name)) return e;
  const [target, value] = [e.args[0]!.value, e.args[1]!.value];
  if (target.kind !== "name") return e;
  return { kind: "binary", operator: "==", left: target, right: readBefore(target, value), span: e.span };
}

/** `value` with what it reads of `target`, a name or a path, marked as read from before, as lines once left to be understood. */
export function readBefore(target: Expr, value: Expr): Expr {
  const path = (e: Expr): string => (e.kind === "name" ? e.name : e.kind === "field" ? `${path(e.object)}.${e.name}` : "…");
  const own = path(target);
  return replaced(value, (x) => x.kind === "unary" && x.operator === "^" ? x
    : x.kind === target.kind && path(x) === own ? { kind: "unary", operator: "^", operand: x, span: x.span } : undefined);
}

/**
 * What moving a line to another `Section` does, each part as an action, where `section` is the name
 * of the section's row: makes each of the line's conditions that names it so for `_` instead. Null
 * when one of them isn't a fact a line can make so, or none names it.
 */
export function moveActions(where: readonly Expr[], section: string): Expr[] | null {
  const names = (e: Expr): boolean => {
    let found = false;
    replaced(e, (x) => { if (x.kind === "name" && x.name === section) found = true; return undefined; });
    return found;
  };
  const filled = (e: Expr): Expr => replaced(e, (x) => (x.kind === "name" && x.name === section ? { kind: "name", name: BLANK, span: x.span } : undefined));
  const conditions = where.flatMap(function each(e): Expr[] { return e.kind === "binary" && e.operator === "and" ? [e.left, e.right].flatMap(each) : [e]; });
  const actions: Expr[] = [];
  for (const e of conditions.filter(names)) {
    if (e.kind !== "binary") return null;
    if (e.operator === "==") {
      const [target, value] = e.left.kind === "field" && !names(e.left) ? [e.left, e.right] : [e.right, e.left];
      if (target.kind !== "field" || names(target)) return null;
      actions.push({ ...e, left: target, right: filled(value) });
    } else if ((e.operator === "in" || e.operator === "∈") && e.right.kind === "field") {
      actions.push({ kind: "unary", operator: "not", operand: e, span: e.span }, filled(e));
    } else return null;
  }
  return actions.length ? actions : null;
}

/** True when `_` is somewhere in `e`. */
function holdsBlank(e: Expr): boolean {
  let found = false;
  replaced(e, (x) => { if (isBlank(x)) found = true; return undefined; });
  return found;
}

/**
 * An element's attributes as they are written now. `fallback` is `else` and `action` is `do`;
 * a control's `value` with no action sets the state it shows; and one whose action leaves
 * out the field it shows gives that field the blank.
 */
export function attributesNow(type: string, attributes: Attribute[]): Attribute[] {
  let now = attributes.map((a) => (a.name === "fallback" ? { ...a, name: "else" } : a));
  if (!Object.hasOwn(ELEMENT_TYPES, type)) return now; // a view's own parameters
  const editable = type === "Text" && now.some((a) => a.name === "editable");
  now = now.flatMap((a) => {
    if (a.name === "editable" && type === "Text") return [];
    const name = a.name === "action" ? "do" : a.name;
    return [a.value.kind === "expr" && (name === "do" || name === "then") ? { ...a, name, value: { kind: "expr" as const, expr: actionNow(a.value.expr) } } : { ...a, name }];
  });
  if (!CONTROLS.has(type) && !editable) return now;
  const get = (name: string) => now.find((a) => a.name === name);
  const value = get("value"), action = get("do");
  const shown = value?.value.kind === "expr" ? value.value.expr : null;
  if (!value || !shown || get("name")) return now;
  const blank = (span: Span): Expr => ({ kind: "name", name: BLANK, span });
  if (!action) {
    if (shown.kind !== "name") return now;
    const fact: Expr = { kind: "binary", operator: "==", left: shown, right: blank(shown.span), span: shown.span };
    return now.map((a) => (a === value ? { ...a, name: "do", value: { kind: "expr", expr: fact } } : a));
  }
  const call = action.value.kind === "expr" ? action.value.expr : null;
  if (call?.kind !== "call" || shown.kind !== "field" || holdsBlank(call)) return now;
  const filled: Arg = { name: shown.name, nameSpan: shown.nameSpan, value: blank(shown.span) };
  return now.map((a) => (a === action ? { ...a, value: { kind: "expr", expr: { ...call, args: [...call.args, filled] } } } : a));
}

