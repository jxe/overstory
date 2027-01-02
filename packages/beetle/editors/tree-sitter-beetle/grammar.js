// Tree-sitter grammar for Beetle (.beetle), for editors (Zed). The parser and checker in
// ../../src are the definition of the language; this grammar is looser, which is enough to
// highlight and outline a file. Indentation isn't tracked: a declaration's body is the
// lines after its header up to the next declaration, and a mutation's `if` and `for` lines
// are lines like any other, as is a note (`| each g in games`) with no element before it. Line feeds end table members and body lines; inside brackets,
// braces, parentheses and tags they are ignored.

const PREC = {
  choice: 1,
  or: 2,
  and: 3,
  not: 4,
  comparison: 5,
  membership: 6,
  coalesce: 7,
  additive: 8,
  multiplicative: 9,
  unary: 10,
  call: 11,
  field: 12,
};

const ERROR_CODES = ["unauthorized", "forbidden", "missing", "invalid", "conflict"];

module.exports = grammar({
  name: "beetle",
  extras: ($) => [/[ \t\r]/, $.comment],
  word: ($) => $.identifier,
  conflicts: ($) => [
    [$.record, $.data_record],
    [$.data_entry, $.pair],
    [$.valued_attribute, $._expression],
  ],

  rules: {
    // Each line of a body ends with a line feed, so a file ends with one too.
    source_file: ($) => repeat(choice($._declaration, $._newline)),

    _declaration: ($) =>
      choice($.import, $.view, $.page_part, $.rule, $.let, $.note, $.mutation, $.table, $.enum, $.re, $.element),

    // ------------------------------------------------------------ imports

    import: ($) => choice(
      seq("import", field("path", $.path)),
      seq("from", field("path", $.path), "import", $.pick, repeat(seq(",", $.pick))),
    ),
    path: ($) => choice($.string, /[^\s"]+/),
    pick: ($) => seq(field("name", choice($.identifier, "view")), optional(seq("as", field("as", $.identifier)))),

    // ------------------------------------------------------------ views

    view: ($) =>
      prec.right(seq(
        "view",
        choice(
          seq(optional(field("name", $.identifier)), optional($.parameters)),
          seq(optional($.parameters), $.view_rows),
        ),
        choice(seq(":", repeat(choice($._newline, seq(choice(seq(choice($.view_line, $.element, $.data_record), optional($.note)), $.note), $._newline)))), $.data_record),
      )),
    // What goes above and below the text of a row's own page.
    page_part: ($) =>
      prec.right(seq(
        choice("panel", "footer"),
        optional($.parameters),
        $.view_rows,
        ":",
        repeat(choice($._newline, seq(choice(seq(choice($.view_line, $.element), optional($.note)), $.note), $._newline))),
      )),
    // `for p in Practice where …`: which rows' own pages the view draws.
    view_rows: ($) => seq("for", field("row", $.identifier), "in", field("table", $.identifier), optional(seq("where", sep1($, $._expression)))),
    parameters: ($) => seq("(", inner($, $.parameter), ")"),
    parameter: ($) => seq(field("name", $.identifier), optional(seq(":", field("type", $.type)))),
    type: ($) => seq($.identifier, optional($.arity)),
    arity: (_) => choice("?", seq("[", "]")),

    view_line: ($) =>
      choice(
        seq(choice("state", "keep"), field("name", $.identifier), choice(seq("=", $._expression), seq(":", field("type", $.type), optional(seq("=", $._expression))))),
        $.let_line,
        repeat1($._rows_clause),
        seq("on", field("event", $.identifier), optional($.string), $.arrow, $._expression),
        seq("every", $.duration, $.arrow, $._expression),
      ),
    arrow: (_) => choice("→", "->"),

    // A note beside an element, list or record, after `|`. It may go on after a `|` on the
    // lines below, so each part of it is enough to start one.
    note: ($) => prec.right(seq("|", choice(
      seq($.each, repeat($._clause)),
      seq("if", going($, $._expression)),
      "else",
      repeat1($._clause),
      going($, $._expression),
    ))),
    each: ($) => prec.right(seq("each", going($, choice($._expression, $.pair_binding)))),
    _clause: ($) => prec.right(choice(
      seq("where", optional(going($, $._expression))),
      seq("sort", "by", optional(going($, seq($._expression, optional(choice("desc", "asc")))))),
      seq("limit", $._expression),
    )),
    // `all g in Game where … sort by …`, a `let`'s rows. Clauses on lines of their own are lines
    // of what holds it.
    rows: ($) => prec.right(seq("all", going($, choice($._expression, $.pair_binding)), repeat($._rows_clause))),
    // Like a note's, and its conditions may be on lines of their own.
    _rows_clause: ($) => prec.right(choice(
      seq("where", gap($), sep1Lines($, $._expression)),
      seq("sort", "by", going($, seq($._expression, optional(choice("desc", "asc"))))),
      seq("limit", $._expression, optional(",")),
    )),

    // A data view's braces: entries separated by commas or line feeds.
    data_record: ($) => seq("{", optional(entries($, choice(seq($.data_entry, optional($.note)), $.note))), "}"),
    data_entry: ($) =>
      choice(
        seq(field("key", $.identifier), ":", choice(
          $._expression,
          seq($._expression, $.data_record),
          seq(optional(alias($.valued_attribute, $.attribute)), $.data_record),
          $.data_list,
          seq($.data_record, repeat1($.attribute)),
        )),
        seq(field("key", $.identifier), optional($.data_record)),
      ),
    // `[ { … } ]` with a note beside the record, or `[for={…} where={…} { … }]`: one record per match.
    data_list: ($) => seq("[", gap($), repeat(seq(alias($.valued_attribute, $.attribute), gap($))), $.data_record, optional($.note), gap($), "]"),

    // ------------------------------------------------------------ elements

    element: ($) =>
      choice(
        seq($.start_tag, repeat($._child), $.end_tag),
        $.self_closing_tag,
      ),
    start_tag: ($) => seq("<", field("name", $.tag_name), repeat(choice($.attribute, seq($.note, $._newline), $._newline)), ">"),
    self_closing_tag: ($) => seq("<", field("name", $.tag_name), repeat(choice($.attribute, seq($.note, $._newline), $._newline)), "/>"),
    end_tag: ($) => seq("</", field("name", $.tag_name), ">"),
    tag_name: (_) => token.immediate(/[A-Za-z_][A-Za-z0-9_]*/),
    attribute: ($) =>
      seq(field("name", $.identifier), optional(seq("=", field("value", choice($.string, $.interpolation))))),
    valued_attribute: ($) => seq(field("name", $.identifier), "=", field("value", choice($.string, $.interpolation))),
    _child: ($) => choice($.element, $.interpolation, $.text, $.note, $._newline),
    text: (_) => token(prec(-1, /([^<>{\n|\\]|\\[^\n])+/)),

    // `{…}` in attributes, text and strings: expressions separated by commas, each maybe
    // followed by `desc` or `asc` (in `orderBy`).
    interpolation: ($) => seq("{", inner($, choice($.pair_binding, seq($._expression, optional(choice("desc", "asc"))))), "}"),

    // ------------------------------------------------------------ rules and mutations

    rule: ($) => prec.right(seq("rule", field("name", $.identifier), $.parameters, ":", repeat(choice($._newline, seq($._expression, $._newline))))),

    // A value, a condition or rows named for the file.
    let: ($) => prec.right(seq("let", field("name", $.identifier), optional($.parameters), "=", repeat(choice($._newline, seq(choice($.rows, repeat1($._rows_clause), going($, $._expression)), $._newline))))),

    mutation: ($) =>
      prec.right(seq(
        "mutation",
        field("name", $.identifier),
        $.parameters,
        optional(seq(choice("as", "for"), field("table", $.identifier), ".", field("op", $.identifier))),
        ":",
        repeat(choice($._newline, seq($._mutation_line, $._newline))),
      )),
    _mutation_line: ($) => choice($.if_line, $.for_line, $.error_line, $.let_line, $.new_row, repeat1($._rows_clause), $._expression),
    if_line: ($) => seq("if", $._expression, ":"),
    for_line: ($) => seq(choice("each", "for"), sep1($, choice($._expression, $.pair_binding)), optional(seq("where", sep1($, $._expression))), ":"),
    error_line: ($) => seq(field("code", $.error_code), optional($.string)),
    error_code: (_) => choice(...ERROR_CODES),
// Indentation isn't tracked, so a file's own `let` below a mutation is one of these too.
    let_line: ($) => seq("let", field("name", $.identifier), optional($.parameters), "=", gap($), choice($.new_row, $.rows, $._expression)),
    new_row: ($) => seq("new", $.call),

    // ------------------------------------------------------------ tables

    table: ($) =>
      prec.right(seq(
        optional(field("kind", choice("main", "connection", "my", "session"))),
        "table",
        field("name", $.identifier),
        optional($.key),
        optional($.storage),
        ":",
        repeat(choice($._newline, seq($._member, $._newline))),
      )),
    key: ($) => seq("(", inner($, $.identifier), ")"),
    enum: ($) => prec.right(seq("enum", field("name", $.identifier), ":", repeat(choice($._newline, seq($._member, $._newline))))),
    re: ($) => prec.right(seq("re", field("name", $.identifier), optional($.storage), ":", repeat(choice($._newline, seq($._member, $._newline))))),
    _member: ($) => choice($.more, $.field_declaration, $.seed, $.index, $.schema_attribute, $.value),
    // `...`, the first line of a block that adds to a table or enum declared elsewhere.
    more: (_) => "...",
    index: ($) => seq("index", $.identifier, repeat(seq(",", $.identifier))),
    // `seed:` alone on its line; the values below it are the rows a new tree starts with.
    seed: (_) => seq("seed", ":"),

    field_declaration: ($) =>
      prec.right(seq(
        // A field may be named after a word that starts a declaration.
        field("name", choice($.identifier, alias(choice("from", "import", "seed", "index"), $.identifier))),
        ":",
        repeat($.modifier),
        field("type", $.identifier),
        optional($.arity),
        optional($.link),
        optional(seq("=", field("default", $._expression))),
        repeat(choice($.storage, $.schema_attribute)),
        // The connection's own fields are the lines below.
        optional(":"),
      )),
    modifier: (_) => choice("ordered", "unordered", "unique", "path"),
    // What a field is used for, or what stores it.
    storage: ($) => prec.right(choice(
      seq("as", choice($.string, "body")),
      seq("as", "array", $.string),
      seq("as", "title", optional(seq("and", "path"))),
      seq("as", "path", optional(seq("and", "title"))),
    )),
    // The other end of a connection: the field the other table gains.
    link: ($) =>
      prec.right(choice(seq(
        "(",
        "inverse",
        optional("ordered"),
        field("table", $.identifier),
        ".",
        field("inverse", $.identifier),
        optional($.arity),
        ")",
      ), seq(
        "<->",
        optional("ordered"),
        field("inverse", $.identifier),
        optional($.arity),
        optional(seq("as", "array")),
      ))),
    // An enum's value, or a field or value named again in a block that starts with `...`.
    value: ($) => prec.right(-1, seq(field("name", choice($.identifier, $.string)), optional(seq(".", field("member", $.identifier))), optional($.record), repeat(choice($.storage, $.schema_attribute)), optional($.joined))),
    // The columns of a connection's own table, after its name: `as "t" (tags as "tag_id", …)`.
    joined: ($) => seq("(", inner($, seq($.identifier, $.storage)), ")"),

    // `@` attributes are storage, `~` attributes presentation.
    schema_attribute: ($) =>
      prec.right(seq(field("sigil", choice("@", "~")), field("name", $.identifier), optional($.arguments))),

    // ------------------------------------------------------------ expressions

    _expression: ($) =>
      choice(
        $.identifier,
        $.number,
        $.duration,
        $.string,
        $.boolean,
        $.null,
        $.list,
        $.record,
        $.call,
        $.field_expression,
        $.unary_expression,
        $.not_expression,
        $.binary_expression,
        $.with_expression,
        $.choice_expression,
        $.parenthesized,
        $.element,
        $.annotated,
      ),
    // `(row, pair) in row.connection`: a connection's rows with its own fields.
    pair_binding: ($) => seq("(", field("row", $.identifier), ",", field("pair", $.identifier), ")", "in", $._expression),
    // `name ~attr`, inside a `~views` argument.
    annotated: ($) => prec.left(PREC.field, seq($._expression, $.schema_attribute)),
    boolean: (_) => choice("true", "false"),
    null: (_) => "null",
    parenthesized: ($) => seq("(", gap($), $._expression, gap($), ")"),
    list: ($) => seq("[", inner($, $._expression), "]"),
    record: ($) => seq("{", inner($, $.pair), "}"),
    pair: ($) => seq(field("key", choice($.identifier, $.string)), ":", field("value", $._expression)),
    call: ($) => prec(PREC.call, seq(field("function", choice($.identifier, $.field_expression)), $.arguments)),
    arguments: ($) => seq("(", inner($, $.argument), ")"),
    argument: ($) =>
      choice(
        seq(field("name", $.identifier), ":", $._expression),
        prec.right(seq(choice($._expression, $.pair_binding), optional(seq("where", sep1($, $._expression))))),
      ),
    field_expression: ($) => prec(PREC.field, seq(field("object", $._expression), ".", field("field", $.identifier))),
    unary_expression: ($) => prec(PREC.unary, seq(field("operator", choice("-", "^")), $._expression)),
    // `not` covers the comparison or membership after it.
    not_expression: ($) => prec(PREC.not, seq(field("operator", "not"), $._expression)),
    // `x in row.field with name: value, …`: a connection's own fields for a member.
    with_expression: ($) => prec.right(PREC.membership, seq($._expression, "with", sep1($, $.with_field))),
    with_field: ($) => prec.left(PREC.membership, seq(field("name", $.identifier), ":", field("value", $._expression))),
    binary_expression: ($) =>
      choice(
        ...[
          [PREC.coalesce, "??"],
          [PREC.or, "or"],
          [PREC.and, "and"],
          [PREC.membership, choice("in", "excludes", "∈", "∉")],
          [PREC.comparison, choice("=", "==", "!=", "<", "<=", ">", ">=")],
          [PREC.additive, choice("+", "-")],
          [PREC.multiplicative, choice("*", "/")],
        ].map(([p, op]) => prec.left(p, seq(field("left", $._expression), field("operator", op), field("right", $._expression)))),
      ),
    choice_expression: ($) => prec.right(PREC.choice, seq($._expression, "?", $._expression, ":", $._expression)),

    string: ($) => seq('"', repeat(choice($.string_content, $.escape, $.interpolation)), token.immediate('"')),
    string_content: (_) => token.immediate(/[^"{\\\n]+/),
    escape: (_) => token.immediate(/\\./),

    _newline: (_) => /\n/,
    identifier: (_) => /[A-Za-z_][A-Za-z0-9_]*/,
    duration: (_) => token(prec(1, /\d+(ms|s|m|h|d)/)),
    number: (_) => /\d+(\.\d+)?/,
    comment: (_) => token(prec(1, seq("//", /.*/))),
  },
});

// Line feeds, ignored inside brackets.
function gap($) {
  return repeat($._newline);
}

// Items separated by commas on one line.
function sep1($, rule) {
  return seq(rule, repeat(seq(",", rule)));
}

// The same, where the next may be on the line below its comma.
function sep1Lines($, rule) {
  return seq(rule, repeat(seq(",", gap($), rule)), optional(","));
}

// The same, where the last comma may have its next item on the line below.
function going($, rule) {
  return seq(sep1($, rule), optional(","));
}

// Inside brackets: items separated by commas, line feeds ignored.
function inner($, rule) {
  const g = gap($);
  return seq(g, optional(seq(rule, g, repeat(seq(",", g, rule, g)), optional(seq(",", g)))));
}

// A data record's entries: separated by commas or line feeds.
function entries($, rule) {
  const separator = choice(",", $._newline);
  return seq(repeat(separator), rule, repeat(seq(repeat1(separator), rule)), repeat(separator));
}
