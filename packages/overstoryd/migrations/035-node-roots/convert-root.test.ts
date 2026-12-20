import { expect, test } from "bun:test";
import {
  decodeCBOR, encodeProtocolDirectory, encodeProtocolPage, hashObject,
  type ProtocolDirectoryEntry,
} from "@ovst/protocol";
import { convertRoot } from "./convert-root.ts";

function fixture() {
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  function directory(...entries: ProtocolDirectoryEntry[]) {
    return put(encodeProtocolDirectory({ type: "directory", entries }));
  }
  const times = { created: 2, modified: 3 };
  const body = new TextEncoder().encode("Café\r\n");
  const page = put(encodeProtocolPage({ type: "page", id: "p1", properties: [["title", "Hello"]], body }));
  const file = put(new Uint8Array([1, 2, 3]));
  const sibling = { name: "a.md", page, ...times };
  const index = { name: "_index.md", page, ...times };
  const photo = { name: "photo", file, ...times };
  return { directory, objects, body, sibling, index, photo, times };
}

test("rehearsal combines a page and children, preserves spelling and verifies every output hash", () => {
  for (const indexed of [false, true]) {
    const { directory, objects, body, sibling, index, photo, times } = fixture();
    const a = { name: "a", directory: indexed ? directory(index, photo) : directory(photo) };
    const old = indexed ? directory(a) : directory(a, sibling);
    const before = new Map(objects);
    const result = convertRoot(old, objects, 42);
    expect(result).toEqual(convertRoot(old, objects, 42));
    expect(objects).toEqual(before);
    for (const [hash, bytes] of result.objects) expect(hashObject(bytes)).toBe(hash);
    const read = (hash: string) => decodeCBOR(result.objects.get(hash)!) as Record<string, unknown>;
    const root = read(result.root);
    expect(root.meta).toEqual({ created: 42, modified: 42 });
    const children = read(String(root.children)) as unknown as Record<string, Record<string, unknown>>;
    expect(Object.keys(children)).toEqual(["a"]);
    const child = children.a!;
    expect(child.id).toBe("p1");
    expect(child.meta).toEqual(indexed ? { ...times, style: { file: "_index" } } : times);
    expect(read(String(child.properties)) as unknown).toEqual([["title", "Hello"], ["", body]]);
    expect(read(String(child.children))).toEqual({ photo: { file: photo.file, meta: times } });
    expect(result.objects.size).toBe(5);
  }
});

test("a shadowed body, duplicate representation or corrupt source stops conversion", () => {
  const { directory, objects, sibling, index, photo } = fixture();
  const shadow = directory({ name: "a", directory: directory(index) }, sibling);
  expect(() => convertRoot(shadow, objects, 42)).toThrow("shadowed-body");
  const duplicate = directory({ ...photo, name: "a" }, sibling);
  expect(() => convertRoot(duplicate, objects, 42)).toThrow("duplicate-node-representation");
  const old = directory(photo);
  objects.set(photo.file, new Uint8Array());
  expect(() => convertRoot(old, objects, 42)).toThrow("corrupt");
});

test("Markdown ID lookup checks uniqueness without loading unrelated files", async () => {
  const { nodeMarkdown } = await import("../../src/node-markdown.ts");
  const { directory, objects, sibling, photo } = fixture();
  const render = async (source: string, path: string) => {
    const graph = convertRoot(source, objects, 4);
    return nodeMarkdown("tr_sample", graph.root, async hash => {
      if (hash === photo.file) throw new Error("Read unrelated photo");
      return graph.objects.get(hash)!;
    }, path, () => "list");
  };
  const source = directory(sibling, photo);
  const page = await render(source, "/@p1");
  expect(page?.headers.get("link")).toMatch(/^<\/@@tr_sample~[a-f0-9]{64}\/a>; rel="urn:overstory:pinned"$/);
  expect(await page?.text()).toEndWith("Café\r\n");
  expect(await render(source, "/constructor")).toBeNull();
  expect(await render(source, "/@%701")).toBeNull();
  expect(await render(directory(sibling, { ...sibling, name: "b.md" }, photo), "/@p1")).toBeNull();
});
