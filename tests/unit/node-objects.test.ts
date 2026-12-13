import { expect, test } from "bun:test";
import {
  decodeNodeBundle, encodeCanonicalCBOR, encodeSparseSnapshotBundle, walkNodeObjects,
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
