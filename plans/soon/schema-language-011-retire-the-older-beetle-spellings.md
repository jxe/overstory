# Schema language 011: retire the older Beetle spellings

**Why and when:** the code accepts everything the
[Beetle chapter](../../docs/overstory-spec/2.1-beetle.md) describes (the other steps of this
plan, finished on 2027-01-01, are in
[status](../../status.md#beetle-caught-up-with-its-chapter--2027-01-01)). It also still reads
spellings the chapter dropped, because stored schemas may use them. `games-sandbox` and the
`people` and `trees` schemas of Joe's directory were converted on 2027-01-01. Converting any
other live schema needs Joe's go-ahead.

## Status

- **Effort:** S.
- **Risk:** MEDIUM for the live schemas, LOW for the code.
- **State:** TODO. The schemas found on Joe's Mac are converted; the rest of step 1 is next.

## 1. Convert the stored schemas

The older forms are `<->`, `connection table`, `@table`, `@column`, `@index`, `@stored`, `as array`
after a connection, `re Name:` for a `table` or `enum` block that starts with `...`, a data view whose attributes follow its record, and a data view's header
without a colon. `~views` is older still: a view in the schema replaces it.

Views and mutations have older forms too, since facts and expressions became one language
(January 2027): `==`, `excludes`, `row.field(member, …)`, `Table(…)` for a new row of a table keyed
by `id`, `row.field = …` that reads itself without `^`, `action`, `fallback`, `editable`, a control's
`value` with an action that leaves its field out, and `set(…)`. `beetle fmt` writes all of them the
new way except `Table(…)` for a new row, which becomes `new Table(…)` by hand. They are in
`facts.ts`, in the parser's `readBefore`, `excludes` and `==`, and in the last lines of `mutationLine`.
The value of a mutation's `=` line may also still be a `not`, `and`, `or` or choice without
parentheses.

Notes beside elements came after that: `for`, `where`, `orderBy`, `limit`, `if` and `else` as attributes, a data view's
`[for={…} { … }]`, `rule`, a mutation's `for` lines, and a row action's `for Table.op`. `beetle fmt` writes all of
them the new way, except a `rule` declared more than once, whose conditions a `let` joins with `or` by hand.

A mutation used to check for a signed-in caller itself (`if me = null: unauthorized "…"`). The host does that
now. The parser still reads `unauthorized`, and the lines can be deleted wherever they are.

A data view's list now has its note beside the record inside the brackets, so that what repeats is what starts on the
line. The note used to go beside the whole list: `guides: [{ … }]  | each g in Guide`. `beetle fmt` writes the new layout.

What is left:

- **Trees that exist only on the host.** They weren't looked at. List their schemas before step 3.
- **Other people's directories.** They were made from the same seed, so they need the same
  conversion. The seed in `tools/directory-seed` now uses `(inverse …)`, with its version still 5,
  because a directory with a lower version than the seed is replaced (`PersonalDirectory.open`).
- **`~views`.** Nothing draws it, and the seed and the games example no longer have it. Drop it from
  other people's directories with the rest.

The script that converted the first three is in git history as `tools/convert-live.ts` (commit
`b8cf4730`). It replaces one typed node's schema text, guarded by the current head, and refuses
if the fingerprint or anything besides the schema would change. It refuses an n:m connection that
had neither `as array` nor `ordered`: that was a file of its own beside the tables
(`List_games.jsonl`), and written with `(inverse …)` it is an array on the declaring table's rows,
so the schema and its data have to change in one update.

## 2. One form for a fingerprint's connections

The data model's [Schema fingerprints](../../docs/overstory-spec/1.1-data-model.md#schema-fingerprints)
list each connection with its declaring end first. The code lists the two ends in order of
name (`modelLayer` in `packages/beetle/src/tables/fingerprint.ts`), so moving a declaration to
the other table changes which rows hold the members and leaves the fingerprint as it was.
Following the spec changes the fingerprint of any schema whose declaring end sorts second, so
change TypeScript and the conformance vectors together, and first check what a live tree does
when its schema's fingerprint changes. That needs its own rehearsal and go-ahead.

## 3. Stop reading them

Remove the older forms from `packages/beetle/src/parse.ts`, the connection-table paths in
`mutate.ts`, `store.ts` and `schema.ts`, and the Swift schema reader, with
`tests/fixtures/tables/older-spellings.beetle` and the tests that read it. Release Story first
if an installed version still writes them.
