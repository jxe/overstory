// The shared cases for drawing views: Supplies' views over a few rows, and views that cover what
// Supplies doesn't, as packages/beetle evaluates them. Story's evaluator runs the same ones.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BeetleError, codeVersion, compileProgram, Evaluator, isSchemaPath, withDefaultView } from "@ovst/beetle";
import type { RowsByTable } from "@ovst/beetle/tables";
import { exampleFiles } from "./beetle-vectors.ts";

export const SCHEMA = "/supplies/data/schema.beetle";
export const ALICE = "tr_alice", BOB = "tr_bob", CARA = "tr_cara";
export const people: Record<string, Record<string, unknown>> = {
  [ALICE]: { name: "Alice", handle: "alice" },
  [BOB]: { name: "Bob", handle: "bob" },
  [CARA]: { name: "Cara", handle: "cara" },
};
export const T = "2026-11-01T00:00:00.000Z";

/** Supplies' rows in its database layout. */
export function rows(): RowsByTable {
  const at = { created: T, modified: T };
  return {
    List: [
      { id: "L1", name: "Rituals", about: "Small *rituals*", visibility: "Public", kind: "Standard", openToEdits: false, owner: ALICE, ...at },
      { id: "L2", name: "Secret", about: null, visibility: "Private", kind: "Standard", openToEdits: false, owner: BOB, ...at },
      { id: "L3", name: "Open", about: null, visibility: "Public", kind: "Standard", openToEdits: true, owner: BOB, created: T, modified: "2026-11-02T00:00:00.000Z" },
    ],
    Practice: [
      { id: "P1", name: "Gratitude", about: "Say thanks", ...at },
      { id: "P2", name: "Walks", about: "Walk together", ...at },
      { id: "P3", name: "Feasts", about: "Eat together", ...at },
    ],
    List_items: [
      { list: "L1", practice: "P2", items_position: 0, ...at },
      { list: "L1", practice: "P1", items_position: 1, ...at },
      { list: "L3", practice: "P3", items_position: 0, ...at },
    ],
    Practice_authors: [
      { practice: "P1", person: ALICE, ...at },
      { practice: "P2", person: BOB, ...at },
      { practice: "P2", person: CARA, ...at },
    ],
    Tag: [{ list: "L1", id: "T1", name: "warm", color: "#f00", ...at }],
    Tag_practices: [{ tag_list: "L1", tag_id: "T1", practice: "P1", ...at }],
    List_reactions: [{ list: "L1", person: BOB, emoji: "👍", ...at }],
    List_contributors: [],
  };
}

/** The examples, with files for what they don't cover. */
export function evalFiles(): Record<string, string> {
  const files = exampleFiles();
  const extra = join(import.meta.dir, "../fixtures/beetle-eval");
  for (const name of readdirSync(extra).sort()) files[`/supplies/${name}`] = readFileSync(join(extra, name), "utf8");
  files[ROWS] = files["/supplies/rows.beetle"]!;
  delete files["/supplies/rows.beetle"];
  files[PEOPLE] = files["/supplies/people.beetle"]!;
  delete files["/supplies/people.beetle"];
  return files;
}

const GAMES = "/games/games/schema.beetle";
/** Rows drawn by the first `view for` that matches, and a table whose key has two fields. */
const ROWS = "/rows/schema.beetle";
/** Fields a schema gives Person. */
export const PEOPLE = "/people/schema.beetle";

const NOW = "2026-11-11T12:00:00.000Z";

interface Case {
  path: string;
  view: string;
  me?: string;
  input?: Record<string, unknown>;
}

