# Blood 001: Beetle in Blood, then try the host

**Why and when:** Joe wants most of the TypeScript replaced by
[Blood](https://github.com/anomalyco/blood), leaving three languages: Swift for Story, Blood for
the host and the shared core, and a little TypeScript for the web client. One Beetle would serve
both the host and Story, where the schema code and the view evaluator are each written twice. When
Blood's own SQLite, bsqlite, is ready (below), and Joe says go (Joe, 2027-01-01).

## Status

- **Effort:** L. About 13,000 lines of TypeScript for Beetle, then about 47,000 for step 3.
- **Risk:** LOW for steps 1 and 2, which hold nobody's data; HIGH for putting a port in service.
- **State:** WAITING on bsqlite. Nobody has run Blood on our code yet.

## When bsqlite is ready

All of these, on a released version of Blood:

1. **`json_group_array`** works, inside correlated subqueries. Beetle builds nested rows with it
   (`packages/beetle/src/sqlite/store.ts`). [#1739](https://github.com/anomalyco/blood/issues/1739)
2. **Correlated `EXISTS`** works with several conditions, several tables, `is` comparisons and
   `json_each` over the outer row's column, which is what Beetle's `in` compiles to
   (`packages/beetle/src/sql.ts`). [#14480](https://github.com/anomalyco/blood/issues/14480),
   [#13804](https://github.com/anomalyco/blood/issues/13804),
   [#13881](https://github.com/anomalyco/blood/issues/13881)
3. **`VACUUM INTO`** works. Collection snapshots and the host's backups are made with it.
   [#1827](https://github.com/anomalyco/blood/issues/1827)
4. **The same answers:** the SQL Beetle generates for its tests gives the same rows on bsqlite as
   on standard SQLite.

A closed issue isn't enough, since several ask for a feature *or* a line saying it is unsupported.
[bsqlite's README](https://github.com/anomalyco/blood/blob/main/pkg/bsqlite/README.md) says which
it was. On 2027-01-01, at v0.0.30, it listed the first three as unsupported.

`ATTACH` isn't needed until step 3, where Story Sync compares a collection with its base copy
(`collection-projection.ts`). Its issue, [#1648](https://github.com/anomalyco/blood/issues/1648),
was closed as not planned on 2026-12-31, so expect to rewrite that comparison as two reads.

## Steps

1. **Beetle as its own repo, in Blood.** The parser, formatter, checker, table layouts, evaluator
   and mutation runner of `packages/beetle`, with its editor grammars and the `beetle` command.
   First cut its one tie to the rest, an import from `@ovst/protocol`. The spec chapters stay
   here. The new repo is checked against
   [`conformance/beetle.json`](../../docs/overstory-spec/conformance/beetle.json) and the cases in
   `tests/unit/beetle.test.ts`, plus the evaluator cases the Swift port added (`beetle-eval.json`).
2. **Use it from Swift and TypeScript.** In Swift it replaces the schema code in
   `OverstoryWorkspace/Schema` (about 3,600 lines) and the parser and evaluator in
   `OverstoryWorkspace/Beetle`, with which Story runs views itself (written on 2027-01-01, on the
   branch `claude/project-thread-h4f4bd` until it lands). In TypeScript it replaces `@ovst/beetle`
   in overstoryd, the merge sidecar, Story Sync and the CLI. Then delete the originals.
3. **Try porting** overstoryd, the merge sidecar, Story Sync and the CLI, one at a time, each
   beside its original and against the same spec, conformance files and integration tests.
4. **Compare** each port with its original: results on a copy of Joe's real trees, time and
   memory with the harnesses in `tests/performance`, cold start, size of the code, and how much
   work a Blood upgrade was. The host's time was mostly disk when it was last measured, so don't
   expect speed alone to decide it.
5. **Decide what's left.** If the ports are better, put them in service one by one and look at the
   remaining TypeScript: the protocol and client packages, and what the web client needs of them.

## Open questions

- **Two SQLites in one process.** bsqlite's README says not to open a file with it and another
  engine in the same process. During step 2 overstoryd still uses Bun's SQLite on the collection
  databases Beetle reads. Either Beetle hands back SQL for the caller to run, or it owns those
  files outright.
- **The browser.** Whether the web client keeps a little protocol code in TypeScript or runs
  Blood's WebAssembly build.
- **Intel Macs.** Blood only cross-compiles for them, untested and with no static library, while
  Story's bundled Story Sync is built for Intel too. Decide in step 3 whether that still matters.

## STOP conditions

- A case differs from the TypeScript Beetle and the spec doesn't say which is right: settle the
  spec first.
- A compiler or bsqlite bug blocks a step and has no workaround. Blood takes no outside pull
  requests, so report it and go back to waiting.
- A port would touch live data, or replace a running service, without Joe's go-ahead.
