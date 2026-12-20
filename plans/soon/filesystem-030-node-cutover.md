# Filesystem 030 node cutover and remaining compatibility checks

Joe wants one entry per node across Railway, Story Sync and native Story.
Ship the clients together because the new roots start fresh history.
Use the [migration procedure](../../packages/overstoryd/migrations/README.md#the-procedure)
with the [batch commands](../../packages/overstoryd/migrations/035-node-roots/README.md#cutover).
See [branch evidence](../../status.md#filesystem-030-branch--2026-12-18).

## Coordinated cutover

- Recheck the frozen Mac inventory, journals and copied placements against
  the final host archive. Compare the expected manifest after schema conversion.
- Prepare the schema stamp and batch rename together with the host startup
  switch. If the release rebuilds the clients, repeat signature checks and
  the packaged helper recovery test on the binaries that will ship.
- Verify the deployed proxy and shared caches preserve negotiated responses
  and watch cursors. Check heading navigation after moves on served domains.

## Other configurations

- Exercise new account claims, remote membership enrollment, policy changes
  involving remote pins and competing mount changes. Audit remaining action
  callers and fixtures before removing old routes and codecs.
- Test nested placement relocation and cross-volume installs. Handle SQLite
  creation, removal and schema changes before allowing those transitions.
- Compare the remaining Beetle fixtures with converted models, including
  inverse membership assignments, storage overrides and rollback.
