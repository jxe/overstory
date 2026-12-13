// Run with bun docs/overstory-spec/conformance/node-object-vectors.ts
import { encodeCanonicalCBOR, hashObject, pageTimestamp } from "@ovst/protocol";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const vectors: { name: string; kind: string; valid: boolean; bytes: string; hash: string }[] = [];
function add(name: string, kind: string, value: unknown, valid = true) {
  const bytes = encodeCanonicalCBOR(value);
  const hash = hashObject(bytes);
  vectors.push({ name, kind, valid, bytes: Buffer.from(bytes).toString("base64"), hash });
  return hash;
}
const meta = { created: -1, modified: 42 };
const body = new TextEncoder().encode("Café\r\n");
const properties = add("ordered fields and body", "properties", [
  ["title", "Chess"], ["published", pageTimestamp("2026-12-12")], ["", body],
]);
const children = add("canonical directory order", "directory", {
  guide: { meta: { ...meta, style: { file: "_index", future: true } }, id: "p1", properties },
  z: { file: hashObject(body), meta }, remote: { tree: "tr_example" },
  games: { meta, schema: hashObject(new TextEncoder().encode("main table Game:\n  name: Text\n")) },
});
add("root with a page", "root", { meta, children, properties });
add("empty tree", "root", { meta });
add("root with file style", "root", { meta: { ...meta, style: { file: "_index" } } }, false);
add("invalid hash", "root", { meta, children: "bad" }, false);
add("legacy tag", "root", { meta, type: "node" }, false);
add("backwards times", "root", { meta: { created: 1, modified: 0 } }, false);
add("empty map", "directory", {}, false);
add("ambiguous entry", "directory", { a: { meta, file: properties, children } }, false);
add("mount with times", "directory", { a: { meta, tree: "tr_example" } }, false);
add("path in name", "directory", { "a/b": { meta } }, false);
add("decomposed name", "directory", { "e\u0301": { meta } }, false);
add("empty properties", "properties", [], false);
add("body before field", "properties", [["", body], ["title", "Hi"]], false);
add("duplicate property", "properties", [["a", 1], ["a", 2]], false);
add("ID in fields", "properties", [["id", "p1"]], false);
add("invalid body", "properties", [["", new Uint8Array([255])]], false);
await writeFile(join(import.meta.dir, "node-objects.json"), JSON.stringify(vectors, null, 2) + "\n");

// List each answer explicitly so the walkers never generate their own expectations.
const objects = new Map<string, Uint8Array>();
function put(bytes: Uint8Array) {
  const hash = hashObject(bytes);
  objects.set(hash, bytes);
  return hash;
}
const page = put(encodeCanonicalCBOR([["", body]]));
const file = put(body);
const schema = put(new TextEncoder().encode("main table Game:\n  name: Text\n"));
const snapshot = put(new Uint8Array([1, 2, 3]));
const log = put(encodeCanonicalCBOR({ previous: hashObject(new Uint8Array()), snapshot,
  children: 0, childrenHash: hashObject(new Uint8Array(2048)) }));
const sub = put(encodeCanonicalCBOR({ "list.beetle": { file, meta }, remote: { tree: "tr_other" } }));
const top = put(encodeCanonicalCBOR({ notes: { properties: page, meta, children: sub }, games: { schema, meta, children: log } }));
const root = put(encodeCanonicalCBOR({ meta, children: top }));
const bundles: { path: string | null; valid: boolean; bytes: string }[] = [];
function bundle(path: string | null, hashes: string[], valid = true) {
  const bytes = encodeCanonicalCBOR({ version: 1, objects: hashes.sort().map(hash => objects.get(hash)!) });
  bundles.push({ path, valid, bytes: Buffer.from(bytes).toString("base64") });
}
bundle(null, [...objects.keys()]);
bundle("/", [root, top]);
for (const path of ["/notes", "/notes.md", "/notes/_index.md"]) bundle(path, [root, top, page, sub]);
bundle("/notes/list.beetle", [root, top, sub, file]);
bundle("/notes/remote/x", [root, top, sub]);
bundle("/absent", [root, top]);
bundle("/games/chess", [root, top, schema, log]);
bundle("/games", [root, top, schema, log, snapshot], false);
bundle(null, [...objects.keys()].filter(hash => hash !== snapshot), false);
bundle("/notes", [root, top, page], false);
bundle("/notes/list.beetle", [root, top, sub, file, page], false);
await writeFile(join(import.meta.dir, "node-bundles.json"), JSON.stringify({ root, bundles }, null, 2) + "\n");
