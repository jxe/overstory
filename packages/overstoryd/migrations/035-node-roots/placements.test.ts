import { installNodeChanges } from "../../../story-sync/src/state/node-install.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { canonicalCBORHash, decodeChildLog, decodeNodeDirectory, decodeNodeRoot } from "@ovst/protocol";
import { mkdir, rename, mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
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
  games: ordered Game[] (inverse Game.lists[])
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
      const scan = (basis: typeof converted) => scanNodePlacement(destination, 100,
        (dir, names, schema, previous) => fresh.readNode(dir, names, schema, previous), basis);
      expect((await scan(converted)).root).toBe(converted.root);
      const items = join(destination, "items");
      if (form.kind === "sqlite") {
        const db = new Database(join(items, "_store.sqlite3"), { readwrite: true, create: false });
        try { db.run("UPDATE Game SET name = 'Go II' WHERE name = 'Go'"); } finally { db.close(); }
      } else {
        const name = (await readdir(items)).find(n => /^game.*jsonl$/i.test(n))!;
        const path = join(items, name);
        await writeFile(path, (await readFile(path, "utf8")).replace('"Go"', '"Go II"'));
      }
      const changed = await scan(converted);
      expect(changed.root).not.toBe(converted.root);
      function typed(graph: typeof converted) {
        const root = decodeNodeRoot(graph.objects.get(graph.root)!);
        const node = decodeNodeDirectory(graph.objects.get(root.children!)!).items!;
        if (!("schema" in node)) throw new Error("Expected a typed node");
        return node;
      }
      const prior = typed(converted);
      const current = typed(changed);
      const log = decodeChildLog(changed.objects.get(current.children!)!);
      expect(String(log.previous)).toBe(prior.children!);
      if (!("changes" in log)) throw new Error("Expected incremental log");
      expect(log.changes).toHaveLength(1);
      expect(log.changes[0]).toMatchObject({ table: "Game", child: { fields: { name: "Go II" } } });
      expect((await scan(changed)).root).toBe(changed.root);
      if (form.kind === "sqlite") {
        const install = () => installNodeChanges(destination, folder, converted, changed, new CollectionProjections());
        const db = new Database(join(items, "_store.sqlite3"), { readwrite: true, create: false });
        try {
          db.exec("pragma journal_mode = wal");
          db.run("UPDATE Game SET name = 'Go' WHERE name = 'Go II'");
          db.exec("CREATE TRIGGER rewrite AFTER UPDATE ON Game BEGIN UPDATE Game SET name = 'trigger' WHERE id = 'b'; END");
          await expect(install()).rejects.toThrow("differs from accepted rows");
          expect(db.query("SELECT name FROM Game WHERE id = 'b'").get()).toEqual({ name: "Go" });
          db.exec("DROP TRIGGER rewrite");
          await install();
          await install(); // restart before the placement metadata was saved
          expect(db.query("SELECT name FROM Game WHERE id = 'b'").get()).toEqual({ name: "Go II" });
          expect((await scan(changed)).root).toBe(changed.root);
          db.run("UPDATE Game SET name = 'Local' WHERE id = 'b'");
          await expect(install()).rejects.toThrow("Concurrent local SQLite edit");
          expect(db.query("SELECT name FROM Game WHERE id = 'b'").get()).toEqual({ name: "Local" });
        } finally { db.close(); }
      }
    }
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("a restarted install resumes displaced files and refuses a competing edit", async () => {
  const home = await mkdtemp(join(tmpdir(), "node-install-"));
  try {
    const source = join(home, "source"), destination = join(home, "folder");
    await mkdir(source);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(source, name), "old " + name);
    const before = await scanNodePlacement(source, 100);
    await writeNodePlacement(destination, before);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(source, name), "new " + name);
    const after = await scanNodePlacement(source, 200, undefined, before);
    const backup = join(home, "displaced-" + canonicalCBORHash([before.root, after.root]).slice(7));
    await mkdir(backup);
    // State after one completed replacement and another displacement, before its new file exists.
    await rename(join(destination, "a.txt"), join(backup, "a.txt"));
    await writeFile(join(destination, "a.txt"), "new a.txt");
    await rename(join(destination, "b.txt"), join(backup, "b.txt"));
    await writeFile(join(destination, "c.txt"), "unpublished edit");
    const install = () => installNodeChanges(destination, home, before, after, new CollectionProjections());
    await expect(install()).rejects.toThrow("Concurrent local edit");
    expect(await readFile(join(destination, "c.txt"), "utf8")).toBe("unpublished edit");
    expect(await readFile(join(backup, "b.txt"), "utf8")).toBe("old b.txt");
    await writeFile(join(destination, "c.txt"), "old c.txt");
    await install();
    await install();
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      expect(await readFile(join(destination, name), "utf8")).toBe("new " + name);
      expect(await readFile(join(backup, name), "utf8")).toBe("old " + name);
    }
    expect((await scanNodePlacement(destination, 300, undefined, after)).root).toBe(after.root);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a host change installs over table files that spell the accepted rows another way", async () => {
  const schema = `main table Game:
  name: Text
  lists: List[]

table List:
  name: Text
  games: ordered Game[] (inverse Game.lists[])
`;
  const home = await mkdtemp(join(tmpdir(), "node-install-"));
  try {
    const rows = (name: string, list: string) => collectionTree(schema, {
      Game: [idRow("a", { name }), idRow("b", { name: "Go" })],
      List: [idRow("f", { name: list, games: ["b", "a"] }), idRow("g", { name: "Other", games: ["a"] })],
    });
    const first = rows("Chess", "Favorites"), second = rows("Chess II", "Best");
    const before = convertRoot(first.root, first.objects, 1), after = convertRoot(second.root, second.objects, 1);
    const projections = new CollectionProjections();
    const place = async (name: string) => {
      const folder = join(home, name, "folder"), state = join(home, name, "state"), items = join(folder, "items");
      await mkdir(state, { recursive: true });
      await writeNodePlacement(folder, before, (dir, node, read) => projections.writeNode(dir, node, read));
      // Another program's spelling: lines and fields the other way round.
      for (const file of ["Game.jsonl", "List.jsonl"]) {
        const lines = (await readFile(join(items, file), "utf8")).trimEnd().split("\n");
        const respelled = lines.reverse().map(line => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse())));
        await writeFile(join(items, file), respelled.join("\n") + "\n");
      }
      const scan = (basis: typeof before) => scanNodePlacement(folder, 100, projections.readNode.bind(projections), basis);
      expect((await scan(before)).root).toBe(before.root);
      return { items, state, scan, install: () => installNodeChanges(folder, state, before, after, projections) };
    };

    const clean = await place("clean");
    await clean.install();
    expect((await clean.scan(after)).root).toBe(after.root);

    // Stopped after one file was replaced, and after the next was only moved away.
    const resumed = await place("resumed");
    const backup = join(resumed.state, "displaced-" + canonicalCBORHash([before.root, after.root]).slice(7), "items");
    await mkdir(backup, { recursive: true });
    for (const file of ["Game.jsonl", "List.jsonl"]) await rename(join(resumed.items, file), join(backup, file));
    await writeFile(join(resumed.items, "Game.jsonl"), await readFile(join(clean.items, "Game.jsonl")));
    await resumed.install();
    expect((await resumed.scan(after)).root).toBe(after.root);

    // A table that had no rows, and so no file here, gets its first.
    const filled = rows("Chess", "Favorites"), none = collectionTree(schema, { Game: [idRow("a", { name: "Chess" }), idRow("b", { name: "Go" })] });
    const without = convertRoot(none.root, none.objects, 1), withRows = convertRoot(filled.root, filled.objects, 1);
    const folder = join(home, "absent", "folder"), state = join(home, "absent", "state");
    await mkdir(state, { recursive: true });
    await writeNodePlacement(folder, without, (dir, node, read) => projections.writeNode(dir, node, read));
    await rm(join(folder, "items", "List.jsonl"));
    await installNodeChanges(folder, state, without, withRows, projections);
    expect((await scanNodePlacement(folder, 100, projections.readNode.bind(projections), withRows)).root).toBe(withRows.root);

    // A row someone really changed, and a file that can't be read, are never replaced.
    for (const [name, edit] of [["edited", (text: string) => text.replace('"Go"', '"Go II"')], ["broken", (text: string) => text + "{"]] as const) {
      const held = await place(name);
      const file = join(held.items, "Game.jsonl"), text = edit(await readFile(file, "utf8"));
      await writeFile(file, text);
      await expect(held.install()).rejects.toThrow("Concurrent local edit at items/Game.jsonl");
      expect(await readFile(file, "utf8")).toBe(text);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("rows whose file stores no times keep the times the tree gave them", async () => {
  const schema = "main table Game:\n  name: Text\n\ntable Visit:\n  note: Text\n";
  const home = await mkdtemp(join(tmpdir(), "node-times-")), folder = join(home, "folder");
  try {
    const source = collectionTree(schema, { Game: [idRow("a", { name: "Chess" })], Visit: [] });
    const first = convertRoot(source.root, source.objects, 1), projections = new CollectionProjections();
    await writeNodePlacement(folder, first, (dir, node, read) => projections.writeNode(dir, node, read));
    const file = join(folder, "items/Game.jsonl"), scan = (at: number, basis: typeof first) => scanNodePlacement(folder, at, projections.readNode.bind(projections), basis);
    const grow = (basis: typeof first, next: Awaited<ReturnType<typeof scan>>) => ({ ...next, objects: new Map([...basis.objects, ...next.objects]) }) as unknown as typeof first;
    await writeFile(file, await readFile(file, "utf8") + '{"id":"b","name":"Go"}\n');
    // A row added by hand is one change, however often the folder is read.
    const added = await scan(1000, first);
    expect(added.root).not.toBe(first.root);
    expect((await scan(1000, first)).root).toBe(added.root);
    const second = grow(first, added);
    expect((await scan(2000, second)).root).toBe(added.root);
    // So is an edit to it, which a later scan doesn't date again.
    await writeFile(file, (await readFile(file, "utf8")).replace('"Go"', '"Go II"'));
    const edited = await scan(3000, second);
    expect(edited.root).not.toBe(added.root);
    expect((await scan(4000, grow(second, edited))).root).toBe(edited.root);
  } finally { await rm(home, { recursive: true, force: true }); }
});
