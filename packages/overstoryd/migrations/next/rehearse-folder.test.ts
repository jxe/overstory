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
