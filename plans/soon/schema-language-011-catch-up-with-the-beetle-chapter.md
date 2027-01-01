# Schema language 011: catch the code up with the Beetle chapter

**Why and when:** the [Beetle chapter](../../docs/overstory-spec/2.1-beetle.md) describes
things the code rejects. Joe asked on 2026-12-28 that every such gap have a plan. The
connection-field and storage items were in Filesystem 030 and were dropped, unbuilt, when that
plan was narrowed on 2026-12-17 (`66ca9959`). Comes after nothing; the steps are independent.

## Status

- **Effort:** M. Connections with fields are most of it.
- **Risk:** MEDIUM for connections with fields, which reach stored rows and merges. LOW for the rest.
- **State:** TODO. The gaps below are from running the chapter's constructs through
  `packages/beetle`'s checker on 2026-12-28. Constructs not listed there were not all tried.

## 1. Connections with fields

Spec: [Connections](../../docs/overstory-spec/2.1-beetle.md#connections),
[Choosing rows](../../docs/overstory-spec/2.1-beetle.md#choosing-rows) and
[Facts](../../docs/overstory-spec/2.1-beetle.md#facts). An n:m connection parses today, but
these are syntax errors:

- Fields indented under an n:m connection (`editors: … (inverse …[]):` and then
  `since: Date = today`).
- The second name in a view's `for={(person, pair) in g.editors}` and in a mutation's
  `for (person, pair) in g.editors:`, and `pair.since = value` inside it.
- The facts `g.editors(person, since: today)` and `not g.editors(person)`.

Carry the fields through the checker, both evaluators (in memory and SQLite), the file and
SQLite layouts, the schema fingerprint, and `Rows` cells bound to such a connection. The
wire and merge side is in
[Operations](../../docs/overstory-spec/1.4-updates-and-merging.md#operations); check what the
host and the Swift client already accept there before adding to it.

**Verify:** both ends, ordered and unordered; a default, an explicit value and a missing
required field, which fails with `invalid` and writes nothing; an assignment that keeps the
fields of retained members; and a stored tree that round-trips.

## 2. Storage words

Spec: [Data and storage](../../docs/overstory-spec/2.1-beetle.md#data-and-storage). Rejected
today:

- `as array "column"` on a connection in a `re` block.
- The column name of a connection's own field in a `re` block (`editors.since as "added_on"`). After step 1.
- An enum value's stored text (`Public as "public"`), in the enum and in a `re` block.

**Verify:** each reads and writes an existing SQLite database that uses those names.

## 3. Data views written like elements

Spec: [Data views](../../docs/overstory-spec/2.1-beetle.md#data-views), changed on 2026-11-19
after the parser was written. The parser wants the record first
(`guides: { name } for={g in Guide}`) and rejects the spec's forms:

- `guides: [for={g in Guide} limit={20} { name }]`
- `key: if={condition} { … }`
- `key: path { … }`, such as `by: g.owner { name }`

Joe decided on 2026-12-31 that a data view's header also ends with a colon, like every other
declaration: `view AsData(search):`. The parser wants `view AsData(search) { … }`.
He also decided that a list of records is written in square brackets, with its attributes
before the record, and that a to-many path with braces (`authors { name }`) is a check error:
only `for` in brackets gives a list of records. Line feeds between the attributes are ignored.
`beetle fmt` puts a data view's opening `{` on its own line, indented under the header, and each
of a list's attributes on its own line. In a UI view, an element with two or more of `for`, `where`,
`if`, `orderBy`, `group`, `limit` and `fallback` gets each on its own line, with its other
attributes beside the tag and the closing `>` or `/>` on a line of its own; today `fmt` packs
them to the line width. The parser also accepts `{` on the header's line.
`packages/beetle/examples/supplies/Feeds.beetle` and `tests/unit/beetle-eval.test.ts` use the old forms.

Accept the spec's order and header, have `beetle fmt` write them, and move the examples, tests and
conformance fixtures to them. Find any hosted data view that still uses the old forms before
the parser stops accepting them. Rewriting a live one needs Joe's go-ahead.

## 4. Renaming an imported table

Spec: [Using other files and views](../../docs/overstory-spec/2.1-beetle.md#using-other-files-and-views).
`from data/schema.beetle import Guide as G` passes at the import, but `G` is then an unknown
name. Renaming an imported view works.

## 5. Retire the older spellings

`packages/beetle/examples/supplies/data/schema.beetle` still uses `<->`, `connection table`
and `@index`. After step 1, move the examples and fixtures to the chapter's spellings, find
any stored schema that still uses the old ones, and only then stop reading them. Converting a
live schema needs Joe's go-ahead.

## 6. Order of a mutation call's arguments

Spec: [Views](../../docs/overstory-spec/2.1-beetle.md#views). A call may leave out argument
names, and the ones without names go first. The checker also accepts `a(n: 2, p)`, and
`a(p, 2, p: p)`, which gives `p` twice. Report both as `arguments`.

## 7. Retrying a mutation after its code changed

Spec: [Retrying a call](../../docs/overstory-spec/2.2-calling-views-and-mutations.md#retrying-a-call).
An exact retry returns the original receipt. `BeetleHost.mutate` checks that the handle's
version is still the one at the head before it looks for a stored receipt, so a retry sent
after someone edits the code answers `404` even when the first call succeeded. Look up the
receipt by tree, caller and mutation ID first, still check the caller's current authority
before returning it, and add a test that edits the file between the call and its retry.

Forms and controls that supply a mutation's missing arguments are in
[Apps 011 §2](apps-011-widgets-in-story.md#2-the-element-types-in-beetle).
