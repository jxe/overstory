import { test, expect } from "bun:test";
import { decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot, encodeNodeDirectory, encodeNodeProperties,
  encodeNodeRoot, hashObject, type NodeDirectory, type PageProperty } from "@ovst/protocol";
import { mergeNodeRoots } from "../../../packages/overstoryd-merge/src/node-merge.ts";

function fixture() {
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  const meta = { created: 1, modified: 2 };
  function page(properties: PageProperty[], modified: number, text = "") {
    return { properties: put(encodeNodeProperties({ type: "page", properties, body: new TextEncoder().encode(text) })!),
      meta: { ...meta, modified } };
  }
  function tree(entries: NodeDirectory) {
    return put(encodeNodeRoot({ meta, children: put(encodeNodeDirectory(entries)) }));
  }
  async function merge(base: NodeDirectory, left: NodeDirectory, right: NodeDirectory, hidden: string[][] = []) {
    const result = await mergeNodeRoots(tree(base), tree(left), tree(right), async h => objects.get(h)!, hidden);
    for (const [key, bytes] of result.objects) objects.set(key, bytes);
    const root = decodeNodeRoot(objects.get(result.root)!);
    const entries = decodeNodeDirectory(objects.get(root.children!)!);
    const child = entries.page!;
    if (!("properties" in child)) throw new Error("Missing properties");
    const { properties, body } = decodeNodeProperties(objects.get(child.properties!)!);
    return { entries, decisions: result.nodeProperties, properties, text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(body) };
  }
  return { page, merge };
}

test("sibling changes preserve field order, null and independent edits through a nested property conflict", async () => {
  const { page, merge } = fixture();
  const base = { page: page([["title", "Draft"], ["note", null]], 2) };
  const left = { page: page([["title", "One"], ["note", null], ["left", 1]], 5), a: page([["a", true]], 3) };
  const right = { page: page([["title", "Two"], ["right", 2]], 4), b: page([["b", true]], 3) };
  const result = await merge(base, left, right);
  expect(result.decisions).toEqual([{ path: ["page"], property: "title" }]);
  expect(result.entries.page).toMatchObject({ meta: { created: 1, modified: 5 } });
  expect(result.entries.a).toEqual(left.a);
  expect(result.entries.b).toEqual(right.b);
  expect(result.properties).toEqual([["title", "One"], ["left", 1], ["right", 2]]);
});

test("an edit racing deletion cannot silently discard a page", async () => {
  const { page, merge } = fixture();
  const base = { page: page([["title", "Draft"]], 2) };
  await expect(merge(base, { other: base.page }, { page: page([["title", "New"]], 3) })).rejects.toThrow("retained decision");
});

test("independent page edits merge in either arrival order without changing the original bytes", async () => {
  const { page, merge } = fixture();
  for (const [base, first, second, expected] of [
    ["One\nTwo\n", "Morning\nOne\nTwo\n", "One\nTwo\n- Tea ☕\n", "Morning\nOne\nTwo\n- Tea ☕\n"],
    ["café\r\nβeta", "café\r\nβeta", "café\r\nζeta", "café\r\nζeta"],
    ["a\nkeep\nb\n", "keep\nb\n", "a\nkeep\n", "keep\n"],
  ] as const) {
    for (const [left, right] of [[first, second], [second, first]] as const) {
      const result = await merge({ page: page([], 1, base) }, { page: page([["score", 1]], 2, left) },
        { page: page([], 3, right) });
      expect(result.text).toBe(expected);
      expect(result.properties).toEqual([["score", 1]]);
      expect(result.decisions).toEqual([]);
    }
  }
});

test("ambiguous repeated lines, overlapping replacements and competing insertions retain alternatives", async () => {
  const { page, merge } = fixture();
  for (const [base, left, right] of [
    ["same\nsame\n", "same\n", "same\nchanged\n"],
    ["same\nsame\n", "same\n", "changed\nsame\n"],
    ["draft\n", "one\n", "two\n"],
    ["one\n", "one\nfirst\n", "one\nsecond\n"],
  ] as const) {
    const result = await merge({ page: page([], 1, base) }, { page: page([], 2, left) }, { page: page([], 3, right) });
    expect(result.text).toBe(left);
    expect(result.decisions).toEqual([{ path: ["page"], property: "" }]);
  }
});