const CASES: Case[] = [
  ...[null, ALICE, BOB].flatMap((me): Case[] => [
    { path: "/supplies/Home.beetle", view: "", ...(me ? { me } : {}) },
    { path: "/supplies/List.beetle", view: "", input: { id: "L1" }, ...(me ? { me } : {}) },
    { path: "/supplies/Profile.beetle", view: "", input: { id: BOB }, ...(me ? { me } : {}) },
  ]),
  { path: "/supplies/List.beetle", view: "", input: { id: "nope" } },
  { path: "/supplies/Practice.beetle", view: "", input: { id: "P2" }, me: BOB },
  { path: "/supplies/Practices.beetle", view: "" },
  { path: "/supplies/Today.md", view: "#1", me: ALICE },
  { path: SCHEMA, view: "ByOwner" },
  { path: "/supplies/Feeds.beetle", view: "ListsByOwner", input: { owner: ALICE } },
  { path: "/supplies/Feeds.beetle", view: "OnePractice", input: { id: "P1" } },
  { path: "/supplies/more.beetle", view: "SameOwner" },
  { path: "/supplies/more.beetle", view: "Conditions", me: BOB, input: { who: BOB, since: "2026-11-01T12:00:00.000Z", names: ["Open", "Secret"], minimum: 5 } },
  { path: "/supplies/more.beetle", view: "Shapes" },
  { path: "/supplies/more.beetle", view: "Owners" },
  { path: "/supplies/more.beetle", view: "Controls", me: ALICE, input: { l: "L1" } },
  { path: "/supplies/controls.beetle", view: "", me: ALICE, input: { l: "L1" } },
  { path: "/supplies/expressions.beetle", view: "Values", me: ALICE, input: { l: "L1", n: 3, day: "2026-12-31", moods: ["Very loud"] } },
  { path: "/supplies/expressions.beetle", view: "Values", input: { l: "L2" } },
  { path: "/supplies/drawing.beetle", view: "", me: BOB },
  { path: "/supplies/drawing.beetle", view: "Grouped" },
  { path: "/supplies/drawing.beetle", view: "Named", input: { l: "L1", on: "yes" } },
  { path: "/supplies/drawing.beetle", view: "Inputs", input: { i: "4", n: "1.5", b: "true", d: "2026-01-02", t: "x", l: "L1", p: CARA, v: "Private", tag: { list: "L1", id: "T1" }, many: ["L2", "L3"] } },
  { path: "/supplies/drawing.beetle", view: "Inputs" },
  ...[{ i: 1.5 }, { n: "x" }, { b: 1 }, { d: "2026-13-01" }, { t: 4 }, { l: "no" }, { v: "Some" }, { many: "L1" }].map((input): Case => ({ path: "/supplies/drawing.beetle", view: "Inputs", input })),
  { path: "/supplies/drawing.beetle", view: "Nothing" },
  ...[
    {},
    { q: "slow", open: "true", size: "4", visibility: "Private", shown: "Private", l: "L1", person: BOB, day: "2026-01-02", sortBy: "likes" },
    { q: ["a", "b"], open: "maybe", size: "x", visibility: "Some", shown: "", l: "gone", person: "", day: "someday", other: "1" },
  ].map((input): Case => ({ path: "/supplies/state.beetle", view: "", input })),
  ...["", "a", "zzz"].map((q): Case => ({ path: "/supplies/named-uses.beetle", view: "", me: BOB, input: { q } })),
  { path: "/supplies/named-uses.beetle", view: "", input: { q: "" } },
  ...[ALICE, BOB].map((owner): Case => ({ path: "/supplies/named-uses.beetle", view: "Data", me: BOB, input: { owner } })),
  ...["", "e", "zzz"].map((q): Case => ({ path: "/supplies/lists.beetle", view: "", me: BOB, input: { q } })),
  ...["Writers", "Moving", "Data"].map((view): Case => ({ path: "/supplies/lists.beetle", view, me: ALICE })),
  { path: "/supplies/Notes.md", view: "#1", me: ALICE },
  { path: "/supplies/Notes.md", view: "#2", input: { who: BOB } },
  { path: "/supplies/Notes.md", view: "Shared" },
  { path: "/supplies/Notes.md", view: "#3" },
  ...["#1", "#2", "#3"].map((view): Case => ({ path: "/games/_index.md", view })),
  { path: "/games/all-games.md", view: "#1", me: ALICE },
  { path: "/games/all-lists.md", view: "#1", me: ALICE },
  { path: "/games/authors.md", view: "#1" },
  ...[ALICE, "contact:p1", BOB].map((id): Case => ({ path: GAMES, view: "for:Person", input: { for: JSON.stringify([["id", id]]) } })),
  { path: GAMES, view: "for:Game", me: BOB, input: { for: '[["id","G1"]]' } },
  { path: GAMES, view: "for:Game", me: BOB, input: { for: '[["id","G3"]]' } },
  { path: GAMES, view: "for:List", input: { for: '[["id","L1"]]' } },
  ...["nope", '[["id","nope"]]', '["id"]'].map((key): Case => ({ path: GAMES, view: "for:List", input: { for: key } })),
  { path: ROWS, view: "for:Note", me: ALICE, input: { for: '[["id","N1"]]', tab: "log" } },
  { path: ROWS, view: "for:Note", me: BOB, input: { for: '[["id","N1"]]', tab: "log" } },
  { path: ROWS, view: "for:Note", input: { for: '[["id","N2"]]' } },
  { path: PEOPLE, view: "", me: BOB },
  ...[ALICE, BOB, CARA].map((id): Case => ({ path: PEOPLE, view: "for:Person", me: ALICE, input: { for: JSON.stringify([["id", id]]) } })),
  // A schema with no view of its own is drawn with the one written from its tables.
  ...[GAMES, ROWS, SCHEMA].map((path): Case => ({ path, view: "", me: ALICE })),
  ...["TWO", "nowhere"].map((search): Case => ({ path: GAMES, view: "", me: ALICE, input: { search } })),
  { path: ROWS, view: "for:Slot", input: { for: '[["day","Mon"],["hour",9]]' } },
];

