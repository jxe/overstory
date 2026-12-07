# Sharing 005: Join a workspace first

**Why and when:** on 2026-12-07 Joe wanted a newcomer's first experience to be joining the
group workspace they were invited to, and only afterwards a prompt to make their own synced
trees. His community will hold several workspace groups, so the invitation, not the community,
says which workspace. Mac first; the iPhone follows in [Sharing 001](sharing-001-join-on-iphone-first.md).

## Status

- **Effort**: M
- **Risk**: MEDIUM. The host's claim edits a second profile (the workspace group's) besides the
  community's, and the invitation link's grammar grows, so old clients can't read new links.
- **Depends on**: nothing.

## Today

The Mac's setup (`swift/StoryApp/StoryOnboarding.swift`): paste the link, type a name, Join.
Then "You're in" with three required steps: a photo, an identity backup, and a folder to sync,
which becomes a private tree under the new account. The host's other trees are an optional
"Also on host" list. Story then opens the new folder. With an identity already on the Mac, the
link becomes a placement (federation, Accepting an invitation as a placement) and Story opens the
person's `~handle` there.

## Decisions

- **A workspace is a tree that a group profile on the host is granted.** Joining it is being a
  member of that group. A workspace group is an ordinary group profile (`type: group`), such as
  `/~mai`.
- **The link names the workspace.** The invitation fragment gains an optional tree path:
  `#overstory-invite=<code>&tree=/~mai/notes` (locators, Invitation links). A link without one
  is an invitation to the community only.
- **One code, two pending entries.** Invite… on a workspace's Share sheet writes the pending
  invitation (`handle` + `inviteDigest`) into the community profile, as today, and the same
  `inviteDigest` alone into the workspace group's `members`. A claim or placement acceptance
  fills in every pending entry with that digest on the host, so the person can read the
  workspace the moment they join.
- **Setup is one screen.** "Join <workspace> on <host>": your name (or "as <name>" with an
  identity on this Mac), Join. Story then places the workspace in `~/Documents/<tree name>` and
  opens it. No photo, backup, or folder is required first.
- **Afterwards, a Finish setting up card** at the foot of the sidebar: Add a photo; Back up your
  identity (stays until done; Joe accepted the risk of moving it out of the gate); Keep your own
  notes in sync, with Choose Folder… and New Tree…, which make a private tree under your account,
  and Not now.
- **Existing users** accept as a placement as today, then Story places and opens the workspace,
  with no setup card.
- **No tree in the link:** Story lists the trees the person can now read and places the one they
  pick, or opens the community if there are none.
- **The invitation web page** leads with the workspace: its script reads the tree from the
  fragment and shows "Join <tree> on <host>"; the host learns nothing new.

## Steps

1. **Spec.** Locators, Invitation links: the optional `&tree=<path>` parameter. Accounts,
   Claiming: a pending entry may stand in any group profile the host holds; a claim fills in
   every one with its digest. Federation: the same for placements. Conformance vectors for the
   new link form.
2. **Host.** `claimInvitationEntry` applies to each group profile on the host that lists the
   digest; claim and placement acceptance edit them with the community's. Tests in
   `tests/unit/overstoryd/invitation-claim.test.ts` and the placement integration test.
3. **Inviting.** Invite Someone New… on a workspace's Share sheet (and `story invite --tree`):
   reserves the handle in the community, adds the digest to the group, shows the link with the tree.
4. **Mac setup.** Parse the tree from the link; the one-screen join; place and open the workspace;
   the tree picker fallback; placements open the workspace too.
5. **Finish setting up card** in the sidebar.
6. **Invitation page** wording.
7. **Check by hand** with a fresh macOS account: an invite to a workspace, join, edit a page the
   inviter sees; then the same with Joe's identity (placement).
