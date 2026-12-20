import { expect, test } from "bun:test";
import type { NodeIntent } from "@ovst/merge-protocol";
import { mergeBodyIntent, mergePageIntent } from "../../../packages/overstoryd-merge/src/node-intent.ts";

type Branch = [string, NodeIntent["bodies"][number]["peer"]];
function both(base: string, first: Branch, second: Branch, expected?: string) {
  for (const [left, right] of [[first, second], [second, first]] as const) {
    const result = mergeBodyIntent(Buffer.from(base), Buffer.from(left[0]), Buffer.from(right[0]), left[1], right[1]);
    expect(result?.toString()).toBe(expected);
  }
}

test("identical snapshots with different move histories place the edit on opposite twins", () => {
  const peer: Branch = ["AXAB", [{ start: 1, end: 1, size: 1 }]];
  const edit: Branch = ["ZAB", [{ start: 0, end: 1, size: 1 }]];
  both("AAB", ["ABA", [{ start: 0, end: 1, offset: 2 }]], edit, "ABZ");
  both("AAB", ["ABA", [{ start: 1, end: 2, offset: 2 }]], edit, "ZBA");
  both("AAB", ["ABA", [{ start: 0, end: 1, offset: 2 }]], peer);
});

test("a replacement and later typing follow two cuts with UTF-8 byte offsets", () => {
  both("aTea!bc", ["cabTea!", [
    { start: 1, end: 5, offset: 3 }, { start: 2, end: 3, offset: 0 },
  ]], ["a☕ hot!bc", [{ start: 1, end: 4, size: 3 }, { start: 4, end: 4, size: 4 }]], "cab☕ hot!");
});

test("a copy has its own identity, a deleted occurrence cannot redirect to a survivor", () => {
  const peer: Branch = ["bxa", [{ start: 0, end: 1, size: 1 }]];
  both("axa", ["aaxa", [{ start: 0, end: 0, size: 1 }]], ["axa!", [{ start: 3, end: 3, size: 1 }]], "aaxa!");
  both("axa", ["aaxa", [{ start: 0, end: 0, size: 1, copy: true }]], peer, "abxa");
  both("axa", ["axaa", [{ start: 3, end: 3, size: 1 }]], peer, "bxaa");
  both("axa", ["xa", [{ start: 0, end: 1, size: 0 }]], peer);
  both("axa", ["ax", [{ start: 2, end: 3, size: 0 }]], peer, "bx");
});

test("no match on incomplete evidence or a selection spanning a cut", () => {
  both("abcd", ["cdab", [{ start: 0, end: 2, offset: 2 }]], ["aXd", [{ start: 1, end: 3, size: 1 }]]);
  both("abcd", ["dcab", [{ start: 0, end: 2, offset: 2 }]], ["Xbcd", [{ start: 0, end: 1, size: 1 }]]);
});

