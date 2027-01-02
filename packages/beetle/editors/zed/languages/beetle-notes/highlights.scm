; What ../beetle/highlights.scm captures, under names that end in `.margin`, so that a note beside an
; element can have one hue: a theme, or theme_overrides in Zed's settings, can color `keyword.margin`
; and the rest. Where it doesn't, they look as they do elsewhere. A test checks the two match.

(note) @variable.margin

(comment) @comment.margin
(string) @string.margin
(escape) @string.margin
(number) @number.margin
(duration) @number.margin
(boolean) @boolean.margin
(null) @constant.margin

[
  "import" "from" "as" "view" "panel" "footer" "rule" "mutation" "table" "enum" "re"
  "state" "keep" "on" "every" "if" "for" "where" "let" "new" "with"
  "each" "all" "sort" "by" "limit"
  "desc" "asc"
] @keyword.margin
(table kind: _ @keyword.margin)
(modifier) @keyword.margin
(seed "seed" @keyword.margin)
(link ["inverse" "ordered" "as" "array"] @keyword.margin)
(storage ["as" "array" "body" "title" "path" "and"] @keyword.margin)
(index "index" @keyword.margin)
["not" "and" "or" "in" "excludes" "∈" "∉"] @keyword.margin
(error_code) @keyword.margin

; Declarations.
(view name: (identifier) @function.margin)
(note "else" @keyword.margin)
(note "|" @punctuation.margin)
(rule name: (identifier) @function.margin)
(let name: (identifier) @function.margin)
(mutation name: (identifier) @function.margin)
(mutation table: (identifier) @type.margin op: (identifier) @function.margin)
(table name: (identifier) @type.margin)
(enum name: (identifier) @type.margin)
(re name: (identifier) @type.margin)
(key (identifier) @property.margin)
(pick name: (identifier) @function.margin)
(pick as: (identifier) @function.margin)
(import path: (path) @string.margin)

; Tables: the built-in value types (and Person) stand apart from tables.
(field_declaration name: (identifier) @property.margin)
(field_declaration
  type: (identifier) @type.margin
  (#not-any-of? @type.margin "Text" "Markdown" "Int" "Number" "Bool" "Date" "Duration" "Person"))
(field_declaration
  type: (identifier) @type.margin
  (#any-of? @type.margin "Text" "Markdown" "Int" "Number" "Bool" "Date" "Duration" "Person"))
(link table: (identifier) @type.margin)
(link inverse: (identifier) @property.margin)
(value name: (_) @constant.margin)
(value member: (identifier) @property.margin)
(joined (identifier) @property.margin)
(index (identifier) @property.margin)
(schema_attribute sigil: "@" @preproc.margin name: (identifier) @preproc.margin)
(schema_attribute sigil: "~" @string.margin name: (identifier) @string.margin)

; Parameters and their types.
(parameter name: (identifier) @variable.margin)
(type (identifier) @type.margin
  (#any-of? @type.margin "Text" "Markdown" "Int" "Number" "Bool" "Date" "Duration" "Person"))
(type (identifier) @type.margin
  (#not-any-of? @type.margin "Text" "Markdown" "Int" "Number" "Bool" "Date" "Duration" "Person"))
(view_line name: (identifier) @variable.margin)
(view_line event: (identifier) @attribute.margin)
(let_line name: (identifier) @variable.margin)
(pair_binding row: (identifier) @variable.margin pair: (identifier) @variable.margin)

; Elements: a tag, its attributes, and the language's own attributes apart.
(tag_name) @tag.margin
(attribute
  name: (identifier) @attribute.margin
  (#not-any-of? @attribute.margin "for" "where" "if" "orderBy" "group" "limit" "else" "fallback" "key" "slot"))
(attribute
  name: (identifier) @keyword.margin
  (#any-of? @keyword.margin "for" "where" "if" "orderBy" "group" "limit" "else" "fallback" "key" "slot"))
(text) @text.margin

; Expressions.
(call function: (identifier) @function.margin
  (#any-of? @function.margin "count" "exists" "sum" "min" "max" "lower" "upper" "trim" "length" "set"))
(call function: (identifier) @function.margin
  (#not-any-of? @function.margin "count" "exists" "sum" "min" "max" "lower" "upper" "trim" "length" "set"))
(field_expression field: (identifier) @property.margin)
(argument name: (identifier) @variable.margin)
(with_field name: (identifier) @property.margin)
(pair key: (_) @property.margin)
(data_entry key: (identifier) @property.margin)
; A name in an expression: a built-in, a table or enum value (capitalized), or a name in
; scope. Each pattern names the places a name can stand, so that none overlaps the names
; captured above.
(binary_expression left: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(binary_expression right: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(unary_expression (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(not_expression (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(interpolation (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(argument . (identifier) @variable.margin .
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(argument ":" (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(pair value: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(list (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(field_expression object: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(view_line (_) "=" (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(let_line "=" (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(with_field value: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(field_declaration default: (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(choice_expression (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(parenthesized (identifier) @variable.margin
  (#any-of? @variable.margin "me" "community" "page" "now" "today"))
(binary_expression left: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(binary_expression right: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(unary_expression (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(not_expression (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(interpolation (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(argument . (identifier) @type.margin .
  (#match? @type.margin "^[A-Z]"))
(argument ":" (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(pair value: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(list (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(field_expression object: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(view_line (_) "=" (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(let_line "=" (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(with_field value: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(field_declaration default: (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(choice_expression (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))
(parenthesized (identifier) @type.margin
  (#match? @type.margin "^[A-Z]"))

[
  "==" "!=" "<=" ">=" "+" "-" "*" "/" "??" "?" "<->" "=" "→" "->" "^"
] @operator.margin
(binary_expression operator: ["<" ">"] @operator.margin)
(arity) @operator.margin

["{" "}" "[" "]" "(" ")"] @punctuation.margin
(start_tag ["<" ">"] @punctuation.margin)
(self_closing_tag ["<" "/>"] @punctuation.margin)
(end_tag ["</" ">"] @punctuation.margin)
(interpolation ["{" "}"] @punctuation.margin)
["," "." ":"] @punctuation.margin
(more) @punctuation.margin
