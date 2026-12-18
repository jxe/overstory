# The next migration batch

Schema changes wait here and cut over together, so the live host is
migrated, backed up and verified once per batch rather than once per change.
Nothing under `packages/` imports this directory, so `main` stays deployable
while steps accumulate: the product keeps serving the live schema until the
cutover commit. The previous batch is
[034-protocol-003](../034-protocol-003/README.md); copy its `run.ts`,
`migrate.test.ts` and README shape when adding the first step.

Follow [the migration procedure](../README.md#the-procedure) for the Mac,
iPhone and Railway. The commands here operate on disposable copies. Keep the
iPhone closed after Joe verifies sync. The Mac supplies the placement list.

## December 18 rehearsal

The second read-only Railway capture included 8,841 commits in 28 trees.
The first capture fell behind one Mac placement. The refreshed capture
matched all four folder bases and the account configuration. Their five
copied journals were settled. All five copied folders reproduced the
converted roots with zero scan issues and 176 unchanged file hashes.
Neither of the two changed schemas was in a Mac placement.

The online snapshot used SQLite serialization, checksummed packs and
loose objects. We restored the resulting local archive to three directories,
applied the conversion to one twice, compared 231 files and five schemas,
and reproduced the inventory and reset digest from the rollback copy.
The offline integrity check covered 434 packs. Normal CLI startup on loopback
served seven public trees. The other 21 were inaccessible anonymously.
The authenticated daemon round trip used a separate disposable device.
Repeat after freezing writers, using the guide's volume backup.

- Inventory `sha256:6f76eba02f876800e0a0f09d2aeaabdafee986076716e99a9451d5d204cd7146`
- Reset `sha256:cde1597c12e3f21d91de2d07e041d4c66548c97fc71b48ff04c547eb1479209f`

## Testing the packaged clients

Run the recovery test against each local distribution before publishing.
It uses a temporary Story home, loopback host and disposable device.
The two overrides select the daemon executable for the restart, verifier
and create, read and delete round trip. Set only one at a time.

```sh
STORY_REHEARSE_CLI=/path/to/bin/story bun run test:migration packages/overstoryd/migrations/next/recover.test.ts
STORY_REHEARSE_MAC_APP=/path/to/Story.app bun run test:migration packages/overstoryd/migrations/next/recover.test.ts
```

The December 18 run passed against the packaged Apple Silicon CLI and a
development-signed copy of the Mac app's bundled helper and watcher.
The hardened helper requires the native watcher to have the same signing
team. Ad hoc signatures failed this check. The Mac release script signs
both with the same Developer ID. Repeat on the signed release candidate.

On the restored schema-34 copy, the release settings served maintenance
status and returned 503 for tree discovery. The verifier rejected that
response. The same settings opened the converted copy after the batch.

## Offline check

Run twice on the same stopped, restored schema-34 backup. Compare the
inventory digests. Each run opens the converted database with the host,
checks every tree has exactly one commit and reads its full snapshot.
It stages each tree twice, projecting typed children to JSONL and SQLite,
and compares the rescanned roots and the database's mount bindings.
It starts no listener. Keep the input separate from the running host.

```sh
bun packages/overstoryd/migrations/next/rehearse.ts /path/to/restored-copy
```

On December 17, 2026, two runs on a fresh online snapshot of schema 34
reopened all 28 trees and passed 56 placement and mount checks per run.
The source contained 8,820 accepted commits. Both inventories hashed to
`sha256:1be48ff9dc31fca4c4728050400adb9d3b510e2bc684e04151d2f6148471a843`
and both reset maps to
`sha256:90df727b7c975ed2d39a65950b04022d95ef4c536a492bb053042277d5d46756`.
The host database and pack index were read as SQLite snapshots before
copying the packs. Writers remained active, so take a fresh backup with
writers stopped at cutover.

On December 13 the November 16 archive passed twice after replaying the
previous migration with the historical USL converter and schema packages.
All 28 trees reopened. Both sets of 56 staging checks reproduced every
root and mount. The inventory digest was
`sha256:5f0b0c79f8ed5781e2683900f6f884b4ffb2c26bc181dc86cf18738ee98aab37`. Three distinct legacy schemas needed rewriting.
Only simple fields and separate inverse declarations from that converter
are handled. A rewrite requires the original model fingerprint and every
converted profile must match the persisted facts, including any avatar.
This archive predates subsequent edits on the host.

## Staging a disposable host

To retain the output, give the command an existing private directory outside
the restored source. It creates a unique directory there. Keep the printed
report separate from the staged files.

```sh
bun packages/overstoryd/migrations/next/rehearse.ts /path/to/restored-copy --stage-in /path/to/private-staging
```

The reported `bundle` contains `host/` and `reset.json`. The runner opens the
staged host and checks the converted commit IDs and placement round trips
before writing the inventory. It copies only the converted database and
object store. Protect this directory like a host backup. The reset inventory
covers all trees. Use `readResets` with the report's `resetDigest` and the
specific account's TreeIDs on the operator's machine. Never publish the full
inventory to clients. Discard incomplete directories left by interruption.

For Joe's single home host, export from the stopped copy without opening
Keychain or the live daemon. The file-store setting isolates the command.
No device key is needed.

```sh
STORY_REQUIRE_HOME=1 STORY_HOME=/private/copy STORY_CREDENTIAL_STORE=file \
  bun packages/overstoryd/migrations/next/placement-bases.ts --single-home /private/placements.json /private/folders.json
```

The folder map names the original placed paths and the copied configuration.
Make a second map `copied-folders.json` pointing every TreeID to its disposable
copy. Use this map for rehearsal. At cutover use the stopped originals,
including the original configuration path. Retain both maps privately.

With the old daemon stopped, take an isolated copy of its home with file
credentials. Run the following against that copy for each origin.

```sh
STORY_REQUIRE_HOME=1 STORY_HOME=/private/copy STORY_CREDENTIAL_STORE=file \
  bun packages/overstoryd/migrations/next/placement-bases.ts https://garden.example /private/placements.json
```

An uncertain attempt blocks export. Resume the original client against
the original history so its existing coordinator retries the frozen request.
Recheck a fresh copy after sync. Preserve the old home and host history if
any outcome remains unknown. Export checks the journal and recorded refs.
The later placement scan checks the actual files.

For the cutover rehearsal append `--bases /private/placements.json` to
the staging command. Each Mac placement must match its frozen host head.
A stale placement blocks staging. A changed folder blocks reset adoption.
Resume the old clients and sync before taking a new snapshot if either check fails.

After [preparing the copied schemas](#preparing-placed-schemas), verify every
copied folder against its staged root, including the account configuration.

```sh
bun packages/overstoryd/migrations/next/check-placements.ts <bundle> <resetDigest> /private/copied-folders.json
```

### Separate recovery experiment

Use `--recover-bases /private/placements.json` only on disposable copies
to exercise a device behind the final pre-reset commit. Both options take
a JSON array of the device's recorded
`{ "tree": "...", "ref": "sha256:...", "update": "..." }` values, one per tree.
Staging verifies the tree, root and commit together against the stopped
backup. It includes the converted earlier snapshot in the private inventory
only for lagging trees. This inventory contains historical file contents.
Use a separate bundle per device and keep it on the operator's machine.
The staged daemon checks that the folder still matches its earlier snapshot
before installing the reset and catching up to later commits. Independent ordinary file and page edits on a writable placement
carry forward after a second scan verifies the expected graph. Overlaps,
missing entries, dirty configurations and pending attempts stop recovery. Preserve the folder
and its journal together.

On December 17 two independent staging runs from the November 16 archive
reproduced the 28-tree inventory above and the same reset digest
`sha256:c14138e76e94d50f94003b43e8c5605012020ace41c204dd693e1b50b4b468e0`.
The daemon test starts a separate synthetic staged host with a legacy
profile checkout and a peer edit made after conversion.

## Applying the batch to a disposable copy

Restore a second copy from the same stopped backup. Keep the original
for rollback. Use the independent normal rehearsal’s `resetDigest`.
The first command modifies the second copy in place.

```sh
bun packages/overstoryd/migrations/next/apply.ts /private/second-copy <resetDigest>
bun packages/overstoryd/migrations/next/compare.ts /private/before /private/second-copy
```

The runner recreates the plan and checks its digest before appending
objects. It reopens and verifies those objects before replacing history
and stamping the schema in a single transaction. The original objects
remain in the vault. Repeating the command with the same digest returns
`migrated: false`. Compare the old and new files and mounts before any
new writes. The comparison applies the verified schema spelling conversion
to the old schema files and checks the typed graph against the old log.

On December 17 a read-only Railway snapshot contained 28 trees and 8,821
commits. Two independent in-place conversions on disposable copies produced
identical reports. Restoring the local archive reproduced the inventory
and reset digest. Both comparisons checked 231 files including five schemas.
The converted host’s offline audit verified 434 packs. The local HTTP verifier checked seven public roots. The other 21 were unavailable anonymously. The temporary SQLite
projection bases are isolated by tree, and restored databases can open
without pre-existing WAL sidecars. The source was online during capture.
Repeat with writers stopped before deployment.

- Inventory `sha256:46379936a92f8c734ac8b48eddab6ed20a930bf33f91a406ab10272f4fd58cfd`
- Reset `sha256:ba8276e6d91e6c951dd9d19ffc65fb5116588adc10f7830f147c9e1501549a4a`

## Preparing placed schemas

The December 18 comparison found two changed schema files in one tree.
A disposable placement with those original files matched the expected
manifest after conversion. Repeating the conversion wrote zero files.
An unchanged placement needs no rewrite.

After the guide's Mac backup and writer freeze, map each placed TreeID to
its absolute placement directory in a private JSON object named `folders.json`.
Use the same paths as the authored manifest. Rehearse first with copies
and a manifest recorded on those copies. Use the stopped before and converted
host copies matching the frozen heads. Keep the original manifest for rollback.

```sh
bun packages/overstoryd/migrations/next/placement-schemas.ts before migrated folders.json authored-before.json preview.json
bun packages/overstoryd/migrations/next/placement-schemas.ts before migrated folders.json authored-before.json expected.json --apply
```

The first command checks every affected file. The second replaces only
the verified legacy spelling. Keep all editors stopped. If interrupted,
rerun with a new output filename. Use `expected.json` for the guide's
comparison against `authored-after.json`. A mismatch blocks restart.
For rollback restore the backed-up original schemas too.

## Rehearsing release startup

On a disposable copy after applying the batch, set
`OVERSTORYD_RESET_DIGEST` to the independently reviewed digest and run
`bun run overstoryd serve <copy> --hostname 127.0.0.1 --port 0`. This uses
normal server startup and checks the schema and reset receipt before opening
the listener. A pre-reset database stays in maintenance mode. A different
receipt stops startup.

For the normal Mac control process, prepare a private directory (mode 0700)
with only the verified `reset.json` and a mode-0600 `control.json` containing
`{"origin":"https://<registered-host>","digest":"sha256:<approved digest>"}`.
With the daemon stopped, rename that directory to `~/.story/.state/reset-035`
in the same filesystem. Keep it through restarts. The daemon selects the registered placements
for that origin and authenticates with the existing device. Other hosts
are excluded from this daemon's sync pass. Only use disposable credentials
and placements pointing to a local copy during rehearsal.

## Steps

Run `bun run overstoryd serve --staged <bundle>/host` to open the converted
copy on an ephemeral loopback port. The command prints the URL. Check
`GET /.overstory/health` there before connecting local clients. This mode
requires an existing converted database and refuses Railway deployments.

For a disposable account, the supervisor starts `story-sync --control
--staged --port 0` with a private `STORY_HOME`, `STORY_REQUIRE_HOME=1`
and `STORY_CREDENTIAL_STORE=file`. All placements in that account must
point to disposable folders. Use the synthetic setup in
[node-daemon.test.ts](node-daemon.test.ts). Pipe a single JSON object on
standard input containing `bundle`, `digest` (the independent reset digest),
`trees`, `configurationTree`, `endpoint` (the original loopback host),
`origin` (the converted loopback host) and its short-lived device `token`.
Keep the token out of command arguments and logs. The control service
skips the task runner and uses its own local credential for `POST /v1/sync`.

The live schema is 34. Step 035 is available for rehearsal only.

| Step | Effect on the copy |
| --- | --- |
| 035-node-roots | Start each tree at one converted root, clear document history and point the profile index at its root node. |

`rehearseHost` takes a stopped schema-34 fixture, copies its database and
object store, then converts only the copy. It verifies each log back to the
newest SQLite snapshot or the first change. It checks the count and hash of
the surviving children before writing a fresh log. The database transaction
refuses unresolved conflicts, missing trees and heads changed since planning.

After reopening the destination store, the rehearsal follows every root,
checks object hashes and canonical encodings, and validates the typed
children against the schema. It removes the temporary copy on exit. The
first commit uses the same node history format as subsequent writes. The deployed host cannot read this format of root.

From the repository root, run the migration tests and check a disposable
ordinary folder fixture with the current filesystem scanner.

```sh
STORY_REHEARSE_SWIFT=1 bun run test:migration packages/overstoryd/migrations/next
bun packages/overstoryd/migrations/next/rehearse-folder.ts <fixture-directory>
```

The rehearsal copies the fixture to a temporary directory. It compares every
reconstructed path and file hash against the original manifest and checks all
destination objects for reachability. The staged writer reuses local Markdown
spelling when the logical page is unchanged. A fresh scan of the staged
directory must produce the same node root.

Directory-only nodes use the head acceptance time because the old format
stored no directory times. Shadowed pages, name collisions and typed nodes
with ordinary children require review before conversion.

## Disposable rehearsal on 2026-12-13

The suite created a local host, submitted a typed collection and stopped
the host. Two independent copies produced identical roots. A repeated batch
left the converted database alone. An injected verification failure rolled
back the history reset and schema stamp. SQLite and JSONL placements of the
same ordered collection produced the same converted root. Both projections
were written again from that root and rescanned with a new reader. The suite reopened the
converted database on an ephemeral loopback listener and used the TypeScript
and Swift clients to fetch full and shallow roots and look up typed children.
The converted listener also accepts authenticated ordinary tree edits on the
current head. The suite restarts the host and repeats a request containing an
unchanged result, checks a shorter retry against the later head, and verifies
that a failed guard leaves the completed prefix in place. The worker combines independent page edits.
The suite inspects a competing property write and resolves it without
changing the projected tree. Other ambiguous edits still need integration.
The Swift check runs when `STORY_REHEARSE_SWIFT=1`. No production
backup or installed client was involved.

## Adding a step

1. Write `steps/NNN-<name>.ts` exporting a `MigrationStep` whose `from` is
   the previous step's plus one (the first is 035 from 34), with a `verify`
   for what it promises.
2. Add it to `steps` in `run.ts` and a case to `migrate.test.ts`.
3. Add its row above, with the product change it brings at cutover.
4. Keep the product unchanged until cutover; anything it must stop using
   first lands on `main` on its own.

## Cutover

Use the [common procedure](../README.md#the-procedure) with these batch-specific commands.

- In steps 3 and 5 check the device inventory with `--bases` and the copied
  folders as above. Stop if either differs. Retain the final digest.
- Stage `OVERSTORYD_RESET_DIGEST` with the release in step 6. This branch
  otherwise serves schema 34. Verify maintenance before running step 7.
- In step 7 use `apply.ts /data <resetDigest>` from the renamed batch
  instead of `run.ts`. Compare the report before restarting.
- Before step 8 install the private [control settings](#rehearsing-release-startup)
  and prepare the placed schemas. Pass `--bases /private/placements.json`
  to `verify.ts` so any missing placement fails the check.

The cutover commit bumps `OVERSTORYD_SCHEMA_VERSION`, makes each step's product
change, passes `assertCurrentHostSchema` and `assertHostData` as `run.ts`'s
`finish`, renames this directory to `NNN-<batch-name>/` (NNN the new schema)
and starts a fresh `next/`. Record the rehearsal and the cutover in its README
before the rename.
