# Implementing sync services

Overstory hosts accept and serve tree state. Synchronizing clients retain their
own working trees and publish durable changes. Story Sync is the reference local
filesystem synchronizer, with a separate loopback API for local clients.

## Shared contracts

1. Start with the [data model](../overstory-spec/1.1-data-model.md) and [reading](../overstory-spec/1.3-reading.md) for objects, accepted updates, exact retries, and observation.
2. Implement [People, devices, and hosts](../overstory-spec/5.1-people-devices-and-hosts.md), [Placing and sharing a tree](../overstory-spec/4.2-placing-and-sharing.md), and [locator resolution](../overstory-spec/1.2-urls.md).
3. For synchronizing clients, follow [working trees](../overstory-spec/4.3-local-copies.md), the [update machine](update-machine.md), and [updates and merging](../overstory-spec/1.4-updates-and-merging.md).
4. Verify against the [portable conformance fixtures](../overstory-spec/conformance/README.md) and [cross-language protocol gate](../../DEVELOPMENT.md#verification).

## Implementation guides

- [The update machine and its coordinator](update-machine.md): reference reducers, durable requests, watching, recovery, and timing.
- [Local placements](local-placements.md): reference YAML layout and platform working-tree ownership.
- [Porting the client library](porting-a-client.md): the seven modules, the three ways to hold a tree, the order to build them, and their conformance files; `bun tools/client-parity.ts` compares TypeScript and Swift.

## Reference services

- [Story Sync REST API](story-sync-api.md): loopback status, trees, the standard reads, accounts, held changes, and observation; includes reference fixture pointers.
- [Story Sync architecture](../architecture/story-sync/README.md): placed-folder ownership, daemon services, and private state.
- [Client stack](../architecture/client-stack/README.md): retained requests and conflict recovery.
- [overstoryd architecture](../architecture/overstoryd/README.md): authoritative acceptance, the merge sidecar, Beetle views and mutations, and durability.
- [Deploying overstoryd](../../packages/overstoryd/deploy/README.md) and [migrations](../../packages/overstoryd/migrations/README.md): operating the reference host.

Use [status](../../status.md) for implementation coverage. Portable requirements
belong in the specification; service internals belong in architecture.
