# Protocol 004: objects and conflicts at their new addresses, and the old routes removed

**Why and when:** Joe looked over every endpoint on 2027-01-01. Everything about one tree is now
read at the tree's own address, and `/.overstory/` is for the host and the account. Two routes in
the spec were still in the old style, so the spec is ahead of the code until this is built. Do it
with or after [Live 003](live-003-presence-on-the-watch.md), which moves presence the same way.

## Status

- **Effort:** S to M.
- **Risk:** MEDIUM. Every client reads objects, and installed apps keep using the old routes until
  they are updated.
- **State:** TODO.

## The change

Spec: [An object by hash](../../docs/overstory-spec/1.3-reading.md#an-object-by-hash) and
[Reading conflicts](../../docs/overstory-spec/4.4-conflicts.md#reading-conflicts).

| Today | Spec |
|---|---|
| `GET /.overstory/trees/{TreeID}/objects/{hash}`, for a caller who can read the tree | `GET /.overstory/objects/{hash}`, for anyone |
| `GET /.overstory/trees/{TreeID}/conflicts?commitId=C` | `GET /@@{TreeID}?commit=C` with `Accept: application/vnd.overstory.conflicts+json` |

## 1. Host

In `packages/overstoryd/src/host.ts`:

- Add both routes, and let them through the check near the top of `answer` that lists what a
  converted host serves. A route missing from that list answers `405` on the live host while the
  tests of unconverted hosts still pass; that is how presence broke at the schema 35 cutover.
- The object route takes no account of who is asking. It answers with
  `Cache-Control: public, max-age=31536000, immutable`, and `404` with `no-store`.
- **Before the object route opens to everyone,** check that no response gives a caller the hash of
  something they can't read: scoped reads, conflict pages, view results, error details and logs.
- `after` on `/@@{TreeID}` is a commit ID for a watch and a page token for conflicts. `Accept`
  decides which.
- Raise `HOST_PROTOCOL` by one, shared with Live 003 if both ship together. Keep the old two routes
  until the clients have moved.

**Verify:** on a converted host, in `packages/overstoryd/migrations/035-node-roots/`: an object
reads without a token and after access is withdrawn; conflict pages match the old route's.

## 2. Clients

`packages/protocol/src/transport.ts`, Swift's `ProtocolClient`, and Story Sync's loopback reads
(`packages/story-sync/src/read-http.ts`). A client reads the host's protocol level first and uses
the old routes below the new one. `ProtocolClient.swift` also finds the tree in a path that starts
with `/.overstory/trees/`, which an object request no longer has. Story Sync's loopback object
route stays behind its caller token, since it serves files on the device.

## 3. Remove the old routes

The live host already refuses `/.overstory/trees/{TreeID}` and its `/updates`, `/watch`,
`/snapshots`, `/views` and `/mutate`, and `/.well-known/overstory`. Only unconverted hosts in tests
still serve them.

- Delete them from `host.ts` after moving the tests and Story Sync's loopback server, which
  rewrites `/@@` requests to the old paths inside itself.
- `locator-pins.ts` still describes `/.well-known/overstory` in a comment. `host.ts` and
  `directory.ts` still give `/.overstory/trees/{TreeID}` as a tree's `endpoint`, and one redirect
  points there.
- Update the protocol sketch in [the introduction](../../docs/getting-started/intro.md), the
  [Story Sync API](../../docs/implementing-sync-services/story-sync-api.md) and the
  [protocol architecture note](../../docs/architecture/protocol/README.md).
- Remove the old object and conflict routes once the installed apps are updated and the host logs
  no use of them.
