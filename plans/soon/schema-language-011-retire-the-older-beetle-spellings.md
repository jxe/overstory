# Schema language 011: retire the older Beetle spellings

**Why and when:** the code accepts everything the
[Beetle chapter](../../docs/overstory-spec/2.1-beetle.md) describes (the other steps of this
plan, finished on 2027-01-01, are in
[status](../../status.md#beetle-caught-up-with-its-chapter--2027-01-01)). It also still reads
spellings the chapter dropped, because stored schemas use them. Converting a live schema needs
Joe's go-ahead, which is in [Joe's to-do](../joe.md#go-aheads).

## Status

- **Effort:** S.
- **Risk:** MEDIUM for the live schemas, LOW for the code.
- **State:** TODO, waiting on Joe's go-ahead for step 1.

## 1. Convert the stored schemas

The older forms are `<->`, `connection table`, `@table`, `@column`, `@index`, `@stored`, `as array`
after a connection, a data view whose attributes follow its record, and a data view's header
without a colon. `~views` is older still: a view in the schema replaces it.

Found on Joe's Mac on 2027-01-01, all readable today:

- `games-sandbox`: `schema.beetle` uses `<->` and `~views`.
- Joe's `directory`: the `people` and `trees` schemas use `<->` and `~views`.

Trees that exist only on the host weren't looked at. List their schemas before step 3.
Other people's directories were made from the same seed, so they need the same conversion.
The seed in `tools/directory-seed` now uses `(inverse …)`, with its version still 5, because a
directory with a lower version than the seed is replaced (`PersonalDirectory.open`).

For each one: write the new source, check that its schema fingerprint is unchanged, and
submit the schema and its data as one update. An n:m connection that had no `as array` was a
file of its own beside the tables (`List_games.jsonl`). Written with `(inverse …)` it is an
array on the declaring table's rows, so the old file goes away in the same update.

## 2. One form for a fingerprint's connections

The data model's [Schema fingerprints](../../docs/overstory-spec/1.1-data-model.md#schema-fingerprints)
list each connection with its declaring end first. The code lists the two ends in order of
name (`modelLayer` in `packages/beetle/src/tables/fingerprint.ts`), so moving a declaration to
the other table changes which rows hold the members and leaves the fingerprint as it was.
Following the spec changes the fingerprint of any schema whose declaring end sorts second, so
do it in the same conversion as step 1, in TypeScript and the conformance vectors together.

## 3. Stop reading them

Remove the older forms from `packages/beetle/src/parse.ts`, the connection-table paths in
`mutate.ts`, `store.ts` and `schema.ts`, and the Swift schema reader, with
`tests/fixtures/tables/older-spellings.beetle` and the tests that read it. Release Story first
if an installed version still writes them.
