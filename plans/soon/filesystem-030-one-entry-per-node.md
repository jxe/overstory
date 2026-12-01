# Filesystem 030: move to one entry per node

**Why and when:** Joe wants this "very soon" (2026-11-18, in the spec revisit thread). The spec
already says it: every node has a page and children, either of which may be empty, held in one
directory entry with its metadata (`meta: { created, modified, style: { file: "_index" } }` for `x/_index.md`); the
tree's root is a node object; a new page is `x.md` and nothing moves a page between spellings;
`_index.md` is recognized wherever it occurs; empty folders are not tree content; and `.beetle`
files are files, not pages
([data model §3 and §6](../../docs/overstory-spec/1.1-data-model.md#3-objects),
[locators §2.1](../../docs/overstory-spec/1.4-locators.md#21-links-written-in-markdown)). The code
still pairs a `page` entry `x.md` with a `directory` entry `x`, or reads `_index.md` from a
directory's own entries. This plan moves it over. History is dropped again, as on the Protocol 003
flag day, so nothing converts old roots.

## Steps

1. **Protocol packages, TypeScript and Swift:** the node, directory and root objects, entry
   operations' `EntryValue`, references whose `object` picks a node's properties, children or schema, and the
   canonical rules (no empty properties or empty directory named). Object
   hashes and roots change. Regenerate the conformance vectors that encode objects or entries:
   node bodies, directory documents, protocol objects, pages, path reads, snapshot bundles,
   protocol graphs and accepted state.
   For the [current-tree read](../../docs/overstory-spec/1.2-reading.md#reading-the-current-tree),
   have overstoryd return the descriptor directly from `GET /.overstory/trees/{TreeID}`.
   Update the TypeScript and Swift decoders, callers, and wire fixtures together.
   Replace the descriptor's `kind` with a required `flags` array. Test both
   `[]` for ordinary trees and `["configuration"]` for configuration trees,
   including clients that use the flag to recognize a configuration tree.
   Test that the single-tree response has the same fields as an entry in
   `GET /.overstory/trees`, including `canonical.origin` when a canonical
   placement exists. Replace `canonical.endpoint` with the host origin wherever
   the descriptor is sent. Update clients to derive the tree API endpoint from
   the origin and tree ID. Cover a host mount and a custom-domain URL in tests. The listing still returns `{ trees: [...] }`.
   Migrate both clients, host codecs, merge worker, accepted evidence and wire
   vectors to `changeId`, `authoredAt`, ordered `operations`, `resolves` and
   `onlyIfHeadIs`. Keep the watch framing. Encode operation addresses as `at` or `from` and
   `to`, including `from` in lineage mappings. Migrate legacy operation
   timestamps to operation-level `authoredAt`; test a coalesced field edit
   carrying both its address and its original time.
   Implement the five operations and target forms in [Operations](../../docs/overstory-spec/1.3-updates-and-merging.md#operations).
   Implement the flat address forms with strict selector validation. Translate
   parent/name to slot, table/stable child key to row, page/row owner to
   field, and nested text destination to edge. Round-trip compound selectors
   across path, result and alternative origins, including conflict placements.
   Check absent slots, first-member creation, null-valued page list members,
   root activation and relative reorder destinations. Reject mixed origins,
   incompatible selectors and fields unused by the selected form.
   Translate legacy text edits to `replace` with a string `value`, retaining
   lineage and an explicit UTF-8 byte range. Expand omitted whole-text ranges
   against the authored pre-state. Exercise an entire multibyte file and an
   empty body. Follow the ranged result with a move of part of the text;
   replace the whole entry with identical bytes and verify that result
   addresses the entry. Reject lineage on whole-value replacements.
   Translate whole observations to root create (activation) or replace (scan).
   Preserve reservation, admin checks, complete initial bytes, mount visibility,
   digest replay, same-content no-op prefixes, and different-content conflicts.
   Change the account-claim validator and both clients' declaration and activation
   codecs together. Test an absent root and an active empty root separately.
   Translate scalar writes using presence in the sequential authored basis;
   validate old before-values before translating queued work. Test creation,
   replacement and removal, absent versus null, tagged dates, ordered and
   duplicate list values, first/last members, edge cleanup and child timestamps.
   Test source moves and copies across files, both edge biases, entry transfers
   and Story’s post-copy rewrites that target a copied descendant by result.
   Cover hidden alternatives, guard failures, subtree replacement with a peer
   edit to an untouched descendant and concurrent independent creations.
   Replace legacy verb fixtures only with the matching codecs; retain replay
   support for already-attempted requests.
   Encode membership changes with create/remove on a field-and-member target,
   and move with that source and a same-field after anchor. Migrate both
   publishers, local replay and host validation together. Check append to
   an absent field, empty page list versus omitted typed field after last
   removal, moves to first and after an anchor, and invalid or no-op moves.
   Preserve opposite-end connection identity, operation timestamps, and
   whole-list replacement for ambiguous duplicate members or null anchors.
   Replace operation keys with zero-based integer indices in result references,
   conflict contributions, digest inputs and retained bindings. Count every
   operation. Validate bounds, reject forward result references, and retain
   the distinction between index zero and a null contribution. Persist the
   local-to-published position mapping across coalescing and pending successors.
   Exercise a reference to a nonzero remapped position, stale peer conflicts,
   and exact receipt and contribution replay after reopening the store. Cover
   host-derived candidates as well as legacy stated-root submissions.
   Implement operation-local object supply, complete activation snapshots, verified
   file inputs, computed candidate receipts and accepted-to-accepted response
   deltas. Version the digest and test equivalent transfer encodings, prefix
   replay, resolution-only commits, invalid later operations and authorization
   of delta bases. Update conflict contributions and material references together.
   In StoryKit and TypeScript, compile captured generations into sequential
   scripts. Test variable-length disjoint replacements, duplicate paragraphs,
   UTF-8 offsets, cross-document moves followed by edits, independent copies
   and both orders of concurrent peer edits. Compare origin and destination
   identity as well as final bytes. Persist the complete script before
   acknowledgement. Exercise crash before send, lost response after acceptance,
   host advancement, restart with a pending successor, and one durable receipt.
   Keep the legacy codec and replay receipts for attempted publications until
   their outcomes are known. Never resubmit uncertain work under a new digest.
   Before resetting tree history, settle or explicitly recover every pending
   publication that depends on that history. Block cutover if any outcome
   remains ambiguous. Include a restart with a still-queued dependent edit.
   Cover structural swaps too: when both names are occupied, verify the
   intermediate destination and preserve both entry identities atomically.
   Translate unsent records only after checking their bases, referenced
   identities and dependencies, and retaining an atomic recoverable mapping.
2. **overstoryd:** acceptance, projections, path reads (the root node, the directories down to
   the parent, then the node's properties, children and schema), the merge tool (a node's properties,
   children, schema and each `meta` member merge independently; rename and move carry them all), and the provenance index, which
   is keyed by path. Views are served at their `.beetle` file's path with its extension.
3. **Story Sync:** a scan reads `x.md` beside `x/`, or `x/_index.md`, as one node and records the
   style; writes each page back where its style says; writes an empty node as an empty `x.md`;
   ignores empty folders; reports `shadowed-body` and `duplicate-node-representation`.
   **Typed nodes** (spec 2026-11-18, same flag day): a node's `schema` names its
   schema file and its `children` then names the head log entry; the directory's `collection`
   reference, `modelFingerprint` and `version` go (the fingerprint is computed from the schema),
   and `schema.beetle` stops being a directory entry. Wire renames from rows to typed children: `children`/`childrenHash` in log entries,
   `ChildChange { table, key, child }`, `TypedChild`, `childCreate`/`childDelete`, child targets
   `{ node, table, child }`, `child-fields-v1`, `child-steps`/`children-steps`, a path read's
   `children: [{ table, child }]`, and a `field` decision's `child`. Beetle, views and mutations
   keep "rows" for a table's contents. Code names (`collection-schema`, `collections.*`) can follow later.
   **Node shape** (spec 2026-11-19, same flag day): the page object becomes a properties object
   (ordered pairs, the body as the property `""`, last); `id` moves to the node entry; times and
   `style` move into the entry's `meta`; directories are canonical CBOR maps from name to entry;
   no object carries a `type` tag.
4. **Story and StoryKit:** `presentPage` and the sidebar read one entry per node, and the pairing
   code goes. Folders show their own times. Links to a `.beetle` file keep its extension.
5. **Flag day:** host, Story, Story Sync and npm `@ovst/cli` ship together. Trees restart from
   their current state with no history, as on 2026-11-16, and each tree's `_index.md` pages keep
   their spelling through `style`. Joe's go, the release and the deploy go in
   [Joe's to-do](../joe.md) when the code is ready.
