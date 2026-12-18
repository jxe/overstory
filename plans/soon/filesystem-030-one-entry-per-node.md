# Filesystem 030 logistics and remaining node integration

Use the [migration procedure](../../packages/overstoryd/migrations/README.md#the-procedure)
and [batch runbook](../../packages/overstoryd/migrations/next/README.md).
See [branch evidence](../../status.md#filesystem-030-branch--2026-12-17) for completed checks.

## Steps

1. Check enrollment, account claims, remote pins,
   profile changes, served domains and configuration batches with racing mounts.
   Check proxy watch cancellation, resume and suppression, cache isolation and
   authorization on replay. Audit remaining action callers and protocol fixtures
   before retiring old routes and codecs.
2. Check rendered heading navigation after
   moves and pinned and escaped links across served domains.
3. Verify nested mount relocation and cross-volume installs, SQLite creation,
   removal and schema changes. Compare remaining Beetle fixtures and placement
   schemas with converted models, including inverse membership assignments,
   required fields, storage overrides, ordering and rollback.
4. Rehearse the release builds together on copies. Compare actual Mac placement manifests and frozen heads. Prepare the schema stamp,
   batch directory rename and coordinated host, CLI, Story Sync and Story
   release under [Joe's cutover checklist](../joe.md).
