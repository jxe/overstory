// The syntax tree of a Beetle file: a `.beetle` file, a page's view blocks, or a collection's
// schema.beetle. Positions are 1-based lines and columns.

export interface Span {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface Diagnostic {
  code: string;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  /** The source the diagnostic is in, when it isn't the source being checked. */
  path?: string;
}

// ---------------------------------------------------------------- expressions

export type BinaryOperator =
  | "*" | "/" | "+" | "-"
  | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "in" | "∈" | "excludes" | "∉"
  | "and" | "or" | "??";

export type Expr =
  | { kind: "name"; name: string; span: Span }
  | { kind: "literal"; value: string | number | boolean | null; span: Span }
  /** `16ms`, `1s`, `5m`, `2h`, `7d`. */
  | { kind: "duration"; text: string; milliseconds: number; span: Span }
  /** Quoted attribute text, which may hold `{expression}`. */
  | { kind: "template"; parts: TextPart[]; span: Span }
  | { kind: "list"; items: Expr[]; span: Span }
  | { kind: "record"; entries: RecordEntry[]; span: Span }
  | { kind: "field"; object: Expr; name: string; nameSpan: Span; span: Span }
  /**
   * `as`: a fact asked as a condition, as it was written: `Table(field: value)` or `x in row.field with name: value`.
   * It is read as the `exists(…)` this call is.
   */
  | { kind: "call"; callee: string; calleeSpan: Span; args: Arg[]; span: Span; as?: AskedFact }
  | { kind: "unary"; operator: "not" | "-" | "^"; operand: Expr; span: Span }
  | { kind: "binary"; operator: BinaryOperator; left: Expr; right: Expr; span: Span }
  | { kind: "choice"; test: Expr; then: Expr; otherwise: Expr; span: Span }
  | { kind: "element"; element: Element; span: Span }
  /** `name in source where …`, the argument of `count(…)` or `exists(…)`. */
  | { kind: "comprehension"; binding: Binding; where: Expr[]; /** The path followed from these rows, when a `let` named them: `found.owner`. */ follows?: string[]; span: Span }
  /** `name ~attr(…)`: a name with attributes, only inside a schema attribute's arguments (`~views`). */
  | { kind: "annotated"; value: Expr; attrs: SchemaAttribute[]; span: Span };

export type AskedFact =
  | { kind: "row"; call: Extract<Expr, { kind: "call" }> }
  | { kind: "member"; member: Expr; target: Extract<Expr, { kind: "field" }>; fields: Arg[] };

export type TextPart = string | Expr;

export interface RecordEntry {
  name: string;
  nameSpan: Span;
  value: Expr;
}

export interface Arg {
  /** Set for a named argument, `name: value`. */
  name?: string;
  nameSpan?: Span;
  value: Expr;
}

/** `name in source` or `(name, pair) in source`, in `for` and in comprehensions. */
export interface Binding {
  name: string;
  nameSpan: Span;
  /** The second name, bound to the n:m connection's own fields for the row `name` is bound to. */
  pair?: { name: string; span: Span };
  source: Expr;
}

export interface OrderTerm {
  value: Expr;
  desc: boolean;
}

// ---------------------------------------------------------------- elements

export type AttributeValue =
  | { kind: "expr"; expr: Expr }
  | { kind: "text"; text: Extract<Expr, { kind: "template" }> }
  | { kind: "bare" }
  | { kind: "for"; bindings: Binding[] }
  | { kind: "where" | "if"; conditions: Expr[] }
  | { kind: "orderBy"; terms: OrderTerm[] };

export interface Attribute {
  name: string;
  nameSpan: Span;
  value: AttributeValue;
  span: Span;
}

export interface Element {
  type: string;
  typeSpan: Span;
  attributes: Attribute[];
  /** `null` for a self-closing element. */
  children: Child[] | null;
  span: Span;
  /** Comments written inside the opening tag; the formatter prints them before the element. */
  comments: string[];
}

export type Child =
  | { kind: "element"; element: Element; blankBefore: boolean }
  | { kind: "text"; parts: TextPart[]; span: Span; blankBefore: boolean }
  | { kind: "comment"; text: string; span: Span; blankBefore: boolean };

// ---------------------------------------------------------------- declarations

export interface TypeRef {
  name: string;
  arity: "one" | "optional" | "many";
  span: Span;
}

export interface Param {
  name: string;
  type?: TypeRef;
  span: Span;
}

/** `all name in source where … sort by … limit n`: the rows a `let` names. */
export interface RowsOf {
  binding: Binding;
  where: Expr[];
  orderBy: OrderTerm[];
  limit?: Expr;
  span: Span;
}

export type ViewLine = (
  /** `let name = …`: rows, or a value, whose several lines are joined by *and*. `lets.ts` writes it out where it is used. */
  | { kind: "let"; name: string; nameSpan: Span; rows?: RowsOf; values: Expr[]; span: Span }
  | { kind: "state" | "keep"; name: string; nameSpan: Span; type?: TypeRef; value: Expr; span: Span }
  | { kind: "on"; event: string; detail?: string; action: Expr; span: Span }
  | { kind: "every"; text: string; milliseconds: number; action: Expr; span: Span }
) & {
  /** Comment lines above the line. */
  leading?: string[];
  /** Comments on the line or inside it. */
  comments: string[];
};

export interface UseDecl {
  kind: "use";
  path: string;
  /** `use "…" (A, B as C, view as D)`: only these names, some renamed. */
  picks?: { name: string; as?: string; span: Span }[];
  span: Span;
}

export interface ViewDecl {
  kind: "view";
  /** `null` for an unnamed view. */
  name: string | null;
  nameSpan: Span;
  params: Param[];
  /** Its `let`s, which checking writes out where they are used and keeps here. `at`: how many of `lines` come before. */
  lets?: { name: string; nameSpan: Span; rows?: RowsOf; value?: Expr; at: number }[];
  lines: ViewLine[];
  body: Element | null;
  /**
   * `view(params) for p in Practice where …:`, which rows' own pages it draws. Its name is
   * `for:Practice`, and the row is its last parameter.
   */
  rows?: { name: string; nameSpan: Span; table: string; tableSpan: Span; where: Expr[] };
  /**
   * `panel for p in Practice where …:` goes between the title and the text of a row's page, and
   * `footer for` below the text. Its `body` is a `#panel` or `#footer` element, which holds the
   * elements written and, once checked, the row's `title` and `body`.
   */
  part?: "panel" | "footer";
  /** A data view's shape (`view Name(params):` and a record), in place of `lines` and `body`. */
  data?: DataRecord;
  /** Comment lines between a data view's header and its record. */
  leading?: string[];
  span: Span;
}

/** The braces of a data view: the shape of the JSON it returns. */
export interface DataRecord {
  entries: DataEntry[];
  /** Set by the checker when an entry's path starts at the row the braces are about, which it names `#row`. */
  relative?: boolean;
  span: Span;
}

interface DataEntryBase {
  span: Span;
  /** On a line of its own after the previous entry, rather than after a comma. */
  newline: boolean;
  blankBefore: boolean;
  /** Comments after the entry on its line. */
  comments: string[];
}

export type DataEntry = DataEntryBase & (
  /** `key: expression`. */
  | { kind: "value"; key: string; keySpan: Span; value: Expr }
  /**
   * `key: [for={…} where={…} orderBy={…} limit={…} { … }]`, a list of one record per match,
   * or `key: if={…} { … }`, a record about the same row that holds only when its conditions do.
   */
  | {
      kind: "record"; key: string; keySpan: Span; record: DataRecord; attributes: Attribute[];
      /** In square brackets; the comments there, each with the index of the attribute it is above (the record follows the last). */
      list?: { comments: { text: string; above: number }[] };
    }
  /** `key: path { … }`: the record of the row the path reaches. */
  | { kind: "path"; key: string; keySpan: Span; value: Expr; record: DataRecord }
  /** `field`, or `field: { … }` to follow a to-one relationship. */
  | { kind: "field"; name: string; nameSpan: Span; record?: DataRecord }
  | { kind: "comment"; text: string }
);

/** An element written on its own in a view block: an unnamed view with no parameters. */
export interface BlockElementDecl {
  kind: "element";
  element: Element;
  span: Span;
}

/** `let name(params) = …` at the top of a file, and `rule name(params):` as it was once written. */
export interface RuleDecl {
  kind: "rule";
  /** Written with `let`: it gives its value, where a `rule` gives true or false, and may have no parameters. */
  let?: boolean;
  /** The rows it names, in place of conditions. */
  rows?: RowsOf;
  name: string;
  nameSpan: Span;
  params: Param[];
  /** Conditions, one per line, joined by *and*, and comment lines. */
  body: RuleLine[];
  span: Span;
}

export type RuleLine =
  | { kind: "condition"; condition: Expr; comments: string[]; blankBefore: boolean }
  | { kind: "comment"; text: string; blankBefore: boolean };

export interface MutationDecl {
  kind: "mutation";
  name: string;
  nameSpan: Span;
  params: Param[];
  /** `as Model.op`: the mutation is that model's row action. */
  rowAction?: { model: string; op: string; span: Span };
  body: Line[];
  span: Span;
}

export interface CommentDecl {
  kind: "comment";
  text: string;
  span: Span;
}

export type Declaration =
  | UseDecl | ViewDecl | BlockElementDecl | RuleDecl | MutationDecl | CommentDecl
  | TableDecl | EnumDecl | ReDecl;

export interface DeclarationEntry {
  decl: Declaration;
  blankBefore: boolean;
  /** A comment after the declaration's first line, on that line. */
  trailing?: string;
}

export interface ViewFile {
  declarations: DeclarationEntry[];
}

// ---------------------------------------------------------------- tables

/** `@name(args)` (storage) or `~name(args)` (presentation). */
export interface SchemaAttribute {
  sigil: "@" | "~";
  asName?: boolean;
  name: string;
  /** `null` when written without parentheses. */
  args: Expr[] | null;
  span: Span;
}

interface MemberBase {
  span: Span;
  blankBefore: boolean;
  /** Comments on the member's line or inside it. */
  comments: string[];
}

export type TableMember = MemberBase & (
  | {
      kind: "field"; name: string; modifiers: string[]; type: string; arity: TypeRef["arity"];
      default?: Expr; attrs: SchemaAttribute[];
      roles?: string[];
      /** The other end of a connection. */
      link?: Link;
      /** An n:m connection's own fields, indented under it, and comment lines. */
      fields?: TableMember[];
    }
  /** A table-level attribute on a line of its own. */
  | { kind: "attribute"; attr: SchemaAttribute; indexLine?: boolean }
  /** An enum value or seed row: `Name`, `"Some name"`, with a record of its fields. */
  | { kind: "value"; name: string; quoted: boolean; values?: Extract<Expr, { kind: "record" }>; attrs: SchemaAttribute[] }
  | { kind: "seed"; rows: TableMember[] }
  /**
   * In a block that starts with `...`, or a `re` block: a field or value named again, with attributes. `own` is a connection's
   * own field (`editors.since`), `join` its join table's names and `array` the column that
   * holds its member keys instead of one.
   */
  | {
      kind: "mention"; name: string; own?: string; attrs: SchemaAttribute[];
      join?: { table: string; columns: { field: string; column: string }[] };
      array?: string;
    }
  /** `...`, the first line of a block that adds to a table or enum declared elsewhere in the file. */
  | { kind: "more" }
  | { kind: "comment"; text: string }
);

/** Whether a table or enum block starts with `...`, and so adds to one declared elsewhere. */
export function addsTo(decl: { members: TableMember[] }): boolean {
  return decl.members.some((m) => m.kind === "more");
}

export interface TableDecl {
  storage?: SchemaAttribute;
  kind: "table";
  /** `table`, `main table`, `my table` or `session table`. */
  tableKind: "data" | "main" | "connection" | "my" | "session";
  /** The fields `table Person: ...` blocks add, gathered by the checker; not written in a file. */
  people?: boolean;
  name: string;
  nameSpan: Span;
  key?: { name: string; span: Span }[];
  members: TableMember[];
  span: Span;
}

export interface EnumDecl {
  kind: "enum";
  name: string;
  nameSpan: Span;
  members: TableMember[];
  span: Span;
}

export interface ReDecl {
  storage?: SchemaAttribute;
  kind: "re";
  name: string;
  nameSpan: Span;
  members: TableMember[];
  span: Span;
}

/** The far end of a connection written as a field: the field the other table gains. */
export interface Link {
  qualified?: boolean;
  inverse: string;
  inverseArity: TypeRef["arity"];
  inverseOrdered: boolean;
  /** `as array`: in data files, kept as an array on rows instead of a table of its own. */
  array: boolean;
  span: Span;
}


// ---------------------------------------------------------------- mutation lines

export const ERROR_CODES = ["unauthorized", "forbidden", "missing", "invalid", "conflict"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type LineBody =
  | { kind: "if"; condition: Expr; body: Line[] }
  | { kind: "for"; bindings: Binding[]; where: Expr[]; body: Line[] }
  | { kind: "error"; code: ErrorCode; message?: string }
  /**
   * `Table(…)`, `not Table(…)` or `let name = Table(…)`: a row fact; or `other(…)`, another
   * mutation's facts. Which one a call is depends on what its name names.
   */
  | {
      kind: "fact"; negated: boolean; name?: string; nameSpan?: Span; call: Extract<Expr, { kind: "call" }>;
      /** `new Table(…)`: always one more row. */
      fresh?: boolean;
      /** `Table(…) = condition`: the row is there exactly when this is true. */
      when?: Expr;
    }
  /** `not row`: the row a name stands for is deleted. */
  | { kind: "gone"; row: Extract<Expr, { kind: "name" }> }
  /**
   * `member in row.field with name: value` or `not member in row.field`: whether a many-valued
   * field has a member, and an n:m connection's own fields for the pair. `args` are the member,
   * then those fields. Also read as it was once written, `row.field(member, name: value)`.
   */
  | { kind: "pair"; negated: boolean; target: Extract<Expr, { kind: "field" }>; args: Arg[]; when?: Expr }
  /** `row.field = value`. */
  | { kind: "set"; target: Extract<Expr, { kind: "field" }>; value: Expr }
  | { kind: "comment"; text: string };

export type Line = LineBody & {
  span: Span;
  blankBefore: boolean;
  /** Comments inside the line or after it. */
  comments: string[];
};
