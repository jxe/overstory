# Live 003: presence on the tree's watch

**Why and when:** Joe decided on 2026-12-31 to merge the watch and presence streams. Story opens
both for every tree it can edit, and Story Sync opens both for every placed tree, so one placed
tree open in Story normally means four streams from the Mac to the host. This makes it two, and
puts everything about a live tree at the tree's own address. The spec already describes it, so
the spec is ahead of the code until this is built. Comes after nothing.

## Status

- **Effort:** M.
- **Risk:** MEDIUM. It changes how every client follows a tree, and installed apps keep using the
  old routes until they are updated.
- **State:** TODO.

## The change

Spec: [The watch stream](../../docs/overstory-spec/4.1-watching.md#the-watch-stream),
[Presence events](../../docs/overstory-spec/4.1-watching.md#presence-events) and
[Changing an entry](../../docs/overstory-spec/4.1-watching.md#changing-an-entry).

| Today | Spec |
|---|---|
| `GET /.overstory/trees/{TreeID}/presence[?visible=false]` | `GET /@@{TreeID}?presence=visible` or `presence=hidden`, on the watch |
| `POST /.overstory/trees/{TreeID}/presence/{PresenceID}` | `POST /@@{TreeID}?presence={PresenceID}` |
| `POST …/presence/{PresenceID}/messages` with `{ to, body }` | the same POST, with `{ message: { to, body } }` |

## 1. Host

In `packages/overstoryd/src/host.ts` and `presence.ts`:

- Let the watch join the `PresenceHub` when `presence` is given, and write both kinds of event to
  one stream. They already share admission, the authorization tick and the keepalive.
- Keep the queues apart: presence keeps only the latest pending event about each peer, and a
  `tree.update` is never dropped to make room for it.
- Leave the roster on every way the stream can end, `resync-required` included.
- Check for `presence` on `POST /@@{TreeID}` before reading the body as an update.
- Refuse `presence` from an execution token (`403`), and `agent`, `device` or `runner` without
  `presence` (`400`).
- Add the new presence requests to the check in `host.ts` that lists what a converted host serves,
  and test them on a converted host.
- Raise `HOST_PROTOCOL` to 3. Keep the old routes working on the same hub, so old and new clients
  see each other.

**Verify:** a watch without `presence` sends the same bytes as before and lists nobody; old and
new clients appear in one roster; a slow reader loses no update; a resync leaves and rejoins.
Add conformance fixtures for a stream that mixes both kinds of event.

## 2. Clients

- **Protocol libraries** (`packages/protocol/src/transport.ts` and Swift's `ProtocolClient`): the
  watch takes the presence options and yields both kinds of event. A client reads the host's
  protocol level first, because an older host ignores `presence` without saying so. Below
  level 3 it uses the old routes.
- **Story:** `HostWatchRunner` and `HostPresence` share one stream. Turning "Show me to others"
  on or off reopens it after the last update applied.
- **Story Sync:** the folder watch carries the runner's entry. Turning the runner on or off
  reopens the watch, and the runner must still be offered when folder sync is paused.
- **Agents:** one stream for each agent, with `objects=none`, ignoring updates.
- **Story Sync's loopback watch** serves local readers and must refuse `presence`, since presence
  goes to the host.

**Verify:** with one placed tree open in Story, the Mac holds two streams to the host. Carets,
runners and "Show me to others" work between two devices, one of them on the old routes.

## 3. Retire the old routes

Once Joe's installed apps and Story Sync are updated and the host logs no use of the old routes,
remove them and update the [architecture note](../../docs/architecture/overstoryd/presence.md).