/** What a file's code version covers: itself, the schema above it and everything it uses. */
const USES: Record<string, string[]> = {
  "/supplies/List.beetle": ["/supplies/List.beetle", SCHEMA, "/supplies/mutations.beetle", "/supplies/parts/cards.beetle"],
  "/supplies/mutations.beetle": [SCHEMA, "/supplies/mutations.beetle"],
  "/supplies/Notes.md": ["/supplies/Notes.md", SCHEMA, "/supplies/drawing.beetle", "/supplies/more.beetle", "/supplies/parts/cards.beetle"],
};


/** A collection whose schema has views of its own, some games in it liked. */
export function gameRows(): RowsByTable {
  const at = { created: T, modified: T };
  return {
    Game: [
      { id: "G1", name: "Chess", status: "Polished", description: "For *two*", tags: [], ...at },
      { id: "G2", name: "Go", status: "Draft", description: null, tags: ["board"], ...at },
      { id: "G3", name: "Hex", status: "Draft", description: null, tags: [], ...at },
    ],
    List: [{ id: "L1", name: "Favorites", ...at }],
    List_games: [
      { list: "L1", game: "G2", games_position: 0, ...at },
      { list: "L1", game: "G1", games_position: 1, ...at },
    ],
    Game_authors: [{ game: "G1", person: ALICE, ...at }, { game: "G1", person: "contact:p1", ...at }],
    Game_likes: [{ game: "G2", person: BOB, ...at }],
    List_likes: [],
  };
}

/** Alice and Bob have been given fields, and Cara hasn't. */
export function peopleRows(): RowsByTable {
  const at = { created: T, modified: T };
  return {
    Team: [{ id: "T1", name: "Red", lead: CARA, ...at }, { id: "T2", name: "Blue", lead: ALICE, ...at }],
    People: [
      { id: ALICE, nickname: "Ali", role: "Editor", languages: ["en", "fr"], team: "T1", ...at },
      { id: BOB, nickname: null, role: "Member", languages: [], team: "T1", ...at },
    ],
    People_starred: [{ person: ALICE, team: "T2", ...at }, { person: BOB, team: "T2", ...at }],
    People_follows: [{ person: BOB, follows: ALICE, ...at }],
  };
}

function noteRows(): RowsByTable {
  const at = { created: T, modified: T };
  return {
    Note: [
      { id: "N1", name: "Plan", shared: true, owner: ALICE, ...at },
      { id: "N2", name: "Diary", shared: false, owner: BOB, ...at },
    ],
    Slot: [{ day: "Mon", hour: 9, note: "N1", ...at }],
  };
}

export async function beetleEvalVectors() {
  const files = evalFiles();
  const read = (path: string) => files[path];
  const page = { title: "Notes" };
  const cases = CASES.map((one) => {
    const program = compileProgram(isSchemaPath(one.path) ? withDefaultView(files[one.path]!) : files[one.path]!, { path: one.path, read });
    if (program.check.diagnostics.length) throw new Error(`${one.path}: ${JSON.stringify(program.check.diagnostics)}`);
    const evaluator = new Evaluator(program, { [SCHEMA]: rows(), [GAMES]: gameRows(), [ROWS]: noteRows(), [PEOPLE]: peopleRows() }, { me: one.me ?? null, now: new Date(NOW), page, community: "tr_commons", person: (id) => people[id] ?? null });
    const isData = Boolean(evaluator.declaredView(one.view)?.data);
    try {
      return { ...one, ...(isData ? { data: evaluator.data(one.view, one.input ?? {}) } : { tree: evaluator.view(one.view, one.input ?? {}) }) };
    } catch (error) {
      if (!(error instanceof BeetleError)) throw error;
      return { ...one, error: error.code };
    }
  });
  const versions = await Promise.all(Object.entries(USES).map(async ([file, uses]) => ({ file, uses, version: await codeVersion(new Map(uses.map((path) => [path, files[path]!]))) })));
  return {
    description:
      "Drawing Beetle views (spec 3.1): each case draws the view `view` of the file at `path` for `me` with `input`, over `rows` (in the host's database layout, by schema and table), and gives its `tree`, its `data` for a data view, or the public `error`. `files` is the tree, by logical path. `versions` are code versions, each with the files it covers. Regenerate with `bun tests/support/regenerate-beetle.ts`.",
    now: NOW,
    page,
    community: "tr_commons",
    people,
    files,
    rows: { [SCHEMA]: rows(), [GAMES]: gameRows(), [ROWS]: noteRows(), [PEOPLE]: peopleRows() },
    cases,
    versions,
  };
}