test("two transfers through an intermediate page preserve the edited twin and page edges", async () => {
  const base = ["abcabc", "middle", "last"];
  const moved = ["abc", "middle", "lastabc"];
  const edited = ["+aBcabc", "middle", "last!"];
  const paths = [["a"], ["b"], []];
  const transfers = [
    [{ start: 0, end: 3, offset: 0, to: ["b"], order: 0 }],
    [{ start: 0, end: 3, offset: 4, to: [], order: 1 }],
    [],
  ];
  const typing = [
    [{ start: 1, end: 2, size: 1 }, { start: 0, end: 0, size: 1 }],
    [],
    [{ start: 4, end: 4, size: 1 }],
  ];
  for (const moveFirst of [true, false]) {
    const snapshots: Record<string, string[]> = { base, peer: moveFirst ? moved : edited, incoming: moveFirst ? edited : moved };
    const result = await mergePageIntent({ base: "base", peer: "peer", bodies: paths.map((path, i) => ({
      path, peer: (moveFirst ? transfers : typing)[i]!, prefix: [], incoming: (moveFirst ? typing : transfers)[i]!,
    })) }, "base", "peer", "incoming", async (root, path) =>
      Buffer.from(snapshots[root]![paths.findIndex(p => p[0] === path[0])]!));
    expect(result?.projection).toBeDefined();
    expect(paths.map(path => result?.bytes.get(JSON.stringify(path))?.toString())).toEqual(["+abc", "middle", "lastaBc!"]);
    // A writer starting at the first accepted branch sees the merged
    // transition in that branch's coordinates, never the other author's.
    const projection = result!.projection!;
    snapshots.merged = ["+abc", "middle", "lastaBc!"];
    snapshots.later = moveFirst ? ["abc", "middle", "lastabZ"] : ["+aBZabc", "middle", "last!"];
    const again = await mergePageIntent({ base: "peer", peer: "merged", bodies: paths.map((path, i) => ({
      path, prefix: [],
      peer: projection.flatMap((op, order) => op.path[0] === path[0] ? [{ ...op.edit, order }] : []),
      incoming: i === (moveFirst ? 2 : 0) ? [{ start: moveFirst ? 6 : 3, end: moveFirst ? 7 : 4, size: 1 }] : [],
    })) }, "peer", "merged", "later", async (root, path) =>
      Buffer.from(snapshots[root]![paths.findIndex(p => p[0] === path[0])]!));
    expect(paths.map(path => again?.bytes.get(JSON.stringify(path))?.toString())).toEqual(["+abc", "middle", "lastaBZ!"]);
  }
});

test("independent cuts commute, matching cuts collapse and competing placements stay in review", () => {
  const tea: Branch = ["ACDEB", [{ start: 1, end: 2, offset: 4 }]];
  both("ABCDE", tea, ["DABCE", [{ start: 3, end: 4, offset: 0 }]], "DACEB");
  both("ABCDE", tea, tea, "ACDEB");
  both("ABCDE", tea, ["BACDE", [{ start: 1, end: 2, offset: 0 }]]);
  // Two different items landing in the same gap have no unique order.
  both("ABCDE", tea, ["ABCED", [{ start: 3, end: 4, offset: 4 }]]);
});

test("different copies of the same text can move independently", () => {
  both("AXCXD", ["ACXDX", [{ start: 1, end: 2, offset: 4 }]],
    ["XAXCD", [{ start: 3, end: 4, offset: 0 }]], "XACDX");
});

test("a second move does not turn a competing deletion into permission to resurrect a bullet", () => {
  both("ABCDE", ["ACDEB", [{ start: 1, end: 2, offset: 4 }]],
    ["DACE", [{ start: 3, end: 4, offset: 0 }, { start: 2, end: 3, size: 0 }]]);
});

test("all single-bullet move pairs on five lines agree with an exhaustive ordering oracle", () => {
  const base = "ABCDE";
  const moves: { item: string; branch: Branch }[] = [];
  for (let start = 0; start < base.length; start++) {
    for (let offset = 0; offset < base.length; offset++) {
      if (start === offset) continue;
      const lines = [...base];
      const item = lines.splice(start, 1)[0]!;
      lines.splice(offset, 0, item);
      moves.push({ item, branch: [lines.join(""), [{ start, end: start + 1, offset }]] });
    }
  }
  function permutations(lines: string): string[] {
    return lines ? [...lines].flatMap(item => permutations(lines.replace(item, "")).map(rest => item + rest)) : [""];
  }
  // Enumerate possible outputs independently of the piece algorithm.
  // Each writer's order must survive except for the other writer's cut.
  const orders = permutations(base);
  for (const [i, a] of moves.entries()) for (const b of moves.slice(i)) {
    const valid = orders.filter(order => a.item === b.item
      ? order === a.branch[0] && order === b.branch[0]
      : order.replace(b.item, "") === a.branch[0].replace(b.item, "") &&
        order.replace(a.item, "") === b.branch[0].replace(a.item, ""));
    both(base, a.branch, b.branch, valid.length === 1 ? valid[0] : undefined);
  }
});
