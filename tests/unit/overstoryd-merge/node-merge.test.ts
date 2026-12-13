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
  function page(properties: PageProperty[], modified: number) {
    return { properties: put(encodeNodeProperties({ type: "page", properties, body: new Uint8Array() })!),
      meta: { ...meta, modified } };
  }
  function tree(entries: NodeDirectory) {
    return put(encodeNodeRoot({ meta, children: put(encodeNodeDirectory(entries)) }));
  }
  async function merge(base: NodeDirectory, left: NodeDirectory, right: NodeDirectory) {
    const result = await mergeNodeRoots(tree(base), tree(left), tree(right), async h => objects.get(h)!);
    for (const [key, bytes] of result.objects) objects.set(key, bytes);
    const root = decodeNodeRoot(objects.get(result.root)!);
    const entries = decodeNodeDirectory(objects.get(root.children!)!);
    const child = entries.page!;
    if (!("properties" in child)) throw new Error("Missing properties");
    return { entries, decisions: result.nodeProperties, properties: decodeNodeProperties(objects.get(child.properties!)!).properties };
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
