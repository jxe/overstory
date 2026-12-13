import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanNodePlacement, writeNodePlacement, materializeTree, resolveSnapshot, snapshotDirectory } from "@ovst/fs";
import { CollectionProjections, type CollectionProjectionForm } from "@ovst/story-sync/state";
import { collectionTree, idRow } from "../../../../tests/support/collection-trees.ts";
import { convertRoot } from "./convert-root.ts";
import { verifyRoot } from "./verify-root.ts";

test("SQLite and JSONL scans preserve child identity, fields and ordered memberships across reset", async () => {
  const tree = collectionTree(`main table Game:
  name: Text
  lists: List[]

table List:
  name: Text
  games: ordered Game[] <-> lists[]
`, {
    Game: [idRow("a", { name: "Chess" }), idRow("b", { name: "Go" })],
    List: [idRow("f", { name: "Favorites", games: ["b", "a"] })],
  });
  const expected = convertRoot(tree.root, tree.objects, 1);
  const folder = await mkdtemp(join(tmpdir(), "arbor-placements-"));
  const forms: CollectionProjectionForm[] = [{ kind: "sqlite" }, { kind: "files", format: "jsonl" }];
  try {
    for (const form of forms) {
      const path = join(folder, form.kind);
      const projections = new CollectionProjections({ form: () => form, now: () => "2026-10-24T12:00:00.000Z" });
      await materializeTree(path, tree.root, async hash => tree.objects.get(hash)!, undefined, [], undefined,
        (directory, object, read) => projections.write(directory, object, read));
      const scanned = await resolveSnapshot(await snapshotDirectory(path, new Map(), [],
        (directory, names) => projections.read(directory, names)));
      const converted = convertRoot(scanned.root, new Map([...tree.objects, ...scanned.objects]), 1);
      expect(converted.root).toBe(expected.root);
      const reached = await verifyRoot(converted.root, async hash => converted.objects.get(hash)!);
      expect(reached).toEqual(new Set(converted.objects.keys()));
      const destination = join(folder, "converted-" + form.kind);
      await writeNodePlacement(destination, converted, (dir, node, read) => projections.writeNode(dir, node, read));
      const fresh = new CollectionProjections({ form: () => form, now: () => "2026-10-24T12:00:00.000Z" });
      const initial = await scanNodePlacement(destination, 1, (dir, names, schema) => fresh.readNode(dir, names, schema));
      expect(initial.issues).toEqual([]);
      expect(initial.root).toBe(converted.root);
      const rescanned = await resolveSnapshot(await snapshotDirectory(destination, new Map(), [],
        (dir, names) => fresh.read(dir, names)));
      const roundTrip = convertRoot(rescanned.root, rescanned.objects, 1);
      expect(roundTrip.root).toBe(converted.root);
      await expect(writeNodePlacement(destination, converted)).rejects.toThrow("EEXIST");
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
