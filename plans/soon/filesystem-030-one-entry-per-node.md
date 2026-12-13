# Filesystem 030: finish node conversion, client migration and cutover

**Why and when:** Joe wants this "very soon" (2026-11-18, in the spec revisit thread). The spec
already says it: every node has a page and children, either of which may be empty, held in one
directory entry with its metadata (`meta: { created, modified, style: { file: "_index" } }` for `x/_index.md`); the
tree's root is a node object; a new page is `x.md` and nothing moves a page between spellings;
`_index.md` is recognized wherever it occurs; empty folders are not tree content; and `.beetle`
files are files, not pages
([data model §3 and §6](../../docs/overstory-spec/1.1-data-model.md#3-objects),
[locators §2.1](../../docs/overstory-spec/1.2-urls.md#21-links-written-in-markdown)). The code
still pairs a `page` entry `x.md` with a `directory` entry `x`, or reads `_index.md` from a
directory's own entries. This plan moves it over. History is dropped again, as on the Protocol 003
flag day, so nothing converts old roots.

## Steps

1. **Protocol packages, TypeScript and Swift:** the node, directory and root objects, entry
   operations' `EntryValue`, addresses resolved against the authored state, and the
   canonical rules (no empty properties or empty directory named). Object
   hashes and roots change. Regenerate the conformance vectors that encode objects or entries:
   node bodies, directory documents, protocol objects, pages, path reads, snapshot bundles,
   protocol graphs and accepted state.

   Implement the [locator forms](../../docs/overstory-spec/1.2-urls.md#ways-to-specify-a-tree-and-its-contents) in the TypeScript and
   Swift parsers, Markdown writers, public renderer and host. Resolve origin-level TreeIDs, including
   on served domains, page IDs, retained roots and parent-scoped `@(key-token)` segments.
   Recognize raw `@(` before decoding, including at the tree root; test literal `%40(` parents
   followed by keyed children. Test `/@@T` routing before served-domain prefixing, and escape a
   literal origin-level `@@` as `%40@`. Round-trip hyphens in mount names and ordinary paths,
   including an immediate `-` directory at the origin root. Migrate
   authored link handling to both `#@id` and the leading query component `?@id`. Cover heading navigation,
   raw remaining queries, encoded at signs and duplicate IDs. Use HTTPS for canonical tree URLs and
   parse `overstory://T/` and `overstory://T~R/` with the same path rules. Test that relative and
   tree-rooted paths preserve a pinned authority, `/@id` selects a page, and `/%40name` opens
   a literal root child. Cover live HTTPS mount selectors (`/@id`) and origin-level TreeID selectors
   (`/@@T~R/@id`), ordinary `/~alice` mounts, nested literal punctuation and parent-scoped keys.
   Emit the pinned TreeID link on Markdown page responses. Check live and pinned reads,
   root pages, encoded child names and served domains. Advance the head during a live
   read and verify the link identifies the root that supplied the returned page.
   Distinguish account-specific invitation handling. Keep reading existing
   `#overstory-key=`, `;overstory-key=` and `;overstory-rev=` links, including relative pinned links.
   Extend shared vectors for ambiguous or wrongly scoped keys, nested mounts, duplicate markers,
   percent encoding, Markdown healing, queries and fragments. Update locator discovery to carry the
   selected revision. Test public reads after page renames and tree remounts, temporary redirects,
   unmounted readable trees, inaccessible and configuration trees, retained versus expired snapshots,
   direct reads at `/@@T~R/path`, redirects that retain that prefix, and rendered same-tree links that stay pinned.

   Finish [negotiated tree reads](../../docs/overstory-spec/1.3-reading.md).
   Complete selector resolution, host-to-host pins, browser rendering and
   redirects. Audit callers outside the shared clients before removing the
   legacy routes. Verify served-domain and configuration access boundaries.
   Test with URLSession caching enabled: fetch the full bundle, then the shallow
   root at the exact same URL, and reverse the order. Treat an unexpected
   success media type as a protocol error before decoding or opening a stream.
   Exercise both variants at one pinned root, missing-child proofs, denied and
   expired roots, negotiated errors, Vary and distinct validators through a cache.
   Verify SSE through a proxy with cursor, cancellation, idle timeout,
   coalescing, payload suppression and resync. Check POST for null-base and
   configuration activation.
   Test JSON/CBOR retries with identical durable bytes after a lost response,
   partial batch acceptance, and rejection of tree-update submissions to pinned and child URLs.
   Exercise `QUERY /@@T` with mixed schema, page-block
   and standalone handles, repeated mounts with different inputs, stale code
   versions, cancellation, and reconnect with known output hashes.
   Serve schema views and mutations at the collection URL and the readable
   schema source at its file URL. Resolve named page and schema declarations
   without shadowing. Test a typed node with Markdown content, unnamed
   fallback, duplicate public names, and direct standalone HTML and data views.
   Route `POST ?mutation=name` at live mount and TreeID URLs before redirects
   and root-update dispatch. Derive the original source handle from the URL
   and expected version. Exercise actions embedded elsewhere, access without
   source-read permission, stale versions, and retries across both live URL
   forms with one effect. Refuse invocation at pinned URLs. Migrate host,
   action clients, protocol-endpoints.json and the route-name tests together.
   Exercise wildcard browser requests and use explicit protocol types on reads.
   Replace the descriptor's `kind` with a required `flags` array. Test both
   `[]` for ordinary trees and `["configuration"]` for configuration trees,
   including clients that use the flag to recognize a configuration tree.
   Test that the resolution envelope’s descriptor has the same fields as an entry in
   `GET /.overstory/trees`, including `canonical.origin` when a canonical
   placement exists. Replace `canonical.endpoint` with the host origin wherever
   the descriptor is sent. Update clients to derive the tree API endpoint from
   the origin and tree ID. Cover a host mount and a custom-domain URL in tests. The listing still returns `{ trees: [...] }`.
   Migrate both clients, host codecs, merge worker, accepted evidence and wire
   vectors to hash-derived `changeId` (overstory-update/3), `authoredAt`, ordered `operations`, `resolves` and
   `onlyIfHeadIs`. Keep the watch framing. Encode operation addresses as `at` or `from` and
   `to`, including `from` in lineage mappings. Migrate legacy operation
   timestamps to operation-level `authoredAt`; test a coalesced field edit
   carrying both its address and its original time.
   Replace the tree-update requestDigest in results and watch frames with the
   verified changeId. Rename the host-assigned accepted-history ID to `commitId`
   in accepted records, predecessor and transport references, heads, descriptors,
   conflict queries, pages, alternative addresses and resolutions, and mutation
   results. Update the server, TypeScript and Swift codecs, clients, persisted
   records and cross-language fixtures together. Return the full `Commit` under `commit` in both `UpdateResult`
   and `TreeUpdateEvent`. Return a full `Commit` under `head` in successful responses
   and reconciliation rejection details. Test an exact retry whose head has
   advanced beyond its last result and a rejection with an empty completed prefix.
   Map the stored caller identifier to `Commit.submittedBy`,
   preserving null for commits with no recorded caller. Use `CommitRef` for their shared commit ID and root pair. Keep the SSE event name `tree.update`. Test a
   coalesced event whose `from` precedes `commit.previous`. Test the same commit ID through the SSE id, watch
   resume cursor, request base and head guard, including a same-root commit.
   Preserve watch visibility rules. Check each result against the persisted request position.
   Add cross-language hash vectors for null/accepted bases, chained prefixes,
   relative and cross-update addresses, equivalent supply, ID mismatch, and
   independently identical submissions. Verify authorization before replay.
   Persist private queue IDs and operation mappings separately from published
   hashes. Rebuild unattempted descendants in order after rebasing, preserve
   frozen attempts across restart, and retain legacy exact-replay decoding.
   Implement the six operations and target forms in [Operations](../../docs/overstory-spec/1.4-updates-and-merging.md#operations).
   Implement the flat address forms with strict selector validation. Translate
   parent/name and nested descendants into one relative path array; keep
   result and alternative origins intact. Validate every legacy address hash against its original authored basis before translating
   unsent work. Leave attempted publications byte-exact. Migrate table/key
   to row, page/row owner to field, and text destination to edge. Use `{}`
   for the whole tree. Check the client captures ranges against its retained source version; reject
   the retired `object` address field in the new codec. Cover concurrent
   sibling edits, ancestor replacement, absent and occupied destinations,
   missing intermediate directories, and a ranged edit through an existing
   final child. Cover first-member creation, null-valued page list members,
   root activation and same-field reorder anchors. Reject mixed origins,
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
   Preserve replay of legacy address-valued entry replacements. For unsent
   work, surface any replacement whose original provenance cannot be preserved.
   Removing the destination and copying into its slot creates a new identity.
   Test alternatives with identical visible bytes and distinct descendant
   origins, including a guarded resolution that selects one of them.
   Cover hidden alternatives, guard failures, subtree replacement with a peer
   edit to an untouched descendant and concurrent independent creations.
   Replace legacy verb fixtures only with the matching codecs; retain replay
   support for already-attempted requests.
   Encode membership changes with create/remove on a field-and-member target,
   and translate legacy page and row membership moves to `reorder` with that
   member at `at` and a required top-level `after`. Reject membership targets
   on `move` and the old `{ after }` destination in the new address codec. Migrate both
   publishers, local replay and host validation together. Check append to
   an absent field, empty page list versus omitted typed field after last
   removal, reordering to first and after an anchor, and rejection of unordered
   fields, absent or self anchors, and no-op reorders.
   Preserve opposite-end connection identity, operation timestamps, and
   whole-list replacement for ambiguous duplicate members or null anchors.
   Replace operation keys with zero-based integer indices in result references,
   conflict contributions, digest inputs and retained bindings. Count every
   operation. Encode same-update references as `{ operation }` and cross-update
   references as `{ changeId, operation }`, including after coalescing. Keep
   stored conflict contributions fully qualified. Validate bounds, reject
   forward result references, and retain
   the distinction between index zero and a null contribution. Persist the
   local-to-published position mapping across coalescing and pending successors.
   Exercise a reference to a nonzero remapped position, stale peer conflicts,
   and exact receipt and contribution replay after reopening the store. Cover
   host-derived candidates as well as legacy stated-root submissions.
   Encode whole roots and child nodes as `{ node, supply? }` and files as
   `{ file, supply? }`. Check exact root metadata on activation, embedding a
   supplied child node in a directory with the correct entry times, and
   rejection of a file at the root. Exercise reachable content, full bytes,
   and deltas for both kinds, including a mismatched result hash. Test that both clients install the accepted
   `commit.root` after a concurrent merge using only the result and its basis. Encode and decode `supply?: SuppliedObject[]` directly on
   each update result and watch frame. Remove the result’s reconciliation
   wrapper. Cover omitted supply on a changed root reachable from the basis. Hash reconstructed bytes
   and verify the destination graph before installing it. Update transport
   vectors for a coalesced transition, a delta against a skipped state, a
   corrupt destination root, and a same-root cursor advance with empty supply.
   Support `?objects=none` on update POSTs, including completed prefix receipts.
   Test a retry with a different delivery option and verify every per-result
   digest, accepted record and outcome against the original submission. Version the digest and test equivalent transfer encodings, prefix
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
   **Beetle schemas and callers.** Convert remaining callers and fixtures to
   `field: Type (inverse Table.field[])` (thread "Unify relation access in .beetle schemas", 2026-12-12).
   Compare the checked models and stored rows before retiring the previous spelling.
   Migrate each `connection table` whose only purpose is a pair, plus fields about
   it, to an n:m connection with indented membership fields; migrate the rest
   (rows others refer to, three ends) to ordinary tables with their key written
   explicitly. Preserve key order, explicit key overrides, membership fields and
   per-parent positions. Convert direct n:m declarations to `ordered` or
   `unordered`; preserve array ownership and order when converting data files.
   Migrate placements, examples and conformance vectors to the new connection,
   storage and page-role spellings. Cover enum storage names and placement overrides.
   Implement [memberships](../../docs/overstory-spec/2.1-beetle.md#connections)
   in the checker, evaluators and editable views: `for (g, m) in l.games`, the
   `l.games(g, …)` fact, join-table columns, and `re` connection storage
   (`as "t" (…)`, `as array`). Fingerprints list the declaring end first. Test
   both ends, ordered and unordered, required membership fields, and a store
   whose names come from a `re` block.
   Exercise required-field validation through the new membership syntax
   and both directions of assignment, including after a pending delete or
   reorder. Verify rollback and preserved positions in host transactions.
   **Node shape** (spec 2026-11-19, same flag day): the page object becomes a properties object
   (ordered pairs, the body as the property `""`, last); `id` moves to the node entry; times and
   `style` move into the entry's `meta`; directories are canonical CBOR maps from name to entry;
   no object carries a `type` tag.
4. **Story and StoryKit:** `presentPage` and the sidebar read one entry per node, and the pairing
   code goes. Folders show their own times. Links to a `.beetle` file keep its extension.
5. **Rehearsal:** replace the provisional first merge record with the final commit
   format, convert schema source where necessary, and resolve any mixed typed
   and ordinary children reported by preflight. Verify profile facts and cache
   rebuilding. Exercise the new host and all clients on a restored disposable
   copy, including writing converted typed placements and comparing manifests.
6. **Flag day:** host, Story, Story Sync and npm `@ovst/cli` ship together. Trees restart from
   their current state with no history, as on 2026-11-16, and each tree's `_index.md` pages keep
   their spelling through `style`. Joe's go, the release and the deploy go in
   [Joe's to-do](../joe.md) when the code is ready.
