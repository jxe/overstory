import { expect, test } from "bun:test";
import type { NodeIntent } from "@ovst/merge-protocol";
import { mergeBodyIntent } from "../../../packages/overstoryd-merge/src/node-intent.ts";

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
