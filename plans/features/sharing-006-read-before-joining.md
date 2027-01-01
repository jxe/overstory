# Sharing 006: Read a shared tree in the browser before joining

**Why and when:** Joe wants to share a tree with someone he has invited, so that they can read it
online before they join with Story (2027-01-01). It also gives a person who taps the link on an
iPhone something to read, where joining isn't built yet
([Sharing 001](sharing-001-join-on-iphone-first.md)). Nothing has to come first.

## Status

- **Effort**: M
- **Risk**: MEDIUM. It adds a browser credential and a new kind of access rule.
- **Depends on**: nothing. [Security 004](../later/security-004-access-link-secrets.md) can reuse
  the browser session built here.

## Decided (Joe, 2027-01-01)

- **Anyone with the link can read.** The invited person proves nothing before reading, so a
  forwarded link works too. Whoever holds the link can already claim the address with it.
- **Reading only.** No commenting or editing before joining, and so no identity either. Story
  creates the identity when the person joins, as it does now.

## What it is like

1. Joe invites `~alice` to a workspace, or to one tree, and sends her the one link he sends today.
2. The invitation page has **Read it now** beside Open in Story.
3. It opens the tree in the browser. Links, images and reloads work. A bar at the top says "You're
   invited as ~alice. Join in Story to edit." and leads back to the invitation page.
4. Alice joins. Her profile takes the invitation's place everywhere it was named, with the access
   Joe chose. The browser then says "You've joined. Open this in Story."
5. If Joe cancels or renews the invitation instead, the next page she opens says it has ended.

## What is there now

- On a converted host, which the live one is, a browser gets a JSON `404` at a reserved address and
  at a private tree. The route for typed nodes in `host.ts` answers before the code that draws the
  invitation page (`renderReservedPage`) and the access-link page (`linkBootstrap`). Seen on
  2027-01-01 by fetching `/~ada` and a private `/~crew` in the converted-host claim test.
- A pending invitation is an entry with `handle` and `inviteDigest` in the community's `members`,
  and in the workspace group's when it is to a workspace. Joining replaces both in one commit
  (`prepareGroupInvitationClaims`). The spec says a pending entry has no access.
- An access rule can't name an invitation, so a tree that no group shares can't be shared with
  someone who hasn't joined.
- Public pages on a converted host link to children under `/@@{tree}~{root}/…`, so a browser
  session has to count there as well as at canonical addresses.
- The host has no cookies.

## Design

**An invitation is a reader.** A request that carries an invitation session may read what the
pending invitee would read once joined, and nothing else:

- a tree with a rule naming a group whose members hold the pending entry;
- a tree with a rule naming the invitation itself (below);
- what `everyone` may read.

Whatever a rule allows, an invitation only reads. It never reads a configuration, and it isn't
accepted for updates, mutations, watches or presence. Views draw as for an anonymous caller who
may read the tree.

**`{invite: <digest>}` in `access.yaml`.** This names one pending invitation in a tree's rules:

```yaml
- who: {invite: "sha256:<hex>"}
  allow: [write]        # what ~alice gets when she joins; until then she reads
```

It matches only while the community holds a pending entry with that digest, so cancelling ends it
with no edit to the tree. Joining replaces it with the new profile in the same commit as the
community's entry. If the tree already has a rule for that profile with the same scope, their
operations are combined. `admin` is not allowed here.

A `{link: <digest>}` rule would need no new form, but it isn't used: it would keep working after
the invitation was cancelled, and a link rule that allows `write` lets its holder write without an
account.

**The browser session.** The invitation page sends the code once, in the body of a same-origin
`POST`, with the tree from the link. The host checks the digest against the pending entries and
that the tree is readable, and answers with a random session ID in a cookie that is `HttpOnly`,
`Secure` and `SameSite=Lax`.

- The host stores the session ID's digest, the invitation's digest and an expiry of 30 days. It
  stores them in its database, not in memory, because a deploy would otherwise end every session.
- Each request checks the invitation again. Nothing is granted by the session alone.
- The cookie counts only on a `GET` with no `Authorization` header, at a canonical address or
  under `/@@`, for pages, files and views. Every other route ignores it.
- Responses read with it are `Cache-Control: private, no-store`.
- Attempts are limited by address, as challenges are.

**Getting back to the invitation.** The bar leads to `/~alice`, which needs the code to offer Open
in Story. The invitation page keeps the link in the browser's local storage for that, and removes
it once the address is no longer reserved. The browser's history holds the same link already, and
only the host's own scripts run on its pages.

**Domains.** A tree served at its own domain would lose the cookie in the redirect, so a request
with an invitation session is answered at the host's address instead.

## Steps

1. **Make the pages work on a converted host.** Draw the invitation page at a reserved address,
   and an HTML page instead of JSON at an address a browser can't read. This is a bug today:
   an invitation link opened in a browser shows an error. It can ship by itself.
   *Check*: a converted-host test fetches a reserved address and a private tree as a browser.
2. **Spec.** [People, devices, and hosts](../../docs/overstory-spec/5.1-people-devices-and-hosts.md):
   a pending invitation may read; the code may also be sent to open a reading session; the link's
   tree need not be a group's workspace. [Placing and sharing](../../docs/overstory-spec/4.2-placing-and-sharing.md):
   the `{invite}` rule, and what joining, cancelling and renewing do to it. The cookie and its
   route are overstoryd's own and go in its docs.
3. **Read `{invite}` everywhere.** The TypeScript and Swift parsers, `resource-policy.ts` and
   `ResourcePolicy.swift`, with shared vectors. Story's share sheet shows such a rule as
   "~alice · Invited". The parsers reject unknown forms, so this has to be released before
   anything writes one.
4. **Host: reading as an invitation.** Access through groups and `{invite}` rules, capped at read,
   and replacing `{invite}` rules when the person joins, as an account or as a placement.
   *Check*: a group's pending invitee reads its workspace and not another private tree; a rule
   allowing `write` still refuses an update; joining turns it into the profile's rule in one
   commit; cancelling and renewing end reading on the next request.
5. **Host: the browser session, the button and the bar.** Show **Read it now** only when the link
   names a tree.
   *Check*, in a real browser: open the link, follow a link to a second page, see an image from
   the private tree, reload, restart the host and reload again. The code is in no request URL,
   cookie or log line. The cookie is ignored by updates and by `/.overstory/` routes.
6. **Share one tree with someone new.** In the share sheet on the Mac, **Invite someone new…**
   takes a handle and Can view or Can edit, reserves the address in the community, adds the
   `{invite}` rule and gives the link. It needs an administrator of both the community and the
   tree. `story invite --tree` does the same when the tree isn't a group's. Renewing an invitation
   updates the rules that name it in the trees the inviter administers.
   *Check*: invite someone to a private tree, read it in a browser, join from a fresh data home and
   edit it.

Steps 1, 2, 4 and 5 are enough for workspaces. Steps 3 and 6, and the `{invite}` parts of 2 and 4,
add single trees.

## Left out

- Commenting or editing before joining (Joe).
- Reading private trees in the browser after joining. That needs a browser sign-in, which is
  [Web 025](../later/story-web-025-story-web.md)'s.
- An invitation reserved for a known profile has no code, so its page has no Read it now. A person
  who has a profile elsewhere can already be named in a rule and read as a visitor.
