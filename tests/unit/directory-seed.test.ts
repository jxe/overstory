import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileProgram, Evaluator, formatView, runMutation, type ViewNode } from "@ovst/beetle";

const ME = "tr_me", ALICE = "tr_alice", BOB = "tr_bob", CLUB = "tr_club";
const names: Record<string, string> = { [ALICE]: "Alice", [BOB]: "Robert", [CLUB]: "Book club" };

function evaluator(folder: string, rows: Record<string, Record<string, unknown>[]>) {
  const path = `/${folder}/schema.beetle`;
  const source = readFileSync(join(import.meta.dir, "../../tools/directory-seed", folder, "schema.beetle"), "utf8");
  expect(formatView(source)).toBe(source);
  const program = compileProgram(source, { path, read: () => source });
  expect(program.check.diagnostics).toEqual([]);
  return new Evaluator(program, { [path]: rows as never }, { me: ME, now: new Date("2027-01-02T12:00:00Z"), person: (id) => (names[id] ? { name: names[id] } : null) });
}
const text = (n: ViewNode | string): string => (typeof n === "string" ? n : n.children.map(text).join("|"));
const rows = (tree: Array<ViewNode | string>): ViewNode[] =>
  tree.flatMap((n) => (typeof n === "string" ? [] : n.type === "#row" ? [n] : rows(n.children)));

test("the directory lists each person once, with contacts who have no profile after them", () => {
  const drawn = rows(evaluator("people", {
    Tie: [
      { id: "1", person: ALICE, group: CLUB, kind: "Group", name: "Alice" },
      { id: "2", person: ALICE, kind: "Shared", name: "Alice" },
      { id: "3", person: "tr_zed", kind: "Opened", name: "Zed" },
      { id: "4", person: "contact:c1", kind: "Invited", name: "Carol" },
    ],
    Contact: [{ id: "c1", name: "Carol", notes: "Met at camp" }, { id: "c2", name: "Bob", profile: BOB, notes: "Plays chess" }],
  }).view("", {}));
  expect(drawn.map(text)).toEqual(["|Alice|Book club", "|Bob|", "|Zed", "Carol|"]);
  expect(drawn.map((row) => (row.children as ViewNode[]).find((n) => n.type === "Link")?.props.to)).toEqual([`overstory://${ALICE}`, `overstory://${BOB}`, "overstory://tr_zed", undefined]);
});

test("the directory lists trees by kind, and takes one off with what names it", () => {
  const trees = evaluator("trees", {
    Tree: [
      { id: "tr_garden", title: "Garden", owner: ALICE, kind: "Tree" },
      { id: "tr_beds", path: "/~bob/beds", owner: BOB, parent: "tr_garden", kind: "Tree" },
      { id: ME, title: "Me", owner: ME, kind: "Profile" },
    ],
    Visit: [{ id: "v1", tree: "tr_garden", path: "/", how: "Opened", at: "2027-01-01" }],
    Placement: [{ id: "p1", tree: "tr_beds", device: "Mac" }],
  });
  // Story would list your profile and a placed tree again, so they can't be taken off.
  expect(rows(trees.view("", {})).map(text)).toEqual(["Me", "/~bob/beds|Robert", "Garden|Alice|Remove from List"]);
  const left = runMutation(trees, "remove", { t: "tr_garden" }, { mutationID: "m-1" }).rows["/trees/schema.beetle"]!;
  expect(left.Tree!.map((t) => [t.id, t.parent ?? null])).toEqual([["tr_beds", null], [ME, null]]);
  expect(left.Visit).toEqual([]);
});