test("a hidden body stays hidden through equal roots while sibling and property edits merge", async () => {
  const { page, merge } = fixture();
  const base = { page: page([], 2, "Hi") };
  const next = { page: page([["title", "Changed"]], 3, "Hi again"), sibling: page([], 4, "New") };
  const result = await merge(base, base, next, [["page"]]);
  expect(result.text).toBe("Hi");
  expect(result.properties).toEqual([["title", "Changed"]]);
  expect(result.entries.sibling).toEqual(next.sibling);
  expect(result.decisions).toEqual([]);
});

test("independent typing commutes for every partition of five lines between writers", async () => {
  const { page, merge } = fixture();
  const lines = ["\uFEFFAlpha", "Beta", "Café", "Delta", "Echo"];
  const version = (mask: number) => lines.map((line, i) => line + (mask & (1 << i) ? " ☕" : "")).join("\r\n");
  const all = (1 << lines.length) - 1;
  for (let mask = 1; mask < all; mask++) {
    const result = await merge({ page: page([], 1, version(0)) }, { page: page([], 2, version(mask)) },
      { page: page([], 3, version(all ^ mask)) });
    expect(result.text).toBe(version(all));
    expect(result.decisions).toEqual([]);
  }
});

test("interleaved edits with ambiguous line identity stay in review", async () => {
  const { page, merge } = fixture();
  for (const [base, left, right] of [
    ["Tea\nCoffee\nTea", "Tea A\nCoffee\nTea B", "Tea\nCoffee C\nTea"],
    ["Top\nMiddle\nBottom", "Bottom\nMiddle\nTop", "Top\nMiddle C\nBottom"],
    ["Top\nMiddle\nBottom", "Top A\nMiddle A\nBottom A", "Top\nMiddle B\nBottom"],
  ] as const) {
    const result = await merge({ page: page([], 1, base) }, { page: page([], 2, left) }, { page: page([], 3, right) });
    expect(result.decisions).toEqual([{ path: ["page"], property: "" }]);
  }
});

test("moving the first of two identical blocks cannot leave edits on its twin", async () => {
  const { page, merge } = fixture();
  const block = "- Tea\n- Train\n";
  const tail = "- Work\n- Home\n";
  const base = block + block + tail;
  const moved = block + tail + block;
  const edited = "- Tea ☕\n- Train\n" + block + tail;
  for (const [left, right] of [[moved, edited], [edited, moved]] as const) {
    const result = await merge({ page: page([], 1, base) }, { page: page([], 2, left) }, { page: page([], 3, right) });
    expect(result.decisions).toEqual([{ path: ["page"], property: "" }]);
  }
});

test("edits to any member of a relocated or deleted block require review in either order", async () => {
  const { page, merge } = fixture();
  const block = ["- Tea", "- Train", "- Walk"];
  for (const separator of ["\n", "\r\n"]) {
    const render = (lines: string[]) => lines.join(separator) + separator;
    for (const repeated of [false, true]) {
      const lines = ["- Start", ...block, ...(repeated ? block : []), "- Work", "- Home"];
      for (const start of repeated ? [1, 4] : [1]) {
        const rest = lines.slice();
        rest.splice(start, block.length);
        for (const changed of [rest, [...block, ...rest], [...rest, ...block]]) {
          for (let i = start; i < start + block.length; i++) {
            const edited = lines.slice();
            edited[i] += " 🚆";
            for (const [a, b] of [[changed, edited], [edited, changed]] as const) {
              const result = await merge({ page: page([], 1, render(lines)) },
                { page: page([], 2, render(a)) }, { page: page([], 3, render(b)) });
              expect(result.decisions).toEqual([{ path: ["page"], property: "" }]);
              expect(result.text).toBe(render(a));
            }
          }
        }
      }
    }
  }
});
