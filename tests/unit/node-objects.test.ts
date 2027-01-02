import { describe, expect, test } from "bun:test";
import {
  decodeNodeBundle, encodeCanonicalCBOR, encodeSparseSnapshotBundle, walkNodeObjects, changedNodeObjects,
  decodeNodeDirectory, decodeNodeProperties, decodeNodeRoot,
  encodeNodeDirectory, encodeNodeProperties, encodeNodeRoot, hashObject,
} from "@ovst/protocol";
import graph from "../../docs/overstory-spec/conformance/node-bundles.json";
import vectors from "../../docs/overstory-spec/conformance/node-objects.json";

for (const vector of vectors) {
  test("node object: " + vector.name, () => {
    const bytes = new Uint8Array(Buffer.from(vector.bytes, "base64"));
    expect(hashObject(bytes)).toBe(vector.hash);
    function roundTrip() {
      switch (vector.kind) {
        case "root": return encodeNodeRoot(decodeNodeRoot(bytes));
        case "directory": return encodeNodeDirectory(decodeNodeDirectory(bytes));
        case "properties": return encodeNodeProperties(decodeNodeProperties(bytes, "external-id"));
        default: throw new Error("Unknown object kind");
      }
    }
    if (vector.valid) expect(roundTrip()).toEqual(bytes);
    else expect(roundTrip).toThrow();
  });
}

test("a page ID alone does not create an empty properties object", () => {
  expect(encodeNodeProperties({ type: "page", id: "id", properties: [], body: new Uint8Array() })).toBeUndefined();
});


test("a path includes only the spine and final node, retaining file extensions and stopping at mounts", async () => {
  const objects = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array) => {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  };
  const meta = { created: 1, modified: 1 };
  const file = put(new TextEncoder().encode("view source"));
  const properties = put(encodeNodeProperties({ type: "page", properties: [], body: new TextEncoder().encode("title") })!);
  const nested = put(encodeNodeDirectory({ "list.beetle": { file, meta }, other: { tree: "tr_other" } }));
  const directory = put(encodeNodeDirectory({ games: { properties, children: nested, meta } }));
  const root = put(encodeNodeRoot({ children: directory, meta }));
  async function verify(path: string | undefined, hashes: string[]) {
    const reached = await walkNodeObjects(root, async hash => objects.get(hash)!, path);
    expect([...reached.keys()].sort()).toEqual(hashes.sort());
    const bundle = encodeSparseSnapshotBundle(reached);
    expect((await decodeNodeBundle(root, bundle, path)).objects).toEqual(reached);
  }
  await verify("/", [root, directory]);
  for (const path of ["/games", "/games/", "/games/_index.md", "/games.md"]) {
    await verify(path, [root, directory, properties, nested]);
  }
  await verify("/games/list.beetle", [root, directory, nested, file]);
  await verify("/games/other/beyond", [root, directory, nested]);
  await verify("/games/missing", [root, directory, nested]);
  await verify(undefined, [...objects.keys()]);
  await expect(decodeNodeBundle(root, encodeSparseSnapshotBundle(objects), "/")).rejects.toThrow("Unreachable");
  objects.delete(nested);
  await expect(decodeNodeBundle(root, encodeSparseSnapshotBundle(objects))).rejects.toThrow("Missing");
});

test("a typed child request stops at the head and a full snapshot stops at its newest SQLite file", async () => {
  const objects = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array) => {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  };
  const schema = put(new TextEncoder().encode("main table Game:\n  name: Text\n"));
  const snapshot = put(new Uint8Array([1, 2, 3]));
  const childrenHash = "sha256:" + "0".repeat(64);
  const children = put(encodeCanonicalCBOR({ previous: childrenHash, snapshot, childrenHash, children: 0 }));
  const root = put(encodeNodeRoot({ schema, children, meta: { created: 1, modified: 1 } }));
  const load = async (hash: string) => objects.get(hash)!;
  expect(await walkNodeObjects(root, load)).toEqual(objects);
  const path = await walkNodeObjects(root, load, "/chess");
  expect([...path.keys()]).toEqual([root, schema, children]);
});

test("shared node bundles require exactly the requested objects", async () => {
  for (const vector of graph.bundles) {
    const result = decodeNodeBundle(graph.root, Buffer.from(vector.bytes, "base64"), vector.path ?? undefined);
    if (vector.valid) expect((await result).root).toBe(graph.root);
    else await expect(result).rejects.toThrow();
  }
});

describe("graph changes", () => {
  const meta = { created: 1, modified: 1 };
  /** A tree of pages and files from nested names, each page's text its value. */
  function build(objects: Map<string, Uint8Array>, tree: any): { node: any } {
    const put = (bytes: Uint8Array) => { const hash = hashObject(bytes); objects.set(hash, bytes); return hash; };
    const children: any = {};
    for (const [name, value] of Object.entries(tree)) {
      if (typeof value === "string") children[name] = value.startsWith("tr_") ? { tree: value }
        : name.endsWith(".bin") ? { file: put(new TextEncoder().encode(value)), meta }
        : { properties: put(encodeCanonicalCBOR([["", new TextEncoder().encode(value)]])), meta };
      else children[name] = build(objects, value).node;
    }
    return { node: { meta, ...(Object.keys(children).length ? { children: put(encodeCanonicalCBOR(children)) } : {}) } };
  }
  function root(tree: any) {
    const objects = new Map<string, Uint8Array>();
    const bytes = encodeCanonicalCBOR(build(objects, tree).node);
    objects.set(hashObject(bytes), bytes);
    return { root: hashObject(bytes), objects };
  }
  const base = { a: { one: "1", two: "2", deep: { three: "3" } }, b: { file_: "x", "f.bin": "data" }, m: "tr_a" };
  const cases: Record<string, any> = {
    edit: { ...base, a: { ...base.a, one: "changed" } },
    add: { ...base, c: { new: "page" } },
    remove: { a: base.a, m: base.m },
    move: { b: { ...base.b, a: base.a }, m: base.m },
    swap: { ...base, a: "now a page", b: { "f.bin": { page: "was a file" } } },
    mount: { ...base, m: "tr_b" },
    same: base,
    empty: {},
  };
  for (const [name, tree] of Object.entries(cases)) test(name, async () => {
    const before = root(base), after = root(tree);
    const all = new Map([...before.objects, ...after.objects]);
    const reads = new Set<string>();
    const changes = await changedNodeObjects(before.root, after.root, async hash => { reads.add(hash); return all.get(hash)!; });
    const difference = [...after.objects.keys()].filter(hash => !before.objects.has(hash));
    expect([...changes.added.keys()].sort()).toEqual(difference.sort());
    expect([...changes.mounts.before]).toEqual(name === "mount" || name === "empty" ? [["m", "tr_a"]] : []);
    expect([...changes.mounts.after]).toEqual(name === "mount" ? [["m", "tr_b"]] : []);
    // A page that stays as it was is never read.
    const two = hashObject(encodeCanonicalCBOR([["", new TextEncoder().encode("2")]]));
    if (name !== "move") expect(reads.has(two)).toBe(false);
  });
  test("without a basis, everything is new", async () => {
    const after = root(base);
    const changes = await changedNodeObjects(undefined, after.root, async hash => after.objects.get(hash)!);
    expect(new Map([...changes.added].sort())).toEqual(new Map([...after.objects].sort()));
  });
});
