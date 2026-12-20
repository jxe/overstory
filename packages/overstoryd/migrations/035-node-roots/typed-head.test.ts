import { expect, test } from "bun:test";
import { sqliteSnapshots } from "@ovst/beetle/sqlite";
import { compileLogicalSchema, encodeCollection, snapshotEntry, useSnapshotDatabase } from "@ovst/collection-schema";
import { decodeCBOR, encodeProtocolDirectory, hashObject, pageTimestamp, type LogicalRow } from "@ovst/protocol";
import { convertRoot } from "./convert-root.ts";

function fixture(snapshot: boolean, empty = false) {
  const objects = new Map<string, Uint8Array>();
  function put(bytes: Uint8Array) {
    const hash = hashObject(bytes);
    objects.set(hash, bytes);
    return hash;
  }
  const bytes = new TextEncoder().encode("main table Game:\n  name: Text\n  played: Date\n  complete: Bool\n");
  const schema = compileLogicalSchema(bytes);
  const file = put(bytes);
  function game(id: string, name: string): LogicalRow {
    return { key: [["id", id]], fields: { name, played: "2026-10-12", complete: true }, created: 10, modified: 20 };
  }
  const before = encodeCollection(schema, { Game: [game("a", "Old"), game("b", "Removed")] });
  let state = before.state;
  let needed: string;
  if (snapshot) {
    useSnapshotDatabase(sqliteSnapshots);
    const snap = snapshotEntry(schema, state);
    put(snap.bytes);
    needed = put(snap.file.bytes);
    state = snap.state;
  } else {
    needed = before.reference.log;
    for (const object of before.objects.values()) put(object);
  }
  const after = encodeCollection(schema, { Game: empty ? [] : [game("c", "Chess"), game("a", "Go")] }, state);
  for (const object of after.objects.values()) put(object);
  const root = put(encodeProtocolDirectory({ type: "directory", collection: after.reference,
    entries: [{ name: "schema.beetle", file, created: 1, modified: 2 }] }));
  return { root, file, objects, needed, hash: after.state.lthash.hash() };
}

test("a snapshot plus changes and a complete change chain produce identical typed roots", () => {
  const roots = new Set<string>();
  for (const snapshot of [false, true]) {
    const { root, file, objects, needed, hash } = fixture(snapshot);
    const result = convertRoot(root, objects, 40);
    roots.add(result.root);
    const node = decodeCBOR(result.objects.get(result.root)!) as { schema: string; children: string };
    expect(node.schema).toBe(file);
    expect(result.objects.size).toBe(3);
    const head = decodeCBOR(result.objects.get(node.children)!, { tags: [0, 1004] });
    expect(head).toEqual({ previous: null, children: 2, childrenHash: hash,
      changes: [["a", "Go"], ["c", "Chess"]].map(([id, name]) => ({
        table: "Game", key: [["id", id]], child: { key: [["id", id]],
          fields: { name, played: pageTimestamp("2026-10-12"), complete: true }, created: 10, modified: 20 },
      })) });
    objects.delete(needed);
    expect(() => convertRoot(root, objects, 40)).toThrow("Missing or corrupt");
  }
  expect(roots.size).toBe(1);
});

test("after reset an empty collection retains the schema without a log", () => {
  const { root, objects, file } = fixture(false, true);
  const result = convertRoot(root, objects, 40);
  expect(decodeCBOR(result.objects.get(result.root)!)).toEqual({ schema: file, meta: { created: 40, modified: 40 } });
  expect(result.objects.size).toBe(2);
});
