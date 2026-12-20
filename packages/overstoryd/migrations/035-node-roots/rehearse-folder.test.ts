import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rehearseFolder } from "./rehearse-folder.ts";

test("a scanned placement retains authored paths and bytes after conversion", async () => {
  const folder = await mkdtemp(join(tmpdir(), "arbor-fixture-"));
  try {
    await mkdir(join(folder, "guide/topics"), { recursive: true });
    await writeFile(join(folder, "_index.md"), "Root\n");
    await writeFile(join(folder, "guide.md"), "---\ntitle: 'Guide' # preserve this comment\n---\nRead me\n");
    await writeFile(join(folder, "guide/topics/_index.md"), "Topics\n");
    await writeFile(join(folder, "guide/topics/a.bin"), new Uint8Array([0, 255]));
    await writeFile(join(folder, "empty.md"), "");
    await writeFile(join(folder, "List.beetle"), "view List\n");
    expect((await rehearseFolder(folder)).files).toBe(6);
    expect(await readFile(join(folder, "guide.md"), "utf8")).toBe("---\ntitle: 'Guide' # preserve this comment\n---\nRead me\n");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("initial import reports collisions without deleting either spelling", async () => {
  const { scanNodePlacement, writeNodePlacement } = await import("@ovst/fs");
  const scratch = await mkdtemp(join(tmpdir(), "arbor-collisions-"));
  const source = join(scratch, "source"), target = join(scratch, "target");
  try {
    await mkdir(join(source, "a"), { recursive: true });
    await mkdir(join(source, "unused"));
    await writeFile(join(source, "a.md"), "shadow");
    await writeFile(join(source, "a/_index.md"), "selected");
    await writeFile(join(source, "b.md"), "page");
    await writeFile(join(source, "b"), "other");
    const scan = await scanNodePlacement(source, 1);
    expect(scan.issues.map(i => i.kind).sort()).toEqual(["duplicate-node-representation", "shadowed-body"]);
    await writeNodePlacement(target, scan);
    expect(await readFile(join(target, "a/_index.md"), "utf8")).toBe("selected");
    expect(await readFile(join(target, "b.md"), "utf8")).toBe("page");
    expect(await readFile(join(source, "b"), "utf8")).toBe("other");
    expect(await readFile(join(source, "a.md"), "utf8")).toBe("shadow");
    expect((await scanNodePlacement(target, 1)).root).toBe(scan.root);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test("rescanning a retained page keeps its creation time, child objects and index spelling", async () => {
  const { scanNodePlacement, writeNodePlacement } = await import("@ovst/fs");
  const { decodeNodeDirectory, decodeNodeRoot } = await import("@ovst/protocol");
  const scratch = await mkdtemp(join(tmpdir(), "arbor-rescan-"));
  const source = join(scratch, "input");
  try {
    await mkdir(join(source, "guide"), { recursive: true });
    await writeFile(join(source, "guide/_index.md"), "Before");
    await writeFile(join(source, "guide/child.md"), "Child");
    const before = await scanNodePlacement(source, 1);
    const changedAt = Date.now() + 1000;
    await writeFile(join(source, "guide/_index.md"), "After");
    const after = await scanNodePlacement(source, changedAt, undefined, before);
    const guide = (state: typeof before) => {
      const root = decodeNodeRoot(state.objects.get(state.root)!);
      const entry = decodeNodeDirectory(state.objects.get(root.children!)!).guide!;
      if (!("children" in entry)) throw new Error("Missing guide");
      return entry;
    };
    expect(guide(after).meta).toEqual({ created: guide(before).meta.created,
      modified: changedAt, style: { file: "_index" } });
    expect(guide(after).children).toEqual(guide(before).children);
    const staged = join(scratch, "output");
    await writeNodePlacement(staged, after);
    const again = await scanNodePlacement(staged, changedAt + 1000, undefined, after);
    expect(again.root).toBe(after.root);
    expect(again.objects).toEqual(after.objects);
    expect(await readFile(join(staged, "guide/_index.md"), "utf8")).toBe("After");
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
