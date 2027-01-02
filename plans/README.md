# Plans

The folder a plan is in is its timing, and nothing else records it (Joe, 2026-11-07):
[`soon/`](soon) is what Joe wants next, features included; [`features/`](features) holds the
other plans for things you would notice in Story; [`later/`](later) and
[`when-needed/`](when-needed) hold the rest, the latter for plans that wait on a trigger ("when
merges bite", "when size hurts") rather than a date. [`federation/`](federation) holds the
plans for trees and apps that span hosts; together they wait for hosts Joe doesn't run
(Joe, 2026-11-17). Plans and their paragraphs here don't say
soon or later; they may say what they come after. A file
is named by its topic and number, such as `soon/release-003-app-store.md`. When a plan's timing
changes, move the file and its paragraph here.

Each plan starts with why Joe wants it and what it comes after; the same paragraph is below. Things only
Joe can do (hand checks on his devices, releases and publishing, go-aheads for live data,
soaks) are in [Joe's to-do](joe.md); undecided work is in
[candidates](candidates.md); proposed additions to the spec are
[spec extensions](spec-extensions/README.md), one file each. Current behavior is in
[status](../status.md). Plans carry no priorities.

## When work is done

A plan holds only work that is left, so it shrinks as it is built (Joe, 2026-11-06):

- **Remove finished steps** in the same commit that finishes them, or as soon as a session
  notices. Record what was built in [status](../status.md) (what, where, how it was checked),
  then delete the step, along with any background, decisions or "as built" notes that only
  served it. Don't strike steps through or mark them done in place.
- **Retitle the plan to what is left.** Rename the file (keep its topic and number), its
  heading, and its paragraph here, so the title names the remaining work, not the original
  goal.
- **Move Joe's items to [Joe's to-do](joe.md):** hand checks, tries on his Mac or iPhone,
  releases, publishing, and go-aheads for live data. A plan doesn't keep them, even as
  "left for Joe".
- **Delete the plan** once nothing else is left: after its evidence is in status and its
  Joe items are in the to-do file. Remove its paragraph here and fix links to it.
- **Small decided tasks** a session can do without Joe go in the plan they came from, or are
  done on the spot. There is no separate list for them.

## Features

What you would notice in Story, as opposed to protocol, host or data plumbing.

**[Schema language 007: edit rows in Story's collection view, and the structured editor](features/schema-language-007-editing-in-the-collection-view.md).**
Joe wants collections edited natively in Story, the People directory first. The write path is
done and in daily use: Story sends row operations through the host on every device, queued
while offline, and the host derives the result (spec 10 §2.2). Left: the queue's loose ends,
every view intent as row operations, simple edits in the view, then the structured editor
(groups, chips, bullets, drag, inline Markdown). The editing half of the split Joe made on
2026-10-28.

**[Agents 004: talk to the agent while it works](features/agents-004-talk-to-the-agent.md).**
After Agents 002's presence messages. The agent asks and Joe answers at its cursor from any
device, and the conversation vanishes like presence; the agent can also show work in progress,
and a task can carry blocks under it. Split from Agents 002 by Joe, 2026-11-07.

**[Agents 005: webhook runners, starting with a claude.ai scheduled task](features/agents-005-webhook-runners.md).**
After Agents 002. Run with the Mac asleep: Story POSTs the run request to a URL, such as a
claude.ai scheduled task's API trigger (still a beta), GitHub Actions or your own server.

**[Agents 006: Codex as a runner](features/agents-006-codex.md).**
After Agents 002. The same runner with `codex exec`; Codex's hooks are weaker, so Story Sync
falls back to the files it sees change.

**[Apps 002: agents beside an app](features/apps-002-agents-beside-an-app.md).**
After Agents 005 and Apps 015's host evaluator. An app's agent page: a visitor talks to it,
and it answers from the app's views and changes data only through the app's Beetle mutations,
as the visitor. Run by the app owner's runner, not overstoryd. A sketch; whose model a
visitor's conversation spends comes first. Moved to features and rewritten 2026-11-16.

**[Live 002: exact carets and selections](features/live-002-exact-carets.md).**
After Agents 001: a Quagmire release that reports and draws exact carets and
selections, for people and agents alike. The wire does not change.

**[Editor 003: suggestions, from people and agents](features/editor-003-suggestions.md).**
Joe wants two representations that mean different things: inline suggestions in the
page as CriticMarkup, and overlay trees that reference a parent tree like a Git branch. Forks
open.

**[People 001: form groups, share with people, and go to any tree](features/people-001-groups-sharing-and-go-to.md).**
Joe wants People to remember everyone and every tree he has come across, and to make forming
groups to share with easy: see whether a group exists, drag people into it, invite whoever is
missing. Phase 1, the directory tree kept by code, is done (2026-10-25,
[status](../status.md#people-directory-tree-picker-and-usl-summaries--2026-10-25)). Left:
forming groups with 007's editor, a person picker, and a Go to… field that finds visited trees and
pages by title, with `overstory://tr_…` links found by asking the directory, then the account
hosts (a side slice for any time). Its share sheet phase was dropped on 2026-11-01 for Sharing 003.

**[Schema language 009: change a collection's schema and keep its rows](features/schema-language-009-schema-changes-keep-the-data.md).**
Nothing carries rows across a schema change yet, so a seed bump empties the People
directory. Beetle tables (from USL) mean migrations between relation forms to be small edits to one declaration.
From the ideas' open questions, 2026-10-28.

**[Filesystem 024: open plain folders on the Mac](features/filesystem-024-open-plain-folders-on-the-mac.md).**
Opening an ordinary folder in the Mac app, and making it into a tree from there, went away
with the daemon's editor path; after setup a new tree needs `story place`. Joe wants this
before the web editor. Mac only; the browser half is an open question in Web 025.

**[Sharing 001: join on an iPhone first, add a Mac later](features/sharing-001-join-on-iphone-first.md).**
An invitation link is usually tapped on a phone, where today it ends at an app that can only
pair with a Mac. Join from the iPhone with the same link, then add a Mac by scanning a code
the Mac shows. After Release 001. It owns what an invitation link does on the iPhone;
People 001 phase 4 owns the iPhone's other link opens.

**[Sharing 005: what's left of joining a workspace first](features/sharing-005-join-a-workspace-first.md).**
Invitation links can name a workspace and the Mac's setup lands in it
([status](../status.md#join-a-workspace-first--2026-12-07)). Left: a founder's first workspace
and the same landing on the iPhone (Sharing 001).

**[Sharing 006: read a shared tree in the browser before joining](features/sharing-006-read-before-joining.md).**
Joe wants someone he has invited to read the tree online before they join with Story. The
invitation itself lets its holder read, and only read, until they join; anyone with the link
can.

**[Sharing 003: New Tree… on the iPhone](features/sharing-003-new-tree-on-the-iphone.md).**
Moving a page to another tree from the share sheet is built on the Mac and the iPhone
([status](../status.md#move-a-page-to-another-tree--2026-11-01)); the iPhone's tree menu still
lacks New Tree…, which needs an administrator device. Three open questions for Joe: one-off
shares, where the MAI tree lives, and Undo for a move.

**[Filesystem 027: the whole namespace on disk](features/filesystem-027-the-whole-namespace-on-disk.md).**
The AFS half of the global namespace: every tree you can read is a path under
`~/Overstory/<host>/…`, fetched when opened, through a File Provider extension on the Mac (and
the Files app on the iPhone). Builds on visitor sessions and read-only placements (2026-11-05).

**[Security 013: row ownership and read rules](features/security-013-row-ownership-and-read-rules.md).**
Rows only their authors edit, and rows hidden from people who may not see them, as access
policy that reads the row (`who: {property: authors}`, one `unless`/`when` predicate, later
value predicates). Device updates are authorized by effect, and the host applies read rules
to every view and `rows` answer. Until then, access is whole-tree. Merged with Schema
language 010 on 2026-11-17.

**[Security 012: get back into an account with the admin's help](features/security-012-get-back-in-with-the-admins-help.md).**
A person who has lost every device gets back in through the host's administrator, as the
spec has it; Joe wants that to be as easy as possible for both. The administrator makes a
link from Story, or approves a request the person sends from the new Mac. Before people
depend on Story enough to lose a Mac.

**[Editor 001: snippets you type or say](features/editor-001-snippets.md).**
Joe asked on 2026-10-24 for TextMate-style snippets in place of template buttons: a page he
edits like any other, such as his standard day outline, that expands where he is when he
picks it from @ or says its name in a pinch recording. Template buttons go away. Forks open:
where a page is marked as a snippet, and exactly what the spoken trigger is.

**[Editor 002: dictate several items in one recording](features/editor-002-dictated-lists.md).**
Joe chose spoken breaks on 2026-10-24: "next item", "next item indented" and an outdent
phrase split one pinch recording into several bullets, so a day plan of time rows and tasks
can be dictated in one go. A recording without commands stays one paragraph.

## Soon

**[Release 003: the iPhone app on the App Store](soon/release-003-app-store.md).** So Story can be found without a TestFlight invitation. A sketch of what review requires: account deletion, report
and block, and policy pages. The sample pages are the reviewer's way in.

**[Apps 011: views and widgets in Story](soon/apps-011-widgets-in-story.md).**
Story reads `.beetle` files and draws views and small apps embedded in pages through view blocks that use `.beetle` files, drawn natively in
SwiftUI (no web view, no React), with state owned by the app, the page or the reader, and draws collections from their views.
Absorbs Apps 001, 003 and 019; an HTML renderer comes later.

**[Schema language 011: retire the older Beetle spellings](soon/schema-language-011-retire-the-older-beetle-spellings.md).**
The code now accepts what the spec's Beetle chapter describes. The schemas
found on Joe's Mac were converted on 2027-01-01. What is left is checking trees that exist only
on the host and other people's directories, a fingerprint fix, and no longer reading the old forms.

**[Schema language 012: `List`, `Section` and `Card`, and no `Column`](soon/schema-language-012-lists-sections-and-groups.md).**
The Beetle chapter replaced `Rows`, `group` and `Column` with `List`, `Section`, `Card` and views of several elements, and the code has them now. What is left is moving a line between
sections in Story, and converting the directory seed and the stored schemas once every Story draws a `List`.

**[Live 003: presence on the tree's watch](soon/live-003-presence-on-the-watch.md).**
One stream per tree in place of two, with presence as an option on the watch and its POSTs at the
tree's own address. Joe decided on 2026-12-31. The spec already describes it.

**[Protocol 004: objects and conflicts at their new addresses](soon/protocol-004-objects-and-conflicts-at-their-new-addresses.md).**
Objects are read by hash alone, and conflicts at the tree's own address; then the old routes go. With
or after Live 003. Joe decided on 2027-01-01. The spec already describes it.

**[Filesystem 030 compatibility checks after cutover](soon/filesystem-030-node-cutover.md).**
Check additional configurations and node object collection.

## Later

**[Apps 014: client plugins](later/apps-014-client-plugins.md).** A sketch: mutations
written in code that write only session tables, run by `every` and `on key` lines, with
views drawing the rows (a built-in `Canvas` for games). After Apps 015.

**[Apps 020: Story Sync runs mutations and keeps them while offline](later/apps-020-mutations-offline.md).**
Story shows one-line changes at once and loses them without a host. On trees placed on the Mac,
Story Sync would run any mutation on its copy, keep the calls, and send them when back online
(Joe, 2026-11-17 and 2027-01-02). After Apps 011's step 2.

**[Apps 018: shaders](later/apps-018-shaders.md).** A sketch: WGSL shaders as values an
element draws with (`fill`, `distort`, `effect`), fed by Beetle values. With Apps 014.

**[Apps 017: runners for data work](later/apps-017-data-runners.md).** A sketch: runners
(devices of your account, present or webhook) also handle data events: feeding data in,
acting on changes, computing derived fields. Code never runs in the host. After Agents 005.

**[Apps 021: write Markdown inside a view](later/apps-021-write-markdown-inside-a-view.md).**
`<Markdown do={g.notes = _} />`, with Story's editor working anywhere in a view, several to a page.
The language and host half was built and taken out again; what is left is mostly focus and
scrolling in Quagmire. After `panel for`.

**[Apps 010: activation and lending](later/apps-010-activation-and-lending.md).**
Beetle views and mutations run on the host as an activated app under an execution token with
lenders, not as their caller; author and user authority declared together (from Apps 006,
dissolved 2026-11-16); revocation; first-run consent in Story writes `apps.yaml`.

**[Schema language 008: port excellences and supplies-remake to Story](later/schema-language-008-port-excellences-and-supplies.md).**
Joe wants the excellences document and supplies-remake to run natively in Story instead of on
Supabase. Split out of Schema language 002 on 2026-10-25; it needs 007's editor and Security
013's row ownership.

**[Web 025: Story for the web](later/story-web-025-story-web.md)**, with its
[surface inventory](later/story-web-surfaces.md). For sharing with others: people without the Mac
or iPhone app need a way to read and edit a tree.

**[Security 004: access links without leaking secrets](later/security-004-access-link-secrets.md).**
When Joe shares by link, alongside Web 025: an access link must not leak its secret into
URLs, history or logs. Nothing is in production yet, so until then the spec carries the
requirement.

**[overstoryd 016: richer choice review](later/merge-016-choice-review-extensions.md).**
Things a real choice review may need: safe binary previews, long sources, visible whitespace,
a freshness policy so unrelated updates don't force a renewed review, explanations of moves
and deletions, combination previews, and bulk and offline resolution. Joe made the ideas item
a plan on 2026-10-28; take each when a real review needs it.

**[overstoryd 007: page history](later/history-007-page-history.md).**
`story changes <page> --day yesterday` lists what was added to and deleted from a page; then
History with Restore, agent runs in History with Undo Run, and blame naming who submitted each
line and the agent ("Joe · Claude"). All of it reads Performance 004's provenance index rather
than stored versions. Merged from overstoryd 006 and 007 on 2026-11-07.

**[Postgres 001: collections backed by Postgres, and SQLite projections of them](later/postgres-001-postgres-backed-collections.md).**
Longer term. For now the point is that the design shows Postgres backings, SQLite projections
and moving a collection between representations are possible. Five plans until 2026-11-01,
when Joe had them rewritten as one against logical collections.

**[Performance 009: a Story Sync scan skips unchanged folders](later/performance-009-skip-unchanged-subtrees.md).**
Markdown is trusted by its stat tuple since 2026-11-17, so a scan reads only changed files
(5,000 notes: 1.15 s to 70 ms), but it still lists every directory and stats every file.
Left: adopt the last hash of a folder the watcher saw no events in, once a scan can't run
ahead of the watcher.

## When needed

**[Clients 002: coalesce moves with edits, selections, copies and undo](when-needed/merge-002-coalesce-moves-with-edits-copies-and-undo.md).**
When edit bursts are still large: real journals or network logs show requests well over a few
KB from moves with edits, selections, copies or undo. Typing bursts and runs of moves already
compose (2026-11-07); left are those cases, each in the Swift and TypeScript clients with shared
examples and host merge evidence.

**[Native 008: copies with changes and compound undo](when-needed/merge-008-copies-with-changes-and-compound-undo.md).**
When merges bite: a real concurrent edit reviews or loses a copy, paste or undo that should
have merged. Needs a new Quagmire release.

**[Apps 020: Beetle views rerun only for changes they read](when-needed/apps-020-views-follow-the-change-feed.md).**
When a tree's open views measurably rerun too often: view streams follow the change feed with
their own cursor.

**[Native 006: sparse iOS placement](when-needed/performance-006-sparse-ios-placement.md).** When size hurts:
a tree too big to place on the iPhone in one download.

**[overstoryd 015: explain automatic resolutions and clear reconciled choices](when-needed/merge-015-resolve-reconciled-choices.md).**
When a conflict that later work already reconciled shows up again. Joe encountered a whole-tree conflict after moving blocks into a new page. Later
accepted edits already produced the intended contents, but the conflict remained
and its cards showed only older alternatives. overstoryd should clear choices it can
prove reconciled, and Story should explain the current result and make explicit
resolution easy.

**[overstoryd 017: more formats as elements, choices named by block, and the cases still open](when-needed/merge-017-more-formats-and-open-cases.md).**
When a real edit in one of these formats, or one of the open cases, goes to review. After the 2026-10-31 todos conflicts, Joe asked for one merge model instead of a growing list
of allowances. Markdown merges as blocks and JSON, YAML, TOML and CSV as elements since
2026-11-01 ([status](../status.md#merge-as-blocks-and-elements--2026-11-01)). Left: JSONL,
XML/HTML/CSS and code as elements, choices named by the blocks they cover, then the menu of
cases that still go to review, which was overstoryd 014 until Joe folded it in on 2026-11-01.

**[Blood 001: Beetle in Blood, then try the host](when-needed/blood-001-beetle-then-the-host-in-blood.md).**
When Blood's own SQLite can run Beetle's queries and the host's snapshots. Joe wants Swift, Blood
and a little web TypeScript in the end: Beetle first, as its own repo used from Swift and
TypeScript, then trial ports of overstoryd, the merge sidecar, Story Sync and the CLI, compared
with the originals before deciding on the rest (Joe, 2027-01-01).

## Federation

Trees, accounts and apps that span hosts. Placements on other hosts and visitor sessions
work today (trusting a profile's home host over HTTPS); these plans wait until apps or
profiles span hosts Joe doesn't run.

**[Apps 008: app approvals and lending on placement hosts](federation/apps-008-app-approvals-on-placement-hosts.md).**
Part of the lending test: an app approved at a profile's home host should work on its
placement hosts too. With Apps 010.

**[Apps 009: code on one host using access held on another](federation/apps-009-cross-host-delegation.md).**
After Apps 008, once apps span hosts: a Beetle view on one host reading a collection held on
another. Absorbed the "executable data across servers" spec extension on 2026-11-16. A design
sketch; no timing yet.

**[Security 010: signed profile statements](federation/security-010-signed-profile-statements.md).**
When a host Joe does not control is involved, or a home host must be left behind: signed
statements replace trusting the home host over HTTPS.

## Groups

Some plans cover different stages of the same work. They stay separate files because their
proofs and release boundaries differ, and they share examples rather than duplicate tasks.

### Merge improvements

Editor intent, client publication, host merging and conflict review. [Native 008](when-needed/merge-008-copies-with-changes-and-compound-undo.md)
supplies truthful command evidence; [Clients 002](when-needed/merge-002-coalesce-moves-with-edits-copies-and-undo.md)
can simplify that evidence after it exists, and must not invent missing copy or move identity;
[overstoryd 017](when-needed/merge-017-more-formats-and-open-cases.md) must support an emitted
operation form before a client that emits it is installed; [overstoryd 015](when-needed/merge-015-resolve-reconciled-choices.md)
clears choices later work has reconciled; [Editor 003 part 3](features/editor-003-suggestions.md#part-3-merge-notes)
gives every automatic outcome its explanation (merge notes), which 015's authority resolutions
and 017's "merge with a note" cases wait for. The numbers are identifiers, not an execution order. History and provenance support
explanation but do not improve merge decisions; [overstoryd 016](later/merge-016-choice-review-extensions.md)
extends the choice review; Web 025 owns rebuilding the web reviewer;
merge replay cost was Performance 004 (closed), and large collections merge as the host's
row log since Performance 007. The [testing candidates](candidates.md#testing)
include editor alignment and round-trip characterization.

### History and revisions

[overstoryd 007](later/history-007-page-history.md) holds page changes, History and restore,
agent runs, and line provenance, all read from the provenance index. Merge explanations can
link to this history; their provenance proofs and conflict rules stay with merge work.

### Performance

Latency, transfer size and storage overhead: take a plan when its stated problem occurs, and
measure both the benefit and the cost to correctness, recovery and offline use.
[Performance 009](later/performance-009-skip-unchanged-subtrees.md) and
[Native 006](when-needed/performance-006-sparse-ios-placement.md) are the plans; the
provenance index ([Performance 004](https://github.com/jxe/arbor/blob/4844b1c/plans/soon/performance-004-provenance-index.md), closed), the object journal and
object packing are live. Client
coalescing also reduces wire traffic but stays with merge work. [Performance candidates](candidates.md#speed)
collects measured leads that are not yet plans.
