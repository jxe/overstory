# Filesystem 030 node cutover and remaining compatibility checks

Joe wants one entry per node across Railway, Story Sync and native Story.
Ship the clients together because the new roots start fresh history.
Use the [migration procedure](../../packages/overstoryd/migrations/README.md#the-procedure)
with the [batch commands](../../packages/overstoryd/migrations/next/README.md#cutover).
See [branch evidence](../../status.md#filesystem-030-branch--2026-12-18).

## Release preparation

- Recheck the frozen Mac inventory, journals and copied placements against
  the final host archive. Compare the expected manifest after schema conversion.
- Prepare the schema stamp and batch rename together with the host startup
  switch. Synchronize the release versions and pin the Quagmire release
  containing the tested changes through `68dbe20` in both manifests and the
  editor lock. Recheck the packaged helper after distribution signing.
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
