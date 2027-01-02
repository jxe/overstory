# Apps 020: Story Sync runs mutations and keeps them while offline

**Why and when:** Joe, 2026-11-17: on a placed tree, a mutation applies at once and is sent when
back online, like a row edit. Joe, 2027-01-02: "maybe story sync should be in charge of local
mutations?", then "sounds good" to this split. Story already shows a one-line change at once and
undoes it if the host refuses, on the Mac and the iPhone. That change is lost if Story can't
reach the host. This plan is for the rest: changes made offline, and mutations of more than one
line. It comes after [Apps 011](../soon/apps-011-widgets-in-story.md) step 2.

## Who does what

- **Story** goes on showing one-line changes itself, on every device and tree.
- **Story Sync** runs any mutation on trees placed on the Mac, with the host's own evaluator
  (`packages/beetle`), so Swift never needs the rest of the language.
- **The host** still decides. It runs the call again on its own rows, and its result stands.
- **Trees that aren't placed, and the iPhone,** still need the host. Their actions are disabled
  while offline, as Joe decided on 2026-11-17.

## 1. Run a call on the Mac's copy

- Story Sync takes the same call as the host (`{handle, version, mutationID, input}`) on its
  loopback address, and runs it with `runMutation` over its copy of the rows.
- The rows it changes go into the working copy that views are drawn from, marked as waiting for
  the host. They are kept apart from the accepted rows, so they can be taken out again.
- Story sends a call to Story Sync when the tree is placed, and to the host otherwise.

## 2. Keep calls and send them in order

- Keep **the call**, not the rows it wrote. The host's rules and the rows they read may have
  changed by the time it is sent.
- Write the call durably before showing it as done. Keep the order, including with edits to
  pages and rows in the same tree.
- Send with the same `mutationID`, so a retry never likes twice.
- When accepted rows arrive, run the calls still waiting again on top of them.
- The time and new row IDs are fixed when the call is first made, and sent with it, so a row
  created offline keeps its ID and can be used by the next call.

## 3. When the host refuses

- Take the call's rows out, and run the later ones again without it.
- Show what was undone and why, in Story's list of changes that need attention. The person may
  have left the page long ago.
- If the app's code changed meanwhile (`stale-version`), run the call with the new code when it
  still has the same name and parameters. Otherwise it is refused, as above. An unnamed
  one-line change (`do:12:9`) is found by its place in the code, which may have moved, so keep
  the line itself with the call.

## What the spec needs

These are proposals for Joe, not decisions:

- [Calling views and mutations](../../docs/overstory-spec/2.2-calling-views-and-mutations.md)
  already lets a client run a mutation on its own rows, and says the host's run decides. It
  would gain the call's time and IDs, proposed by the client. Open: how old a time the host accepts.
- [Local copies](../../docs/overstory-spec/4.3-local-copies.md) would gain a section on waiting
  calls: kept before they are shown as done, sent in order, run again over new rows, and a
  refusal kept until the person has seen it.

**Prove it:** the host's mutation tests give the same rows when run by Story Sync. Then, in the
lab: three likes and a new list made offline, a restart of Story Sync, one call the host
refuses, and the rest arriving once each.
